/**
 * HTTP routes (T-334, D120): the devices paired with this computer, listed and removed from a phone.
 *
 *   GET  /api/devices                     → { ok, computer: { id, name, kind: "computer", current: true },
 *                                              devices: [{ id, name, kind, createdAt, lastSeen, via, current }] }
 *   POST /api/devices/remove { id, confirm: true } → { ok, removed, tokenRotated? }
 *
 * Who may call: a paired phone on an encrypted path only (relay, encrypted LAN or P2P: every one of them arrives
 * through the connector with the device id the Noise handshake proved, `relayPeerOf`). The access-token path and
 * a computer device (D23) are refused. The phone asks for its own unlock and a confirmation naming the device
 * before it sends `confirm: true`. This phone and this computer are never removed here: the phone leaves with
 * "Revoke pairing" (`/pairing/leave`, T-245), the computer is not on its own list.
 *
 * Threat reasoning: why one removal no longer rotates the relay identity for everyone (T-62 did).
 *
 * What a removed phone keeps: its own X25519 device key, this computer's static public key and room id (both in
 * every pairing QR, not secrets), maybe the access token (only a phone paired by the old token QR has it; no
 * encrypted route ever sends it), and whatever it already received.
 * - Reaching this computer. Every path (relay guest, relay signal and bulk, encrypted LAN, P2P candidates)
 *   ends in `DeviceStore.authorize` after the Noise handshake (lib/relay/connector.js). The device's public key
 *   is dropped from the store, so its handshake is refused with 4401 "pair again", on the old room as on any
 *   other. Knowing the room id lets it knock, as any stranger who saw an old QR could; it cannot authenticate.
 *   Rotating the room would only hide the room id, and costs every other phone a new pairing.
 * - Sessions already open. `revoke` fires the store's listeners: the connector kicks every live session of
 *   that device (relay, LAN and upgraded P2P carriers, roots first, 4401), its ACP processes and terminals end,
 *   and the requests replayed through those sessions (event streams included) are aborted with them.
 * - Pushes. Its push and live-activity registrations are forgotten (with the unattributed ones, any of which
 *   may be its), so it gets no push naming this computer or its room, and its sealed answers to earlier pushes
 *   no longer open. Room ids in pushes are unchanged for the remaining phones, which is the point.
 * - The access token. When it is auto-managed it is rotated and every stream opened with it ends (T-62), so a
 *   phone that ever held it (or a tunnel, A-11) cannot use it. No remaining phone loses anything: the encrypted
 *   paths do not need it and the plain LAN path refuses it (D44). A token from the owner's config is theirs to
 *   change; the response says so, as `/relay/revoke` does.
 * - Pairing again. It needs a new code from a QR shown on this computer's screen (one use, 5 minutes); a
 *   recorded first handshake replays nothing (T-141).
 * - Who removes. Only a paired phone, over an encrypted path, with `confirm: true` after its unlock, and not
 *   itself. A stolen, unlocked phone could remove the owner's other devices; the owner removes it from the
 *   desktop (or another phone) the same way, and nothing is rotated either way.
 * The desktop's `/relay/revoke` keeps T-62's full reset (new room, every device pairs again) for when the owner
 * thinks more than one device is lost.
 */
import { rotateAuthToken } from "../auto-config.js";
import { sendJson } from "../http-util.js";
import { pairingFingerprint } from "../relay/fingerprint.js";
import { NOT_HANDLED } from "./route-groups.js";

/**
 * Remove one paired device without touching the others (T-334). Returns what was done. Also the helper for any
 * other caller that removes one device; `/relay/revoke` (desktop, full reset) and `/pairing/leave` (self) keep theirs.
 */
export function removeOneDevice(deps, id, { rotateToken = true } = {}) {
	const { relay } = deps;
	const result = { removed: false };
	if (!relay?.devices || !relay.devices.list().some((d) => d.id === id)) return result;
	deps.phonePush?.forget(id, { unattributed: true });
	deps.liveActivity?.forget(id, { unattributed: true });
	result.removed = relay.devices.revoke(id); // listeners: connector kicks its sessions, ACP and terminal end
	relay.demand?.sync();
	if (!rotateToken) return result;
	if (deps.tokenInfo?.auto) {
		try {
			deps.config.authToken = rotateAuthToken().token;
			result.tokenRotated = true;
			for (const conn of [...(deps.connections ?? [])]) if (conn.dshVia === "token") deps.dropConn(conn);
		} catch (err) {
			deps.ctx?.logger?.warn?.(`mobile-remote: access token rotation after a device removal failed: ${err?.message ?? err}`);
		}
	} else if (deps.authEnabled) {
		result.tokenRotationSkipped = "configured";
	}
	return result;
}

/** The id this computer shows for itself: its pairing fingerprint, never a device id (those are 16 hex too). */
const selfId = (relay) => `pc-${pairingFingerprint(relay.identity.x.pub)}`;

export async function handleDevicesRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/devices" && rest !== "/devices/remove") {
		miss.now = true;
		return NOT_HANDLED;
	}
	const { error, readJson } = deps;
	const peer = deps.relayPeerOf(req);
	if (peer === null) return error(res, 403, "encrypted-path-required", "manage devices over the encrypted relay or the encrypted LAN");
	if (deps.isComputerDevice?.(req)) return error(res, 403, "device-not-allowed", "only a paired phone may do this");
	const relay = deps.relay;
	if (!relay?.devices) return error(res, 409, "relay-disabled", "no paired devices on this computer");
	if (rest === "/devices") {
		if (method !== "GET") return error(res, 405, "method-not-allowed");
		const devices = relay.devices.list().map((d) => ({ ...d, current: d.id === peer }));
		devices.sort((a, b) => Number(b.current) - Number(a.current) || b.lastSeen - a.lastSeen || b.createdAt - a.createdAt);
		return sendJson(res, 200, { ok: true, computer: { id: selfId(relay), name: relay.name, kind: "computer", current: true }, devices }, { "cache-control": "no-store" });
	}
	if (method !== "POST") return error(res, 405, "method-not-allowed");
	const body = await readJson(req, res, 1024);
	if (body === undefined) return;
	const id = typeof body?.id === "string" ? body.id : "";
	if (id === "") return error(res, 400, "bad-request", "id is required");
	if (body.confirm !== true) return error(res, 400, "confirmation-required", "confirm the removal on the phone first");
	if (id === peer) return error(res, 409, "self-not-removable", "this phone leaves with Revoke pairing");
	if (id === selfId(relay)) return error(res, 409, "computer-not-removable", "the computer in use is not removed here");
	if (relay.rotating) return error(res, 409, "relay-rotating", "the relay key is being replaced; try again in a moment");
	const result = removeOneDevice(deps, id);
	if (result.removed) deps.ctx?.logger?.info?.(`mobile-remote: device ${id} removed from a phone (${peer}); the other devices stay paired`);
	return sendJson(res, 200, { ok: true, ...result });
}
