/**
 * T-245 (D86): send one file from this computer to another, `host-transfer`.
 *
 * Two ways, one receiving side:
 * - Direct: the phone, which is paired with both computers, hands the same random key to both over its own
 *   authenticated sessions (`prepare` / `receive` / `send`). The sending plugin then PUTs AES-256-GCM sealed chunks to
 *   the receiving plugin's `/api/transfer-wire/<id>` on a private LAN address. The key never crosses the wire between the
 *   computers; every chunk is authenticated, so a request that cannot open it changes nothing.
 * - Bridged: the phone reads chunks from the source (`out`) and writes them to the target (`in`) over its ordinary
 *   sessions, then both sides compare the SHA-256.
 * Never over the paid relay (D33): the sender only talks to private IP literals, never to a name or a relay address.
 * Fails closed on protected paths (D55, T-209) at both ends: the source refuses before reading, the target refuses a
 * secret name and always writes into its own "received" folder (never a path the phone picks). One regular file, at
 * most 2 GiB, no overwrite (a number is added). Offsets make a dropped link resumable; state lives in memory.
 */
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { closeSync, constants as F, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, statfsSync, unlinkSync, writeSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, sep } from "node:path";
import { isProtectedFile, isProtectedPath, isStillAt, realPathOf, removeCreatedEntry } from "./protected-paths.js";
import { isSecretName, secretRoots } from "./secret-paths.js";
import { localSshUser } from "./ssh-hosts.js";
import { SSH_INBOX, createSshSender } from "./host-transfer-ssh.js";

export const TRANSFER_LIMITS = Object.freeze({ maxBytes: 2 * 1024 ** 3, chunkBytes: 1024 * 1024, ttlMs: 6 * 60 * 60 * 1000, active: 4, diskReserveBytes: 64 * 1024 * 1024, badTags: 5, badTagWindowMs: 60_000, badSources: 1024 });
const ID = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };

/** A private IPv4 (10/8, 172.16/12, 192.168/16, link-local) or unique-local IPv6 literal. Names are never accepted. */
export function isLanAddress(host) {
	const h = String(host).replace(/^\[|\]$/g, "");
	const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
	if (v4) {
		const [a, b, c, d] = v4.slice(1).map(Number);
		if ([a, b, c, d].some((n) => n > 255)) return false;
		return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
	}
	return /^f[cd][0-9a-f]{2}:/i.test(h) && /^[0-9a-f:]+$/i.test(h);
}

/**
 * T-272 (D99): an address on a virtual network the user already runs (Tailscale, and ZeroTier/WireGuard when they use the
 * same ranges): IPv4 100.64.0.0/10 (carrier-grade NAT space, which Tailscale hands out) and IPv6 `fd7a:` (Tailscale's
 * unique-local prefix). Only for file transfer; nothing else in the plugin treats these as private.
 */
export function isVirtualNetAddress(host) {
	const h = String(host).replace(/^\[|\]$/g, "");
	const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
	if (v4) {
		const [a, b, c, d] = v4.slice(1).map(Number);
		return ![a, b, c, d].some((n) => n > 255) && a === 100 && b >= 64 && b <= 127;
	}
	return /^fd7a:/i.test(h) && /^[0-9a-f:]+$/i.test(h);
}

/** Splits `http://192.168.1.31:3080` into host, port and kind ("lan" or "vnet"); null for anything else (relay URLs, names, public IPs). */
export function lanTarget(raw) {
	let u;
	try { u = new URL(String(raw)); } catch { return null; }
	if (u.protocol !== "http:" || u.username || u.password) return null;
	const host = u.hostname.replace(/^\[|\]$/g, "");
	const kind = isVirtualNetAddress(host) ? "vnet" : isLanAddress(host) ? "lan" : null;
	if (!kind) return null;
	const port = Number(u.port || 80);
	if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
	return { host, port, kind };
}

const keyOf = (b64) => {
	const key = Buffer.from(String(b64 ?? ""), "base64");
	if (key.length !== 32) fail(400, "bad-transfer-key");
	return key;
};
const ivOf = (offset) => { const iv = Buffer.alloc(12); iv.writeBigUInt64BE(BigInt(offset), 4); return iv; };
const aadOf = (id, offset, size) => Buffer.from(`dsh-xfer-v1|${id}|${offset}|${size}`);
export function sealChunk(key, id, offset, size, plain) {
	const c = createCipheriv("aes-256-gcm", key, ivOf(offset)); c.setAAD(aadOf(id, offset, size));
	return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}
