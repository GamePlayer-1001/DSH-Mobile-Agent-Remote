/**
 * 一条加密通道里的多路复用：把很多条 HTTP 请求 / SSE 长连接装进同一个字节管道。
 *
 * 通道本身（Noise 之上的 WebSocket）由调用方提供：`send(bytes)` 发出一帧**明文**（外层负责加密），
 * `receive(bytes)` 收进一帧**明文**。所以这个模块两端通用，也不依赖任何网络库，能用内存管道做确定性测试。
 *
 * 帧：`[type:u8][streamId:u32 BE][payload]`（一帧装进一条 Noise 传输消息，≤ 64 KiB）
 *   OPEN   (客户端→服务端) JSON {m:方法, p:路径, h:头}
 *   RESP   (服务端→客户端) JSON {s:状态码, h:头}
 *   DATA   两个方向的正文分片（≤ 16 KiB）
 *   END    该方向正文结束
 *   RST    中止这条流，payload = u16 BE 错误码
 *   WINDOW 流控：payload = u32 BE，授权对端再发这么多字节的 DATA
 *   PING / PONG  （streamId = 0）存活探测
 *   SIGNAL （streamId = 0，两个方向）P2P 信令（T-26）：payload = 一条 JSON
 *          `{"t":"sig","k":"offer"|"answer"|"ice"|"bye","sdp"?,"cand"?,"id"}`。只在信令连接上用
 *          （握手负载里 `mode:"signal"`）；收发两端都不处理的会话收到它按协议错误处理。
 *   CARRIER（streamId = 0）：可协商的 live-upgrade-v1 通道，payload = 序号 + 原会话密文。
 *          仅在已经绑定的候选连接上收发；控制消息使用原会话加密的 SIGNAL。
 *
 * 流控按流、按方向：初始窗口 256 KiB，接收方在**应用真正读走**之后才归还额度，所以慢速读者会
 * 反压发送方，一个 20 MB 的图片上传不会把心跳与 SSE 帧挤死，也不会无界占内存。
 */

export const T = Object.freeze({ OPEN: 1, DATA: 2, END: 3, RST: 4, RESP: 5, WINDOW: 6, PING: 7, PONG: 8, SIGNAL: 9, CARRIER: 10 });
export const MAX_FRAME_PAYLOAD = 16 * 1024;
export const INITIAL_WINDOW = 256 * 1024;
export const MAX_HEAD_BYTES = 16 * 1024;
export const RST = Object.freeze({ CANCEL: 1, PROTOCOL: 2, TOO_MANY: 3, REFUSED: 4, INTERNAL: 5, FLOW: 6, TIMEOUT: 7 });

const enc = new TextEncoder();
const dec = new TextDecoder();

export class MuxError extends Error {
	constructor(message, code = RST.PROTOCOL) {
		super(message);
		this.name = "MuxError";
		this.code = code;
	}
}

export function encodeFrame(type, streamId, payload = new Uint8Array(0)) {
	const out = new Uint8Array(5 + payload.length);
	const view = new DataView(out.buffer);
	view.setUint8(0, type);
	view.setUint32(1, streamId, false);
	out.set(payload, 5);
	return out;
}
export function decodeFrame(bytes) {
	if (!(bytes instanceof Uint8Array) || bytes.length < 5) throw new MuxError("short frame");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return { type: view.getUint8(0), streamId: view.getUint32(1, false), payload: bytes.subarray(5) };
}
const u32 = (n) => {
	const b = new Uint8Array(4);
	new DataView(b.buffer).setUint32(0, n, false);
	return b;
};
const u16 = (n) => {
	const b = new Uint8Array(2);
	new DataView(b.buffer).setUint16(0, n, false);
	return b;
};
const readU32 = (p) => (p.length === 4 ? new DataView(p.buffer, p.byteOffset, 4).getUint32(0, false) : null);
const toBytes = (chunk) => (typeof chunk === "string" ? enc.encode(chunk) : chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
const parseHead = (payload) => {
	if (payload.length > MAX_HEAD_BYTES) throw new MuxError("head too large");
	try {
		const v = JSON.parse(dec.decode(payload));
		if (v === null || typeof v !== "object") throw new Error("not an object");
		return v;
	} catch {
		throw new MuxError("bad head");
	}
};
const cleanHeaders = (h) => {
	const out = {};
	if (h && typeof h === "object") {
		for (const [k, v] of Object.entries(h)) {
			if (typeof v === "string") out[String(k).toLowerCase()] = v;
			else if (Array.isArray(v)) out[String(k).toLowerCase()] = v.join(", ");
		}
	}
	return out;
};

/** 接收缓冲：把收到的分片变成一个带反压的 ReadableStream；读走一片才归还一片的额度。 */
class Inbound {
	constructor(onConsumed, onCancel) {
		this.queue = [];
		this.ended = false;
		this.error = null;
		this.wake = null;
		this.stream = new ReadableStream(
			{
				pull: async (controller) => {
					for (;;) {
						if (this.error) return controller.error(this.error);
						if (this.queue.length > 0) {
							const chunk = this.queue.shift();
							controller.enqueue(chunk);
							onConsumed(chunk.length);
							return;
						}
						if (this.ended) return controller.close();
						await new Promise((resolve) => (this.wake = resolve));
					}
				},
				cancel: () => {
					this.queue = [];
					this.ended = true;
					onCancel?.(); // 读者放弃（例如 SSE 连接被关闭）→ 通知对端停止，别继续发
				},
			},
			{ highWaterMark: 0 },
		);
	}
	push(chunk) {
		this.queue.push(chunk);
		this.#poke();
	}
	end() {
		this.ended = true;
		this.#poke();
	}
	fail(err) {
		this.error = err;
		this.#poke();
	}
	#poke() {
		const w = this.wake;
		this.wake = null;
		w?.();
	}
}

