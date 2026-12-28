/**
 * HTTP routes: dev-server preview (T-242), the feature `dev-preview`. Rules and caps are in lib/dev-preview.js.
 *
 * POST /api/dev-preview/open  {port, sessionId?} → {id, port, sessionId, expiresAt}
 * GET  /api/dev-preview/list                     → {previews:[…]} (this phone's)
 * POST /api/dev-preview/close {id}
 * ANY  /api/dev-preview/fetch/<id>               one request of the WebView: `x-dsh-preview-method`,
 *      `x-dsh-preview-path` (origin-form) and `x-dsh-preview-headers` (base64 JSON [[name, value]…]); body raw.
 *
 * Screenshot mode (T-273, D97), for the phone on the paid relay (and allowed on a direct link too):
 * POST /api/dev-preview/open  {port, mode:"shot", width?, height?}  → a grant with a headless browser behind it
 * GET  /api/dev-preview/shot/<id>?since=<hash>   → 200 image/jpeg + `x-dsh-shot-meta` (base64 JSON {hash, seq, width,
 *      height}) when the page changed, else 200 with no body and `x-dsh-shot-meta` {…, unchanged:true}
 * POST /api/dev-preview/input/<id> {type:"tap"|"scroll"|"text"|"key", …}  (lib/dev-preview-shot.js `checkInput`)
 *
 * Only a paired phone (not a computer device, D23) on an encrypted link. The live proxy (`fetch/`, and `open` without
 * `mode:"shot"`) takes the encrypted LAN or P2P only: the paid relay is refused with `dev-preview-relay` (D90),
 * plain-token LAN with `dev-preview-encrypted-only`. Over the relay only `open` with mode "shot", `shot/`, `input/`,
 * `list` and `close` are served.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { DevPreviews } from "../dev-preview.js";
import { sendJson } from "../http-util.js";
import { NOT_HANDLED } from "./route-groups.js";

const stores = new WeakMap();
const PEER = "x-dsh-relay-peer";
export const LINK_HEADER = `${PEER}-link`;

/** The previews of one plugin instance (tests pass their own options). */
export function previewsOf(deps, opts = {}) {
	let s = stores.get(deps);
	if (!s) {
		s = new DevPreviews({ ownPorts: () => [deps.ctx?.webServer?.port, deps.config?.lanBridge?.port ?? 3080], ...opts });
		deps.ctx?.effect?.(() => () => s.dispose());
		stores.set(deps, s);
	}
	return s;
}

const one = (v) => (Array.isArray(v) ? v[0] : v);
const sha = (s) => createHash("sha256").update(s).digest();

/**
 * How this request reached the plugin: "direct" (encrypted LAN, or P2P not routed through TURN), "relay" (the paid relay,
 * or P2P over our TURN or whose route is not known yet: T-204 O1, D111), or null (not through the
 * connector: plain-token LAN or this computer). The link header carries the same in-memory token as the peer
 * header, which relayPeerOf has already checked, so a phone cannot set it.
 */
export function linkOf(deps, req) {
	if (!deps.relayPeerOf?.(req)) return null;
	const peer = String(one(req.headers[PEER]) ?? ""), link = String(one(req.headers[LINK_HEADER]) ?? "");
	const a = peer.indexOf("|"), b = link.indexOf("|");
	if (a <= 0 || b <= 0 || !timingSafeEqual(sha(peer.slice(0, a)), sha(link.slice(0, b)))) return "relay";
	return link.slice(b + 1) === "direct" ? "direct" : "relay";
}

export async function handleDevPreviewRoutes(deps, req, res, url, rest, method, miss) {
	if (!rest.startsWith("/dev-preview/")) { miss.now = true; return NOT_HANDLED; }
	const { error, readJson } = deps;
	const drop = () => { if (method !== "GET" && method !== "HEAD") req.resume?.(); };
	const device = deps.relayPeerOf?.(req);
	if (device && deps.relay?.devices?.kindOf(device) !== "phone") { drop(); return error(res, 403, "device-not-allowed", "only a paired phone may do this"); }
	const link = linkOf(deps, req), name = rest.slice("/dev-preview/".length);
	const onRelayOk = name === "open" || name === "list" || name === "close" || name.startsWith("shot/") || name.startsWith("input/");
	if (link === "relay" && !onRelayOk) { drop(); return error(res, 403, "dev-preview-relay", "browser preview works on the same network or a direct (P2P) connection, not through the relay"); }
	if (link !== "direct" && link !== "relay") { drop(); return error(res, 403, "dev-preview-encrypted-only", "browser preview needs the encrypted connection"); }
	const p = previewsOf(deps);
	try {
		if (name.startsWith("shot/")) {
			if (method !== "GET") { drop(); return error(res, 405, "method-not-allowed"); }
			const r = await p.shot(name.slice("shot/".length), device, url.searchParams.get("since") ?? "");
			const meta = Buffer.from(JSON.stringify(r.changed ? r.meta : { ...r.meta, unchanged: true })).toString("base64");
			res.writeHead(200, { "content-type": r.changed ? "image/jpeg" : "application/octet-stream", "content-length": String(r.changed ? r.bytes.length : 0), "cache-control": "no-store", "x-dsh-shot-meta": meta });
			return res.end(r.changed ? r.bytes : undefined);
		}
		if (name.startsWith("input/")) {
			if (method !== "POST") { drop(); return error(res, 405, "method-not-allowed"); }
			const body = await readJson(req, res, 2048);
			if (body === undefined) return;
			return sendJson(res, 200, await p.input(name.slice("input/".length), body, device));
		}
		if (name.startsWith("fetch/")) {
			const g = p.use(name.slice("fetch/".length), device);
			let headers = [];
			try { headers = JSON.parse(Buffer.from(String(one(req.headers["x-dsh-preview-headers"]) ?? ""), "base64").toString("utf8") || "[]"); } catch { headers = []; }
			return await p.forward(g, { method: String(one(req.headers["x-dsh-preview-method"]) ?? method).toUpperCase(), path: one(req.headers["x-dsh-preview-path"]), headers }, req, res);
		}
		if (name === "list") return method === "GET" ? sendJson(res, 200, { ok: true, previews: p.list(device) }) : error(res, 405, "method-not-allowed");
		if (name !== "open" && name !== "close") { drop(); return error(res, 404, "not-found"); }
		if (method !== "POST") { drop(); return error(res, 405, "method-not-allowed"); }
		const body = await readJson(req, res, 4096);
		if (body === undefined) return;
		if (!body || typeof body !== "object") return error(res, 400, "bad-request");
		if (name === "close") return sendJson(res, 200, p.close(body.id, device));
		if (link === "relay" && body.mode !== "shot") return error(res, 403, "dev-preview-relay", "browser preview works on the same network or a direct (P2P) connection, not through the relay");
		return sendJson(res, 200, { ok: true, ...(await p.open(body, device)) });
	} catch (e) {
		drop();
		if (!res.destroyed && !res.writableEnded && !res.headersSent) error(res, e?.status ?? 500, e?.status && e?.code ? e.code : "dev-preview-failed");
	}
}
