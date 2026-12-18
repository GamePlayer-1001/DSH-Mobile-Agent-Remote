/**
 * 电脑端的中继连接器：常驻**出站**连接到中继（电脑不开任何入站端口），把中继转来的手机会话落地。
 *
 * 每个中继地址一条 WebSocket（断了按指数退避 + 抖动重连）：
 *   1. 中继发来挑战 → 用 Ed25519 签名证明房间所有权 → 收到 `ready`；
 *   2. 手机来了（`guest{c}`）→ 为它建一个 GuestSession：Noise 响应方握手（消息 1 → 消息 2）；
 *   3. 握手消息 1 里的静态公钥交给 DeviceStore 核对（已配对 / 带有效一次性配对码）→ 不认识就踢掉，**不回应**；
 *   4. 通过后告诉中继 `verified`（解除未确认限额），之后的传输消息解密后交给 MuxSession → serve() 回放给本机 HTTP。
 *
 * 防重放：本次运行里收过的握手消息 1（按临时公钥记）再来一次直接拒绝，不占会话名额（T-141）；握手之后 15 秒内还必须
 * 收到一条能解密的传输数据，否则踢掉——重放者拿不到会话密钥，发不出来（重启后记录清空，靠这一条）。
 *
 * 协议卫生（T-12）
 *   · 接满了（会话数到上限）告诉中继 `kick{why:"busy"}`：手机收到的是 4430「电脑忙，稍后重试」，
 *     而不是 4401「这台手机没配对」。
 *   · 同一台设备的新会话**收到第一条能解密的数据之后**，踢掉它的旧会话（why:"replaced" → 4409）：
 *     手机切网络 / 切后台再回来时，旧连接往往还挂在中继上。必须等能解密的数据——握手消息 1 可以被重放，
 *     不能让重放者把真正在用的会话顶掉。
 *   · 中继没动静的检测：每次心跳之后 pongMs 内收不到任何消息就认定连接已死、立刻重连
 *     （以前要等 50 秒）。配合中继侧的宽限期，电脑闪断后手机不必重新连接中继。
 *
 * 局域网加密通道（T-25）：手机也可以不经中继，直接连电脑 LAN 桥端口上的 `/v1/lan`
 * （见 lib/index.js 的 upgrade 处理与 ./ws-server.js）。路径里不带房间号：局域网上是明文 WebSocket，
 * 房间号是这台电脑的长期标识，不该在咖啡馆的 Wi-Fi 里被同一个 IP 上的陌生主机看到。那条 WebSocket 由 [acceptDirect] 接过来，
 * 跑的是同一个 GuestSession：同样的 Noise IK、同样的设备核对、同样的多路复用与回放——
 * 访问口令从头到尾不出现在局域网上。
 *
 * P2P 信令（T-26）：手机也可以开一条**信令连接**（`/v1/guest/<房间>?mode=signal`，握手负载里
 * `mode:"signal"`）。握手、设备核对与普通会话完全相同（不认识的设备照样踢掉；信令连接不能拿来配对，
 * 配对码被忽略）；之后这条会话只收发 SIGNAL 帧（见 ./signal.js），不回放任何 HTTP。上层（T-43）用
 * `onSignal(handler)` 收消息、`sendSignal(deviceId, msg)` 回消息；信令会话不顶替同一台设备的普通会话。
 *
 * The warm relay session behind a faster path is a live-upgrade root (handshake `liveUpgrade:1`, no mode): it replaces
 * nobody until its first request (#promote). The older `mode:"standby"` session, which no released app ever opened,
 * was removed (T-44); a payload still saying it is an ordinary session.
 *
 * Bulk session (T-48, handshake `mode:"bulk"`): a second request session from the same phone, for large transfers
 * (file downloads, previews) over another relay while its main session stays where it is (chat on the Hong Kong
 * relay, bulk over Cloudflare). Same authentication as any session (pairing codes ignored); it replays HTTP like a
 * normal one, but it never replaces, is never replaced by, and is never promoted to the main session: only a newer
 * bulk session of the same device replaces it (4409). `phones` in status() doesn't count it; `bulk` does.
 */
import { randomBytes } from "node:crypto";
import { b64u, concat, ed25519Sign, hex } from "./crypto.js";
import { MuxError, MuxSession, RST } from "./mux.js";
import { NoiseResponder } from "./noise.js";
import { SIGNAL_BUDGET, decodeSignal, encodeSignal } from "./signal.js";
import { HostLiveUpgrade, liveControl } from "./live-upgrade.js";
import { trimTrailingSlashes } from "../trim-slashes.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const fromHex = (h) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

export const AUTH_CONTEXT = "dsh-relay-host-v1";
/** What this PC tells the relay it can do (`/v1/host/<room>?caps=…`, a comma list). */
/** `push` (T-35): the relay may hand this PC lock-screen answers (`{t:"answer", d}`, a box only the paired phone seals). */
export const HOST_CAPS = Object.freeze(["signal", "push"]);
/**
 * T-141: how many accepted first handshake messages are remembered (by their ephemeral key). Only a paired device or
 * a valid pairing code adds one, so strangers cannot push old entries out. In memory: a restart forgets them, and a
 * message replayed then is held to the first-frame deadline as before.
 */
