/**
 * T-371 (D130): scan one computer, connect every computer it is mutually paired with (T-94).
 *
 * The scanned computer (A) never pairs on anyone's behalf. It only does two things for a phone paired with it:
 *   1. `introduce`: lists the computers mutually paired with A (A paired on B, and B paired on A as a computer:
 *      `back`, checked over the A→B link and remembered) with what the phone needs to reach each one itself:
 *      name, public key, room, LAN addresses, relays. Bound to the phone's nonce and the phone's id on A.
 *   2. `vouch`: for the computers the user ticked, a token signed with A's Ed25519 room key naming this computer
 *      (`to`), the phone's new device key for it (`key`), the phone's id on A, a short expiry and the roster (every
 *      computer of this batch, A included). The phone presents it in its first handshake with B.
 * B (its own IntroGate) checks the token against its own peers.json: the signer must be a computer B paired with
 * (room = hash of the Ed25519 key, id = fingerprint of the X25519 key), `to` must be B and `key` the key that just
 * passed Noise. Only then a request waits on B's screen ("配对这台手机吗"), at most MAX_PENDING at a time; the phone
 * is told "busy" and retries until the owner pairs or refuses it there. A stranger, a forged, altered or expired token,
 * a token for another key or another computer, or a phone removed before, never reaches the screen.
 *
 * Removal: when the owner removes a phone on any computer of the group, that computer signs a drop note for every
 * other computer of the roster and sends it over its own link (T-94) when there is one, else as a sealed box through
 * the relay's small-message path (`/v1/guest/<room>/answer`, opaque to the relay, opened only with the target's
 * X25519 key), and keeps retrying (persisted outbox) until it gets through. A computer accepts a note from a
 * computer it paired with, or from one the roster (signed by a computer it paired with) names: so it works while A
 * sleeps. The phone's key and its group are then refused for good on that computer (tombstones).
 *
 * The relay sees a room id and ciphertext, never a key it could use, never a peer's key it could swap: every key the
 * phone uses came over A's Noise session, which the phone pinned when it scanned A.
 *
 * Stored in `<state>/relay/intro.json` (0600): groups (device id → who introduced it, the phone's id there, the
 * roster), `back` ids, tombstones and the outbox. Pending requests live in memory only.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aeadDecrypt, aeadEncrypt, b64u, ed25519Sign, ed25519Verify, hex, randomBytesU8, sha256, x25519Dh, x25519Generate } from "../relay/crypto.js";

/** Protocol feature name (lib/protocol.js, dsh-mobile-app/lib/plugin_protocol.dart). Without it: one scan per computer. */
export const INTRO_FEATURE = "scan-once";
export const VOUCH_TTL_MS = 10 * 60_000;
export const PENDING_TTL_MS = 10 * 60_000;
export const MAX_PENDING = 5;
/** Audit 2026-12-23: of those, at most this many from one introducing computer, and one per phone (the newest). */
export const MAX_PENDING_PER_FROM = 3;
export const MAX_ROSTER = 8;
export const OUTBOX_TTL_MS = 7 * 24 * 60 * 60_000;
const MAX_TOMBSTONES = 256;
/** Audit 2026-12-23: removal records one introducing computer may hold, so one group's flood never evicts another's. */
const MAX_TOMBSTONES_PER_FROM = 64;
const VOUCH_TAG = "DSH-VOUCH/1\n";
const NOTE_TAG = "DSH-DROP/1\n";
const SEAL_TAG = "DSH-PEER-NOTE/1";
const SEAL_MAGIC = [0xd5, 0x4e];
const enc = new TextEncoder();
const dec = new TextDecoder();

export const fingerprintOf = (pub) => hex(sha256(pub)).slice(0, 16);
export const roomOfEd = (edPub) => hex(sha256(edPub).subarray(0, 16));
const FP_RE = /^[0-9a-f]{16}$/;
const ROOM_RE = /^[0-9a-f]{32}$/;
const isKey = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{43}$/.test(s);
const groupKey = (g) => `${g.from}:${g.phone}`;
/** As DeviceStore does (lib/relay/devices.js): the name is shown on this screen, whoever signed it. */
const cleanName = (s, fallback = "Phone") => {
	const name = String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40).trim();
	return name === "" ? fallback : name;
};

