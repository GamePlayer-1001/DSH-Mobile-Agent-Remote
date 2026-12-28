/**
 * T-371 (D130) routes: scan one computer, connect the others (logic and the security model: lib/peer/introduce.js).
 *
 *   POST /api/pairing/introduce {nonce}          a paired phone: the computers mutually paired with this one
 *   POST /api/pairing/vouch {nonce, items}       a paired phone: tokens for the ones the user ticked
 *   GET  /api/peer/mutual?id=<fingerprint>       a paired computer: "do I hold a key on you?" (its id on the caller)
 *   POST /api/peer/drop {note}                   a paired computer: a phone was removed on it
 *   POST /api/relay/intro/answer {key, accept}   this desktop only: "配对这台手机吗"
 *
 * A phone or computer reaches the first four only through its own Noise session (`relayPeerOf`), never with the
 * access token: the device id is what the session authenticated.
 */
import { requirePost, sendJson } from "../http-util.js";
import { b64u } from "../relay/crypto.js";
import { isAllowedLanUrl, isAllowedRelayUrl } from "../relay/pairing.js";
import { peersOf } from "../peer/index.js";
import { fingerprintOf, readPeers } from "../peer/introduce.js";
import { trimTrailingSlashes } from "../trim-slashes.js";

const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MUTUAL_WAIT_MS = 4000;

const relayHttp = (url) => {
	const u = trimTrailingSlashes(String(url));
	return u.startsWith("wss://") ? `https://${u.slice(6)}` : u.startsWith("ws://") ? `http://${u.slice(5)}` : null;
};
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms, null).unref?.())]).catch(() => null);