export const SEEN_HANDSHAKES = 4096;

/** A lock-screen answer box is at most this many characters: the relay's ANSWER_MAX_CHARS (relay/hub.js, audit F1). */
export const MAX_ANSWER_CHARS = 4800;

export class RelayConnector {
	/**
	 * @param {{ identity:object, devices:object, urls:string[], serve:(stream:object, device:object)=>unknown,
	 *           serverName?:string, WebSocketImpl?:Function, log?:(m:string)=>void, now?:()=>number,
	 *           timing?:Partial<typeof RelayConnector.TIMING> }} o
	 */
	constructor({ identity, devices, urls, serve, serverName = "dsh-mobile-remote", WebSocketImpl = globalThis.WebSocket, log = () => {}, timing = {} }) {
		if (typeof WebSocketImpl !== "function") throw new Error("需要全局 WebSocket（Node ≥ 22），或传入 WebSocketImpl");
		this.identity = identity;
		this.devices = devices;
		this.serve = serve;
		this.serverName = serverName;
		this.WS = WebSocketImpl;
		this.log = log;
		this.timing = { ...RelayConnector.TIMING, ...timing };
		this.links = urls.map((url) => new RelayLink(this, trimTrailingSlashes(url)));
		/** 局域网直连的会话（每条一个 DirectLink）。与中继无关：中继停着也照常接。 */
		this.direct = new Set();
		// Logical roots retained after their original physical transport has drained.
		this.liveSessions = new Map();
		/** T-141: ephemeral keys (hex) of the first handshake messages already accepted, oldest first; relay and LAN share it. */
		this.seenHandshakes = new Set();
		this.stopped = true;
		this.unsubscribe = devices.onRevoke((id) => this.dropDevice(id));
		/** onSignal() 注册的监听者（T-26）。 */
		this.signalHandlers = new Set();
		/** onAnswer() listeners (T-35): lock-screen answers, still sealed. */
		this.answerHandlers = new Set();
	}
	/** T-35: `handler(box)` for every lock-screen answer the relay hands over. Returns the unsubscribe. */
	onAnswer(handler) {
		this.answerHandlers.add(handler);
		return () => this.answerHandlers.delete(handler);
	}
	static TIMING = Object.freeze({ handshakeMs: 15_000, pingMs: 20_000, pongMs: 10_000, firstFrameMs: 15_000, backoffMinMs: 1_000, backoffMaxMs: 30_000, stableMs: 30_000, conflictMinMs: 15_000, conflictMaxMs: 300_000, maxSessionsPerLink: 16, kickAckMs: 2_000, maxDirect: 16, maxDirectPerIp: 4, directHelloMs: 3_000, directOpenMs: 5_000 });

