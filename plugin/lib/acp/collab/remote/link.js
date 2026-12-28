/**
 * 协同 H3 (T-390, design H3.zh-CN.md §2, §6, §8): how this computer (A) talks to and moves bundles to a computer of a
 * remote seat (B), over the computer-to-computer link of T-94 (lib/peer/index.js).
 *
 * Routes, always in this order, the first that opens is used for the whole call or transfer:
 *   lan    B's LAN addresses from its pairing link
 *   vnet   the address the user typed for B (a virtual network such as Tailscale)
 *   p2p    a direct WebRTC channel (signalled through the relay, which carries no data)
 *   ssh    bundles only: the user's own `scp` to the ~/.ssh/config alias chosen for B (lib/host-transfer-ssh.js rules)
 *   relay  our paid relay: messages as before (D96), bundles only on a declared transfer connection under the account's
 *          one transfer lease (./relay-lease.js; on whichever of our relays B's room is on, the Hong Kong node included),
 *          at most 8 MiB a bundle, one relay transfer at a time on this computer
 *
 * Messages (a turn, a poll) reuse ONE open session per computer (closed after a minute of nothing). A bundle moves in
 * chunks of 192 KiB over one session; an interrupted transfer starts again where B says it is.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELAY_MESSAGE_MAX } from "../../../peer/index.js";
import { BUNDLE_LIMITS, sha256File } from "./bundle.js";

export const ROUTES = Object.freeze(["lan", "vnet", "p2p", "ssh", "relay"]);
const VIA = { lan: "lan", vnet: "address", p2p: "p2p", relay: "relay" }; // lib/peer/index.js names
export const CHUNK = 192 * 1024;
const IDLE_MS = 60_000;
const fail = (code, status = 502) => Object.assign(new Error(code), { code, status });
const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
const SSH_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

async function readAll(res, cap) {
	const parts = [];
	let n = 0;
	for (const r = res.body.getReader(); ; ) {
		const { value, done } = await r.read();
		if (done) break;
		n += value.length;
		if (n > cap) throw fail("peer-too-large");
		parts.push(Buffer.from(value));
	}
	return Buffer.concat(parts);
}

/**
 * `peers`: lib/peer/index.js (`open(id, {via, transfer})`, `info(id)`). `lease`: ./relay-lease.js. `base`: the API
 * prefix on B (`/m/api` or `/api`). `spawn`: test seam for scp.
 */