/** How this computer gets drop notes to the others: its own link first, then the relay's small-message path. */
export function wireIntro(deps) {
	const gate = deps.relay?.devices?.intro;
	if (!gate || gate.wired === deps) return gate ?? null;
	gate.wired = deps;
	const list = () => peersOf(deps.relay?.name, deps.config?.p2p?.stun);
	gate.transport = {
		async direct(to, note) {
			if (!readPeers(gate.dir).some((p) => p.id === to.i)) return false;
			const r = await within(list().request(to.i, { method: "POST", path: `${deps.basePath}/api/peer/drop`, headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify({ note })) }), 10_000);
			return r?.status === 200 && r.json?.accepted === true;
		},
		async relay(to, d) {
			const known = readPeers(gate.dir).find((p) => p.id === to.i);
			const urls = [...new Set([...(deps.relay?.urls ?? []), ...(known?.relays ?? [])])].filter(isAllowedRelayUrl).map(relayHttp).filter(Boolean);
			for (const base of urls) {
				try {
					const r = await fetch(`${base}/v1/guest/${to.r}/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ d }), signal: AbortSignal.timeout(8000) });
					if (r.ok) return true;
				} catch {
					/* the next relay */
				}
			}
			return false;
		},
	};
	gate.onDropped = (id) => {
		deps.phonePush?.forget?.(id, { unattributed: true });
		deps.liveActivity?.forget?.(id, { unattributed: true });
	};
	if (gate.state.outbox.length) void gate.flush();
	return gate;
}

/** The computers mutually paired with this one (raw peers.json rows): checked over the link once, then remembered. */
async function mutualPeers(deps, gate) {
	const devices = deps.relay.devices;
	const selfFp = fingerprintOf(deps.relay.identity.x.pub);
	const rows = readPeers(gate.dir);
	const ok = await Promise.all(rows.map(async (p) => {
		const back = gate.backOf(p.id);
		if (back && devices.kindOf(back) === "computer") return true;
		const r = await within(peersOf(deps.relay?.name, deps.config?.p2p?.stun).request(p.id, { path: `${deps.basePath}/api/peer/mutual?id=${selfFp}`, headers: { accept: "application/json" } }), MUTUAL_WAIT_MS);
		const selfId = r?.status === 200 ? r.json?.selfId : null;
		if (typeof selfId !== "string" || devices.kindOf(selfId) !== "computer") return false;
		gate.setBack(p.id, selfId);
		return true;
	}));
	return rows.filter((_, i) => ok[i]);
}

/**
 * T-390 H3: the peers.json row of the computer that paired device [deviceId] is, when the two are mutually paired
 * (that computer said, over THIS computer's own link to it, that [deviceId] is its key here), else null.
 */
export async function mutualPeerOfDevice(deps, deviceId) {
	const gate = wireIntro(deps);
	if (!gate || typeof deviceId !== "string" || deps.relay.devices.kindOf(deviceId) !== "computer") return null;
	const mine = () => readPeers(gate.dir).find((p) => gate.backOf(p.id) === deviceId) ?? null;
	if (mine()) return mine();
	await mutualPeers(deps, gate);
	return mine();
}

export const INTRO_PATHS = new Set(["/pairing/introduce", "/pairing/vouch", "/peer/mutual", "/peer/drop", "/relay/intro/answer"]);

export async function handleIntroRoutes(deps, req, res, rest, method, url) {
	const { error, readJson } = deps;
	const isPhoneRoute = rest === "/pairing/introduce" || rest === "/pairing/vouch";
	const isPeerRoute = rest === "/peer/mutual" || rest === "/peer/drop";
	if (!INTRO_PATHS.has(rest)) return false;
	if (!deps.relay?.devices?.intro) {
		error(res, 404, "not-found", "no relay identity");
		return true;
	}
	const gate = wireIntro(deps);
	if (rest === "/relay/intro/answer") {
		if (requirePost(method, res)) return true;
		const g = deps.localDesktopGate(req);
		if (!g.ok) return error(res, 403, g.code, g.detail), true;
		const body = await readJson(req, res, 1024);
		if (body === undefined) return true;
		sendJson(res, 200, { ok: true, answered: gate.answer(String(body?.key ?? ""), body?.accept === true) });
		return true;
	}
	const device = deps.relayPeerOf(req);
	const kind = device ? deps.relay.devices.kindOf(device) : null;
	if (isPhoneRoute ? kind !== "phone" : kind !== "computer") {
		error(res, 403, "device-not-allowed", isPhoneRoute ? "only a phone paired over its own encrypted session" : "only a paired computer");
		return true;
	}
	if (rest === "/peer/mutual") {
		const id = url.searchParams.get("id") ?? "";
		const p = readPeers(gate.dir).find((x) => x.id === id);
		sendJson(res, 200, { ok: true, selfId: p ? fingerprintOf(b64u.dec(p.pub)) : null });
		return true;
	}
	if (requirePost(method, res)) return true;
	const body = await readJson(req, res, 16 * 1024);
	if (body === undefined) return true;
	if (rest === "/peer/drop") {
		sendJson(res, 200, { ok: true, accepted: gate.onNote(String(body?.note ?? ""), deps.relay.identity) });
		return true;
	}
	if (!NONCE_RE.test(String(body?.nonce ?? ""))) return error(res, 400, "bad-request", "nonce"), true;
	const mutual = await mutualPeers(deps, gate);
	const self = deps.relay.identity;
	if (rest === "/pairing/introduce") {
		sendJson(res, 200, {
			ok: true,
			v: 1,
			from: fingerprintOf(self.x.pub),
			phone: device,
			nonce: body.nonce,
			computers: mutual.map((p) => ({ id: p.id, name: String(p.name ?? "Computer").slice(0, 40), pk: p.pk, room: p.room, lan: (p.lan ?? []).filter(isAllowedLanUrl), relays: (p.relays ?? []).filter(isAllowedRelayUrl) })),
		}, { "cache-control": "no-store" });
		return true;
	}
	const name = deps.relay.devices.list().find((d) => d.id === device)?.name ?? "Phone";
	const vouches = gate.vouch({ self, peers: mutual, phone: { id: device, name }, items: body?.items });
	sendJson(res, 200, { ok: true, nonce: body.nonce, vouches }, { "cache-control": "no-store" });
	return true;
}
