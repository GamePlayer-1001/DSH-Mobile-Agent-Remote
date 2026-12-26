/**
 * T-412 route C: does the user's TURN server answer, and does it take the credentials? One TURN Allocate (RFC 8656)
 * with long-term credentials, over UDP (or TCP for `?transport=tcp`), then a Refresh with lifetime 0 to give the
 * allocation back. Nothing is logged; the result names a reason, never a credential.
 *
 *   { ok: true }                                   the server allocated a relay address for these credentials
 *   { ok: false, reason: "unreachable" | "auth" | "refused" | "unsupported", detail }
 *     unreachable  no answer in time (wrong address or port, a firewall, the server is not running)
 *     auth         401 / 431 with credentials: wrong user, password or shared secret (or a clock far off)
 *     refused      another error (403, 437, 486 quota, 508 capacity, …): detail has the code
 *     unsupported  `turns:` (TLS) is not probed here
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { connect, isIP } from "node:net";

const COOKIE = 0x2112a442;
const ALLOCATE = 0x0003, REFRESH = 0x0004;
const A = { USERNAME: 0x0006, MI: 0x0008, ERROR: 0x0009, LIFETIME: 0x000d, REALM: 0x0014, NONCE: 0x0015, TRANSPORT: 0x0019 };
const URL_RE = /^(turns?):(\[[0-9a-f:]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?(?:\?transport=(udp|tcp))?$/i;

function attr(type, value) {
	const pad = (4 - (value.length % 4)) % 4;
	const b = Buffer.alloc(4 + value.length + pad);
	b.writeUInt16BE(type, 0);
	b.writeUInt16BE(value.length, 2);
	value.copy(b, 4);
	return b;
}

/** A STUN message; with `key`, MESSAGE-INTEGRITY is added last (its length counted, as RFC 8489 §14.5 says). */
export function encodeStun(type, tid, attrs, key = null) {
	let body = Buffer.concat(attrs.map(([t, v]) => attr(t, v)));
	const header = (len) => {
		const h = Buffer.alloc(20);
		h.writeUInt16BE(type, 0);
		h.writeUInt16BE(len, 2);
		h.writeUInt32BE(COOKIE, 4);
		tid.copy(h, 8);
		return h;
	};
	if (!key) return Buffer.concat([header(body.length), body]);
	const mac = createHmac("sha1", key).update(Buffer.concat([header(body.length + 24), body])).digest();
	body = Buffer.concat([body, attr(A.MI, mac)]);
	return Buffer.concat([header(body.length), body]);
}

/** `{ type, tid, attrs: Map<type, Buffer> }`, or null when it is not a STUN message. */
export function decodeStun(buf) {
	if (buf.length < 20 || buf.readUInt32BE(4) !== COOKIE) return null;
	const len = buf.readUInt16BE(2);
	if (buf.length < 20 + len) return null;
	const attrs = new Map();
	for (let o = 20; o + 4 <= 20 + len; ) {
		const t = buf.readUInt16BE(o), l = buf.readUInt16BE(o + 2);
		if (o + 4 + l > buf.length) return null;
		if (!attrs.has(t)) attrs.set(t, buf.subarray(o + 4, o + 4 + l));
		o += 4 + l + ((4 - (l % 4)) % 4);
	}
	return { type: buf.readUInt16BE(0), tid: buf.subarray(8, 20), attrs, length: 20 + len };
}

const errorCode = (m) => {
	const e = m.attrs.get(A.ERROR);
	return e && e.length >= 4 ? (e[2] & 7) * 100 + e[3] : 0;
};