class StreamState {
	constructor(id, session) {
		this.id = id;
		this.session = session;
		this.sendWindow = session.window;
		this.credits = []; // 等额度的发送方
		this.recvOutstanding = 0; // 已收到、应用还没读走的字节
		this.inbound = new Inbound(
			(n) => {
				this.recvOutstanding -= n;
				if (!this.closed && n > 0) session._sendFrame(T.WINDOW, id, u32(n));
			},
			() => this.reset(RST.CANCEL),
		);
		this.localEnded = false; // 我方向已发 END
		this.remoteEnded = false;
		this.closed = false;
		this.abort = new AbortController();
	}
	/** 发送 DATA：切片、等额度。 */
	async write(chunk) {
		const bytes = toBytes(chunk);
		for (let off = 0; off < bytes.length; ) {
			if (this.closed) throw new MuxError("stream closed", RST.CANCEL);
			const room = Math.min(this.sendWindow, MAX_FRAME_PAYLOAD, bytes.length - off);
			if (room <= 0) {
				await new Promise((resolve) => this.credits.push(resolve));
				continue;
			}
			this.sendWindow -= room;
			this.session._sendFrame(T.DATA, this.id, bytes.subarray(off, off + room));
			off += room;
		}
	}
	end() {
		if (this.localEnded || this.closed) return;
		this.localEnded = true;
		this.session._sendFrame(T.END, this.id);
		this.session._maybeRetire(this);
	}
	addCredit(n) {
		this.sendWindow += n;
		const waiting = this.credits.splice(0);
		for (const w of waiting) w();
	}
	/** 本地中止：通知对端并释放。 */
	reset(code = RST.CANCEL) {
		if (this.closed) return;
		try {
			this.session._sendFrame(T.RST, this.id, u16(code));
		} catch {
			// Reset is best-effort cleanup: a dead transport cannot carry RST, but
			// must not prevent teardown or reject an onRequest error handler again.
		}
		this.teardown(new MuxError("reset", code));
	}
	/** err 为空 = 双方都正常结束：不能让还没读完的正文报错，也不是「被取消」。 */
	teardown(err) {
		if (this.closed) return;
		this.closed = true;
		// 审计 S8：监听在调用方 signal 上的回调随流结束一起摘掉（信号往往活得比单条请求长）。
		try {
			this.onTeardown?.();
		} catch { /* 清理失败不影响流关闭 */ }
		if (err) {
			this.onHeadFail?.(err); // 响应头还没到就被取消 / 重置：request() 必须结束，不能永远挂着（已 resolve 时无副作用）
			this.inbound.fail(err);
			this.abort.abort(err);
		}
		for (const w of this.credits.splice(0)) w();
		this.session.streams.delete(this.id);
	}
}