	start() {
		if (!this.stopped) return;
		this.stopped = false;
		// stop() 取消了订阅；重新 start() 必须再订阅，否则撤销设备不再踢掉它的在线会话
		this.unsubscribe ??= this.devices.onRevoke((id) => this.dropDevice(id));
		for (const l of this.links) l.connect();
	}
	stop() {
		this.stopped = true;
		this.releaseRevokeIfIdle();
		for (const l of this.links) l.shutdown();
	}
	/** Relay shutdown must not revoke the revocation listener of surviving direct/logical sessions. */
	releaseRevokeIfIdle() {
		if (this.stopped && this.direct.size === 0 && this.liveSessions.size === 0) {
			this.unsubscribe?.(); this.unsubscribe = null;
		}
	}
	/**
	 * 接过一条局域网直连的 WebSocket（已完成 HTTP 升级，见 ./ws-server.js）。
	 * 接满了（总数 maxDirect，或同一个来源地址 maxDirectPerIp）回 4430，和中继上「电脑忙」一样，手机会稍后重试。
	 * 每个来源地址的上限是为了让局域网里的别的设备占不满全部名额，把真正的手机挤到收费的中继上去。
	 */
	acceptDirect(ws, { ip = "" } = {}) {
		let fromIp = 0;
		for (const l of this.direct) if (l.ip === ip) fromIp++;
		if (this.direct.size >= this.timing.maxDirect || fromIp >= this.timing.maxDirectPerIp) {
			ws.close(4430, "host busy");
			return null;
		}
		// 撤销设备要能踢掉直连会话：中继停着（stop 取消了订阅）时也一样
		this.unsubscribe ??= this.devices.onRevoke((id) => this.dropDevice(id));
		const link = new DirectLink(this, ws, ip);
		this.direct.add(link);
		return link;
	}
	/** T-141: remembers an accepted first message by its ephemeral key, dropping the oldest beyond the limit. */
	rememberHandshake(key) {
		this.seenHandshakes.add(key);
		if (this.seenHandshakes.size > SEEN_HANDSHAKES) this.seenHandshakes.delete(this.seenHandshakes.values().next().value);
	}
	/** 所有在线会话所在的连接：各条中继 + 各条局域网直连。 */
	allLinks() {
		return [...this.links, ...this.direct, { sessions: this.liveSessions }];
	}
	status() {
		return this.links.map((l) => {
			const all = [...l.sessions.values()];
			return { url: l.url, state: l.state, since: l.since, lastError: l.lastError, phones: all.filter((s) => !s.bulk && (!s.candidate || s.carrierFor?.current === s)).length, bulk: all.filter((s) => s.bulk).length };
		});
	}
	/**
	 * Resolves once every kick sent to the relay has been acknowledged (`guest-close`) and every
	 * link that was stopping has closed, or after `timeoutMs`. Returns whether it settled in time.
	 * (T-62 fix: a revoke must not close the room before the relay has closed the phones with
	 * 4401, or they see 4503 "PC offline" and keep retrying.)
	 */
	async settled(timeoutMs = this.timing.kickAckMs + 500) {
		const deadline = Date.now() + timeoutMs;
		const busy = () => this.links.some((l) => l.pendingKicks.size > 0 || l.closing !== null);
		while (busy()) {
			if (Date.now() >= deadline) return false;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		return true;
	}
	/**
	 * P2P 信令（T-26）：注册一个监听者，返回取消函数。事件：
	 *   { type: "open",    deviceId, device:{id,name}, peer }        一台已配对手机的信令连接可以用了
	 *   { type: "message", deviceId, device, peer, msg }              收到一条（已解密、已校验的）信令消息
	 *   { type: "close",   deviceId, device, peer, reason }           连接结束（bye、手机断开、预算用完、撤销……）
	 * `peer` = { deviceId, send(msg) → boolean, close() }；`msg` 的格式见 ./signal.js。
	 * 收到 `bye` 时先报 message、再报 close。监听者抛错只记日志，不影响会话。
	 */
	onSignal(handler) {
		if (typeof handler !== "function") throw new TypeError("handler");
		this.signalHandlers.add(handler);
		return () => this.signalHandlers.delete(handler);
	}
	_emitSignal(event) {
		for (const h of [...this.signalHandlers]) {
			try {
				h(event);
			} catch (err) {
				this.log(`relay: 信令监听者出错：${err?.message ?? err}`);
			}
		}
	}
	/** 这台设备当前打开着的信令会话（最新的那条）；没有返回 null。 */
	signalSession(deviceId) {
		let found = null;
		for (const l of this.allLinks()) for (const s of l.sessions.values()) if (s.signal && s.state === "open" && s.device?.id === deviceId) found = s;
		return found;
	}
	/**
	 * 发一条信令消息给这台设备。`msg` 是 `{k, sdp?, cand?, id?}`（`t` 与缺省的 `id` 自动补上）。
	 * 返回 false = 没有打开着的信令连接，或者这条连接的预算（帧数）用完了；格式不对 / 太大会抛错。
	 * 发 `bye` 之后这条会话就结束了。
	 */
	sendSignal(deviceId, msg) {
		return this.signalSession(deviceId)?.sendSignal(msg) ?? false;
	}
	/** 结束这台设备的信令连接（先发 bye）。 */
	closeSignal(deviceId) {
		this.signalSession(deviceId)?.endSignal("closed by the computer", true);
	}

	/** 设备被撤销：立刻踢掉它所有在线的会话（中继上的与局域网直连的）。 */
	dropDevice(deviceId) {
		const found = [];
		for (const l of this.allLinks()) for (const s of l.sessions.values()) if (s.device?.id === deviceId) found.push(s);
		// Logical roots first: closing a carrier first would end its root as "reconnect" instead of "revoked".
		found.sort((a, b) => Boolean(b.live) - Boolean(a.live));
		for (const s of found) s.kick("device revoked");
	}
}

class RelayLink {
	constructor(owner, url) {
		this.o = owner;
		this.url = url;
		this.state = "idle";
		this.since = Date.now();
		this.lastError = "";
		this.ws = null;
		this.sessions = new Map();
		this.attempt = 0;
		/** When this link last became ready (0: not ready); a link that dies soon after does not earn a fresh backoff. */
		this.readyAt = 0;
		/** Closes in a row because another host with our identity took the room (4409), without a stable stretch between. */
		this.conflicts = 0;
		this.timers = new Set();
		this.lastHeard = 0;
		this.heardSincePing = true;
		/** Guests we kicked whose close the relay has not confirmed yet (`guest-close`). */
		this.pendingKicks = new Set();
		/** While stopping: the timer that closes the link if the relay does not confirm the kicks. */
		this.closing = null;
	}
	#set(state) {
		this.state = state;
		this.since = Date.now();
	}
	after(ms, fn) {
		const t = setTimeout(() => {
			this.timers.delete(t);
			fn();
		}, ms);
		t.unref?.();
		this.timers.add(t);
		return t;
	}

