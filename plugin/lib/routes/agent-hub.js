/**
 * HTTP routes of the Agent Hub (R5, T-88–T-90, plan §5.13): `/api/agents*`.
 *
 * Everything here is behind `agentHub.enabled`. Off, every one of these paths answers exactly what an unknown path
 * answers (404 `not-found`), so an app or a forged request learns nothing, and 3.5.x behaviour is unchanged.
 * The handlers themselves live in lib/acp/wire.js (`deps.agentHub.handle`); this file only claims the prefix, in
 * the same tick, as the other route groups do (./route-groups.js).
 */
import { sendJson } from "../http-util.js";
import { OUTSIDE_PANEL_PATH, handleOutsidePanel } from "./outside-panel.js";
import { NOT_HANDLED } from "./route-groups.js";

export const AGENT_HUB_PREFIX = "/agents";

/** Desktop panel only (localDesktopGate; the relay's deny list also names it). Exists while the Hub is off. */
export const AGENT_HUB_SETTING_PATH = "/agent-hub/setting";

async function handleSetting(deps, req, res, method) {
	if (method !== "GET" && method !== "POST") return deps.error(res, 405, "method-not-allowed");
	const gate = deps.localDesktopGate(req);
	if (!gate.ok) return deps.error(res, 403, gate.code, gate.detail);
	const setting = deps.agentHub?.setting;
	if (!setting) return deps.error(res, 404, "not-found");
	if (method === "GET") return sendJson(res, 200, { ok: true, ...setting.status() });
	let body;
	try {
		body = await deps.readJson(req);
	} catch (err) {
		return deps.bodyError(err, res);
	}
	const known = typeof body === "object" && body !== null && !Array.isArray(body) ? Object.keys(body) : [];
	if (known.length === 0 || known.some((k) => (k !== "enabled" && k !== "roundtable") || typeof body[k] !== "boolean")) return deps.error(res, 400, "bad-request", "enabled / roundtable must be booleans");
	try {
		sendJson(res, 200, { ok: true, ...setting.save(body) });
	} catch (err) {
		deps.ctx?.logger?.warn?.(`mobile-remote: agent hub setting not saved: ${err?.message ?? err}`);
		deps.error(res, 500, "agent-hub-setting-save-failed");
	}
}

export async function handleAgentHubRoutes(deps, req, res, url, rest, method, miss) {
	if (rest === AGENT_HUB_SETTING_PATH) return handleSetting(deps, req, res, method);
	if (rest === OUTSIDE_PANEL_PATH) return handleOutsidePanel(deps, req, res, method);
	if (rest !== AGENT_HUB_PREFIX && !rest.startsWith(`${AGENT_HUB_PREFIX}/`)) {
		miss.now = true;
		return NOT_HANDLED;
	}
	const hub = deps.agentHub;
	if (!hub?.enabled) {
		deps.error(res, 404, "not-found");
		return;
	}
	await hub.handle(req, res, url, rest.slice(AGENT_HUB_PREFIX.length), method);
}
