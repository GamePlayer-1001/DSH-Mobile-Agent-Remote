/**
 * T-317: the outside connections in the plugin's desktop panel, `/api/agent-hub/outside`. Desktop only, the same
 * gate as the Hub's switches (`localDesktopGate`; the relay's deny list covers `/api/agent-hub`), and never a phone:
 * a request that came through a pairing or carries the phone's token is refused. The phone keeps its own two
 * routes (`GET /agents/outside`, `POST /agents/outside/cut`, lib/acp/outside.js): list and cut, nothing else.
 *
 *   GET                                  on/off, the port, the connections with their level and last use
 *   POST { enabled: true | false }       turn the loopback endpoint on or off (at once, no restart)
 *   POST { add: { name, level } }        a new connection; its token is in this one answer and nowhere else
 *   POST { cut: "<id>" }                 the token stops working at once, what it started ends
 *
 * The route exists while the Hub runs (the endpoint is part of it); otherwise it answers 404.
 */
import { sendJson } from "../http-util.js";

export const OUTSIDE_PANEL_PATH = "/agent-hub/outside";

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

export async function handleOutsidePanel(deps, req, res, method) {
	if (method !== "GET" && method !== "POST") return deps.error(res, 405, "method-not-allowed");
	const gate = deps.localDesktopGate(req);
	if (!gate.ok) return deps.error(res, 403, gate.code, gate.detail);
	if (deps.relayPeerOf(req) !== null || req.headers["x-mobile-token"] !== undefined) return deps.error(res, 403, "desktop-only", "only the desktop panel on this computer may do this");
	const outside = deps.agentHub?.outside;
	if (!outside) return deps.error(res, 404, "not-found");
	const answer = (extra = {}) => sendJson(res, 200, { ok: true, ...outside.view(), ...extra }, { "cache-control": "no-store" });
	if (method === "GET") return answer();
	// A cross-site page can only send a "simple" request without asking first; JSON is not one.
	if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return deps.error(res, 415, "json-only");
	const body = await deps.readJson(req, res);
	if (body === undefined) return;
	const keys = isObject(body) ? Object.keys(body) : [];
	const bad = () => deps.error(res, 400, "bad-request", "one of enabled (true/false), add ({ name, level }) or cut (id)");
	if (keys.length !== 1) return bad();
	try {
		if (keys[0] === "enabled" && typeof body.enabled === "boolean") {
			await outside.setEnabled(body.enabled);
			return answer();
		}
		if (keys[0] === "add" && isObject(body.add) && typeof body.add.name === "string") {
			const { connection, token } = outside.add(body.add.name, body.add.level);
			return answer({ added: { id: connection.id, token } });
		}
		if (keys[0] === "cut" && typeof body.cut === "string") {
			if (!outside.cut(body.cut, "from the desktop panel")) return deps.error(res, 404, "connection-not-found");
			return answer();
		}
	} catch (err) {
		if (err?.code === "bad-level") return deps.error(res, 400, "bad-level", err.message);
		if (err?.code === "too-many") return deps.error(res, 409, "too-many", err.message);
		deps.ctx?.logger?.warn?.(`mobile-remote: outside access not saved (${err?.code ?? "error"})`);
		return deps.error(res, 500, "outside-save-failed");
	}
	return bad();
}