	connect() {
		if (this.closing !== null) this.#finishShutdown(); // a restart while still stopping: finish first
		if (this.o.stopped) return;
		this.#set("connecting");
		let ws;
		try {
			// caps：告诉中继这台电脑会处理信令连接（T-26）；中继只把信令访客交给声明了它的房主
			ws = new this.o.WS(`${this.url}/v1/host/${this.o.identity.roomId}?caps=${HOST_CAPS.join(",")}`);
		} catch (err) {
			this.lastError = String(err?.message ?? err);
			return this.#scheduleReconnect();
		}
		ws.binaryType = "arraybuffer";
		this.ws = ws;
		this.lastHeard = Date.now();
		ws.addEventListener("message", (e) => this.#onMessage(ws, e.data));
		ws.addEventListener("close", (e) => this.#onClose(ws, e));
		ws.addEventListener("error", () => {
			if (ws === this.ws) this.lastError = "connection error";
		});
		// HTTP 升级成功不代表房间认证完成；ready 前也必须有截止时间。
		this.handshakeTimer = this.after(this.o.timing.handshakeMs, () => {
			if (ws !== this.ws || this.state !== "connecting") return;
			this.lastError = "relay handshake timeout";
			ws.close();
			// 不等对端确认关闭：失联的中继可能连 close 也不回。
			this.#onClose(ws, {});
		});
	}

	#onMessage(ws, data) {
		if (ws !== this.ws) return;
		this.lastHeard = Date.now();
		this.heardSincePing = true;
		try {
			if (typeof data === "string") return this.#onControl(JSON.parse(data));
			const bytes = new Uint8Array(data);
			if (bytes.length < 9) return;
			this.sessions.get(hex(bytes.subarray(0, 8)))?.onFrame(bytes.subarray(8));
		} catch (err) {
			this.o.log(`relay: 处理消息出错（${this.url}）：${err?.message ?? err}`);
		}
	}
	#onControl(msg) {
		switch (msg.t) {
			case "challenge": {
				const { identity } = this.o;
				const sig = ed25519Sign(identity.ed.priv, enc.encode(`${AUTH_CONTEXT}|${identity.roomId}|${msg.nonce}`));
				return this.send(JSON.stringify({ t: "auth", pub: b64u.enc(identity.ed.pub), sig: b64u.enc(sig) }));
			}
			case "ready":
				if (this.state !== "connecting") return;
				clearTimeout(this.handshakeTimer);
				this.timers.delete(this.handshakeTimer);
				this.#set("online");
				// The backoff restarts only after a stable stretch (see #onClose): resetting it here made two hosts that
				// share one identity replace each other every ~2 s for three days (2026-11-27, 147k connects).
				this.readyAt = Date.now();
				this.lastError = "";
				this.#startPing();
				return this.o.log(`relay: 已连上 ${this.url}`);
			case "guest":
				if (typeof msg.c !== "string" || !/^[0-9a-f]{16}$/.test(msg.c)) return;
				// Stopping (waiting only for kick acknowledgements): take no new phones.
				if (this.closing !== null || this.o.stopped) return this.control({ t: "kick", c: msg.c, why: "busy" });
				// 接满了：不是「不认识这台手机」，让中继用 4430 关它，手机会稍后重试
				if (this.sessions.size >= this.o.timing.maxSessionsPerLink) return this.control({ t: "kick", c: msg.c, why: "busy" });
				// m:"signal" = the relay let this phone in as a signal connection (no ticket checked): it is one,
				// whatever the phone says in its handshake (T-26)
				this.sessions.set(msg.c, new GuestSession(this, msg.c, { relaySignal: msg.m === "signal" }));
				return;
			case "guest-close":
				this.sessions.get(msg.c)?.transportClosed("phone disconnected");
				this.pendingKicks.delete(msg.c);
				if (this.closing !== null && this.pendingKicks.size === 0) this.#finishShutdown();
				return;
			case "answer":
				// T-35: opaque to the relay and to this class; lib/phone-push.js opens it (or drops it).
				if (typeof msg.d === "string" && msg.d.length <= MAX_ANSWER_CHARS) for (const h of this.o.answerHandlers) try { h(msg.d); } catch { /* a listener's error stays there */ }
				return;
			case "pong":
			case "error":
				return;
			default:
		}
	}
	#startPing() {
		const { pingMs, pongMs } = this.o.timing;
		const tick = () => {
			const ws = this.ws;
			if (this.o.stopped || this.state !== "online" || !ws) return;
			this.heardSincePing = false;
			this.send(JSON.stringify({ t: "ping" }));
			// 中继对心跳必有回应（pong）。pongMs 内什么都没收到 = 这条连接已经死了（半开的 TCP、
			// 电脑刚从睡眠醒来……）：不等系统自己发现，立刻断开重连。
			this.after(Math.min(pongMs, pingMs), () => {
				if (ws !== this.ws || this.state !== "online" || this.heardSincePing) return;
				this.lastError = "relay went silent";
				try {
					ws.close();
				} catch {
					/* 已断开 */
				}
				// 不等对端确认关闭：失联的中继可能连 close 也不回。
				this.#onClose(ws, {});
			});
			this.after(pingMs, tick);
		};
		this.after(pingMs, tick);
	}
	#onClose(ws, event) {
		if (ws !== this.ws) return;
		this.ws = null;
		this.pendingKicks.clear();
		if (this.closing !== null) clearTimeout(this.closing);
		this.closing = null;
		for (const t of this.timers) clearTimeout(t);
		this.timers.clear();
		for (const s of [...this.sessions.values()]) s.transportClosed();
		const code = event?.code ?? 0;
		const lived = this.readyAt ? Date.now() - this.readyAt : 0;
		this.readyAt = 0;
		if (lived >= this.o.timing.stableMs) {
			this.attempt = 0;
			this.conflicts = 0;
		}
		if (code === 4409) {
			// Another host with the same relay identity (a second DSH profile, a copied state folder) replaced us.
			// Replacing it back starts a fight both lose and drops every phone each time: give way, for longer each time.
			this.lastError = "another DSH is using this computer's relay identity (4409)";
			this.#set("offline");
			const { conflictMinMs, conflictMaxMs } = this.o.timing;
			const wait = Math.min(conflictMaxMs, conflictMinMs * 2 ** Math.min(this.conflicts, 10));
			this.conflicts++;
			this.o.log(`relay: ${this.url} 被另一个使用同一中继身份的 DSH 顶替（4409），${Math.round(wait / 1000)} 秒后再试；请检查是否同时开着两个 DSH 配置或复制过状态目录 / another DSH with the same relay identity took the room; retrying in ${Math.round(wait / 1000)} s`);
			if (!this.o.stopped) this.after(wait / 2 + Math.random() * (wait / 2), () => this.connect());
			return;
		}
		if (code === 4401) this.lastError = "relay rejected our identity (4401)";
		else if (code && code !== 1000 && code !== 1005 && !this.lastError) this.lastError = `closed (${code})`;
		this.#set("offline");
		this.#scheduleReconnect();
	}
	#scheduleReconnect() {
		if (this.o.stopped) return;
		const { backoffMinMs, backoffMaxMs } = this.o.timing;
		const base = Math.min(backoffMaxMs, backoffMinMs * 2 ** Math.min(this.attempt, 10));
		this.attempt++;
		this.after(base / 2 + Math.random() * (base / 2), () => this.connect()); // 抖动：避免大家同时重连
	}
	shutdown() {
		for (const t of this.timers) clearTimeout(t);
		this.timers.clear();
		for (const s of [...this.sessions.values()]) s.transportClosed();
		// T-62 fix: kicks still in flight (a revoked phone) must reach the relay before the room
		// closes, or the phone sees 4503 "PC offline" instead of 4401 "revoked". Keep the socket
		// until the relay confirms them (guest-close), for at most kickAckMs.
		if (this.pendingKicks.size > 0 && this.ws && this.ws.readyState === 1) {
			if (this.closing === null) {
				this.closing = setTimeout(() => this.#finishShutdown(), this.o.timing.kickAckMs);
				this.closing.unref?.();
			}
			this.#set("idle"); // no longer serving; the socket only waits for the acknowledgements
			return;
		}
		this.#finishShutdown();
	}
	#finishShutdown() {
		if (this.closing !== null) clearTimeout(this.closing);
		this.closing = null;
		this.pendingKicks.clear();
		const ws = this.ws;
		this.ws = null;
		try {
			ws?.close(1000, "shutdown");
		} catch {
			/* 已断开 */
		}
		this.#set("idle");
	}

	send(data) {
		try {
			if (this.ws && this.ws.readyState === 1) {
				this.ws.send(data);
				return true;
			}
		} catch {
			/* 连接正在断开 */
		}
		return false;
	}
	control(obj) {
		return this.send(JSON.stringify(obj));
	}
}

