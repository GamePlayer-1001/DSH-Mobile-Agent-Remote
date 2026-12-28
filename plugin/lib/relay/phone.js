/**
 * 手机端协议的参考实现（Node）。
 *
 * 用途：①测试里扮演手机，端到端验证中继 / 连接器 / 插件；②给 Flutter 端当「可执行的规格」——
 * Dart 实现必须与它逐字节互通（见 test/vectors/ 里的确定性转录）。
 *
 * 流程：连中继（访客身份）→ 等房主在线 → Noise 发起方握手（消息 1 里带上设备名与一次性配对码）→
 * 读消息 2 → 之后所有流量都是 Noise 传输消息，里面跑多路复用的 HTTP。
 *
 * 电脑闪断后在原连接上续用（`resume: true`，访客协议 v2，见 relay/hub.js「访客协议版本」）
 *   连接地址带 `?v=2`，告诉中继「我认得 host-down，也会在原连接上重新握手」。之后：
 *     host-down → 这条 Noise 会话作废：在途请求立刻失败，停止发送，等中继的下一句话；
 *     host-up   → 用同一把设备密钥在**同一条连接**上重新握手（不带配对码——它已经用掉了），
 *                 握手完成后换上新的密钥与新的多路复用会话，`phone.resumes` 加一；
 *     4503      → 电脑没在宽限期内回来，连接关闭，和以前一样重新连接。
 *   不带 `resume`（缺省）就是所有已发布旧版 App 的行为：收到 host-up 只把会话作废，由上层另开连接。
 */
import { MuxSession } from "./mux.js";
import { decodeSignal, encodeSignal } from "./signal.js";
import { NoiseInitiator } from "./noise.js";
import { trimTrailingSlashes } from "../trim-slashes.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

export class PhoneSession {
	constructor() {
		this.info = null;
		this.closeCode = null;
		this.closeReason = "";
		this.closed = new Promise((resolve) => (this._resolveClosed = resolve));
		/** open = 会话可用；down = 电脑闪断、等它回来；handshake = 正在（重新）握手。 */
		this.state = "handshake";
		/** 在原连接上重新握手成功的次数。 */
		this.resumes = 0;
		this._waiters = [];
		/** 信令连接（`signal: true`，T-26）收到的消息，按到达顺序。 */
		this.signals = [];
		this.onSignal = null;
		this._signalId = 0;
	}
	/** 信令连接：发一条消息（`{k, sdp?, cand?}`；`t` 与 `id` 自动补上）。发 bye 之后以 1000 关闭。 */
	signal(msg) {
		if (!this.mux) throw new Error("not open");
		this.mux.sendSignal(encodeSignal({ ...msg, t: "sig", id: msg.id ?? this._signalId++ }));
		if (msg.k === "bye") this.close(1000, "signal done");
	}
	_onSignal(bytes) {
		const msg = decodeSignal(bytes);
		this.signals.push(msg);
		this.onSignal?.(msg);
		if (msg.k === "bye") this.close(1000, "signal done");
	}
	request(req) {
		if (!this.mux) return Promise.reject(new Error(this.state === "open" ? "session closed" : "computer is reconnecting"));
		return this.mux.request(req);
	}
	/** 等会话（重新）可用。连接已关闭、或 `timeoutMs` 内没等到，则拒绝。 */
	whenOpen(timeoutMs = 10_000) {
		if (this.closeCode !== null) return Promise.reject(new Error(`closed (${this.closeCode})`));
		if (this.state === "open") return Promise.resolve(this);
		return new Promise((resolve, reject) => {
			const waiter = { resolve, reject, timer: setTimeout(() => {
				this._waiters = this._waiters.filter((w) => w !== waiter);
				reject(new Error("timed out waiting for the computer"));
			}, timeoutMs) };
			this._waiters.push(waiter);
		});
	}
	_setState(state) {
		this.state = state;
		if (state !== "open") return;
		for (const w of this._waiters.splice(0)) {
			clearTimeout(w.timer);
			w.resolve(this);
		}
	}
	close(code = 1000, reason = "bye") {
		this._shutdown(code, reason);
		try {
			this.ws.close(code, reason);
		} catch {
			/* 已断开 */
		}
	}
	_shutdown(code, reason) {
		if (this.closeCode !== null) return;
		this.closeCode = code;
		this.closeReason = reason;
		clearInterval(this.pinger);
		clearTimeout(this._rehandshakeTimer);
		this.mux?.close(`closed ${code}`);
		for (const w of this._waiters.splice(0)) {
			clearTimeout(w.timer);
			w.reject(new Error(`closed (${code})`));
		}
		this._resolveClosed({ code, reason });
	}
}

