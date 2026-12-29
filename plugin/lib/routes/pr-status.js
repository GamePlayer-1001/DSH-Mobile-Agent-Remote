/**
 * HTTP routes: pull-request status (T-191). The logic and the checks are in lib/pr-status.js; this group claims its
 * paths in the same tick as the other groups (./route-groups.js) and builds the service once per plugin instance.
 *
 *   POST /api/pr-status         {sessions: [{id, cwd?}], fresh?}  → {ok, results: {<id>: chip}}   (the session list)
 *   POST /api/pr-status/detail  {sessionId, cwd?, fresh?}         → {ok, state, branch?, checkedAt, pr?}  (detail, PR page)
 *
 * `fresh: true` is "check again" (and pull-to-refresh): it skips the cache unless the answer is under 5 s old.
 */
import { sendJson } from "../http-util.js";
import { createPrStatus } from "../pr-status.js";
import { hasHostCoordinate, localSessionDirectory, workspacePaths } from "../workspace-compat.js";
import { NOT_HANDLED } from "./route-groups.js";

const services = new WeakMap();

export function prStatusOf(deps) {
	let service = services.get(deps);
	if (!service) {
		const get = (name) => { try { return deps.ctx?.get?.(name); } catch { return undefined; } };
		service = createPrStatus({
			workspaces: () => workspacePaths(get("workspaceRegistry")),
			sessionCwd: (id) => {
				// Only an Agent Hub request may supply a folder when DSH cannot resolve one.
				if (id.startsWith("acp:")) return null;
				return localSessionDirectory(deps.ctx, get("sessions")?.get?.(id)) ?? "";
			},
		});
		services.set(deps, service);
	}
	return service;
}

export async function handlePrStatusRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/pr-status" && rest !== "/pr-status/detail") {
		miss.now = true;
		return NOT_HANDLED;
	}
	if (method !== "POST") return deps.error(res, 405, "method-not-allowed");
	const body = await deps.readJson(req, res);
	if (body === undefined) return; // readJson answered already
	if (hasHostCoordinate(url.searchParams) || hasHostCoordinate(body) || (Array.isArray(body?.sessions) && body.sessions.some(hasHostCoordinate))) {
		return deps.error(res, 400, "unsupported-host");
	}
	const service = prStatusOf(deps);
	const fresh = body?.fresh === true;
	if (rest === "/pr-status") {
		if (!Array.isArray(body?.sessions)) return deps.error(res, 400, "bad-request", "sessions is required");
		return sendJson(res, 200, { ok: true, results: await service.batch(body.sessions, { fresh }) });
	}
	if (typeof body?.sessionId !== "string" || !body.sessionId) return deps.error(res, 400, "bad-request", "sessionId is required");
	const result = await service.forSession(body.sessionId, typeof body.cwd === "string" ? body.cwd : null, { fresh });
	return sendJson(res, 200, { ok: true, ...result });
}