/** `b64u(json).b64u(sig)`; the signature covers tag + the JSON bytes exactly as sent. */
export function signBlob(edPriv, tag, body) {
	const json = enc.encode(JSON.stringify(body));
	return `${b64u.enc(json)}.${b64u.enc(ed25519Sign(edPriv, new Uint8Array([...enc.encode(tag), ...json])))}`;
}
/** The body when its `e` (Ed25519 key) signed it; null for anything else. */
export function openBlob(token, tag) {
	try {
		if (typeof token !== "string" || token.length > 6000) return null;
		const [a, s, extra] = token.split(".");
		if (!a || !s || extra !== undefined) return null;
		const json = b64u.dec(a);
		const body = JSON.parse(dec.decode(json));
		if (!body || typeof body !== "object" || !isKey(body.e)) return null;
		return ed25519Verify(b64u.dec(body.e), new Uint8Array([...enc.encode(tag), ...json]), b64u.dec(s)) ? body : null;
	} catch {
		return null;
	}
}

/** Sealed box for one computer's X25519 key, for the relay's small-message path. */
export function sealFor(pk, body) {
	const eph = x25519Generate();
	const key = sha256(enc.encode(SEAL_TAG), x25519Dh(eph.priv, pk), eph.pub, pk);
	const ct = aeadEncrypt(key, 0, enc.encode(SEAL_TAG), enc.encode(JSON.stringify(body)));
	return b64u.enc(new Uint8Array([...SEAL_MAGIC, ...eph.pub, ...ct]));
}
export function openSealed(x, d) {
	try {
		const box = b64u.dec(d);
		if (box.length < 2 + 32 + 16 || box[0] !== SEAL_MAGIC[0] || box[1] !== SEAL_MAGIC[1]) return null;
		const ephPub = box.subarray(2, 34);
		const key = sha256(enc.encode(SEAL_TAG), x25519Dh(x.priv, ephPub), ephPub, x.pub);
		return JSON.parse(dec.decode(aeadDecrypt(key, 0, enc.encode(SEAL_TAG), box.subarray(34))));
	} catch {
		return null;
	}
}

const cleanRoster = (r) =>
	Array.isArray(r) && r.length >= 2 && r.length <= MAX_ROSTER + 1 && r.every((x) => FP_RE.test(x?.i) && ROOM_RE.test(x?.r) && isKey(x?.k)) ? r.map(({ i, r: room, k }) => ({ i, r: room, k })) : null;
const unionRoster = (a = [], b = []) => {
	const out = [...a];
	for (const x of b) if (!out.some((y) => y.i === x.i)) out.push(x);
	return out.slice(0, 4 * MAX_ROSTER);
};

/** The other computers this one paired with (lib/peer/index.js keeps them; read fresh, never cached). */
export function readPeers(dir) {
	try {
		const raw = JSON.parse(readFileSync(join(dir, "peers.json"), "utf8"));
		return raw?.v === 1 && Array.isArray(raw.peers) ? raw.peers.filter((p) => FP_RE.test(p?.id) && ROOM_RE.test(p?.room) && isKey(p?.pk)) : [];
	} catch {
		return [];
	}
}
const signerIsPeer = (dir, body) => {
	if (!FP_RE.test(body?.from)) return null;
	const room = roomOfEd(b64u.dec(body.e));
	return readPeers(dir).find((p) => p.id === body.from && p.room === room && fingerprintOf(b64u.dec(p.pk)) === p.id) ?? null;
};

/**
 * A note from a computer this one never paired with: its `vouch` must be a token from the group's own introducer (a
 * computer this one paired with) whose roster names the sender (by id and room) and this computer.
 */
function vouchedSibling(dir, n, group, selfFp) {
	const v = openBlob(n.vouch, VOUCH_TAG);
	if (!v || v.t !== "vouch" || v.from !== group.from || v.phone !== group.phone || !signerIsPeer(dir, v)) return false;
	const roster = cleanRoster(v.roster);
	const room = roomOfEd(b64u.dec(n.e));
	return roster !== null && roster.some((x) => x.i === n.from && x.r === room) && roster.some((x) => x.i === selfFp);
}

