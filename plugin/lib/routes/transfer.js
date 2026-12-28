/**
 * HTTP routes: file transfer between computers (T-245, D86), the feature `host-transfer`. Rules are in
 * lib/host-transfer.js. A paired phone drives both ends:
 *
 * POST /api/transfer/prepare {id, path}                     (source) → {id, name, size, sha256}
 * POST /api/transfer/receive {id, name, size, sha256, key?, ssh?} (target) → {id, name, offset, folder, user? (the account scp must log in as: with ssh)}
 * POST /api/transfer/send    {id, key, urls[], mount, p2p?, ssh?, peer?, targetUser?} (source) direct: starts sending to `urls` (private LAN or virtual-network
 *      addresses only), then over the free P2P channel (only to the computer `peer` names, its key fingerprint, identity checked before a chunk),
 *      then by the user's own SSH alias `ssh` (refused as `ssh-user-mismatch` when it logs in as another account than `targetUser`); status has `route`
 * GET  /api/transfer/status?id=                             → {role, state, offset, size, name, error?}
 * POST /api/transfer/finish  {id}                           (target) after the source's status said `needsFinish` (route ssh): check and move the file in
 * GET  /api/transfer/ssh-hosts                              → {hosts: [alias, …]}: the plain `Host` aliases of this computer's own ~/.ssh/config for route 4
 *      (T-272 picker; the alias names only: no wildcard, key, user, address, path or config line, same list as the terminal's)
 * POST /api/transfer/cancel  {id}
 * GET  /api/transfer/out?id=&offset=&length=                (source) bridged: up to 1 MiB of the file
 * PUT  /api/transfer/in?id=&offset=                         (target) bridged: the next chunk, raw bytes
 * PUT  /api/transfer-wire/<id>?offset=                      (target) direct: a sealed chunk from the other computer; no
 *      token (the other computer has none): only a chunk sealed with the transfer's key changes anything.
 * A computer device (D23) gets none of these.
 */
import { mobileRemoteStateDir } from "../auto-config.js";
import { peersOf } from "../peer/index.js";
import { HostTransfers, TRANSFER_LIMITS } from "../host-transfer.js";
import { createP2pSender } from "../host-transfer-p2p.js";
import { listSshHosts } from "../ssh-hosts.js";
import { sendError, sendJson } from "../http-util.js";
import { readUploadChunk } from "../resumable-upload.js";
import { linkOf } from "./dev-preview.js";
import { NOT_HANDLED } from "./route-groups.js";

const stores = new WeakMap();

export function transferBusy(deps) {
	const store = stores.get(deps);
	if (!store) return false;
	return [...store.items.values()].some((item) => !["done", "error", "cancelled"].includes(item.state) && (item.state === "sending" || store.now() <= item.expires));
}

/** The transfers of one plugin instance (tests pass their own). */
export function transfersOf(deps, opts = {}) {
	let s = stores.get(deps);
	if (!s) {
		// T-272 route 3: the free P2P channel to a computer paired here (needs the Agent Hub, which owns the computer pairings).
		const p2p = deps.agentHub?.enabled === true ? createP2pSender({ peers: () => peersOf(deps.relay?.name, deps.config?.p2p?.stun) }) : null;
		s = new HostTransfers({ receiveDir: opts.receiveDir ?? deps.config?.transfer?.receiveDir, p2p, ssh: true, ...opts });
		deps.ctx?.effect?.(() => () => s.dispose());
		stores.set(deps, s);
	}
	return s;
}

const fail = (res, e) => sendError(res, e?.status ?? 500, e?.status && e?.code ? e.code : "transfer-failed");
const intOf = (v, dflt) => (v === null || v === undefined ? dflt : /^(0|[1-9][0-9]{0,15})$/.test(v) ? Number(v) : NaN);
const reply = (res, r) => (r?.status === 409 ? sendJson(res, 409, { error: "offset-mismatch", offset: r.offset }) : sendJson(res, 200, { ok: true, ...r }));

/**
 * `/transfer-wire/<id>`: before the token gate (see handleApi); never serves anything but a sealed chunk. Bad chunks
 * are counted per source address (T-204a), taken from `clientIpOf` so a chunk through the LAN bridge counts under the
 * real peer and not under the bridge's loopback socket. A refused address gets 429 before its body is read.
 */
export async function handleTransferWire(deps, req, res, url, rest, method) {
	const id = /^\/transfer-wire\/([a-f0-9]{32})$/.exec(rest)?.[1];
	// T-272: a paired computer sends its sealed chunks over the encrypted direct link (LAN or P2P); never over the relay.
	const link = linkOf(deps, req);
	if (link === "relay" && !deps.isComputerDevice?.(req)) { req.resume?.(); return sendError(res, 403, "transfer-not-over-relay"); }
	const computerOk = link === "direct";
	if (!id || method !== "PUT" || (deps.isComputerDevice?.(req) && !computerOk)) { req.resume?.(); return sendError(res, id ? 405 : 404, id ? "method-not-allowed" : "not-found"); }
	const from = deps.clientIpOf?.(req) ?? String(req.socket?.remoteAddress ?? "");
	if (transfersOf(deps).wireRefused(id, from)) { req.resume?.(); return sendError(res, 429, "too-many-bad-tags"); }
	try {
		const offset = intOf(url.searchParams.get("offset"), NaN);
		if (!Number.isSafeInteger(offset)) throw Object.assign(new Error("bad-offset"), { status: 400, code: "bad-offset" });
		const body = await readUploadChunk(req, TRANSFER_LIMITS.chunkBytes + 16);
		reply(res, transfersOf(deps).wire(id, offset, body, from));
	} catch (e) { if (!res.destroyed && !res.writableEnded) fail(res, e); }
}