/**
 * @param {{ relayUrl:string, room:string, pcPub:Uint8Array, device:{priv:Uint8Array,pub:Uint8Array},
 *           name?:string, otp?:string, WebSocketImpl?:Function, timeoutMs?:number, resume?:boolean, lan?:boolean,
 *           signal?:boolean, mode?:"bulk" }} o
 *   mode:"bulk"：大文件会话（T-48，握手负载 mode:"bulk"，见 connector.js）。
 *   signal：开一条 P2P 信令连接（T-26）：地址带 `?mode=signal`，握手负载带 `mode:"signal"`，之后只收发
 *   SIGNAL 帧（phone.signal() / phone.signals / phone.onSignal）。
 *   ticket：付费中继票据（T-271：电脑连另一台电脑的房间用，由付费手机申请后交给这台电脑，只在内存里）。
 *   kind:"computer"：一台电脑以电脑身份连另一台（T-94，lib/peer/）；对方只会把它升为电脑，不会降为手机。
 *   intro：另一台电脑签发的介绍票据（T-371，lib/peer/introduce.js），代替配对码；对方电脑上确认之前一律 4430。
 */
export function connectPhone({ relayUrl, room, pcPub, device, name = "Phone", otp, WebSocketImpl = globalThis.WebSocket, timeoutMs = 10_000, resume = false, lan = false, signal = false, mode: mode0, kind, ticket, intro, transfer }) {
	// transfer (T-390 H3): a computer-to-computer bundle connection on our relay, `?mode=transfer` with the account's lease
	// (lib/acp/collab/remote/relay-lease.js); on the other computer it is a bulk session.
	const mode = transfer ? "bulk" : mode0;
	return new Promise((resolve, reject) => {
		const phone = new PhoneSession();
		// lan：电脑 LAN 桥上的局域网加密通道（T-25），路径不带房间号（房间号只在 Noise 的序言里）
		const base = trimTrailingSlashes(relayUrl);
		const query = [resume || signal || mode === "bulk" ? "v=2" : "", signal ? "mode=signal" : transfer && !lan ? "mode=transfer" : ""].filter(Boolean).join("&");
		// ticket (T-271): a paid relay ticket for this room, in the header the relay reads (never in the URL, which ends in access logs)
		const ws = new WebSocketImpl(lan ? `${base}/v1/lan` : `${base}/v1/guest/${room}${query ? `?${query}` : ""}`, ...(ticket && !lan ? [{ headers: { "x-dsh-relay-ticket": ticket, ...(transfer?.lease ? { "x-dsh-relay-lease": transfer.lease } : {}) } }] : []));
		ws.binaryType = "arraybuffer";
		phone.ws = ws;
		let noise = null;
		let stage = "relay"; // relay → handshake → open（resume 时还有：→ down → handshake → open …）
		let opened = false; // 第一次握手完成过了吗（connectPhone 的 Promise 只在那时兑现）
		let cipherOut = null;
		let cipherIn = null;
		const fail = (err) => {
			clearTimeout(timer);
			phone._shutdown(phone.closeCode ?? 4000, String(err?.message ?? err));
			try {
				ws.close();
			} catch {
				/* 已断开 */
			}
			reject(err instanceof Error ? err : new Error(String(err)));
		};
		const timer = setTimeout(() => fail(new Error(`connect timeout in stage ${stage}`)), timeoutMs);

		/** 握手总是全新的一次：新的临时密钥、新的握手哈希。重握时不带配对码（它是一次性的，已经用掉）。 */
		const startHandshake = () => {
			noise = new NoiseInitiator({ s: device, rs: pcPub, prologue: enc.encode(`DSH-RELAY/1|${room}`) });
			stage = "handshake";
			phone._setState("handshake");
			ws.send(noise.writeMessage1(enc.encode(JSON.stringify({ v: 1, name, ...(kind ? { kind } : {}), ...(signal ? { mode: "signal" } : mode === "bulk" ? { mode } : {}), ...(otp && !opened && !signal && !mode ? { otp } : {}), ...(intro && !opened && !signal && !mode ? { intro } : {}) }))));
			if (opened) {
				clearTimeout(phone._rehandshakeTimer);
				phone._rehandshakeTimer = setTimeout(() => phone.close(4408, "re-handshake timeout"), timeoutMs);
				phone._rehandshakeTimer.unref?.();
			}
		};
		/** 这条 Noise 会话作废：在途请求立刻失败，之后不再往这条会话里发任何东西。 */
		const suspend = () => {
			stage = "down";
			cipherOut = null;
			cipherIn = null;
			const mux = phone.mux;
			phone.mux = null;
			mux?.close("computer is reconnecting");
			phone._setState("down");
		};
		ws.addEventListener("message", (e) => {
			try {
				if (typeof e.data === "string") {
					const msg = JSON.parse(e.data);
					if (stage === "relay" && msg.t === "hello" && msg.host === true) return startHandshake();
					if (msg.t === "host-down") {
						if (resume && stage !== "relay") suspend();
						return;
					}
					if (msg.t === "host-up") {
						if (stage === "relay") return startHandshake();
						// 电脑重新上线（重启 / 换连接）：我们的 Noise 会话已经无处可去
						if (!resume) return phone._shutdown(4503, "host restarted"); // 旧版：上层重新连接
						suspend();
						return startHandshake();
					}
					return;
				}
				const bytes = new Uint8Array(e.data);
				if (stage === "handshake") {
					const done = noise.readMessage2(bytes);
					cipherOut = done.send;
					cipherIn = done.recv;
					phone.info = JSON.parse(dec.decode(done.payload));
					const out = cipherOut;
					phone.mux = new MuxSession({ role: "client", send: (frame) => ws.send(out.encrypt(frame)), ...(signal ? { onSignal: (b) => phone._onSignal(b) } : {}) });
					stage = "open";
					if (opened) {
						clearTimeout(phone._rehandshakeTimer);
						phone.resumes++;
						// 电脑要求握手后限时内收到一条能解密的数据（防重放）；不能指望上层恰好马上发请求
						phone.mux.ping().catch(() => {});
						return phone._setState("open");
					}
					opened = true;
					phone.pinger = setInterval(() => { try { ws.send(JSON.stringify({ t: "ping" })); } catch { /* 连接正在断开 */ } }, 20_000);
					phone.pinger.unref?.();
					clearTimeout(timer);
					// The computer closes a session that sends nothing it can decrypt soon after the handshake (replay guard), and
					// the caller may not ask for anything yet: say something now, as the app does (relay_client.dart). A signal
					// session sends its offer at once and has a frame budget: nothing extra there.
					if (!signal) phone.mux.ping().catch(() => {});
					phone._setState("open");
					return resolve(phone);
				}
				if (stage === "open") phone.mux.receive(cipherIn.decrypt(bytes));
				// stage === "down"：作废会话的迟到帧，丢弃
			} catch (err) {
				if (!opened) return fail(err);
				phone.close(4000, "protocol error");
			}
		});
		ws.addEventListener("close", (e) => {
			phone._shutdown(e.code ?? 1006, e.reason ?? "");
			if (!opened) {
				clearTimeout(timer);
				reject(Object.assign(new Error(`relay closed during ${stage} (${e.code})`), { code: e.code, reason: e.reason }));
			}
		});
		ws.addEventListener("error", () => {});
	});
}