export function openChunk(key, id, offset, size, sealed) {
	if (sealed.length < 16) return null;
	try {
		const d = createDecipheriv("aes-256-gcm", key, ivOf(offset)); d.setAAD(aadOf(id, offset, size));
		d.setAuthTag(sealed.subarray(sealed.length - 16));
		return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
	} catch { return null; }
}

/** The source address a bad-tag count is kept under (an IPv4-mapped IPv6 address counts as its IPv4 form). */
const sourceKey = (from) => String(from ?? "").replace(/^::ffff:/i, "").slice(0, 64);

const identityOf = (s) => ({ dev: s.dev, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs });
const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const unlinkOwned = (path, st) => {
	if (!path || !st) return;
	try { if (sameFile(lstatSync(path), st)) unlinkSync(path); } catch { /* already gone */ }
};
const sameIdentity = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

/** A name that is safe as one file name in the received folder. */
export function safeName(raw) {
	const name = basename(String(raw ?? "").replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").replace(/[. ]+$/, "").slice(0, 180);
	if (name === "" || name === "." || name === ".." || /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]) *(\..*)?$/i.test(name)) fail(400, "bad-file-name");
	if (isSecretName(name)) fail(403, "path-protected");
	return name;
}

export class HostTransfers {
	/** `send` is a test seam for the sender's HTTP request. */
	constructor({ receiveDir, home = homedir(), now = Date.now, limits = {}, freeBytes = freeBytesAt, request = httpRequest, retryMs = 2000, p2p = null, ssh = null, sshLocalUser = localSshUser } = {}) {
		this.sshLocalUser = sshLocalUser;
		this.p2p = p2p; this.ssh = ssh === true ? createSshSender(this) : ssh; // T-272 routes 3 and 4 (lib/host-transfer-p2p.js, lib/host-transfer-ssh.js); null = not offered
		this.home = home; this.receiveDir = receiveDir || join(home, "Downloads", "DSH Received");
		this.now = now; this.limits = { ...TRANSFER_LIMITS, ...limits }; this.freeBytes = freeBytes; this.request = request; this.retryMs = retryMs;
		this.items = new Map();
	}
	dispose() { for (const t of this.items.values()) { t.aborted = true; this.discard(t); } this.items.clear(); }
	prune() {
		for (const [id, t] of this.items) if (this.now() > t.expires) { t.aborted = true; this.discard(t); this.items.delete(id); }
	}
	need(id, role) {
		if (!ID.test(String(id))) fail(400, "bad-transfer-id");
		const t = this.items.get(id);
		if (!t || (role && t.role !== role)) fail(404, "transfer-not-found");
		if (this.now() > t.expires) { this.prune(); fail(410, "transfer-expired"); }
		return t;
	}
	/** A new transfer's id: 32 hex (it names the staging file), not in use, and room for one more. */
	reserve(id) {
		if (typeof id !== "string" || !ID.test(id)) fail(400, "bad-transfer-id");
		this.prune();
		if (this.items.has(id)) fail(409, "transfer-exists");
		const live = [...this.items.values()].filter((x) => !["done", "error", "cancelled"].includes(x.state)).length;
		if (live >= this.limits.active) fail(429, "too-many-transfers");
	}
	add(t) {
		this.reserve(t.id);
		const live = [...this.items.values()].filter((x) => !["done", "error", "cancelled"].includes(x.state)).length;
		if (live >= this.limits.active) fail(429, "too-many-transfers");
		t.expires = this.now() + this.limits.ttlMs; this.items.set(t.id, t);
		return t;
	}

