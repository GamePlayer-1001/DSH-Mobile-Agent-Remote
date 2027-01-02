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
 *   · 中继没动静的检测：连续 deadMs（75 秒，与中继回收死连接的期限相同）没收到任何消息，且最近一次
 *     心跳之后 pongMs 内也没有回应，才认定连接已死并重连。以前一次心跳 10 秒没回就断：国内到 Cloudflare
 *     的线路上 TCP 重传常超过 10 秒，误判每天把一台电脑的所有手机踢掉好几次（2026-12-11 线上数据）。
 *
 * 闪断续用（T-306，relay/hub.js「租约」）：连接时声明 `caps=lease`，中继在 `ready{l}` 里给一个租约号。之后发给中继的
 * 二进制帧都留着，直到中继确认（`ack`）；收到的帧数也定期确认回去。连接自己断了时，手机的会话**不作废**：
 * 最多 leaseHoldMs 内重连（比平时的退避快），在认证消息里带上租约号、收到的帧数、还留着的会话与断线期间没送达的踢人。
 * 中继续上时回 `ready{l, r:{a, g}}`：补发 r.a 之后的帧，r.g 之外的会话作废；续不上就和以前一样全部作废。
 * 认证完成之前这条新连接上什么都不发（中继会当成冒充把它关掉），要发的帧只存着、续上后补发。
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
 *
 * T-412 (route C): the handshake answer of a signal session carries `ice`, the user's own TURN servers with fresh
 * credentials (./own-routes.js ownTurnIceServers), inside the encrypted message 2: the phone adds them to its P2P
 * attempt. Our relay only sees ciphertext; a normal, bulk or candidate session never gets them.
 */
import { randomBytes } from "node:crypto";
import { directIpKey } from "./direct-ip.js";
import { b64u, concat, ed25519Sign, hex } from "./crypto.js";
import { MuxError, MuxSession, RST } from "./mux.js";
import { NoiseResponder } from "./noise.js";
import { SIGNAL_BUDGET, decodeSignal, encodeSignal } from "./signal.js";
import { HostLiveUpgrade, liveControl } from "./live-upgrade.js";
import { trimTrailingSlashes } from "../trim-slashes.js";
import { isMainRelay, ourNodeUrl, relayDialOrder } from "../config.js";
import { ownTurnIceServers } from "./own-routes.js";

/**
 * T-204 O1 (D111): whether a link is the free direct path, i.e. the encrypted LAN, or P2P whose selected ICE pair uses
 * no TURN. P2P over TURN runs on our paid coturn and counts as the relay (D90/D96/D97); a P2P link whose route is not
 * known yet is not direct either.
 */
export const onDirectPath = (link) => link?.url === "lan" && link.route === "direct";
/** Responses and uploads that may only travel on the kind of path that authorized them (D90 live preview, D96 files). */
const PATH_BOUND = /\/api\/(?:dev-preview\/(?:fetch\/|open$)|transfer\/(?:in|out)$|transfer-wire\/)/;

const enc = new TextEncoder();
const dec = new TextDecoder();
const fromHex = (h) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

export const AUTH_CONTEXT = "dsh-relay-host-v1";
/** What this PC tells the relay it can do (`/v1/host/<room>?caps=…`, a comma list). */
/** `push` (T-35): the relay may hand this PC lock-screen answers (`{t:"answer", d}`, a box only the paired phone seals). */
/** `lease` (T-306): phone sessions survive a short drop of this link (relay/hub.js「租约」). */
export const HOST_CAPS = Object.freeze(["signal", "push", "lease", "answer-ack"]);
/** T-419: how many of our other nodes a PC holds at most (the configured ones and those a knock named). */
const MAX_NODES = 3;
/**
 * T-141: how many accepted first handshake messages are remembered (by their ephemeral key). Only a paired device or
 * a valid pairing code adds one, so strangers cannot push old entries out. In memory: a restart forgets them, and a
 * message replayed then is held to the first-frame deadline as before.
 */
export const SEEN_HANDSHAKES = 4096;

/** T-246: the relay server is full (relay/hub.js CLOSE.RELAY_FULL). Not our identity, not the room: use the next relay. */
export const RELAY_FULL = 4434;

