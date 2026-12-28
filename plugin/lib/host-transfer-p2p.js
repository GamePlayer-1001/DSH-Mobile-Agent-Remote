/**
 * T-272 route 3 (D99): the same sealed chunks as the LAN route (lib/host-transfer.js), sent as `PUT <mount>/api/transfer-wire/<id>`
 * requests over the free computer-to-computer P2P channel (lib/peer/p2p.js: WebRTC data channel, Noise, mux) to a computer
 * paired here (T-94). Only the P2P path is ever opened (`via: "p2p"`): never the relay, never an address. The other computer
 * answers exactly as on the LAN: only a chunk sealed with the transfer key changes anything.
 *
 * Which paired computer is the target: when the phone names it (`peer`, the fingerprint of that computer's key, the id this
 * side lists it under) only that computer is tried, and before any chunk is sent the session must prove it ended at that
 * key (`session.peerId`, the fingerprint of the key the encrypted link was pinned to); a session that does not, or a computer
 * that does not know the transfer, is refused with `p2p-peer-mismatch` / `p2p-wrong-computer` and nothing is sent to anyone
 * else. Without a name the first chunk is offered to each paired computer in turn (at most 4) and the one that knows the
 * transfer id answers; any other answers 404 and sees only a sealed chunk it cannot open. The session stays open for the transfer and is closed when it ends. Flow control is the mux's
 * credit window plus one request per chunk in order (the target accepts only the next offset), so a slow link slows the
 * sender instead of filling memory; a lost session is reopened and the transfer continues from the offset the target holds.
 */
const MAX_PEERS = 4;
const MAX_ANSWER = 4096;
const refuse = (code) => Object.assign(new Error(code), { code, permanent: true });

/** `peers`: the T-94 peer list (`list()`, `open(id, {via})`), or a function returning it. `enabled`: false = route off. */
export function createP2pSender({ peers, enabled = () => true } = {}) {
	const list = () => (typeof peers === "function" ? peers() : peers);
	const sessions = new Map(); // transfer id → {session, peerId}
	const drop = (id) => { const s = sessions.get(id); sessions.delete(id); try { s?.session?.close?.(); } catch { /* closed */ } };
	const ask = async (session, t, offset, body) => {
		const res = await session.request({ method: "PUT", path: `${t.mount}/api/transfer-wire/${t.id}?offset=${offset}`, headers: { "content-type": "application/octet-stream", "content-length": String(body.length) }, body });
		const parts = []; let size = 0;
		for (const r = res.body.getReader(); ; ) {
			const { value, done } = await r.read();
			if (done) break;
			size += value.length; if (size <= MAX_ANSWER) parts.push(Buffer.from(value));
		}
		let j = {}; try { j = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { /* not JSON */ }
		return { status: res.status, ...j };
	};
	return {
		available: () => { try { return enabled() !== false && (list()?.list?.() ?? []).length > 0; } catch { return false; } },
		async put(t, offset, body) {
			let cur = sessions.get(t.id);
			if (cur) {
				try { return await ask(cur.session, t, offset, body); }
				catch (e) { drop(t.id); throw e; }
			}
			const book = list(), ids = (book?.list?.() ?? []).map((p) => p.id);
			if (t.peerHint && !ids.includes(t.peerHint)) throw refuse("p2p-peer-unknown"); // the phone named a computer this one is not paired with
			const order = t.peerHint ? [t.peerHint] : ids.slice(0, MAX_PEERS);
			let last = new Error("no-p2p-peer");
			for (const peerId of order) {
				let session;
				try { session = await book.open(peerId, { via: "p2p" }); } catch (e) { last = e; continue; }
				if (session.via !== undefined && session.via !== "p2p") { try { session.close(); } catch { /* closed */ } continue; } // belt and braces: never the relay
				if (t.peerHint && session.peerId !== t.peerHint) { try { session.close(); } catch { /* closed */ } throw refuse("p2p-peer-mismatch"); } // before any chunk
				try {
					const r = await ask(session, t, offset, body);
					if (r.status === 404 && r.error === "transfer-not-found") { session.close(); if (t.peerHint) throw refuse("p2p-wrong-computer"); continue; } // another computer
					sessions.set(t.id, { session, peerId });
					return r;
				} catch (e) { if (e?.permanent) throw e; last = e; try { session.close(); } catch { /* closed */ } }
			}
			throw last;
		},
		close: (t) => drop(t.id),
	};
}