export function createLink({ peers, lease = null, base = "/api", spawn = nodeSpawn, timeoutMs = 15_000, onRoute = () => {} } = {}) {
	const open = new Map(); // peer id -> { session, via, timer }
	let relayQueue = Promise.resolve();
	let relayWaiting = 0;
	const path = (sub) => `${base}/agents/collab-remote${sub}`;

	function routesOf(id) {
		const p = peers.info?.(id);
		if (!p) return [];
		const out = [];
		if (p.lan?.length) out.push("lan");
		if (p.address) out.push("vnet");
		if (p.relays?.length) out.push("p2p");
		if (p.ssh && SSH_ALIAS.test(p.ssh)) out.push("ssh");
		if (p.relays?.length) out.push("relay");
		return out;
	}

	async function session(id) {
		const o = open.get(id);
		if (o && !o.dead) {
			clearTimeout(o.timer);
			o.timer = setTimeout(() => drop(id), IDLE_MS);
			o.timer.unref?.();
			return o;
		}
		let last = null;
		for (const r of routesOf(id)) {
			if (r === "ssh") continue; // never a message route
			try {
				const s = await peers.open(id, { via: VIA[r] });
				const entry = { session: s, via: r, timer: setTimeout(() => drop(id), IDLE_MS), dead: false };
				entry.timer.unref?.();
				open.set(id, entry);
				return entry;
			} catch (err) {
				last = err;
			}
		}
		throw fail(last?.code === "relay-needs-paid-phone" ? "remote-no-route" : "remote-offline");
	}
	function drop(id) {
		const o = open.get(id);
		if (!o) return;
		open.delete(id);
		o.dead = true;
		clearTimeout(o.timer);
		try {
			o.session.close();
		} catch {
			/* gone */
		}
	}

	async function raw(s, req, cap = 1 << 20) {
		let timer;
		const late = new Promise((_, no) => (timer = setTimeout(no, timeoutMs, fail("peer-timeout"))));
		late.catch(() => {});
		try {
			const res = await Promise.race([s.request(req), late]);
			const bytes = await Promise.race([readAll(res, cap), late]);
			return { status: res.status, bytes };
		} finally {
			clearTimeout(timer);
		}
	}
	const asJson = (r) => {
		try {
			return JSON.parse(r.bytes.toString("utf8") || "null");
		} catch {
			return null;
		}
	};

	/** A message call to B (`{ status, json, via }`); a broken session is dropped and opened once more. */
	async function call(id, method, sub, body) {
		const bytes = body === undefined ? 0 : enc(body).length;
		for (let attempt = 0; ; attempt++) {
			const o = await session(id);
			// D96: over the relay a message is at most 256 KiB, as for every computer-to-computer request.
			if (o.via === "relay" && bytes > RELAY_MESSAGE_MAX) throw fail("peer-too-large", 413);
			try {
				const r = await raw(o.session, { method, path: path(sub), headers: body === undefined ? {} : { "content-type": "application/json" }, ...(body === undefined ? {} : { body: enc(body) }) });
				return { status: r.status, json: asJson(r), via: o.via };
			} catch (err) {
				drop(id);
				if (attempt >= 1) throw fail("remote-offline");
			}
		}
	}

	// ── bundles ──────────────────────────────────────────────────────────────────────────────────────────────────
	/** One relay transfer at a time on this computer; `onState({state: "queued", place})` while waiting. */
	function relaySlot(onState) {
		const ahead = relayWaiting++;
		if (ahead > 0) onState({ state: "queued", place: ahead, via: "relay" });
		let release;
		const gate = new Promise((r) => (release = r));
		const prev = relayQueue;
		relayQueue = relayQueue.then(() => gate);
		return prev.then(() => () => {
			relayWaiting--;
			release();
		});
	}

	/**
	 * A session for moving bytes over route [r]; `close()` gives back what it took (the relay lease). Over the relay:
	 * the relays B's room is on, in its order (Hong Kong first, D87), each under a lease for that relay node.
	 */
	async function byteSession(id, r, size, onState) {
		if (r !== "relay") return { session: await peers.open(id, { via: VIA[r] }), close: (s) => s.close() };
		if (size > BUNDLE_LIMITS.relayMaxBytes) throw fail("bundle-too-large-for-relay", 413);
		const info = peers.relayInfo?.(id);
		if (!lease || !info?.ticket) throw fail("relay-needs-paid-phone", 402);
		const free = await relaySlot(onState);
		let last = null;
		for (const url of info.urls ?? [info.url]) {
			let held = null;
			try {
				held = await lease.hold({ relayUrl: url, room: info.room, ticket: () => peers.relayInfo?.(id)?.ticket, onQueued: (place) => onState({ state: "queued", place, via: "relay" }) });
				const s = await peers.open(id, { via: "relay", transfer: { lease: held.proof?.() ?? held.holder, url } });
				return { session: s, close: (x) => (x.close(), held.release(), free()) };
			} catch (err) {
				held?.release();
				last = err;
				if (err.status === 402 || err.code === "transfer-queue-timeout") break;
			}
		}
		free();
		throw last ?? fail("remote-no-route");
	}

	async function pushOver(id, r, blob, onState) {
		if (r === "ssh") return pushSsh(id, blob, onState);
		const bs = await byteSession(id, r, blob.size, onState);
		try {
			onState({ state: "sending", via: r, done: 0, size: blob.size });
			const fd = openSync(blob.path, "r");
			try {
				let offset = 0;
				for (let guard = 0; offset < blob.size || (blob.size === 0 && guard === 0); guard++) {
					if (guard > 4 * Math.ceil(blob.size / CHUNK) + 8) throw fail("transfer-stuck");
					const n = Math.min(CHUNK, blob.size - offset);
					const buf = Buffer.alloc(n);
					readSync(fd, buf, 0, n, offset);
					const res = await raw(bs.session, { method: "PUT", path: path(`/blob/${blob.id}?offset=${offset}&size=${blob.size}&sha=${blob.sha256}`), headers: { "content-type": "application/octet-stream" }, body: buf });
					const j = asJson(res);
					if (res.status !== 200) throw fail(j?.error ?? "transfer-failed", res.status);
					offset = Number(j.offset);
					onState({ state: "sending", via: r, done: offset, size: blob.size });
					if (blob.size === 0) break;
				}
			} finally {
				closeSync(fd);
			}
			return r;
		} finally {
			bs.close(bs.session);
		}
	}

	async function pullOver(id, r, blob, dest, onState) {
		if (r === "ssh") return pullSsh(id, blob, dest, onState);
		const bs = await byteSession(id, r, blob.size, onState);
		try {
			const fd = openSync(dest, "w", 0o600);
			try {
				for (let offset = 0; offset < blob.size; ) {
					const res = await raw(bs.session, { method: "GET", path: path(`/blob/${blob.id}?offset=${offset}&length=${CHUNK}`) }, CHUNK + 1024);
					if (res.status !== 200 || res.bytes.length === 0) throw fail(asJson(res)?.error ?? "transfer-failed", res.status);
					writeSync(fd, res.bytes, 0, res.bytes.length, offset);
					offset += res.bytes.length;
					onState({ state: "receiving", via: r, done: offset, size: blob.size });
				}
			} finally {
				closeSync(fd);
			}
			return r;
		} finally {
			bs.close(bs.session);
		}
	}

	function scp(args) {
		return new Promise((resolve) => {
			let err = "";
			let child;
			try {
				child = spawn("scp", ["-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "--", ...args], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
			} catch {
				return resolve("ssh-not-installed");
			}
			child.stderr?.on("data", (d) => (err.length < 2048 ? (err += d) : null));
			child.on("error", (e) => resolve(e?.code === "ENOENT" ? "ssh-not-installed" : "ssh-failed"));
			child.on("close", (code) => resolve(code === 0 ? null : "ssh-failed"));
		});
	}
	async function pushSsh(id, blob, onState) {
		const alias = peers.info?.(id)?.ssh;
		onState({ state: "sending", via: "ssh", done: 0, size: blob.size });
		const bad = await scp([blob.path, `${alias}:.dsh-incoming/${blob.id}.part`]);
		if (bad) throw fail(bad);
		const r = await call(id, "POST", `/blob/${blob.id}/ssh`, { size: blob.size, sha256: blob.sha256 });
		if (r.status !== 200) throw fail(r.json?.error ?? "transfer-failed", r.status);
		onState({ state: "sending", via: "ssh", done: blob.size, size: blob.size });
		return "ssh";
	}
	async function pullSsh(id, blob, dest, onState) {
		const alias = peers.info?.(id)?.ssh;
		const r = await call(id, "POST", `/blob/${blob.id}/ssh-out`, {});
		if (r.status !== 200 || typeof r.json?.path !== "string" || !/^\.dsh-incoming\/[0-9a-f]{32}\.out$/.test(r.json.path)) throw fail(r.json?.error ?? "transfer-failed", r.status);
		const bad = await scp([`${alias}:${r.json.path}`, dest]);
		if (bad) throw fail(bad);
		onState({ state: "receiving", via: "ssh", done: blob.size, size: blob.size });
		return "ssh";
	}

	/** Moves [blob] along the first route that works. Returns the route. A refusal by B (4xx) is not retried elsewhere. */
	async function move(id, blob, dir, onState, dest) {
		let last = null;
		for (const r of routesOf(id)) {
			try {
				const via = dir === "push" ? await pushOver(id, r, blob, onState) : await pullOver(id, r, blob, dest, onState);
				onRoute(id, via);
				return via;
			} catch (err) {
				if (err.status >= 400 && err.status < 500 && !["relay-needs-paid-phone", "bundle-too-large-for-relay"].includes(err.code)) throw err;
				last = err;
			}
		}
		throw fail(last?.code === "bundle-too-large-for-relay" || last?.code === "relay-needs-paid-phone" ? last.code : "remote-no-route", last?.status ?? 502);
	}

	return {
		routesOf,
		call,
		push: (id, blob, onState = () => {}) => move(id, blob, "push", onState),
		/** Fetches B's result bundle into a new temporary file: `{ path, via }` (the caller removes it). */
		async pull(id, blob, onState = () => {}) {
			const dir = mkdtempSync(join(tmpdir(), "dsh-collab-in-"));
			const dest = join(dir, "result.bundle");
			try {
				const via = await move(id, blob, "pull", onState, dest);
				if (statSync(dest).size !== blob.size || sha256File(dest) !== blob.sha256) throw fail("bundle-tampered", 422);
				return { path: dest, via, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
			} catch (err) {
				rmSync(dir, { recursive: true, force: true });
				throw err;
			}
		},
		drop,
		dispose: () => [...open.keys()].forEach(drop),
	};
}
