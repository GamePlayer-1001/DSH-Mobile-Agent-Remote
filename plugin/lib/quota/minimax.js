/**
 * T-230: MiniMax Code's plan quota, read through the user's own MiniMax CLI (`mmx`, npm `mmx-cli`,
 * github.com/MiniMax-AI/cli). Listed in MiniMax's own FAQ (https://platform.minimax.io/docs/m-plan/faq) as the way to
 * check usage. The program answers from its own login (~/.mmx); this plugin never reads a key or calls a MiniMax URL.
 *
 * Route: `mmx quota show --output json` (src/commands/quota/show.ts) prints the raw `GET /v1/token_plan/remains` body:
 *   { model_remains: [{ model_name, start_time, end_time, current_interval_remaining_percent?, current_interval_status?,
 *     weekly_end_time, current_weekly_remaining_percent?, current_weekly_status?, ... }] }   (src/types/api.ts)
 *   status 1 limited, 2 exhausted, 3 unlimited.
 * Only the `*_remaining_percent` fields are used: the `*_usage_count` fields mean "remaining" in older answers and
 * "used" in newer ones (src/utils/quota.ts), so a count alone is never turned into a percentage. Unverified: the
 * time fields' unit (seconds or milliseconds; both are accepted) and older `mmx` versions' output.
 */
import { isoTime, runJsonOr } from "./run-json.js";

export const MMX_ARGS = Object.freeze(["quota", "show", "--output", "json"]);
const MAX_WINDOWS = 8;
const FIVE_H = 5 * 3_600_000;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const text = (v, n = 40) => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, n) : null);

function windowOf(model, percent, status, resetAt, label) {
	if (num(status) === 3) return null; // unlimited
	const p = num(status) === 2 ? 0 : num(percent);
	if (p === null || p < 0 || p > 100) return null;
	const remainingPercent = Math.round(p * 10) / 10;
	const reset = isoTime(resetAt);
	return { window: model ? `${model} · ${label}` : label, remainingPercent, ...(reset ? { resetAt: reset } : {}), ...(remainingPercent <= 0 ? { limited: true } : {}) };
}

/** The `mmx quota show` body → `{ windows }`, or null. Pure. */
export function normalizeMinimaxQuota(body) {
	const rows = Array.isArray(body?.model_remains) ? body.model_remains.filter(isObj) : [];
	const windows = [];
	const seen = new Set();
	const one = rows.length === 1;
	for (const r of rows) {
		const model = one ? null : text(r.model_name);
		const start = Date.parse(isoTime(r.start_time) ?? "");
		const end = Date.parse(isoTime(r.end_time) ?? "");
		const span = Number.isFinite(start) && Number.isFinite(end) ? end - start : NaN;
		const label = Number.isFinite(span) && Math.abs(span - FIVE_H) < 30 * 60_000 ? "5h" : "interval";
		for (const w of [
			windowOf(model, r.current_interval_remaining_percent, r.current_interval_status, r.end_time, label),
			windowOf(model, r.current_weekly_remaining_percent, r.current_weekly_status, r.weekly_end_time, "weekly"),
		]) {
			if (!w || seen.has(w.window)) continue;
			seen.add(w.window);
			windows.push(w);
		}
		if (windows.length >= MAX_WINDOWS) break;
	}
	return windows.length ? { windows: windows.slice(0, MAX_WINDOWS) } : null;
}

/** Run `mmx quota show` once. Resolves to `{ windows }`, null, or `{ unavailable: reason }` (T-387); never rejects. */
export async function readMinimaxQuota({ command = "mmx", ...o } = {}) {
	const body = await runJsonOr(command, MMX_ARGS, o);
	return body?.unavailable ? body : normalizeMinimaxQuota(body);
}