/** One request/response channel to the server (UDP with retransmits, or one TCP stream). */
function channel({ host, port, tcp }) {
	if (tcp) {
		const sock = connect({ host, port });
		let buf = Buffer.alloc(0);
		const waiting = new Map();
		sock.on("data", (d) => {
			buf = Buffer.concat([buf, d]);
			for (let m = decodeStun(buf); m; m = decodeStun(buf)) {
				buf = buf.subarray(m.length);
				waiting.get(m.tid.toString("hex"))?.(m);
			}
		});
		sock.on("error", () => {});
		return {
			ask(msg, tid, timeoutMs) {
				return new Promise((resolve) => {
					const t = setTimeout(() => (waiting.delete(tid.toString("hex")), resolve(null)), timeoutMs);
					waiting.set(tid.toString("hex"), (m) => (clearTimeout(t), resolve(m)));
					sock.write(msg);
				});
			},
			close: () => sock.destroy(),
		};
	}
	const sock = createSocket(isIP(host) === 6 ? "udp6" : "udp4");
	sock.on("error", () => {});
	const waiting = new Map();
	sock.on("message", (d) => {
		const m = decodeStun(d);
		if (m) waiting.get(m.tid.toString("hex"))?.(m);
	});
	return {
		ask(msg, tid, timeoutMs) {
			return new Promise((resolve) => {
				const timers = [];
				const done = (m) => {
					timers.forEach(clearTimeout);
					waiting.delete(tid.toString("hex"));
					resolve(m);
				};
				waiting.set(tid.toString("hex"), done);
				for (const at of [0, 500, 1500, 3500]) timers.push(setTimeout(() => sock.send(msg, port, host, () => {}), at));
				timers.push(setTimeout(() => done(null), timeoutMs));
			});
		},
		close: () => {
			try {
				sock.close();
			} catch {
				/* closed */
			}
		},
	};
}

/**
 * Probes one ICE server `{urls, username, credential}` (the first `turn:` url). `resolve` turns a host name into an
 * address (tests pass one); `open` replaces the network (tests).
 */
export async function probeTurn(server, { timeoutMs = 6000, open = channel, resolve } = {}) {
	const url = (Array.isArray(server?.urls) ? server.urls : [server?.urls]).find((u) => typeof u === "string" && URL_RE.test(u));
	if (!url) return { ok: false, reason: "unsupported", detail: "no turn: address" };
	const [, scheme, rawHost, rawPort, transport] = URL_RE.exec(url);
	if (scheme.toLowerCase() === "turns") return { ok: false, reason: "unsupported", detail: "turns: (TLS) is not probed" };
	let host = rawHost.replace(/^\[|\]$/g, "");
	if (resolve && !isIP(host)) {
		try {
			host = await resolve(host);
		} catch (e) {
			return { ok: false, reason: "unreachable", detail: `cannot resolve ${rawHost} (${e?.code ?? "dns"})` };
		}
	}
	const port = Number(rawPort ?? 3478);
	const ch = open({ host, port, tcp: (transport ?? "udp").toLowerCase() === "tcp" });
	const transportAttr = [A.TRANSPORT, Buffer.from([17, 0, 0, 0])];
	try {
		let tid = randomBytes(12);
		let m = await ch.ask(encodeStun(ALLOCATE, tid, [transportAttr]), tid, timeoutMs);
		if (!m) return { ok: false, reason: "unreachable", detail: `no answer from ${rawHost}:${port}` };
		if (m.type === 0x0103) return { ok: true, detail: "allocated without credentials" };
		let realm = m.attrs.get(A.REALM), nonce = m.attrs.get(A.NONCE);
		if (errorCode(m) !== 401 || !realm || !nonce) return { ok: false, reason: "refused", detail: `error ${errorCode(m) || m.type}` };
		const username = String(server.username ?? ""), password = String(server.credential ?? "");
		const key = createHash("md5").update(`${username}:${realm.toString()}:${password}`).digest();
		for (let attempt = 0; attempt < 2; attempt++) {
			tid = randomBytes(12);
			const auth = [[A.USERNAME, Buffer.from(username)], [A.REALM, realm], [A.NONCE, nonce]];
			m = await ch.ask(encodeStun(ALLOCATE, tid, [transportAttr, ...auth], key), tid, timeoutMs);
			if (!m) return { ok: false, reason: "unreachable", detail: "no answer to the authenticated request" };
			if (m.type === 0x0103) {
				const rtid = randomBytes(12);
				void ch.ask(encodeStun(REFRESH, rtid, [[A.LIFETIME, Buffer.from([0, 0, 0, 0])], ...auth], key), rtid, 1500);
				await new Promise((r) => setTimeout(r, 50));
				return { ok: true };
			}
			const code = errorCode(m);
			if (code === 438 && m.attrs.get(A.NONCE)) {
				nonce = m.attrs.get(A.NONCE);
				realm = m.attrs.get(A.REALM) ?? realm;
				continue;
			}
			if (code === 401 || code === 431) return { ok: false, reason: "auth", detail: `error ${code}` };
			return { ok: false, reason: "refused", detail: `error ${code}` };
		}
		return { ok: false, reason: "refused", detail: "stale nonce twice" };
	} finally {
		ch.close();
	}
}