	// ── source ────────────────────────────────────────────────────────────────────────────────
	/** Opens `path` for reading after every check; the caller closes. */
	openSource(path, expected) {
		if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) fail(400, "bad-path");
		if (isProtectedPath(path)) fail(403, "path-protected");
		let fd;
		try { fd = openSync(path, F.O_RDONLY | (F.O_NOFOLLOW ?? 0) | (F.O_NONBLOCK ?? 0)); }
		catch (e) { fail(e?.code === "ELOOP" ? 400 : 404, e?.code === "ELOOP" ? "link-not-allowed" : "file-not-found"); }
		try {
			const st = fstatSync(fd);
			if (!st.isFile()) fail(400, "not-a-file");
			if (isProtectedFile(st) || !isStillAt(path, st)) fail(403, "path-protected");
			const real = realPathOf(path);
			if (isSecretName(basename(real)) || isSecretName(basename(path)) || secretRoots(this.home).some((r) => real === r || real.startsWith(r + sep))) fail(403, "path-protected");
			if (st.size > this.limits.maxBytes) fail(413, "file-too-large");
			if (expected && !sameIdentity(expected, identityOf(st))) fail(409, "file-changed");
			return { fd, st };
		} catch (e) { closeSync(fd); throw e; }
	}
	hashFd(fd, size) {
		const h = createHash("sha256"), buf = Buffer.allocUnsafe(1024 * 1024);
		for (let pos = 0; pos < size; ) { const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos); if (n <= 0) fail(409, "file-changed"); h.update(buf.subarray(0, n)); pos += n; }
		return h.digest("hex");
	}
	/** Step 1 on the source: checks the file, fixes its identity and hash. */
	prepare({ id, path }) {
		this.reserve(id);
		const { fd, st } = this.openSource(path);
		try {
			const sha256 = this.hashFd(fd, st.size);
			if (!sameIdentity(identityOf(st), identityOf(fstatSync(fd)))) fail(409, "file-changed");
			const t = this.add({ id, role: "source", path, identity: identityOf(st), size: st.size, sha256, name: basename(path), offset: 0, state: "ready", key: null });
			return { id: t.id, name: t.name, size: t.size, sha256 };
		} finally { closeSync(fd); }
	}
	/** Bridged: the phone reads a range. */
	readOut(id, offset, length) {
		const t = this.need(id, "source");
		if (!Number.isSafeInteger(offset) || offset < 0 || offset > t.size) fail(400, "bad-offset");
		const n = Math.max(0, Math.min(length, this.limits.chunkBytes, t.size - offset));
		const { fd } = this.openSource(t.path, t.identity);
		try {
			const buf = Buffer.alloc(n);
			for (let got = 0; got < n; ) { const r = readSync(fd, buf, got, n - got, offset + got); if (r <= 0) fail(409, "file-changed"); got += r; }
			t.offset = Math.max(t.offset, offset + n);
			if (t.offset >= t.size) t.state = "done"; else t.state = "bridging";
			return buf;
		} finally { closeSync(fd); }
	}
	/**
	 * Direct: the sender role, started after the phone gave the key and the target's addresses. T-272 (D99): the routes are
	 * tried in order, each only when the one before cannot connect: addresses on the same LAN, then on the user's virtual
	 * network (`urls`), then the free P2P channel to a paired computer (`p2p`, this.p2p), then the user's own SSH (`ssh`
	 * alias, this.ssh). `route` in the status names the one that carried the bytes.
	 */
	startSend({ id, key, urls, mount, p2p, ssh, peer, targetUser }) {
		const t = this.need(id, "source");
		if (t.state === "sending") return this.status(id);
		const k = keyOf(key);
		const targets = (Array.isArray(urls) ? urls : []).slice(0, 6).map(lanTarget).filter(Boolean).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "lan" ? -1 : 1));
		const viaP2p = this.p2p && p2p !== false && this.p2p.available?.() !== false, viaSsh = this.ssh && typeof ssh === "string" && ssh !== "";
		if (targets.length === 0 && !viaP2p && !viaSsh) fail(400, "no-lan-address");
		if (typeof mount !== "string" || !/^\/[A-Za-z0-9_-]{1,32}$/.test(mount)) fail(400, "bad-mount");
		Object.assign(t, { key: k, targets, mount, viaP2p: Boolean(viaP2p), peerHint: typeof peer === "string" && /^[a-f0-9]{16}$/.test(peer) ? peer : null, ssh: viaSsh ? ssh : null, targetUser: typeof targetUser === "string" && /^[A-Za-z0-9_][A-Za-z0-9._\\-]{0,63}$/.test(targetUser) ? targetUser : null, state: "sending", error: null, aborted: false, route: null });
		void this.sendLoop(t);
		return this.status(id);
	}
	async sendLoop(t) {
		const steps = [];
		if (t.targets.length) steps.push((x) => this.pump(x, (o, b) => this.putWire(x, o, b)));
		if (t.viaP2p) steps.push((x) => this.pump(x, (o, b) => this.p2p.put(x, o, b), "p2p"));
		if (t.ssh) steps.push((x) => this.ssh.send(x));
		try {
			for (const step of steps) {
				const r = await step(t);
				if (r !== "unreachable") return;
			}
			if (!t.aborted && t.state === "sending") { t.state = "error"; t.error = "target-unreachable"; }
		} finally { this.p2p?.close?.(t); }
	}
	/** Sends chunks with `put` until done. "unreachable": this route cannot connect (3 failures before any chunk got through, else 6). */
	async pump(t, put, route) {
		let failures = 0, progressed = false;
		while (!t.aborted && t.state === "sending") {
			try {
				const { fd } = this.openSource(t.path, t.identity);
				try {
					for (let first = true; !t.aborted && (first || t.offset < t.size); first = false) {
						const n = Math.min(this.limits.chunkBytes, t.size - t.offset), buf = Buffer.alloc(n);
						for (let got = 0; got < n; ) { const r = readSync(fd, buf, got, n - got, t.offset + got); if (r <= 0) fail(409, "file-changed"); got += r; }
						const reply = await put(t.offset, sealChunk(t.key, t.id, t.offset, t.size, buf));
						if (reply.status === 409 && Number.isSafeInteger(reply.offset)) { t.offset = reply.offset; first = true; continue; }
						if (reply.status !== 200) { const e = new Error(reply.error ?? "target-refused"); e.code = reply.error ?? "target-refused"; e.permanent = reply.status >= 400 && reply.status < 500; throw e; }
						t.offset = reply.offset; failures = 0; progressed = true;
						if (route) t.route = route;
						if (reply.done) { t.state = "done"; return "done"; }
					}
				} finally { closeSync(fd); }
			} catch (e) {
				if (t.aborted) return "stop";
				if (e?.permanent || e?.status) { t.state = "error"; t.error = e.code ?? "transfer-failed"; return "stop"; }
				// A dropped link: wait and ask again from where the target is; give up on this route after a minute of nothing
				// (three tries when nothing ever got through: the next route is better than waiting).
				failures += 1;
				if (failures >= (progressed ? 6 : 3)) return "unreachable";
				await new Promise((r) => setTimeout(r, this.retryMs));
			}
		}
		return "stop";
	}
	/** One sealed chunk to the first target address that answers. */
	putWire(t, offset, body) {
		const tries = t.targets.map((tg) => () => new Promise((resolve, reject) => {
			const req = this.request({ host: tg.host, port: tg.port, method: "PUT", path: `${t.mount}/api/transfer-wire/${t.id}?offset=${offset}`, agent: false, timeout: 30_000, headers: { "content-type": "application/octet-stream", "content-length": body.length } }, (res) => {
				const parts = []; let size = 0;
				res.on("data", (c) => { size += c.length; if (size <= 4096) parts.push(c); });
				res.on("end", () => { let j = {}; try { j = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { /* not JSON */ } t.route = tg.kind; resolve({ status: res.statusCode ?? 0, ...j }); });
				res.on("error", reject);
			});
			req.on("timeout", () => req.destroy(new Error("timeout")));
			req.on("error", reject);
			req.end(body);
		}));
		return (async () => { let last; for (const go of tries) { try { return await go(); } catch (e) { last = e; } } throw last ?? new Error("no-target"); })();
	}

	// ── target ────────────────────────────────────────────────────────────────────────────────
	uniqueTarget(name) {
		if (isProtectedPath(this.receiveDir)) fail(403, "path-protected");
		mkdirSync(this.receiveDir, { recursive: true, mode: 0o700 });
		const taken = new Set(readdirSync(this.receiveDir));
		const ext = extname(name), stem = ext ? name.slice(0, -ext.length) : name;
		for (let i = 1; i < 1000; i++) { const n = i === 1 ? name : `${stem} (${i})${ext}`; if (!taken.has(n)) return n; }
		return fail(409, "name-taken");
	}
	/** Step 2 on the target (both ways): reserves the file name, the staging file and the disk space. */
	receive({ id, name, size, sha256, key, ssh }) {
		this.reserve(id); // T-204: before the id becomes part of the staging file's path
		if (!Number.isSafeInteger(size) || size < 0) fail(400, "bad-size");
		if (size > this.limits.maxBytes) fail(413, "file-too-large");
		if (typeof sha256 !== "string" || !HASH.test(sha256)) fail(400, "bad-sha256");
		const clean = safeName(name);
		const transferKey = key == null ? null : keyOf(key);
		const finalName = this.uniqueTarget(clean);
		const needed = size + this.limits.diskReserveBytes;
		if (this.freeBytes(this.receiveDir) < needed || (ssh === true && this.freeBytes(this.home) < needed)) fail(507, "disk-full");
		const stage = join(this.receiveDir, `.dsh-${id}.part`);
		const fd = openSync(stage, F.O_RDWR | F.O_CREAT | F.O_EXCL | (F.O_NOFOLLOW ?? 0), 0o600);
		const stageStat = fstatSync(fd);
		if (!isStillAt(stage, stageStat)) { closeSync(fd); removeCreatedEntry(stage, stageStat); fail(403, "path-protected"); }
		let sshStage = null;
		if (ssh === true) { // T-272 route 4: a place for scp to put the file, in the login home (relative path on the other computer)
			try {
				const dir = join(this.home, SSH_INBOX);
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				if (!lstatSync(dir).isDirectory()) fail(409, "ssh-inbox-unusable");
				sshStage = join(dir, `${id}.part`);
			} catch (e) { closeSync(fd); unlinkOwned(stage, stageStat); throw e; }
		}
		const t = this.add({ id, role: "target", name: finalName, size, sha256, offset: 0, state: "receiving", key: transferKey, stage, stageStat, fd, sshStage, badTags: new Map(), blocked: new Set() });
		return { id: t.id, name: t.name, offset: 0, folder: this.receiveDir, ...(ssh === true ? { user: this.sshLocalUser() || undefined } : {}) };
	}
	closeSink(t) { if (t.fd !== undefined) { try { closeSync(t.fd); } catch { /* closed */ } t.fd = undefined; } }
	discard(t) { this.closeSink(t); if (t.role === "target" && t.state !== "done" && t.stage) { unlinkOwned(t.stage, t.stageStat); if (t.sshStage) { try { unlinkSync(t.sshStage); } catch { /* gone */ } } } }
	/** Appends `buf` at `offset`; the offset must be where the file ends now. Finishes (hash, rename) at the last byte. */
	append(t, offset, buf) {
		if (t.state === "done") return { offset: t.size, done: true };
		if (t.state !== "receiving") fail(409, "transfer-closed");
		if (offset !== t.offset) return { status: 409, offset: t.offset };
		if (offset + buf.length > t.size) fail(400, "past-the-end");
		for (let w = 0; w < buf.length; ) { const n = writeSync(t.fd, buf, w, buf.length - w, offset + w); if (n <= 0) fail(507, "disk-full"); w += n; }
		t.offset += buf.length;
		if (t.offset < t.size) return { offset: t.offset, done: false };
		return this.finish(t);
	}
	finish(t) {
		try {
			const st = fstatSync(t.fd);
			if (st.nlink !== 1 || !sameFile(lstatSync(t.stage), st) || !isStillAt(t.stage, st)) fail(409, "file-changed");
			const sha = st.size === t.size ? this.hashFd(t.fd, t.size) : null;
			if (sha !== t.sha256 || !sameIdentity(identityOf(st), identityOf(fstatSync(t.fd)))) { t.state = "error"; t.error = "checksum-mismatch"; this.discard(t); fail(422, "checksum-mismatch"); }
			// link + unlink: never replaces a file that appeared in the meantime.
			let name = t.name;
			for (let i = 0; i < 50; i++) {
				const dest = join(this.receiveDir, name);
				if (isProtectedPath(dest)) fail(403, "path-protected");
				try { linkSync(t.stage, dest); } catch (e) {
					if (e.code !== "EEXIST" || i === 49) throw e;
					name = this.uniqueTarget(t.name);
					continue;
				}
				if (!sameFile(lstatSync(dest), st) || !isStillAt(dest, st)) {
					removeCreatedEntry(dest, st);
					fail(409, "file-changed");
				}
				break;
			}
			unlinkOwned(t.stage, st); this.closeSink(t); t.name = name; t.state = "done";
			return { offset: t.size, done: true, name };
		} catch (e) { if (t.state === "receiving") { t.state = "error"; t.error = e.code ?? "write-failed"; this.discard(t); } throw e; }
	}
	/**
	 * T-272 route 4: scp has put the whole file in the inbox; check it and move it into the received folder. Size first, then the
	 * SHA-256 of the whole file against the one the source fixed (finish()); a mismatch deletes both copies. Idempotent once done.
	 */
	finishSsh(id) {
		const t = this.need(id, "target");
		if (t.state === "done") return { offset: t.size, done: true, name: t.name };
		if (!t.sshStage || t.state !== "receiving") fail(409, "ssh-not-expected");
		let input;
		try {
			input = openSync(t.sshStage, F.O_RDONLY | (F.O_NOFOLLOW ?? 0) | (F.O_NONBLOCK ?? 0));
		} catch (err) { if (err.code === "ENOENT") fail(409, "ssh-file-missing"); throw err; }
		try {
			const st = fstatSync(input);
			if (!st.isFile() || st.nlink !== 1 || !isStillAt(t.sshStage, st)) fail(409, "ssh-inbox-unusable");
			if (st.size !== t.size) fail(422, "checksum-mismatch");
			copyTransferBytes(input, t.fd, t.size);
			if (!sameIdentity(identityOf(st), identityOf(fstatSync(input)))) fail(422, "checksum-mismatch");
			t.offset = t.size;
			unlinkSync(t.sshStage);
			return this.finish(t);
		} catch (err) {
			t.state = "error"; t.error = err.code ?? "write-failed";
			this.discard(t);
			throw err;
		} finally { closeSync(input); }
	}
	/** Bridged: the phone's chunk over its own session. */
	putIn(id, offset, buf) { return this.append(this.need(id, "target"), offset, buf); }
	/**
	 * Direct: a sealed chunk from the other computer, sent from address `from`. Only a chunk that opens with the key
	 * changes anything. T-204a: the id is in clear on the LAN, so a chunk that does not open never ends the transfer (it
	 * ends by success, the phone's cancel or expiry); an address that sent `badTags` of them within `badTagWindowMs` is
	 * refused (429) for the rest of this transfer, and every other address keeps working.
	 */
	wire(id, offset, sealed, from = "") {
		if (!ID.test(String(id))) fail(404, "transfer-not-found");
		const t = this.items.get(id);
		if (!t || t.role !== "target" || !t.key || t.state === "error") fail(404, "transfer-not-found");
		this.need(id, "target"); // Wire calls must also enforce the lifetime of the transfer key.
		const who = sourceKey(from);
		if (t.blocked.has(who)) fail(429, "too-many-bad-tags");
		if (!Number.isSafeInteger(offset) || offset < 0 || offset > t.size) fail(400, "bad-offset");
		const plain = openChunk(t.key, id, offset, t.size, sealed);
		if (!plain) { this.noteBadTag(t, who); fail(403, "bad-tag"); }
		return this.append(t, offset, plain);
	}
	/** True when `from` is refused for transfer `id`: the route answers 429 before it reads the body. */
	wireRefused(id, from) {
		const t = ID.test(String(id)) ? this.items.get(id) : undefined;
		return Boolean(t?.blocked?.has(sourceKey(from)));
	}
	noteBadTag(t, who) {
		const now = this.now(), since = now - this.limits.badTagWindowMs;
		const hits = (t.badTags.get(who) ?? []).filter((at) => at > since);
		hits.push(now);
		t.badTags.delete(who);
		if (hits.length >= this.limits.badTags) t.blocked.add(who); else t.badTags.set(who, hits);
		// Bounded memory: many addresses (IPv6 lets one machine hold plenty) evict the oldest entries first.
		for (const m of [t.badTags, t.blocked]) while (m.size > this.limits.badSources) m.delete(m.keys().next().value);
	}
	status(id) {
		const t = this.need(id);
		return { id: t.id, role: t.role, state: t.state, offset: t.offset, size: t.size, name: t.name, ...(t.route ? { route: t.route } : {}), ...(t.needsFinish ? { needsFinish: true } : {}), ...(t.error ? { error: t.error } : {}) };
	}
	cancel(id) {
		const t = this.items.get(id);
		if (!t) return { ok: true };
		t.aborted = true; t.state = "cancelled"; this.discard(t); this.items.delete(id);
		return { ok: true };
	}
}

/** Copy exactly the declared bytes between already-opened files, including short reads and writes. */
export function copyTransferBytes(input, output, size) {
	const buf = Buffer.allocUnsafe(Math.min(size, TRANSFER_LIMITS.chunkBytes));
	for (let pos = 0; pos < size; ) {
		const n = readSync(input, buf, 0, Math.min(buf.length, size - pos), pos);
		if (!n) fail(409, "file-changed");
		for (let w = 0; w < n; ) {
			const written = writeSync(output, buf, w, n - w, pos + w);
			if (!written) fail(507, "disk-full");
			w += written;
		}
		pos += n;
	}
}

function freeBytesAt(path) { try { const s = statfsSync(path); return s.bavail * s.bsize; } catch { return Infinity; } }
