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

export function createPeers({ dir, name = "Computer", WebSocketImpl = globalThis.WebSocket, werift = loadWerift, stun = [], timeoutMs = 8000 }) {
	const file = join(dir, "peers.json");
	let peers = [];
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
	async function open(p, { otp, via } = {}) {
		const device = { priv: b64u.dec(p.key), pub: b64u.dec(p.pub) };
		const base = { room: p.room, pcPub: b64u.dec(p.pk), device, name, kind: "computer", otp, WebSocketImpl, timeoutMs };
		const tries = [];
		if (p.address) tries.push(["address", () => connectPhone({ ...base, lan: true, relayUrl: p.address })]);
		for (const url of p.lan) tries.push(["lan", () => connectPhone({ ...base, lan: true, relayUrl: url })]);
		for (const url of p.relays) {
			if (!otp) {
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
			tries.push(["relay", () => connectPhone({ ...base, relayUrl: url })]);
		}
		let last = null;
		for (const [v, start] of tries) {
			if (via && v !== via) continue;
			try {
				const s = await start();
				return { via: v, request: (req) => s.request(req), close: () => s.close() };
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
		open(id, opts) {
			const p = find(id);
			return p ? open(p, opts) : Promise.reject(fail(404, "peer-not-found", "no such computer"));
		},
		/** One request to a paired computer: `{ via, status, json }`. */
		async request(id, req, opts) {
			const s = await this.open(id, opts);
			// The other computer cannot hold this one: an answer within the deadline, at most 1 MiB of it.
			let timer;
			const late = new Promise((_, no) => (timer = setTimeout(no, timeoutMs, fail(504, "peer-timeout", "no answer"))));
			const race = (p) => (p.catch(() => {}), Promise.race([p, late])); // the loser settles after the close: no unhandled rejection
			try {
				const res = await race(s.request(req));
				let text = "";
				for (const r = res.body.getReader(), d = new TextDecoder(); ; ) {
					const { value, done } = await race(r.read());
					if (done) break;
					if ((text += d.decode(value, { stream: true })).length > 1 << 20) throw fail(502, "peer-too-large", "answer too large");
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
		forget(id) {
			const n = peers.length;
			peers = peers.filter((p) => p.id !== id);
			if (peers.length !== n) save();
			return peers.length !== n;
		},
	};
}