/** A lock-screen answer box is at most this many characters: the relay's ANSWER_MAX_CHARS (relay/hub.js, audit F1). */
export const MAX_ANSWER_CHARS = 4800;

/** A timer that outlives a relay socket (a held session's deadlines must survive the link's reconnect, T-306). */
const later = (ms, fn) => {
	const t = setTimeout(fn, ms);
	t.unref?.();
	return t;
};

/** T-306: what this PC sent the relay and has not heard confirmed, and how many frames it got (relay/hub.js Lease). */
class LinkLease {
	constructor(id) {
		this.id = id;
		this.tx = 0;
		this.base = 0;
		this.buf = [];
		this.bytes = 0;
		this.rx = 0;
		this.acked = 0;
		this.unacked = 0;
		this.broken = false;
	}
	record(frame, timing) {
		this.tx++;
		if (this.broken) return;
		this.buf.push(frame);
		this.bytes += frame.length;
		if (this.bytes > timing.leaseBytes || this.buf.length > timing.leaseFrames) {
			this.broken = true;
			this.buf = [];
			this.bytes = 0;
			this.base = this.tx;
		}
	}
	trim(a) {
		if (this.broken || !Number.isSafeInteger(a) || a < this.base || a > this.tx) return false;
		this.bytes -= this.buf.splice(0, a - this.base).reduce((n, f) => n + f.length, 0);
		this.base = a;
		return true;
	}
}

export { directIpKey };

export class RelayConnector {
	/**
	 * @param {{ identity:object, devices:object, urls:string[], serve:(stream:object, device:object)=>unknown,
	 *           serverName?:string, WebSocketImpl?:Function, log?:(m:string)=>void, now?:()=>number,
	 *           timing?:Partial<typeof RelayConnector.TIMING> }} o
	 */
	constructor({ identity, devices, urls, serve, serverName = "dsh-mobile-remote", WebSocketImpl = globalThis.WebSocket, log = () => {}, timing = {}, ownTurn = () => ownTurnIceServers(), nodesOnDemand = false }) {
		/** T-412: the user's own TURN servers for a signal session's handshake answer (never logged). */
		this.ownTurn = ownTurn;
		if (typeof WebSocketImpl !== "function") throw new Error("需要全局 WebSocket（Node ≥ 22），或传入 WebSocketImpl");
		this.identity = identity;
		this.devices = devices;
		this.serve = serve;
		this.serverName = serverName;
		this.WS = WebSocketImpl;
		this.log = log;
		this.timing = { ...RelayConnector.TIMING, ...timing };
		// T-246 (D87): Hong Kong first, Cloudflare as the fallback ([relayDialOrder]). links[0] is the primary.
		this.links = relayDialOrder(urls).map((url) => new RelayLink(this, trimTrailingSlashes(url)));
		/**
		 * T-419: with the main relay (Cloudflare) among the links, our other nodes are dialled only when a phone wants
		 * this PC there (a `knock` from the main relay) and left again after nodeIdleMs without a phone. Off (the
		 * default here; the plugin turns it on from `relay.nodesOnDemand`) or no main relay: every link stays up.
		 */
		this.onDemand = nodesOnDemand === true && this.links.some((l) => l.main);
		/** The nodes named in `urls`: the ones dialled on their own while the main relay is unreachable. */
		this.ownNodes = new Set(this.links.filter((l) => l.node).map((l) => l.url));
		this.mainDown = false;
		this.mainSeenAt = 0;
		this.nodeTimer = null;
		/** The fallback links wait for the primary to settle (ready, refused, closed) or for failoverMs. */
		this.fallbackStarted = false;
		this.fallbackTimer = null;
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
		// T-371: drop notes from the owner's other computers come the same way, sealed to this computer's key.
		if (devices?.intro?.onRelayBox) this.answerHandlers.add((d) => devices.intro.onRelayBox(d, this.identity));
	}
	/** T-35: `handler(box)` for every lock-screen answer the relay hands over. Returns the unsubscribe. */
	onAnswer(handler) {
		this.answerHandlers.add(handler);
		return () => this.answerHandlers.delete(handler);
	}
	static TIMING = Object.freeze({ handshakeMs: 15_000, pingMs: 20_000, pongMs: 10_000, deadMs: 75_000, firstFrameMs: 15_000, backoffMinMs: 1_000, backoffMaxMs: 30_000, stableMs: 30_000, conflictMinMs: 15_000, conflictMaxMs: 300_000, maxSessionsPerLink: 16, kickAckMs: 2_000, maxDirect: 16, maxDirectPerIp: 4, directStaleMs: 150_000, directHelloMs: 3_000, directOpenMs: 5_000, failoverMs: 5_000, fullRetryMs: 60_000,
		// T-306: how long sessions wait for the relay link to come back, the fastest retry meanwhile, when this PC confirms
		// what it got (after ackMs, or sooner past ackFrames / ackBytes), and how much unconfirmed output it keeps.
		// T-419: a node is left after this long without a phone or a knock; the main relay may be gone this long before
		// the nodes of `urls` are dialled without a knock; how often both are looked at.
		nodeIdleMs: 600_000, mainGraceMs: 15_000, nodeSweepMs: 5_000,
		leaseHoldMs: 20_000, leaseRetryMs: 1_000, ackMs: 1_000, ackFrames: 32, ackBytes: 256 * 1024, leaseBytes: 8 * 1024 * 1024, leaseFrames: 16_384 });