/** 一台手机在一条中继连接上的会话。 */
class GuestSession {
	constructor(link, connId, { relaySignal = false } = {}) {
		this.link = link;
		/** The relay asserted this is a signal connection (`guest{m:"signal"}`). */
		this.relaySignal = relaySignal;
		this.connId = connId;
		this.idBytes = fromHex(connId);
		this.state = "handshake";
		this.noise = new NoiseResponder({ s: link.o.identity.x, prologue: enc.encode(`DSH-RELAY/1|${link.o.identity.roomId}`) });
		this.device = null;
		this.mux = null;
		this.cipherOut = null;
		this.cipherIn = null;
		/** 信令会话（T-26）：握手负载里 mode:"signal"。 */
		this.signal = false;
		this.signalOpen = false;
		this.signalIdOut = 0;
		/** Bulk (handshake mode:"bulk", T-48): a side session for large transfers; replaces only an older bulk session. */
		this.bulk = false;
		this.candidate = false;
		this.live = null;
		this.carrierFor = null;
		this.primaryActive = false;
		/** A live root whose original connection is gone or being retired: nothing is sent for it there. */
		this.retained = false;
		/** 发给手机的二进制帧数（信令会话的预算：握手消息 2 也算一条）。 */
		this.framesOut = 0;
		this.timer = link.after(link.o.timing.firstFrameMs, () => {
			if (this.state !== "open") this.kick("handshake timeout");
		});
	}

