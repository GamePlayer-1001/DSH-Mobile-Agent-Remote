/**
 * 最小的 WebSocket 服务端（RFC 6455），只给局域网加密通道用（T-25）。
 *
 * 为什么自己写：插件除了 `qrcode` 不带任何运行时依赖，Node 只内置了 WebSocket **客户端**。这里需要的
 * 只是「HTTP Upgrade 之后收发整条消息」，加密与认证都在上面一层的 Noise 里，所以只实现协议本身：
 *   · 握手：校验 Upgrade / Connection / Sec-WebSocket-Version: 13 / Sec-WebSocket-Key，回 101；
 *   · 收：客户端帧必须带掩码；支持分片（续帧）；ping 自动回 pong；close 回 close 后断开；
 *     RSV 位、未知操作码、控制帧过长或分片 → 1002；消息超过 maxPayload → 1009；文本不是合法 UTF-8 → 1007；
 *   · 发：不分片、不带掩码；send(string) 发文本帧，send(Uint8Array) 发二进制帧。
 * 不支持任何扩展（permessage-deflate 等）与子协议：握手时一概不回应，客户端就不会用。
 */
import { createHash } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP = Object.freeze({ CONT: 0, TEXT: 1, BIN: 2, CLOSE: 8, PING: 9, PONG: 10 });
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** 握手请求像不像一个 WebSocket 升级（不读请求体，只看头）。 */
export function isWebSocketUpgrade(req) {
	const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
	const connection = String(req.headers.connection ?? "").toLowerCase();
	return upgrade === "websocket" && connection.split(",").some((t) => t.trim() === "upgrade");
}

/** 拒绝一个升级请求：写一个最小的 HTTP 响应后断开。 */
export function rejectUpgrade(socket, status, text) {
	try {
		socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
	} catch {
		/* 已断开 */
	}
	socket.destroy();
}

/**
 * 完成握手，返回一条连接；握手不合规则回 400 并返回 null。
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:net").Socket} socket
 * @param {Buffer} head  升级请求之后已经读到的字节（一般为空）
 * @param {{ maxPayload?: number }} [o]
 */
export function acceptWebSocket(req, socket, head, { maxPayload = 1 << 20 } = {}) {
	const key = String(req.headers["sec-websocket-key"] ?? "");
	if (req.method !== "GET" || !isWebSocketUpgrade(req) || req.headers["sec-websocket-version"] !== "13" || !/^[A-Za-z0-9+/]{22}==$/.test(key)) {
		rejectUpgrade(socket, 400, "Bad Request");
		return null;
	}
	const accept = createHash("sha1").update(key + GUID).digest("base64");
	socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
	socket.setNoDelay?.(true);
	// User report 2026-12-29: a phone that leaves the Wi-Fi sends nothing, and the link stayed open (and counted) for
	// as long as TCP took to notice. Keepalive lets the system notice a dead peer while the link is quiet.
	socket.setKeepAlive?.(true, 15_000);
	return new ServerWebSocket(socket, head, maxPayload);
}

export class ServerWebSocket {
	constructor(socket, head, maxPayload) {
		this.socket = socket;
		this.maxPayload = maxPayload;
		this.readyState = 1; // 0 connecting · 1 open · 2 closing · 3 closed
		this.closeCode = null;
		this.listeners = { message: [], close: [] };
		this.buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
		this.frag = null; // 正在拼的分片消息：{ op, parts, size }
		socket.on("data", (chunk) => this.#onData(chunk));
		socket.on("close", () => this.#finish(this.closeCode ?? 1006));
		// The peer closed its side without a close frame (HTTP sockets allow half-open): nothing more will come.
		socket.on("end", () => socket.destroy());
		socket.on("error", () => this.#finish(1006));
		if (this.buf.length) queueMicrotask(() => this.#parse());
	}

	/** `message` → (data: string | Uint8Array)；`close` → (code: number)。 */
	on(type, fn) {
		this.listeners[type]?.push(fn);
		return this;
	}
	#emit(type, arg) {
		for (const fn of this.listeners[type] ?? []) {
			try {
				fn(arg);
			} catch {
				/* 监听者的错误不影响连接 */
			}
		}
	}

	send(data) {
		if (this.readyState !== 1) return false;
		const text = typeof data === "string";
		const payload = text ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
		return this.#write(text ? OP.TEXT : OP.BIN, payload);
	}

	/** 发 close 帧并在对端回应（或 2 秒）后断开。 */
	close(code = 1000, reason = "") {
		if (this.readyState >= 2) return;
		this.readyState = 2;
		this.closeCode = code;
		const r = Buffer.from(String(reason).slice(0, 100), "utf8").subarray(0, 123);
		const payload = Buffer.alloc(2 + r.length);
		payload.writeUInt16BE(code, 0);
		r.copy(payload, 2);
		this.#write(OP.CLOSE, payload);
		const t = setTimeout(() => this.socket.destroy(), 2000);
		t.unref?.();
	}

	/** 立刻断开，不走关闭握手（对端在乱发东西时用）。 */
	terminate(code = 1006) {
		this.closeCode ??= code;
		this.socket.destroy();
	}

	#write(op, payload) {
		const n = payload.length;
		let header;
		if (n < 126) {
			header = Buffer.from([0x80 | op, n]);
		} else if (n < 65_536) {
			header = Buffer.alloc(4);
			header[0] = 0x80 | op;
			header[1] = 126;
			header.writeUInt16BE(n, 2);
		} else {
			header = Buffer.alloc(10);
			header[0] = 0x80 | op;
			header[1] = 127;
			header.writeBigUInt64BE(BigInt(n), 2);
		}
		try {
			this.socket.write(Buffer.concat([header, payload]));
			return true;
		} catch {
			return false;
		}
	}

	#onData(chunk) {
		this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
		this.#parse();
	}

	#fail(code) {
		if (this.readyState >= 2) return void this.socket.destroy();
		this.close(code);
		this.socket.destroy();
	}