export class MuxSession {
	/**
	 * @param {{send:(b:Uint8Array)=>void, role:'client'|'server', onRequest?:(s:object)=>unknown,
	 *          maxStreams?:number, window?:number}} opts
	 */
	constructor({ send, role, onRequest, onSignal, onCarrier, maxStreams = 32, window = INITIAL_WINDOW }) {
		if (role !== "client" && role !== "server") throw new Error("role");
		this.send = send;
		this.role = role;
		this.onRequest = onRequest;
		/** 收到 SIGNAL 帧时调用（参数是那一帧的原始 JSON 字节）；不设 = 这条会话不收信令。 */
		this.onSignal = typeof onSignal === "function" ? onSignal : null;
    this.onCarrier = typeof onCarrier === "function" ? onCarrier : null;
		this.maxStreams = maxStreams;
		this.window = window;
		this.streams = new Map();
		this.nextId = 1;
		this.closed = false;
		this.pings = new Map();
	}

	_sendFrame(type, streamId, payload) {
		if (this.closed) return;
		this.send(encodeFrame(type, streamId, payload));
	}
	_maybeRetire(s) {
		if (s.localEnded && s.remoteEnded) s.teardown(null);
	}

	/** 客户端：发起一条请求。返回 { status, headers, body: ReadableStream }。 */
	async request({ method = "GET", path, headers = {}, body, signal }) {
		if (this.role !== "client") throw new Error("only the client opens streams");
		if (this.closed) throw new MuxError("session closed", RST.CANCEL);
		if (this.streams.size >= this.maxStreams) throw new MuxError("too many streams", RST.TOO_MANY);
		const id = this.nextId;
		this.nextId += 2;
		const s = new StreamState(id, this);
		this.streams.set(id, s);
		const head = new Promise((resolve, reject) => {
			s.onHead = resolve;
			s.onHeadFail = reject;
		});
		head.catch(() => {}); // 避免未处理拒绝：真正的调用方会 await 它
		const open = enc.encode(JSON.stringify({ m: method, p: path, h: cleanHeaders(headers) }));
		if (open.length > MAX_HEAD_BYTES) {
			s.teardown(new MuxError("head too large"));
			throw new MuxError("head too large");
		}
		this._sendFrame(T.OPEN, id, open);
		// 监听器必须随请求结束摘掉（审计 S8）：调用方传入的 signal 往往活得比单条请求长
		// （整段连接一个 AbortController），不摘就是每请求一个永久监听器。
		const onAbort = () => s.reset(RST.CANCEL);
		s.onTeardown = () => signal?.removeEventListener("abort", onAbort);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) s.reset(RST.CANCEL);

		// 请求正文在后台发送（受流控）；失败 → 中止这条流
		(async () => {
			try {
				if (body != null) {
					if (typeof body === "string" || body instanceof Uint8Array) await s.write(body);
					else if (typeof body[Symbol.asyncIterator] === "function") for await (const c of body) await s.write(c);
					else if (typeof body.getReader === "function") {
						const r = body.getReader();
						for (;;) {
							const { value, done } = await r.read();
							if (done) break;
							await s.write(value);
						}
					}
				}
				s.end();
			} catch {
				s.reset(RST.CANCEL);
			}
		})();

