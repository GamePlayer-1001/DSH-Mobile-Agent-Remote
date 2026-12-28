/** GET /api/context-restored?sessionId= — the token/paired-phone gates run in handleApi first.
 * Enabled with no history (including an unknown session) returns 200 and []; disabled returns 404.
 */
import { requireGet, sendJson } from "../http-util.js";
import { NOT_HANDLED } from "./route-groups.js";

export function handleContextRestoredRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/context-restored") {
		miss.now = true;
		return NOT_HANDLED;
	}
	if (!deps.contextRestore?.enabled) return deps.error(res, 404, "not-found");
	if (requireGet(method, res)) return;
	if (deps.isComputerDevice?.(req)) return deps.error(res, 403, "device-not-allowed");
	const sessionId = url.searchParams.get("sessionId") ?? "";
	if (!sessionId.trim() || sessionId.length > 512) return deps.error(res, 400, "missing-sessionId");
	sendJson(res, 200, { ok: true, sessionId, records: deps.contextRestore.records(sessionId) });
}
