/**
 * Computer-to-computer link (T-94, plan §5.13 "跨电脑的圆桌"): this computer (the host of a team discussion) pairs
 * with another computer the way a phone does, as a device of kind "computer", over the same end-to-end encrypted
 * protocol (Noise IK + mux: lib/relay/phone.js), by the first of these that answers:
 *   address  an address the owner typed for the other computer's LAN bridge (Tailscale-style `ws://host:port`)
 *   lan      the LAN addresses in the other computer's pairing link
 *   p2p      a direct WebRTC channel (./p2p.js), signalled through the relay; for a paired computer only
 *   relay    the relay itself
 * The other computer decides what a computer device may do (lib/acp/wire.js, lib/screen-control.js): read the agents
 * allowed into the team discussion; never change a switch, never take part in screen control.
 *
 * Stored in `<state>/relay/peers.json` (mode 0600): the other computer's name, room, public key and addresses, and
 * the key this computer uses for it. No conversation, ever.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mobileRemoteStateDir } from "../auto-config.js";
import { b64u, hex, sha256, x25519Generate } from "../relay/crypto.js";
import { parsePairingUri } from "../relay/pairing.js";
import { loadWerift } from "../relay/p2p.js";
import { connectPhone } from "../relay/phone.js";
import { p2pConnect } from "./p2p.js";

/** T-271 (D96): what one message may weigh over the paid relay, either way (a request body, an answer). Files never go. */
export const RELAY_MESSAGE_MAX = 256 * 1024;
/** Relay tickets this computer holds at a time (rooms of paired computers; a handful), and how far ahead one may expire. */
const MAX_TICKETS = 16;
const TICKET_AHEAD_MS = 15 * 60_000;
/** Our own relays (the paid ones) are the only place a ticket is ever sent: `dsh.claud.ing` and its sub-domains. */
export const isPaidRelay = (url) => {
	try {
		const h = new URL(url).hostname.toLowerCase().replace(/\.+$/, "");
		return h === "dsh.claud.ing" || h.endsWith(".dsh.claud.ing");
	} catch {
		return false;
	}
};
/** A file is never a message: the path a computer device may fetch an attachment by. */
export const isFilePath = (path) => /(^|\/)attachment(\/|\?|$)/.test(String(path ?? ""));
const ticketClaims = (token) => {
	try {
		if (typeof token !== "string" || token.length > 2048 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
		const c = JSON.parse(new TextDecoder().decode(b64u.dec(token.split(".")[1])));
		return c && typeof c === "object" ? c : null;
	} catch {
		return null;
	}
};

/** An address the owner typed: `ws://host:port`, nothing more. */
export function customAddress(s) {
	try {
		const u = new URL(s);
		return u.protocol === "ws:" && !u.username && !u.password && !u.search && !u.hash && u.port && /^ws:\/\/[^/]+\/?$/.test(s) ? `ws://${u.host}` : null;
	} catch {
		return null;
	}
}
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

let peers = null;
export function peersOf(name, stun) {
	const dir = join(mobileRemoteStateDir(), "relay");
	if (peers?.dir !== dir) peers = createPeers({ dir, name, stun });
	return peers;
}

export function createPeers({ dir, name = "Computer", WebSocketImpl = globalThis.WebSocket, werift = loadWerift, stun = [], timeoutMs = 8000, paidRelay = isPaidRelay }) {
	const file = join(dir, "peers.json");
	let peers = [];
	/** room → {token, exp (ms)}: relay tickets a paid phone handed over (T-271). Memory only: never saved, gone with the process. */
	const tickets = new Map();
	const ticketFor = (room, at = Date.now()) => {
		const t = tickets.get(room);
		if (t && t.exp > at + 5000) return t.token;
		tickets.delete(room);
		return null;
	};
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (raw?.v === 1 && Array.isArray(raw.peers)) peers = raw.peers.filter((p) => typeof p?.id === "string" && typeof p.key === "string");
	} catch {
		/* none yet */
	}
	const save = () => {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(`${file}.tmp`, `${JSON.stringify({ v: 1, peers })}\n`, { mode: 0o600 });
		renameSync(`${file}.tmp`, file);
		try {
			chmodSync(file, 0o600);
		} catch {
			/* Windows */
		}
	};
	// `selfId`: the id this computer has on [p] (the fingerprint of the key it presented there): what [p] calls it.
	const view = (p) => ({ id: p.id, selfId: hex(sha256(b64u.dec(p.pub))).slice(0, 16), name: p.name, lan: p.lan, address: p.address ?? null, relay: p.relays.length > 0, createdAt: p.createdAt });

	/** A session to `p` by the first path that answers (`via` = only that one). */
	async function open(p, { otp, via, transfer } = {}) {
		const device = { priv: b64u.dec(p.key), pub: b64u.dec(p.pub) };
		const base = { room: p.room, pcPub: b64u.dec(p.pk), device, name, kind: "computer", otp, WebSocketImpl, timeoutMs };
		const tries = [];
		if (p.address) tries.push(["address", () => connectPhone({ ...base, lan: true, relayUrl: p.address })]);
		for (const url of p.lan) tries.push(["lan", () => connectPhone({ ...base, lan: true, relayUrl: url })]);
		// T-390 H3: a transfer goes on the relay its lease was taken for, and on no other.
		for (const url of transfer?.url ? p.relays.filter((u) => u === transfer.url) : p.relays) {
			if (!otp && !transfer) {
				tries.push(["p2p", async () => {
					const w = await werift();
					const sig = await connectPhone({ ...base, otp: undefined, relayUrl: url, signal: true });
					try {
						const c = await p2pConnect({ signalPhone: sig, werift: w, device, room: p.room, pcPub: base.pcPub, name, kind: "computer", timeoutMs, iceServers: stun.length ? [{ urls: stun }] : [] });
						return { request: c.request, close: () => (sig.close(), c.close()) };
					} catch (err) {
						sig.close();
						throw err;
					}
				}]);
			}
			// T-271: our paid relay admits a guest only with a ticket for that room, which only a paid phone can get. Without
			// one the relay is not tried (a free account stays on the LAN and P2P); a ticket goes only to our own relays.
			const paid = paidRelay(url), ticket = paid ? ticketFor(p.room) : null;
			if (paid && !ticket) tries.push(["relay", async () => { throw fail(402, "relay-needs-paid-phone", "no relay ticket: a paid phone has to hand one over"); }]);
			// T-390 H3: a bundle goes only on a declared transfer connection under the account's lease (lib/acp/collab/remote/).
			else if (transfer && !(paid && ticket)) tries.push(["relay", async () => { throw fail(402, "relay-needs-paid-phone", "a transfer needs our relay and a ticket"); }]);
			else tries.push(["relay", () => connectPhone({ ...base, relayUrl: url, ...(ticket ? { ticket } : {}), ...(transfer ? { transfer } : {}) })]);
		}
		let last = null;
		for (const [v, start] of tries) {
			if (via && v !== via) continue;
			try {
				const s = await start();
				// peerId: the fingerprint of the key this session was authenticated against (Noise IK pins `pcPub`), recomputed here
				// from that very key, so a caller can check which computer is really at the other end.
				return { via: v, peerId: hex(sha256(base.pcPub)).slice(0, 16), request: (req) => s.request(req), close: () => s.close() };
			} catch (err) {
				last = err;
			}
		}
		throw fail(502, "peer-unreachable", `could not reach ${p.name}${last ? ` (${String(last.message).slice(0, 120)})` : ""}`);
	}
	const find = (id) => peers.find((p) => p.id === id) ?? null;

	return {
		dir,
		list: () => peers.map(view),
		/** Pair with the computer whose pairing link (made there with kind "computer") the owner pasted here. */
		async pair(link, { address } = {}) {
			let o;
			try {
				o = parsePairingUri(String(link ?? "").trim());
			} catch (err) {
				throw fail(400, "bad-link", String(err.message));
			}
			const addr = address ? customAddress(address) : null;
			if (address && !addr) throw fail(400, "bad-address", "an address is ws://host:port");
			const key = x25519Generate();
			const p = { id: hex(sha256(o.pk)).slice(0, 16), name: o.name || "Computer", room: o.room, pk: b64u.enc(o.pk), lan: o.lan, relays: o.relays, address: addr, key: b64u.enc(key.priv), pub: b64u.enc(key.pub), createdAt: Date.now() };
			const s = await open(p, { otp: o.otp });
			s.close();
			peers = [...peers.filter((x) => x.id !== p.id), p];
			save();
			return { ...view(p), via: s.via };
		},
		/** T-390 H3: where [id] can be reached (no keys): its LAN addresses, typed address, relays and chosen SSH alias. */
		info(id) {
			const p = find(id);
			return p ? { id: p.id, name: p.name, lan: p.lan ?? [], address: p.address ?? null, relays: p.relays ?? [], ssh: p.ssh ?? null } : null;
		},
		/** T-390 H3: the paid relays (in order), room and current ticket for [id] (the relay lease needs them), or null. */
		relayInfo(id) {
			const p = find(id);
			const urls = p?.relays.filter(paidRelay) ?? [];
			return urls.length ? { url: urls[0], urls, room: p.room, ticket: ticketFor(p.room) } : null;
		},
		/** T-390 H3: the user's `~/.ssh/config` alias for [id] (bundles only; null removes it). */
		setSsh(id, alias) {
			const p = find(id);
			if (!p) throw fail(404, "peer-not-found", "no such computer");
			if (alias !== null && !(typeof alias === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(alias))) throw fail(400, "bad-alias", "an ~/.ssh/config Host alias");
			p.ssh = alias;
			save();
			return view(p);
		},
		open(id, opts) {
			const p = find(id);
			return p ? open(p, opts) : Promise.reject(fail(404, "peer-not-found", "no such computer"));
		},
		/** One request to a paired computer: `{ via, status, json }`. */
		async request(id, req, opts) {
			const s = await this.open(id, opts);
			// T-271 (D96): over the relay only messages: a size cap each way, and never a file.
			const cap = s.via === "relay" ? RELAY_MESSAGE_MAX : 1 << 20;
			if (s.via === "relay" && (isFilePath(req?.path) || (req?.body?.length ?? 0) > cap)) {
				s.close();
				throw isFilePath(req?.path) ? fail(403, "peer-file-not-over-relay", "files do not go through the relay") : fail(413, "peer-too-large", "message too large for the relay");
			}
			// The other computer cannot hold this one: an answer within the deadline, at most 1 MiB of it (the relay: 256 KiB).
			let timer;
			const late = new Promise((_, no) => (timer = setTimeout(no, timeoutMs, fail(504, "peer-timeout", "no answer"))));
			const race = (p) => (p.catch(() => {}), Promise.race([p, late])); // the loser settles after the close: no unhandled rejection
			try {
				const res = await race(s.request(req));
				let text = "";
				for (const r = res.body.getReader(), d = new TextDecoder(); ; ) {
					const { value, done } = await race(r.read());
					if (done) break;
					if ((text += d.decode(value, { stream: true })).length > cap) throw fail(502, "peer-too-large", "answer too large");
				}
				let json = null;
				try {
					json = JSON.parse(text);
				} catch {
					/* not JSON */
				}
				return { via: s.via, status: res.status, json };
			} finally {
				clearTimeout(timer);
				s.close();
			}
		},
		/**
		 * T-271: a paid phone hands over a relay ticket for the room of a computer paired here (`POST /api/peers/ticket`).
		 * The signature is the relay's to check (this computer has no key); this checks what it can: a ticket for that
		 * room, for the relay, ending within 15 minutes. Kept in memory only, at most 16, until it expires.
		 */
		acceptTicket(room, token, at = Date.now()) {
			const p = typeof room === "string" ? peers.find((x) => x.room === room && x.relays.some(paidRelay)) : null;
			if (!p) throw fail(404, "peer-not-found", "no paired computer has this room");
			const c = ticketClaims(token), aud = Array.isArray(c?.aud) ? c.aud : [c?.aud];
			const exp = Number(c?.exp) * 1000;
			if (!c || c.kind !== "relay" || c.room !== room || !aud.includes("relay") || !Number.isFinite(exp) || exp <= at + 5000 || exp > at + TICKET_AHEAD_MS) throw fail(400, "bad-ticket", "not a current relay ticket for this room");
			for (const [r, t] of tickets) if (t.exp <= at) tickets.delete(r);
			if (!tickets.has(room) && tickets.size >= MAX_TICKETS) throw fail(429, "too-many-tickets", "too many relay tickets");
			tickets.set(room, { token, exp });
			return { id: p.id, expiresAt: exp };
		},
		hasTicket: (room) => ticketFor(room) !== null,
		forget(id) {
			const gone = peers.find((p) => p.id === id);
			if (gone) tickets.delete(gone.room);
			const n = peers.length;
			peers = peers.filter((p) => p.id !== id);
			if (peers.length !== n) save();
			return peers.length !== n;
		},
	};
}