export class IntroGate {
	/** `devices`: the DeviceStore this gate belongs to (it revokes through it). */
	constructor({ dir, devices, now = Date.now, log = () => {} }) {
		this.dir = dir;
		this.file = join(dir, "intro.json");
		this.devices = devices;
		this.now = now;
		this.log = log;
		this.pending = new Map(); // key fingerprint → request
		this.state = { v: 1, groups: {}, back: {}, tomb: { keys: [], groups: [] }, outbox: [] };
		/** Set by lib/routes/pairing.js: `{ direct(to, note) → Promise<boolean>, relay(to, box) → Promise<boolean> }`. */
		this.transport = null;
		/** Set by lib/routes/pairing.js: forgets a dropped device's push registrations. */
		this.onDropped = null;
		this.timer = null;
		try {
			const raw = JSON.parse(readFileSync(this.file, "utf8"));
			const rec = (list) => (Array.isArray(list) ? list.map((x) => (typeof x === "string" ? { k: x, by: "" } : x)).filter((x) => typeof x?.k === "string") : []);
			if (raw?.v === 1) this.state = { ...this.state, ...raw, tomb: { keys: rec(raw.tomb?.keys), groups: rec(raw.tomb?.groups) }, outbox: Array.isArray(raw.outbox) ? raw.outbox : [] };
		} catch {
			/* nothing yet */
		}
	}
	#save() {
		try {
			mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			const tmp = `${this.file}.${process.pid}.tmp`;
			writeFileSync(tmp, `${JSON.stringify(this.state)}\n`, { mode: 0o600 });
			renameSync(tmp, this.file);
			try {
				chmodSync(this.file, 0o600);
			} catch {
				/* Windows */
			}
		} catch (e) {
			this.log(`relay: intro.json could not be saved (${e?.code ?? e?.message ?? e})`);
		}
	}
	/**
	 * A removal record, kept per introducing computer (`by`): over its share, that computer's oldest goes; over the
	 * total, the oldest of the computer holding the most. So records of one group never push out another's.
	 */
	static #add(list, k, by) {
		if (list.some((x) => x.k === k)) return list;
		let out = [...list, { k, by }];
		const mine = out.filter((x) => x.by === by);
		if (mine.length > MAX_TOMBSTONES_PER_FROM) out = out.filter((x) => x !== mine[0]);
		while (out.length > MAX_TOMBSTONES) {
			const count = new Map();
			for (const x of out) count.set(x.by, (count.get(x.by) ?? 0) + 1);
			const most = [...count].sort((p, q) => q[1] - p[1])[0][0];
			out = out.filter((x) => x !== out.find((y) => y.by === most));
		}
		return out;
	}
	#tomb(keyFp, group, by = group?.from ?? "") {
		const t = this.state.tomb;
		if (keyFp) t.keys = IntroGate.#add(t.keys, keyFp, by);
		if (group) t.groups = IntroGate.#add(t.groups, groupKey(group), by);
	}
	tombstoned(keyFp, group) {
		return this.state.tomb.keys.some((x) => x.k === keyFp) || (group ? this.state.tomb.groups.some((x) => x.k === groupKey(group)) : false);
	}
	#sweep() {
		const t = this.now();
		for (const [k, r] of this.pending) if (r.expiresAt <= t) this.pending.delete(k);
	}

	// ── on the scanned computer (A) ──
	backOf(peerId) {
		return this.state.back[peerId] ?? null;
	}
	setBack(peerId, selfId) {
		if (!FP_RE.test(selfId ?? "") || this.state.back[peerId] === selfId) return;
		this.state.back = { ...this.state.back, [peerId]: selfId };
		this.#save();
	}
	/**
	 * Tokens for the computers the phone ticked. `self`: A's identity; `peers`: the mutual ones (raw peers.json rows);
	 * `phone`: {id, name} on A; `items`: [{id, key}] from the phone. Ids that are not mutual peers are left out.
	 */
	vouch({ self, peers, phone, items }) {
		const chosen = [];
		for (const it of Array.isArray(items) ? items.slice(0, MAX_ROSTER) : []) {
			const p = peers.find((x) => x.id === it?.id);
			if (p && isKey(it.key) && !chosen.some((c) => c.p.id === p.id)) chosen.push({ p, key: fingerprintOf(b64u.dec(it.key)) });
		}
		if (chosen.length === 0) return [];
		const selfFp = fingerprintOf(self.x.pub);
		const roster = [{ i: selfFp, r: self.roomId, k: b64u.enc(self.x.pub) }, ...chosen.map(({ p }) => ({ i: p.id, r: p.room, k: p.pk }))];
		const exp = this.now() + VOUCH_TTL_MS;
		const g = this.state.groups[phone.id];
		this.state.groups = { ...this.state.groups, [phone.id]: { from: selfFp, phone: phone.id, roster: unionRoster(g?.roster, roster) } };
		this.#save();
		const e = b64u.enc(self.ed.pub);
		return chosen.map(({ p, key }) => ({ id: p.id, token: signBlob(self.ed.priv, VOUCH_TAG, { v: 1, t: "vouch", from: selfFp, e, to: p.id, key, phone: phone.id, name: cleanName(phone.name), exp, n: b64u.enc(randomBytesU8(12)), roster }) }));
	}

	// ── on an introduced computer (B) ──
	/**
	 * DeviceStore.authorize asks this for an unknown key without a pairing code. `self`: this computer's identity.
	 * null = refuse (no answer); `{ refused: "pending" }` = waiting on this screen; `{ name, group, roster }` = the
	 * owner paired it here.
	 */
	admit(pub, info, self) {
		if (!self?.x?.pub || !self.ed?.pub) return null;
		const t = openBlob(info?.intro, VOUCH_TAG);
		if (!t || t.v !== 1 || t.t !== "vouch" || !FP_RE.test(t.phone) || !FP_RE.test(t.to) || !Number.isFinite(t.exp)) return null;
		const key = fingerprintOf(pub);
		const group = { from: t.from, phone: t.phone };
		const at = this.now();
		if (t.to !== fingerprintOf(self.x.pub) || t.key !== key || t.exp <= at || t.exp > at + VOUCH_TTL_MS + 60_000) return null;
		const roster = cleanRoster(t.roster);
		if (!roster || !roster.some((x) => x.i === t.to) || !roster.some((x) => x.i === t.from)) return null;
		if (this.tombstoned(key, group)) return null;
		const issuer = signerIsPeer(this.dir, t);
		if (!issuer) return null; // not a computer this one paired with: never on the screen
		this.#sweep();
		const name = cleanName(t.name);
		const r = this.pending.get(key);
		if (r) {
			if (groupKey(r.group) !== groupKey(group)) return null;
			if (r.state === "refused") return null;
			if (r.state === "accepted") {
				this.pending.delete(key);
				return { name: r.name, group, roster, vouch: info.intro };
			}
			return { refused: "pending" };
		}
		// One waiting request per phone: a newer one (a new key, a new token) replaces the older one still waiting.
		for (const [k, x] of this.pending) if (x.state === "pending" && groupKey(x.group) === groupKey(group)) this.pending.delete(k);
		const waiting = [...this.pending.values()];
		if (waiting.length >= MAX_PENDING || waiting.filter((x) => x.from === t.from).length >= MAX_PENDING_PER_FROM) return null;
		const fromName = cleanName(issuer.name, "");
		this.pending.set(key, { key, name, from: t.from, fromName, group, state: "pending", expiresAt: at + PENDING_TTL_MS });
		this.log(`relay: 「${fromName || t.from}」介绍的手机「${name}」请求配对，等这台电脑确认`);
		return { refused: "pending" };
	}
	/** What the desktop shows: one row per phone waiting for "配对这台手机吗". */
	requests() {
		this.#sweep();
		return [...this.pending.values()].filter((r) => r.state === "pending").map(({ key, name, from, fromName, expiresAt }) => ({ key, name, from, fromName, expiresAt }));
	}
	/** The owner's answer on this screen. A refusal is for good: the key and the group are tombstoned. */
	answer(key, accept) {
		const r = this.pending.get(key);
		if (!r || r.state !== "pending") return false;
		if (accept) {
			r.state = "accepted";
			r.expiresAt = this.now() + PENDING_TTL_MS;
		} else {
			r.state = "refused";
			this.#tomb(key, r.group);
			this.#save();
		}
		return true;
	}
	/** DeviceStore: a device paired through `admit`. */
	paired(deviceId, { group, roster, vouch }) {
		this.state.groups = { ...this.state.groups, [deviceId]: { ...group, roster, vouch } };
		this.#save();
	}
	/** DeviceStore.revoke: whatever the reason, the device's group record goes. */
	forgetDevice(id) {
		if (!this.state.groups[id]) return;
		const { [id]: _gone, ...rest } = this.state.groups;
		this.state.groups = rest;
		this.#save();
	}

	// ── removal ──
	/**
	 * The owner removed `deviceId` on this computer (lib/routes/pairing.js /relay/revoke, before the revoke itself and
	 * before any key rotation): a signed drop note for every other computer of its roster, sent now and retried.
	 */
	removed(deviceId, self) {
		const g = this.state.groups[deviceId];
		const d = this.devices.devices.find((x) => x.id === deviceId);
		if (d) this.#tomb(fingerprintOf(d.pub), null);
		if (!g) return this.#save(), 0;
		this.#tomb(null, g);
		const n = this.#notify(g, self, []);
		this.#save();
		this.flush();
		return n;
	}
	#notify(g, self, skip) {
		const selfFp = fingerprintOf(self.x.pub);
		const e = b64u.enc(self.ed.pub);
		let n = 0;
		for (const to of g.roster ?? []) {
			if (to.i === selfFp || skip.includes(to.i)) continue;
			const note = signBlob(self.ed.priv, NOTE_TAG, { v: 1, t: "drop", from: selfFp, e, to: to.i, group: { from: g.from, phone: g.phone }, at: this.now(), ...(g.vouch ? { vouch: g.vouch } : {}) });
			this.state.outbox = [...this.state.outbox.filter((o) => !(o.to.i === to.i && o.group === groupKey(g))), { to, note, group: groupKey(g), until: this.now() + OUTBOX_TTL_MS }];
			n++;
		}
		return n;
	}
	/** Send what is waiting; whatever does not get through stays for the next round (every minute). */
	async flush() {
		if (this.flushing) return this.flushing;
		this.flushing = (async () => {
			const t = this.now();
			for (const o of [...this.state.outbox]) {
				if (o.until <= t) {
					this.state.outbox = this.state.outbox.filter((x) => x !== o);
					continue;
				}
				let ok = false;
				try {
					ok = (await this.transport?.direct?.(o.to, o.note)) === true;
				} catch {
					/* next path */
				}
				if (!ok) {
					try {
						ok = (await this.transport?.relay?.(o.to, sealFor(b64u.dec(o.to.k), { v: 1, note: o.note }))) === true;
					} catch {
						/* next round */
					}
				}
				if (ok) this.state.outbox = this.state.outbox.filter((x) => x !== o);
			}
			this.#save();
			this.#schedule();
		})().finally(() => (this.flushing = null));
		return this.flushing;
	}
	#schedule() {
		clearTimeout(this.timer);
		this.timer = null;
		if (this.state.outbox.length === 0) return;
		this.timer = setTimeout(() => void this.flush(), 60_000);
		this.timer.unref?.();
	}
	stop() {
		clearTimeout(this.timer);
		this.timer = null;
	}
	/** A sealed box from the relay's small-message path (connector `answer`); not ours = ignored. */
	onRelayBox(d, self) {
		if (!self?.x) return false;
		const body = openSealed(self.x, d);
		return body?.v === 1 && typeof body.note === "string" ? this.onNote(body.note, self) : false;
	}
	/**
	 * A drop note from another computer. Accepted from a computer this one paired with, or from one that the roster
	 * of a token signed by such a computer names (with this computer in it). Drops every device of that group here.
	 */
	onNote(token, self) {
		const n = openBlob(token, NOTE_TAG);
		const selfFp = self?.x?.pub ? fingerprintOf(self.x.pub) : null;
		if (!n || n.v !== 1 || n.t !== "drop" || n.to !== selfFp || !FP_RE.test(n.group?.from) || !FP_RE.test(n.group?.phone)) return false;
		if (!Number.isFinite(n.at) || n.at > this.now() + 120_000 || n.at < this.now() - OUTBOX_TTL_MS) return false;
		const group = { from: n.group.from, phone: n.group.phone };
		// Audit 2026-12-23: only for a group this computer holds, and only from one of its members: a computer this one
		// paired with that the group's roster names (id and room), or a sibling the introducer's token names.
		const mine = Object.entries(this.state.groups).filter(([, g]) => groupKey(g) === groupKey(group));
		if (mine.length === 0) return false;
		const room = roomOfEd(b64u.dec(n.e));
		const member = mine.some(([, g]) => (g.roster ?? []).some((x) => x.i === n.from && x.r === room));
		if (!((member && signerIsPeer(this.dir, n) !== null) || vouchedSibling(this.dir, n, group, selfFp))) return false;
		const already = this.tombstoned("", group);
		this.#tomb(null, group);
		const ids = new Set(mine.map(([id]) => id)); // that group's phone only: its device here
		for (const id of ids) {
			const d = this.devices.devices.find((x) => x.id === id);
			if (!d) continue;
			this.#tomb(fingerprintOf(d.pub), null);
			this.onDropped?.(id);
			this.devices.revoke(id);
			this.log(`relay: 另一台电脑移除了手机「${d.name}」，这台电脑也断开它`);
		}
		// Pass it on once to the computers of our own roster the sender may not know (another scan's batch).
		if (!already) {
			for (const [, g] of mine) this.#notify(g, self, [n.from]);
			const own = group.from === selfFp ? this.state.groups[group.phone] : null;
			if (own && !mine.some(([id]) => id === group.phone)) this.#notify(own, self, [n.from]);
		}
		this.#save();
		if (this.state.outbox.length) void this.flush();
		return true;
	}
}
