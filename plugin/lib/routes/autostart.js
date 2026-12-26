/**
 * HTTP routes: start DSH at login (T-205). GET /api/autostart → {ok, supported, enabled, mechanism?};
 * POST /api/autostart {enabled: boolean} → the same, after the change. The login item and what it runs are in
 * lib/autostart.js; the phone only flips the switch, never names a command. POST: paired phones over encrypted paths only.
 */
import { createAutostart } from "../autostart.js";
import { sendError, sendJson } from "../http-util.js";
import { phoneOnly } from "./plugin-update.js";
import { NOT_HANDLED } from "./route-groups.js";

const services = new WeakMap();

export function autostartOf(deps) {
	let service = services.get(deps);
	if (!service) { service = createAutostart(); services.set(deps, service); }
	return service;
}

export async function handleAutostartRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/autostart") {
		miss.now = true;
		return NOT_HANDLED;
	}
	const service = autostartOf(deps);
	if (method === "GET" || method === "HEAD") return sendJson(res, 200, { ok: true, ...service.status() });
	if (method !== "POST") return sendError(res, 405, "method-not-allowed");
	const body = await deps.readJson(req, res);
	if (body === undefined) return;
	if (typeof body?.enabled !== "boolean") return sendError(res, 400, "bad-request", "enabled must be true or false");
	const gate = phoneOnly(deps, req);
	if (gate !== true) return sendError(res, 403, gate);
	const result = await (body.enabled ? service.enable() : service.disable());
	if (!result.ok) return sendError(res, result.code === "unsupported" ? 501 : result.code === "foreign-file" ? 409 : 500, `autostart-${result.code}`);
	return sendJson(res, 200, result);
}