	onFrame(bytes) {
		try {
			if (this.state === "handshake") return this.#handshake(bytes);
			if (this.state === "closed") return;
			if (this.live) return this.live.wire.base(bytes);
			this.receivePlain(this.cipherIn.decrypt(bytes));
		} catch (err) {
			// A failed upgrade leg is a reason to reconnect, never "this phone is not paired".
			this.kick(err instanceof MuxError ? `protocol: ${err.message}` : `bad frame: ${err?.code ?? err?.name ?? "error"}${err?.message ? ` ${err.message}` : ""}`, this.candidate || this.live?.current ? "busy" : "");
		}
	}
	receivePlain(plain) {
		if (this.state === "await-first") {
			this.state = "open";
			clearTimeout(this.timer);
			if (this.candidate) this.timer = this.link.after(this.link.o.timing.firstFrameMs, () => {
				if (!this.carrierFor) this.kick("candidate attachment timeout", "busy");
			});
			if (!this.live) this.#replaceOlder();
			if (this.signal) {
				this.signalOpen = true;
				this.link.o._emitSignal({ type: "open", ...this.#signalWho() });
			}
		}
		this.mux.receive(plain);
	}

	#handshake(bytes) {
		const { devices, serverName } = this.link.o;
		const { payload, rs } = this.noise.readMessage1(bytes);
		// T-141: a phone makes a new ephemeral key for every handshake, so a repeated one is a replay. Refused before the
		// device list is consulted: it gets no message 2, no "last seen" update and no session slot. "busy" (4430) rather
		// than "unknown device": a phone that ever hit this would simply retry, with a new key.
		const ephemeral = hex(this.noise.re);
		if (this.link.o.seenHandshakes.has(ephemeral)) return this.kick("replayed handshake", "busy");
		let info = {};
		try {
			info = JSON.parse(dec.decode(payload));
		} catch {
			return this.kick("bad handshake payload");
		}
		if (info?.v !== 1) return this.kick("unsupported version");
		// The relay's word wins: a phone that came in on ?mode=signal (no ticket) and claims a normal session
		// would get HTTP over our relay for free (PLAN D5). Refuse it without answering. A phone that says
		// signal on a relay that did not (self-hosted relay without T-26) stays a signal session.
		if (this.relaySignal && info.mode !== "signal") {
			this.link.o.log(`relay: 访客 ${this.connId.slice(0, 6)}… 由中继作为信令连接放入，握手却不是信令：拒绝`);
			return this.kick("signal connection without signal handshake");
		}
		this.signal = this.relaySignal || info.mode === "signal";
		this.bulk = !this.signal && info.mode === "bulk";
		this.candidate = !this.signal && info.mode === "candidate";
		if (this.candidate && info.liveUpgrade !== 1) return this.kick("candidate version required");
		// 信令 / 待命 / bulk 连接只给已经配对的设备：配对码在这里不算数（配对走普通连接）
		const result = devices.authorize(rs, { ...(this.signal || this.bulk || this.candidate ? { ...info, otp: undefined } : info), viaRelay: this.link.url !== "lan" });
		if (!result) return this.kick("unauthorized device"); // 不回应：别给陌生人任何东西
		this.link.o.rememberHandshake(ephemeral); // refusals below too: a valid code replayed later must not pair
		// 配对码有效、名单满了：码没作废。告诉手机原因（4433），电脑端日志里也写清楚。
		if (result.refused === "full") return this.kick("设备已满：已配对的手机到了上限，配对码未作废", "full");
		// The disk could not record the pairing (audit 2026-12-02): refuse like an unknown device, the code stays valid.
		if (result.refused === "storage") return this.kick("配对未保存：电脑磁盘写入失败（空间不足或无权限），配对码未作废");
		this.device = result.device;
		const liveId = info.liveUpgrade === 1 && !this.signal && !this.bulk;
		const reply = this.noise.writeMessage2(enc.encode(JSON.stringify({ v: 1, ok: true, server: serverName, device: { id: result.device.id, name: result.device.name }, newlyPaired: result.newlyPaired,
			...(liveId ? { liveUpgrade: { v: 1, candidate: this.candidate } } : {}) })));
		this.cipherOut = reply.send;
		this.cipherIn = reply.recv;
		if (liveId && !this.candidate) this.live = new HostLiveUpgrade(this);
		this.mux = this.signal
			? // 信令会话不回放 HTTP（没有 onRequest：OPEN 一律被拒），只收 SIGNAL 帧
				new MuxSession({ role: "server", send: (frame) => this.#sendPlain(frame), onSignal: (bytes) => this.#onSignal(bytes) })
			: new MuxSession({
					role: "server",
					send: (frame) => this.#sendPlain(frame),
					onSignal: liveId ? bytes => this.#onLiveControl(bytes) : undefined,
					onCarrier: liveId ? bytes => this.carrierFor ? this.carrierFor.data(this, bytes) : this.kick("unbound carrier") : undefined,
					onRequest: this.candidate ? undefined : (stream) => {
						if (this.candidate) { stream.reset(RST.REFUSED); return; }
						this.#promote();
						return this.link.o.serve(stream, this.device);
					},
				});
		this.link.send(concat(this.idBytes, reply.msg));
		this.framesOut++;
		this.link.control({ t: "verified", c: this.connId });
		this.state = "await-first";
		this.link.o.log(`relay: 设备「${this.device.name}」${this.signal ? "打开信令连接" : this.bulk ? "打开大文件连接" : result.newlyPaired ? "完成配对" : "已连接"}`);
	}
	#sendPlain(frame) {
		if (this.state === "closed") return;
		this.framesOut++;
		if (this.live) this.live.wire.sendPlain(frame);
		else this.sendCiphertext(this.cipherOut.encrypt(frame));
	}
	sendCiphertext(bytes) { this.link.send(concat(this.idBytes, bytes)); }
	#onLiveControl(bytes) {
		const msg = liveControl(bytes);
		if (msg.op === "attach" && this.live && !this.primaryActive && !this.live.pending && !this.live.current && this.mux.streams.size === 0) {
			// An initial-race connection that has not served HTTP can become a carrier without redialing.
			this.live.close(); this.live = null; this.candidate = true;
		}
		if (this.live) return this.live.control(bytes);
		if (!this.candidate || msg.op !== "attach" || this.carrierFor) throw new MuxError("unexpected candidate control");
		for (const link of this.link.o.allLinks()) for (const root of link.sessions.values()) {
			if (root.live?.id === msg.root) return root.live.attach(this, msg);
		}
		throw new MuxError("upgrade session missing");
	}
	retainLiveSession() {
		this.retained = true;
		this.link.sessions.delete(this.connId);
		this.link.o.liveSessions.set(this.live.id, this);
	}
	retireBase() {
		this.link.control({ t: "kick", c: this.connId, why: "replaced" });
	}
	transportClosed(reason = "transport closed") {
		if (this.live?.current) {
			this.retainLiveSession();
			return;
		}
		this.dispose(reason);
	}
	#signalWho() {
		const device = { id: this.device?.id, name: this.device?.name };
		const peer = this.peer ??= { deviceId: device.id, send: (msg) => this.sendSignal(msg), close: () => this.endSignal("closed by the computer", true) };
		return { deviceId: device.id, device, peer };
	}
	/** 收到一帧 SIGNAL（已解密）。格式不对抛 MuxError，由 onFrame 踢掉这条会话。 */
	#onSignal(bytes) {
		const msg = decodeSignal(bytes);
		this.link.o._emitSignal({ type: "message", ...this.#signalWho(), msg });
		if (msg.k === "bye") this.endSignal("bye");
	}
	/** 发一条信令消息。见 RelayConnector.sendSignal。 */
	sendSignal(msg) {
		if (!this.signal || this.state !== "open" || !msg || typeof msg !== "object") return false;
		const full = { ...msg, t: "sig", id: Number.isInteger(msg.id) ? msg.id : this.signalIdOut };
		const payload = encodeSignal(full); // 格式不对 / 太大：抛错，交给调用方
		if (this.framesOut >= SIGNAL_BUDGET.frames) return false; // 中继会以 4431 关掉：不如不发
		this.signalIdOut = Math.max(this.signalIdOut, full.id + 1);
		this.mux.sendSignal(payload);
		if (full.k === "bye") this.endSignal("bye");
		return true;
	}
	/**
	 * 结束信令会话。`sayBye` = 先告诉手机（它收到 bye 就以 1000 关闭连接）。不踢：手机自己关，
	 * 或者中继的 90 秒期限到了关；在那之前它再发来的帧没有会话可去，直接丢掉。
	 */
	endSignal(reason, sayBye = false) {
		if (!this.signal || this.state === "closed") return;
		if (sayBye && this.state === "open") {
			try {
				this.mux.sendSignal(encodeSignal({ t: "sig", k: "bye", id: this.signalIdOut++ }));
			} catch {
				/* 连接正在断开 */
			}
		}
		this.dispose(reason);
	}
	/**
	 * 这台设备已经用新连接证明了自己（发来了能解密的数据）：它的旧会话让位。
	 * 一台手机同一时间只该有一条会话；旧的那条多半是切网络 / 切后台留下的死连接。
	 */
	#replaceOlder() {
		if (this.candidate) return;
		const id = this.device?.id;
		if (!id) return;
		// Bulk (T-48): one per device, and the main session and the bulk session never touch each other.
		for (const link of this.link.o.allLinks()) {
			for (const other of [...link.sessions.values()]) {
				// 信令连接与普通会话并存：一种只顶替同一种
				// A live root that has neither asked for anything nor been upgraded may still be a losing racer: leave it.
				if (other !== this && !other.candidate && !(other.live && !other.primaryActive && !other.live.current) && other.device?.id === id && other.signal === this.signal && other.bulk === this.bulk) other.kick("replaced by a newer connection from the same device", "replaced");
			}
		}
	}