		const res = await head;
		return { status: res.s, headers: cleanHeaders(res.h), body: s.inbound.stream, cancel: () => s.reset(RST.CANCEL) };
	}

	/** 发一帧 SIGNAL（payload 是已经编码好的 JSON 字节；T-26）。 */
	sendSignal(payload) {
		if (this.closed) throw new MuxError("session closed", RST.CANCEL);
		this._sendFrame(T.SIGNAL, 0, payload);
	}
  sendCarrier(payload) {
    if (this.closed || !this.onCarrier || payload.length > 65500) throw new MuxError("carrier unavailable");
    this._sendFrame(T.CARRIER, 0, payload);
  }

	/** 往对端发 PING，返回往返毫秒。 */
	ping(timeoutMs = 10_000) {
		const nonce = (this.nextId + Math.floor(Math.random() * 1e9)) >>> 0;
		return new Promise((resolve, reject) => {
			const t0 = Date.now();
			const timer = setTimeout(() => {
				this.pings.delete(nonce);
				reject(new MuxError("ping timeout", RST.TIMEOUT));
			}, timeoutMs);
			timer.unref?.();
			this.pings.set(nonce, {
				ok: () => {
					clearTimeout(timer);
					resolve(Date.now() - t0);
				},
				fail: (err) => {
					clearTimeout(timer);
					reject(err);
				},
			});
			this._sendFrame(T.PING, 0, u32(nonce));
		});
	}

	/** 收进一帧明文。协议错误抛 MuxError——调用方应当关闭整个会话（对端有 bug 或在攻击）。 */
	receive(bytes) {
		if (this.closed) return;
		const { type, streamId, payload } = decodeFrame(bytes);
		switch (type) {
			case T.PING:
				return this._sendFrame(T.PONG, 0, payload);
			case T.PONG: {
				const n = readU32(payload);
				const p = n === null ? undefined : this.pings.get(n);
				if (p) {
					this.pings.delete(n);
					p.ok();
				}
				return;
			}
			case T.SIGNAL:
				if (!this.onSignal || streamId !== 0) throw new MuxError("unexpected SIGNAL");
				return void this.onSignal(payload);
      case T.CARRIER:
        if (!this.onCarrier || streamId !== 0 || payload.length > 65500) throw new MuxError("unexpected CARRIER");
        return void this.onCarrier(payload);
			case T.OPEN:
				return this.#onOpen(streamId, payload);
			case T.RESP:
				return this.#onResp(streamId, payload);
			case T.DATA:
				return this.#onData(streamId, payload);
			case T.END:
				return this.#onEnd(streamId);
			case T.WINDOW: {
				const n = readU32(payload);
				if (n === null || n === 0) throw new MuxError("bad window");
				this.streams.get(streamId)?.addCredit(n);
				return;
			}
			case T.RST: {
				const s = this.streams.get(streamId);
				if (!s) return;
				const code = payload.length === 2 ? new DataView(payload.buffer, payload.byteOffset, 2).getUint16(0, false) : RST.CANCEL;
				const err = new MuxError("reset by peer", code);
				s.onHeadFail?.(err);
				s.teardown(err);
				return;
			}
			default:
				throw new MuxError(`unknown frame type ${type}`);
		}
	}

	#onOpen(id, payload) {
		if (this.role !== "server") throw new MuxError("OPEN sent to a client");
		if (id === 0 || id % 2 === 0) throw new MuxError("bad stream id");
		if (this.streams.has(id)) throw new MuxError("duplicate stream id");
		if (this.streams.size >= this.maxStreams) return this._sendFrame(T.RST, id, u16(RST.TOO_MANY));
		const head = parseHead(payload);
		if (typeof head.m !== "string" || typeof head.p !== "string") throw new MuxError("bad request head");
		const s = new StreamState(id, this);
		s.requestPath = head.p;
		this.streams.set(id, s);
		const stream = {
			id,
			method: head.m,
			path: head.p,
			headers: cleanHeaders(head.h),
			body: s.inbound.stream,
			signal: s.abort.signal,
			respond: (status, headers = {}) => {
				if (s.closed) throw new MuxError("stream closed", RST.CANCEL);
				if (s.responded) throw new Error("already responded");
				s.responded = true;
				this._sendFrame(T.RESP, id, enc.encode(JSON.stringify({ s: status, h: cleanHeaders(headers) })));
			},
			write: (chunk) => s.write(chunk),
			end: () => s.end(),
			reset: (code = RST.INTERNAL) => s.reset(code),
		};
		Promise.resolve()
			.then(() => this.onRequest?.(stream))
			.catch(() => s.reset(RST.INTERNAL));
		if (!this.onRequest) s.reset(RST.REFUSED);
	}
	#onResp(id, payload) {
		const s = this.streams.get(id);
		if (!s || !s.onHead) throw new MuxError("unexpected RESP");
		const head = parseHead(payload);
		if (!Number.isInteger(head.s) || head.s < 100 || head.s > 599) throw new MuxError("bad status");
		const cb = s.onHead;
		s.onHead = null;
		cb(head);
	}
	#onData(id, payload) {
		const s = this.streams.get(id);
		if (!s) return; // 对端在我们已中止之后还在发：忽略
		if (s.remoteEnded) throw new MuxError("DATA after END");
		s.recvOutstanding += payload.length;
		if (s.recvOutstanding > this.window) {
			s.reset(RST.FLOW);
			return;
		}
		s.inbound.push(payload.slice()); // 拷贝：底层 buffer 会被复用
	}
	#onEnd(id) {
		const s = this.streams.get(id);
		if (!s) return;
		s.remoteEnded = true;
		s.inbound.end();
		this._maybeRetire(s);
	}

	/** 关闭整个会话：所有进行中的流以错误结束。幂等。 */
	close(reason = "closed") {
		if (this.closed) return;
		this.closed = true;
		const err = new MuxError(reason, RST.CANCEL);
		for (const s of [...this.streams.values()]) {
			s.onHeadFail?.(err);
			s.teardown(err);
		}
		for (const p of this.pings.values()) p.fail(err);
		this.pings.clear();
	}
}