	#parse() {
		while (this.readyState === 1 || this.readyState === 2) {
			const b = this.buf;
			if (b.length < 2) return;
			const fin = (b[0] & 0x80) !== 0;
			const rsv = b[0] & 0x70;
			const op = b[0] & 0x0f;
			const masked = (b[1] & 0x80) !== 0;
			let len = b[1] & 0x7f;
			let off = 2;
			if (rsv !== 0 || !masked) return this.#fail(1002); // 没有协商任何扩展；客户端帧必须带掩码
			if (len === 126) {
				if (b.length < 4) return;
				len = b.readUInt16BE(2);
				off = 4;
			} else if (len === 127) {
				if (b.length < 10) return;
				const big = b.readBigUInt64BE(2);
				if (big > BigInt(this.maxPayload)) return this.#fail(1009);
				len = Number(big);
				off = 10;
			}
			const control = op >= 8;
			if (control && (len > 125 || !fin)) return this.#fail(1002);
			if (!control && len > this.maxPayload) return this.#fail(1009);
			if (b.length < off + 4 + len) return;
			const mask = b.subarray(off, off + 4);
			const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
			for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
			this.buf = b.subarray(off + 4 + len);
			if (!this.#frame(fin, op, payload)) return;
		}
	}

	/** 处理一帧；返回 false 表示连接已经结束，停止解析。 */
	#frame(fin, op, payload) {
		switch (op) {
			case OP.PING:
				this.#write(OP.PONG, payload);
				return true;
			case OP.PONG:
				return true;
			case OP.CLOSE: {
				const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
				if (this.readyState === 1) {
					// 对端先关：回一个 close 帧（带同样的码），然后断开
					this.readyState = 2;
					this.closeCode = code;
					const echo = payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0);
					this.#write(OP.CLOSE, echo);
				}
				this.closeCode ??= code;
				this.socket.end();
				return false;
			}
			case OP.TEXT:
			case OP.BIN:
				if (this.frag) return this.#fail(1002) ?? false; // 上一条分片消息还没结束
				if (fin) return this.#deliver(op, payload);
				this.frag = { op, parts: [payload], size: payload.length };
				return true;
			case OP.CONT: {
				const f = this.frag;
				if (!f) return this.#fail(1002) ?? false;
				f.size += payload.length;
				if (f.size > this.maxPayload) return this.#fail(1009) ?? false;
				f.parts.push(payload);
				if (!fin) return true;
				this.frag = null;
				return this.#deliver(f.op, Buffer.concat(f.parts));
			}
			default:
				return this.#fail(1002) ?? false;
		}
	}

	#deliver(op, payload) {
		if (this.readyState !== 1) return true; // 关闭中：后面的数据不再交出去
		if (op === OP.TEXT) {
			let text;
			try {
				text = utf8.decode(payload);
			} catch {
				this.#fail(1007);
				return false;
			}
			this.#emit("message", text);
		} else {
			this.#emit("message", new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
		}
		return true;
	}

	#finish(code) {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.closeCode ??= code;
		this.#emit("close", this.closeCode);
	}
}