/**
 * `POST /api/peers/ticket {room, ticket}` (T-271, D96): a paid phone hands this computer a relay ticket for the room of
 * another computer paired here, so the two can talk over the paid relay (messages only). A phone's route (a computer
 * device is refused); the ticket is kept in memory and never written down. See lib/peer/index.js `acceptTicket`.
 */
async function handlePeerTicket(deps, req, res, method) {
	const { error, readJson } = deps;
	if (deps.isComputerDevice?.(req)) { if (method !== "GET" && method !== "HEAD") req.resume?.(); return error(res, 403, "device-not-allowed", "only a paired phone may do this"); }
	if (deps.agentHub?.enabled !== true) { req.resume?.(); return error(res, 404, "not-found"); }
	if (method !== "POST") { req.resume?.(); return error(res, 405, "method-not-allowed"); }
	const body = await readJson(req, res, 4096);
	if (body === undefined) return;
	try { sendJson(res, 200, { ok: true, ...peersOf(deps.relay?.name, deps.config?.p2p?.stun).acceptTicket(body?.room, body?.ticket) }); }
	catch (e) { error(res, e?.status ?? 500, e?.status && e?.code ? e.code : "ticket-failed"); }
}

export async function handleTransferRoutes(deps, req, res, url, rest, method, miss) {
	if (rest === "/peers/ticket") return handlePeerTicket(deps, req, res, method);
	if (!rest.startsWith("/transfer/")) { miss.now = true; return NOT_HANDLED; }
	const { error, readJson } = deps;
	if (deps.isComputerDevice?.(req)) { if (method !== "GET" && method !== "HEAD") req.resume?.(); return error(res, 403, "device-not-allowed", "only a paired phone may do this"); }
	const t = transfersOf(deps), q = url.searchParams;
	try {
		const name = rest.slice("/transfer/".length);
		// T-271/T-272: a file never takes the paid relay, so the phone's bridge (it reads here and writes to the other
		// computer) refuses to run over it; the control calls (prepare, receive, status, cancel) are a few bytes.
		if ((name === "in" || name === "out") && linkOf(deps, req) === "relay") { if (method === "PUT") req.resume?.(); return error(res, 403, "transfer-not-over-relay", "files do not go through the relay: use the same network, a direct (P2P) link or SSH"); }
		if (name === "in") {
			if (method !== "PUT") return error(res, 405, "method-not-allowed");
			const offset = intOf(q.get("offset"), NaN);
			if (!Number.isSafeInteger(offset)) return error(res, 400, "bad-offset");
			return reply(res, t.putIn(q.get("id"), offset, await readUploadChunk(req, TRANSFER_LIMITS.chunkBytes)));
		}
		if (name === "out") {
			if (method !== "GET") return error(res, 405, "method-not-allowed");
			const offset = intOf(q.get("offset"), NaN), length = intOf(q.get("length"), TRANSFER_LIMITS.chunkBytes);
			if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) return error(res, 400, "bad-offset");
			const buf = t.readOut(q.get("id"), offset, length);
			res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(buf.length), "cache-control": "no-store" });
			return res.end(buf);
		}
		if (name === "ssh-hosts") return method === "GET" ? sendJson(res, 200, { ok: true, hosts: listSshHosts(t.home) }) : error(res, 405, "method-not-allowed");
		if (name === "status") return method === "GET" ? sendJson(res, 200, { ok: true, ...t.status(q.get("id")) }) : error(res, 405, "method-not-allowed");
		if (!["prepare", "receive", "send", "finish", "cancel"].includes(name)) return error(res, 404, "not-found");
		if (method !== "POST") return error(res, 405, "method-not-allowed");
		const body = await readJson(req, res, 8192);
		if (body === undefined) return;
		if (!body || typeof body !== "object") return error(res, 400, "bad-request");
		if (name === "prepare") return sendJson(res, 200, { ok: true, ...t.prepare(body) });
		if (name === "receive") return sendJson(res, 200, { ok: true, ...t.receive(body) });
		if (name === "send") return sendJson(res, 200, { ok: true, ...t.startSend(body) });
		if (name === "finish") return sendJson(res, 200, { ok: true, ...t.finishSsh(body.id) });
		return sendJson(res, 200, t.cancel(body.id));
	} catch (e) { if (!res.destroyed && !res.writableEnded) fail(res, e); }
}