	start() {
		if (!this.stopped) return;
		this.stopped = false;
		// stop() 取消了订阅；重新 start() 必须再订阅，否则撤销设备不再踢掉它的在线会话
		this.unsubscribe ??= this.devices.onRevoke((id) => this.dropDevice(id));
		// T-246: the primary (Hong Kong) first. The fallback (Cloudflare) follows once the primary is ready, refused or
		// closed, or after failoverMs, and then stays as an idle link: a phone that finds Hong Kong full or stuck moves
		// there on its own, and must find this PC in the room. (An idle host on the Worker costs nothing: its pings are
		// answered at the edge.)
		if (this.onDemand) {
			// T-419: the main relay and any relay of the user's own at once; our other nodes wait for a knock.
			this.fallbackStarted = true;
			this.mainDown = false;
			this.mainSeenAt = Date.now();
			for (const l of this.links) if (!l.node) l.connect();
			this.nodeTimer = setInterval(() => this.#sweepNodes(), this.timing.nodeSweepMs);
			this.nodeTimer.unref?.();
			return;
		}
		this.fallbackStarted = this.links.length < 2;
		this.links[0]?.connect();
		if (!this.fallbackStarted) {
			this.fallbackTimer = setTimeout(() => this.startFallback("primary not ready in time"), this.timing.failoverMs);
			this.fallbackTimer.unref?.();
		}
	}
	/** T-246: dial the fallback relays (once per start). */
	startFallback(why = "") {
		if (this.fallbackStarted || this.stopped) return;
		this.fallbackStarted = true;
		clearTimeout(this.fallbackTimer);
		this.fallbackTimer = null;
		if (why) this.log(`relay: ${this.links.slice(1).map((l) => l.url).join(", ")} 跟上（${why}）`);
		for (const l of this.links.slice(1)) l.connect();
	}
	/**
	 * T-419: a phone wants this PC on the node `raw` (the main relay's `knock`, or the main relay being unreachable).
	 * Only our own nodes (config.js ourNodeUrl), at most MAX_NODES of them. Returns whether the node is wanted now.
	 */
	wantNode(raw, why = "knock") {
		if (!this.onDemand || this.stopped) return false;
		const url = ourNodeUrl(raw);
		if (!url) return false;
		let link = this.links.find((l) => l.url === url);
		if (!link) {
			if (this.links.filter((l) => l.node).length >= MAX_NODES) return false;
			link = new RelayLink(this, url);
			this.links.push(link);
		}
		if (!link.node) return false;
		link.wantedUntil = Date.now() + this.timing.nodeIdleMs;
		if (link.state === "idle" && link.closing === null) {
			this.log(`relay: ${url} 按需连接（${why}） / dialled on demand`);
			link.connect();
		}
		return true;
	}
	/** T-419: leaves nodes nobody uses, and dials the configured ones on its own while the main relay is unreachable. */
	#sweepNodes() {
		if (this.stopped || !this.onDemand) return;
		const now = Date.now();
		if (this.links.some((l) => l.main && l.state === "online")) this.mainSeenAt = now;
		const down = now - this.mainSeenAt > this.timing.mainGraceMs;
		if (down !== this.mainDown) {
			this.mainDown = down;
			if (down) this.log("relay: 主中继连不上，直接连接其他节点 / main relay unreachable, dialling the nodes directly");
		}
		for (const l of this.links) {
			if (!l.node) continue;
			if (down && this.ownNodes.has(l.url)) this.wantNode(l.url, "main relay unreachable");
			if (l.sessions.size > 0 || l.holding) l.wantedUntil = now + this.timing.nodeIdleMs;
			else if (l.state !== "idle" && l.closing === null && now >= l.wantedUntil) {
				this.log(`relay: ${l.url} 没有手机在用，断开等待下次需要 / no phone, left until wanted`);
				l.shutdown();
			}
		}
	}
	/** T-246: the relay that serves now: the first link (in dial order) that is online, else null. */
	get activeRelay() {
		return this.links.find((l) => l.state === "online")?.url ?? null;
	}
	/**
	 * True once some link is online; false when `timeoutMs` passes or the connector stops first. A revoke waits
	 * on the old room's connector (T-62), so a phone that dials right after it hears 4401 "pair again", not 4432 /
	 * 4503 from a room whose host is not there yet (found 2026-12-13 by test/relay_p2p_test.dart).
	 */
	async online(timeoutMs = 3000, stepMs = 25) {
		const end = Date.now() + timeoutMs;
		while (!this.stopped && this.activeRelay === null && Date.now() < end) await new Promise((r) => setTimeout(r, stepMs));
		return !this.stopped && this.activeRelay !== null;
	}
	stop() {
		this.stopped = true;
		clearInterval(this.nodeTimer);
		this.nodeTimer = null;
		clearTimeout(this.fallbackTimer);
		this.fallbackTimer = null;
		this.fallbackStarted = false;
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
	acceptDirect(ws, { ip = "", route = "direct" } = {}) {
		const key = directIpKey(ip); // T-380: an IPv6 /64 is one address
		const sameIp = () => [...this.direct].filter((l) => directIpKey(l.ip) === key);
		const full = () => this.direct.size >= this.timing.maxDirect || sameIp().length >= this.timing.maxDirectPerIp;
		if (full()) {
			// User report 2026-12-29: links of a phone that moved off the network stay until TCP notices, and they kept
			// its new link out ("host busy") for many minutes. A full slot goes to the newcomer when the link holding it
			// has been silent longer than a phone ever is (20 s pings, 45-60 s in its quiet mode): the most silent, this address first.
			const now = Date.now();
			const stale = (list) => list.filter((l) => now - l.heardAt >= this.timing.directStaleMs).sort((a, b) => a.heardAt - b.heardAt)[0];
			const victim = (sameIp().length >= this.timing.maxDirectPerIp ? stale(sameIp()) : null) ?? (this.direct.size >= this.timing.maxDirect ? stale([...this.direct]) : null);
			if (victim) {
				victim.ws.close(4409, "replaced");
				victim.dispose();
			}
			if (full()) {
				ws.close(4430, "host busy");
				return null;
			}
		}
		// 撤销设备要能踢掉直连会话：中继停着（stop 取消了订阅）时也一样
		this.unsubscribe ??= this.devices.onRevoke((id) => this.dropDevice(id));
		const link = new DirectLink(this, ws, ip, route);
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
		return this.links.map((l, i) => {
			const all = [...l.sessions.values()];
			// T-246: primary = the relay dialled first (Hong Kong); rttMs = the last heartbeat round trip, a health sign only
			return { url: l.url, primary: i === 0, rttMs: l.rttMs, state: l.state, since: l.since, lastError: l.lastError, phones: all.filter((s) => !s.bulk && (!s.candidate || s.carrierFor?.current === s)).length, bulk: all.filter((s) => s.bulk).length };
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
		/** T-419: the main relay (Cloudflare), or one of our other nodes (dialled on demand when the owner says so). */
		this.main = isMainRelay(url);
		this.node = ourNodeUrl(url) !== null;
		/** T-419: until when a node is kept without a phone on it (a knock or a phone's session moves it on). */
		this.wantedUntil = 0;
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
		/** T-246: the last heartbeat round trip in ms (null until one came back). A health sign, never a ranking. */
		this.rttMs = null;
		this.pingSentAt = 0;
		/** T-306: the relay's lease (null: none granted, e.g. an older relay), the timer that ends holding sessions while
		 * the link is down, and kicks the relay has not confirmed (connId → why), sent again when the lease resumes. */
		this.lease = null;
		this.holdTimer = null;
		this.ackTimer = null;
		this.kicks = new Map();
	}
	/** T-306: sessions are held, waiting for this link to come back. */
	get holding() {
		return this.holdTimer !== null;
	}
	/** T-306: a kick sent (or meant to be sent) to the relay; repeated in the resume until the relay confirms it. */
	noteKick(connId, why) {
		if (!this.lease) return;
		this.kicks.delete(connId);
		this.kicks.set(connId, why);
		if (this.kicks.size > 32) this.kicks.delete(this.kicks.keys().next().value);
	}
	/** T-306: the relay link is down: keep the phones' sessions for leaseHoldMs. */
	#hold() {
		if (this.holdTimer !== null) return;
		this.o.log(`relay: ${this.url} 断开，${this.sessions.size} 个手机会话保留 ${Math.round(this.o.timing.leaseHoldMs / 1000)} 秒等重连 / link lost, holding phone sessions`);
		this.holdTimer = later(this.o.timing.leaseHoldMs, () => this.#dropHold("relay link lost"));
	}
	/** T-306: no resume after all: the held sessions end the way every session ended before. */
	#dropHold(reason) {
		clearTimeout(this.holdTimer);
		this.holdTimer = null;
		this.lease = null;
		this.kicks.clear();
		for (const s of [...this.sessions.values()]) s.transportClosed(reason);
	}
	/** T-306: what this PC asks to resume (in its auth message). Its rx doubles as the acknowledgement. */
	#resumeAsk() {
		const l = this.lease;
		l.acked = l.rx;
		l.unacked = 0;
		const sessions = [...this.sessions.values()];
		return { l: l.id, a: l.rx, g: sessions.map((s) => s.connId), v: sessions.filter((s) => s.state !== "handshake").map((s) => s.connId), k: [...this.kicks].map(([c, why]) => [c, why ?? ""]) };
	}
	/**
	 * T-306: after `ready`: resume the held sessions, or start over. Returns the frames to send again and the sessions
	 * to kick once online (nothing may be sent before then).
	 */
	#takeLease(msg) {
		const held = this.holding;
		clearTimeout(this.holdTimer);
		this.holdTimer = null;
		const lease = this.lease;
		const r = msg.r;
		if (held && lease && r && msg.l === lease.id) {
			const keep = new Set(Array.isArray(r.g) ? r.g : []);
			for (const s of [...this.sessions.values()]) if (!keep.has(s.connId)) s.transportClosed("phone left while the relay link was down");
			this.kicks.clear();
			if (lease.trim(r.a)) {
				this.o.log(`relay: ${this.url} 已续上，${this.sessions.size} 个手机会话继续 / resumed`);
				return { again: lease.buf.slice(), stale: [] };
			}
			// The relay resumed sessions whose frames this PC no longer has: they cannot go on. The phones reconnect.
			this.lease = null;
			return { again: [], stale: [...this.sessions.values()] };
		}
		if (held) for (const s of [...this.sessions.values()]) s.transportClosed("relay link lost");
		this.kicks.clear();
		this.lease = typeof msg.l === "string" && msg.l ? new LinkLease(msg.l) : null;
		return { again: [], stale: [] };
	}
	#ackNow() {
		const l = this.lease;
		if (this.ackTimer) clearTimeout(this.ackTimer);
		this.ackTimer = null;
		if (!l || l.rx === l.acked || this.state !== "online") return;
		l.acked = l.rx;
		l.unacked = 0;
		this.control({ t: "ack", a: l.rx });
	}
	#received(length) {
		const l = this.lease;
		if (!l) return;
		l.rx++;
		l.unacked += length;
		const { ackFrames, ackBytes, ackMs } = this.o.timing;
		if (l.rx - l.acked >= ackFrames || l.unacked >= ackBytes) return this.#ackNow();
		this.ackTimer ??= later(ackMs, () => {
			this.ackTimer = null;
			this.#ackNow();
		});
	}
	/** T-246: the primary link settled one way or another: the fallback may start. */
	#settled(why) {
		if (this.o.links[0] === this) this.o.startFallback(why);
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
			// T-419: `knock` only to the main relay, and only when this PC leaves the other nodes between phones
			const caps = this.o.onDemand && this.main ? [...HOST_CAPS, "knock"] : HOST_CAPS;
			ws = new this.o.WS(`${this.url}/v1/host/${this.o.identity.roomId}?caps=${caps.join(",")}`);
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
			this.#received(bytes.length);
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
				const auth = { t: "auth", pub: b64u.enc(identity.ed.pub), sig: b64u.enc(sig), ...(this.holding && this.lease ? this.#resumeAsk() : {}) };
				return this.#raw(JSON.stringify(auth));
			}
			case "ready": {
				if (this.state !== "connecting") return;
				clearTimeout(this.handshakeTimer);
				this.timers.delete(this.handshakeTimer);
				const { again, stale } = this.#takeLease(msg);
				this.#set("online");
				for (const frame of again) this.#raw(frame);
				for (const s of stale) s.kick("relay resume out of step", "busy");
				// The backoff restarts only after a stable stretch (see #onClose): resetting it here made two hosts that
				// share one identity replace each other every ~2 s for three days (2026-11-27, 147k connects).
				this.readyAt = Date.now();
				this.lastError = "";
				this.#startPing();
				this.o.log(`relay: 已连上 ${this.url}`);
				return this.#settled("primary ready");
			}
			case "ack":
				this.lease?.trim(Number(msg.a));
				return;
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
				this.kicks.delete(msg.c);
				if (this.closing !== null && this.pendingKicks.size === 0) this.#finishShutdown();
				return;
			case "answer": {
				// T-35: opaque to the relay and to this class; lib/phone-push.js opens it (or drops it). Audit #19: a
				// relay that numbers answers (`n`, caps=answer-ack) is told whether a listener opened it (returned true),
				// so only real answers count against the room's budget there.
				let ok = false;
				if (typeof msg.d === "string" && msg.d.length <= MAX_ANSWER_CHARS) for (const h of this.o.answerHandlers) try { if (h(msg.d) === true) ok = true; } catch { /* a listener's error stays there */ }
				if (Number.isInteger(msg.n) && msg.n >= 0) this.control({ t: "answer-ack", n: msg.n, ok });
				return;
			}
			case "knock":
				// T-419: a phone wants this PC on one of our other nodes. Only the main relay is believed.
				if (this.main) this.o.wantNode(msg.u);
				return;
			case "pong":
				if (this.pingSentAt) this.rttMs = Date.now() - this.pingSentAt;
				this.pingSentAt = 0;
				return;
			case "error":
				return;
			default:
		}
	}
	#startPing() {
		const { pingMs, pongMs, deadMs } = this.o.timing;
		const tick = () => {
			const ws = this.ws;
			if (this.o.stopped || this.state !== "online" || !ws) return;
			this.heardSincePing = false;
			this.pingSentAt = Date.now();
			this.send(JSON.stringify({ t: "ping" }));
			// 中继对心跳必有回应（pong）。一次心跳晚回不算死：丢包的线路上 pong 可能晚十几秒。
			// 只有连续 deadMs 什么都没收到（半开的 TCP、电脑刚从长时间睡眠醒来……），而且这次心跳 pongMs 内
			// 也没回应，才断开重连。醒来后第一次心跳仍给 pongMs 的机会，不凭睡眠时长直接判死。
			this.after(Math.min(pongMs, pingMs), () => {
				if (ws !== this.ws || this.state !== "online" || this.heardSincePing) return;
				if (Date.now() - this.lastHeard < deadMs) return;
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
		clearTimeout(this.ackTimer);
		this.ackTimer = null;
		const code = event?.code ?? 0;
		// T-306: a link that dropped on its own keeps its phones' sessions for a while: the relay holds them too. Not when
		// the room went to another DSH (4409), the relay is full (4434) or refused our identity (4401).
		const keep = this.lease && !this.lease.broken && !this.o.stopped && code !== 4409 && code !== RELAY_FULL && code !== 4401 && (this.holding || this.sessions.size > 0);
		if (keep) this.#hold();
		else this.#dropHold("transport closed");
		this.rttMs = null;
		this.pingSentAt = 0;
		this.#settled(code === RELAY_FULL ? "primary full" : "primary closed");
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
		if (code === RELAY_FULL) {
			// T-246: the relay server is full. Phones are sent to the next relay by the same code; this PC is there too
			// (the fallback started above). Try this one again after fullRetryMs, not on the fast backoff.
			this.lastError = "relay full (4434)";
			// T-419: an on-demand node that is full is left alone until the next knock (the phone uses the main relay).
			if (this.#unwanted(true)) return this.#set("idle");
			this.#set("offline");
			const wait = this.o.timing.fullRetryMs;
			this.o.log(`relay: ${this.url} 已满（4434），${Math.round(wait / 1000)} 秒后再试 / relay full, retrying in ${Math.round(wait / 1000)} s`);
			if (!this.o.stopped) this.after(wait / 2 + Math.random() * (wait / 2), () => this.connect());
			return;
		}
		if (code === 4401) this.lastError = "relay rejected our identity (4401)";
		else if (code && code !== 1000 && code !== 1005 && !this.lastError) this.lastError = `closed (${code})`;
		if (this.#unwanted(false)) return this.#set("idle");
		this.#set("offline");
		this.#scheduleReconnect();
	}
	/** T-419: an on-demand node with no phone and no recent knock is not dialled again by itself (`full`: not even then). */
	#unwanted(full) {
		if (!this.o.onDemand || !this.node || (this.o.mainDown && this.o.ownNodes.has(this.url))) return false;
		return full || (!this.holding && this.sessions.size === 0 && Date.now() >= this.wantedUntil);
	}
	#scheduleReconnect() {
		if (this.o.stopped) return;
		const { backoffMinMs, backoffMaxMs } = this.o.timing;
		let base = Math.min(backoffMaxMs, backoffMinMs * 2 ** Math.min(this.attempt, 10));
		if (this.holding) base = Math.min(base, this.o.timing.leaseRetryMs); // T-306: the relay holds the phones for 10 s
		this.attempt++;
		this.after(base / 2 + Math.random() * (base / 2), () => this.connect()); // 抖动：避免大家同时重连
	}
	shutdown() {
		for (const t of this.timers) clearTimeout(t);
		this.timers.clear();
		clearTimeout(this.ackTimer);
		this.ackTimer = null;
		this.#dropHold("transport closed");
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

	/**
	 * Binary frames are kept until the relay confirms them (T-306). Nothing goes out before the room accepted us
	 * (`ready`): the relay closes a host that sends before authenticating. A held frame goes out on the resume.
	 */
	send(data) {
		if (typeof data !== "string" && this.lease) {
			this.lease.record(data, this.o.timing);
			if (this.lease.broken && this.holding) queueMicrotask(() => this.holding && this.#dropHold("too much output while the relay link was down"));
		}
		if (this.state === "connecting") return false;
		return this.#raw(data);
	}
	#raw(data) {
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
		this.timer = later(link.o.timing.firstFrameMs, () => {
			if (this.state !== "open") this.kick("handshake timeout", "busy");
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
			if (this.candidate) this.timer = later(this.link.o.timing.firstFrameMs, () => {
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
		// T-371: `self` is this computer's identity (the connector's, never the phone's word), for an introduced phone
		const result = devices.authorize(rs, { ...(this.signal || this.bulk || this.candidate ? { ...info, otp: undefined, intro: undefined } : info), viaRelay: this.link.url !== "lan" }, { self: this.link.o.identity });
		if (!result) return this.kick("unauthorized device"); // 不回应：别给陌生人任何东西
		this.link.o.rememberHandshake(ephemeral); // refusals below too: a valid code replayed later must not pair
		// 配对码有效、名单满了：码没作废。告诉手机原因（4433），电脑端日志里也写清楚。
		// T-371: introduced by a paired computer, waiting for the owner on this screen: "busy", the phone tries again.
		if (result.refused === "pending") return this.kick("introduced phone waiting for this computer's confirmation", "busy");
		if (result.refused === "full") return this.kick("设备已满：已配对的手机到了上限，配对码未作废", "full");
		// The disk could not record the pairing (audit 2026-12-02): refuse like an unknown device, the code stays valid.
		if (result.refused === "storage") return this.kick("storage-failed: 配对未保存，电脑磁盘写入失败（空间不足或无权限），配对码未作废"); // T-201: the phone reads the leading tag (relay_client.dart _fromClose) so it does not say "code expired"
		this.device = result.device;
		const liveId = info.liveUpgrade === 1 && !this.signal && !this.bulk;
		const ice = this.signal ? this.#ownIce() : [];
		const reply = this.noise.writeMessage2(enc.encode(JSON.stringify({ v: 1, ok: true, server: serverName, device: { id: result.device.id, name: result.device.name }, newlyPaired: result.newlyPaired,
			...(liveId ? { liveUpgrade: { v: 1, candidate: this.candidate } } : {}), ...(ice.length > 0 ? { ice } : {}) })));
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
						// T-242: the link the request travels on now (an upgraded carrier, else this one); direct = encrypted LAN, or
						// P2P not over TURN (T-204 O1).
						return this.link.o.serve(stream, this.device, { direct: onDirectPath((this.live?.current ?? this).link) });
					},
				});
		this.link.send(concat(this.idBytes, reply.msg));
		this.framesOut++;
		this.link.control({ t: "verified", c: this.connId });
		this.state = "await-first";
		this.link.o.log(`relay: 设备「${this.device.name}」${this.signal ? "打开信令连接" : this.bulk ? "打开大文件连接" : result.newlyPaired ? "完成配对" : "已连接"}`);
	}
	/** T-412: at most 2 of the user's TURN servers; a broken state file means none (the attempt goes on without). */
	#ownIce() {
		try {
			const list = this.link.o.ownTurn?.() ?? [];
			return Array.isArray(list) ? list.slice(0, 2) : [];
		} catch {
			return [];
		}
	}
	#sendPlain(frame) {
		if (this.state === "closed") return;
		this.framesOut++;
		if (this.live) this.live.wire.sendPlain(frame);
		else this.sendCiphertext(this.cipherOut.encrypt(frame));
	}
	sendCiphertext(bytes) { this.link.send(concat(this.idBytes, bytes)); }
	beforeCarrierSwitch(old, next) {
		if (onDirectPath(old.link) === onDirectPath(next.link)) return;
		this.cancelPathBound();
	}
	/** A live response or upload (or a file chunk, T-204 O1) must end on the path that authorized it. Other streams still migrate. */
	cancelPathBound() {
		for (const stream of this.mux?.streams.values() ?? []) {
			if (PATH_BOUND.test(stream.requestPath?.split("?", 1)[0])) stream.reset(RST.CANCEL);
		}
	}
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
		if (!this.retained) {
			this.link.noteKick?.(this.connId, why); // T-306: repeated in a resume until the relay confirms it
			if (this.link.control(why ? { t: "kick", c: this.connId, why, ...detail } : { t: "kick", c: this.connId, ...detail })) this.link.pendingKicks?.add(this.connId); // a DirectLink has none: nothing to acknowledge
		}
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
	constructor(owner, ws, ip = "", route = "direct") {
		this.o = owner;
		this.ws = ws;
		this.ip = ip;
		this.url = "lan";
		/** T-204 O1: "direct" (LAN, or P2P on a pair without TURN), "turn" or "unknown" (P2P, see ./p2p.js). */
		this.route = DirectLink.routeOf(route);
		this.sessions = new Map();
		this.timers = new Set();
		this.closed = false;
		const connId = hex(randomBytes(8));
		this.session = new GuestSession(this, connId);
		this.sessions.set(connId, this.session);
		this.heardAt = Date.now();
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
	static routeOf(route) {
		return route === "direct" || route === "turn" ? route : "unknown";
	}
	/** T-204 O1: the P2P route changed. Leaving or reaching the direct path cancels the path-bound streams on it. */
	setRoute(route) {
		const was = onDirectPath(this);
		this.route = DirectLink.routeOf(route);
		if (this.closed || was === onDirectPath(this)) return;
		for (const link of this.o.allLinks()) for (const root of link.sessions.values()) {
			if ((root.live?.current ?? root).link === this) root.cancelPathBound();
		}
	}
	#onMessage(data) {
		if (this.closed) return;
		this.heardAt = Date.now();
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
