/**
 * HTTP route: the plugin-log summary (T-200), `GET /api/log-summary`. Listed as the feature `log-summary`.
 *
 * → `{ ok, v: 1, version, startedAt, uptimeSec, counts: {error, warn, info, debug}, recent: [{at, level, text}] }`
 * Lines are scrubbed on this computer when they are recorded (lib/log-summary.js). Paired phones only: a computer
 * device (D23) is refused. Without the feature the app's report says the summary needs a newer plugin.
 *
 * `GET /api/log-tail?limit=N` (feature `log-tail`, owner 2026-12-11) → `{ ok, v: 1, version, lines: [{at, level, text}] }`:
 * the last N (≤ 1000) lines of every level from the scrubbed on-disk journal, earlier runs included, for the report the
 * user sends with "Report a problem". Same guard as the summary.
 */
import { requireGet, sendError, sendJson } from "../http-util.js";
import { NOT_HANDLED } from "./route-groups.js";

export async function handleLogSummaryRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/log-summary" && rest !== "/log-tail") {
		miss.now = true;
		return NOT_HANDLED;
	}
	if (requireGet(method, res)) return;
	if (deps.isComputerDevice?.(req)) return sendError(res, 403, "device-not-allowed", "only a paired phone may do this");
	if (rest === "/log-tail") {
		const lines = deps.logSummary?.tail?.(url.searchParams.get("limit") ?? undefined);
		if (!lines) return sendError(res, 503, "log-tail-unavailable", "the plugin log is not being kept");
		let v = "";
		try {
			v = deps.pluginVersion?.() ?? "";
		} catch { /* left empty */ }
		return sendJson(res, 200, { ok: true, v: 1, version: v, lines });
	}
	const summary = deps.logSummary?.summary();
	if (!summary) return sendError(res, 503, "log-summary-unavailable", "the log summary is not running");
	let version = "";
	try {
		version = deps.pluginVersion?.() ?? "";
	} catch { /* left empty */ }
	sendJson(res, 200, { ...summary, version: summary.version || version });
}