	/** First HTTP use activates a provisional live root and replaces older active roots. */
	#promote() {
		if (!this.live || this.primaryActive) return;
		this.primaryActive = true;
		this.link.o.log(`relay: 设备「${this.device.name}」开始承载请求`);
		this.#replaceOlder();
	}

	/**
	 * 拒绝并断开这个访客（同时让中继关掉它）。
	 * `why` 告诉中继用哪个关闭码：缺省 4401（不认识 / 不合规）；"replaced" → 4409；"busy" → 4430；
	 * "full" → 4433（已配对设备满了；不认识它的老中继给 4401）。
	 */
	kick(reason = "kicked", why = "") {
		if (this.state === "closed") return;
		this.link.o.log(`relay: 断开访客 ${this.connId.slice(0, 6)}…（${reason}）`);
		// On the LAN (DirectLink) the reason goes into the close frame: the phone shows it, since DSH does not print
		// the plugin's log. Never to the relay: its control protocol has no such field.
		const detail = this.link instanceof DirectLink ? { detail: reason } : {};
		// A retained root has no guest left on its link: the relay would never acknowledge a kick for it.
		if (!this.retained && this.link.control(why ? { t: "kick", c: this.connId, why, ...detail } : { t: "kick", c: this.connId, ...detail })) this.link.pendingKicks?.add(this.connId); // a DirectLink has none: nothing to acknowledge
		this.dispose(reason, why);
	}
	/** `carrierWhy`: how this session's upgraded carriers are told ("" = 4401, only for kicks that mean it). */
	dispose(reason = "closed", carrierWhy = "busy") {
		if (this.state === "closed") return;
		this.state = "closed";
		const parent = this.carrierFor; this.carrierFor = null;
		this.live?.close(carrierWhy);
		if (this.live) this.link.o.liveSessions.delete(this.live.id);
		this.link.o.releaseRevokeIfIdle();
		clearTimeout(this.timer);
		this.mux?.close("session closed");
		this.link.sessions.delete(this.connId);
		parent?.lost(this);
		if (this.signalOpen) {
			this.signalOpen = false;
			this.link.o._emitSignal({ type: "close", ...this.#signalWho(), reason: String(reason) });
		}
	}
}

/**
 * 一条局域网直连（T-25）。对 GuestSession 来说它就是一条「只有一位访客的中继连接」：
 *   · 中继会先发 `hello{host:true}`、回答心跳：这里照做，手机端不用区分走的是哪条路；
 *   · GuestSession 发出的 `connId‖消息` → 去掉 8 字节 connId 直接发给手机；
 *   · `verified` 只是告诉中继解除限额，这里没有中继，无事可做；
 *   · `kick` → 按 why 用和中继相同的关闭码断开（4401 不认识 / 4409 被顶替 / 4430 忙）。
 * 握手时限、设备核对、防重放都在 GuestSession 里，与中继上完全相同。
 */
/** A WebSocket close reason is at most 123 bytes of UTF-8: cut on a character boundary. */
export function closeReason(text) {
	let s = String(text);
	while (Buffer.byteLength(s, "utf8") > 120) s = s.slice(0, -1);
	return s;
}

class DirectLink {
	constructor(owner, ws, ip = "") {
		this.o = owner;
		this.ws = ws;
		this.ip = ip;
		this.url = "lan";
		this.sessions = new Map();
		this.timers = new Set();
		this.closed = false;
		const connId = hex(randomBytes(8));
		this.session = new GuestSession(this, connId);
		this.sessions.set(connId, this.session);
		ws.on("message", (data) => this.#onMessage(data));
		ws.on("close", () => this.dispose());
		this.control({ t: "hello", host: true });
		// 握手前的时限比中继上短：真手机在局域网上几十毫秒就发出消息 1、完成握手；占着不动的连接早点放掉
		const { directHelloMs, directOpenMs } = owner.timing;
		this.after(directHelloMs, () => {
			if (this.session.state === "handshake") this.ws.close(4408, "hello timeout");
		});
		this.after(directOpenMs, () => {
			if (this.session.state !== "open" && this.session.state !== "closed") this.ws.close(4408, "handshake timeout");
		});
	}
	after(ms, fn) {
		const t = setTimeout(() => {
			this.timers.delete(t);
			fn();
		}, ms);
		t.unref?.();
		this.timers.add(t);
		return t;
	}
	#onMessage(data) {
		if (this.closed) return;
		if (typeof data !== "string") return void this.session.onFrame(data);
		let msg = null;
		try {
			msg = data.length <= 256 ? JSON.parse(data) : null;
		} catch {
			/* 下面统一处理 */
		}
		if (msg?.t === "ping") return void this.ws.send(JSON.stringify({ t: "pong" }));
		this.ws.close(4400, "unknown control");
	}
	send(bytes) {
		if (this.closed || typeof bytes === "string" || bytes.length < 8) return false;
		return this.ws.send(bytes.subarray(8));
	}
	control(obj) {
		if (this.closed) return false;
		if (obj?.t === "kick") {
			const code = obj.why === "busy" ? 4430 : obj.why === "replaced" ? 4409 : obj.why === "full" ? 4433 : 4401;
			this.ws.close(code, closeReason(obj.why || obj.detail || "kicked"));
			return true;
		}
		if (obj?.t === "verified") return true;
		return this.ws.send(JSON.stringify(obj));
	}
	dispose() {
		if (this.closed) return;
		this.closed = true;
		for (const t of this.timers) clearTimeout(t);
		this.timers.clear();
		this.session.transportClosed();
		this.o.direct.delete(this);
		this.o.releaseRevokeIfIdle();
		if (this.ws.readyState === 1) this.ws.close(1001, "going away");
	}
}
