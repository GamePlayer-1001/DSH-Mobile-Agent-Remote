/**
 * Pace marker and run-out forecast for quota windows and balances (T-134). Pure functions: no clock, no I/O.
 *
 * Input shapes are the ones the usage page already gets from `GET /api/account-usage` (lib/account-usage.js):
 *   window  = { window: "5h" | "weekly" | "monthly" | "<bucket> · 5h" | "2h" ..., remainingPercent, resetAt?, limited? }
 *   balance = { amount: "12.50", currency }
 * A reading for the forecast is `{ at, remaining }`: `at` in ms or an ISO string, `remaining` a percent or an amount.
 *
 * Pace marker: where an even spend over the window would stand now. elapsedPercent = time gone / window length;
 * usedPercent = 100 - remainingPercent; delta = used - elapsed (positive = spending faster than even).
 * Run-out forecast: the spend rate per hour, from a least-squares line through the readings since the last rise
 * (a rise is a reset or a top-up), else from the average since the window started; then when `remaining` reaches 0
 * and whether that is before the reset.
 */

const HOUR_MS = 3_600_000;

/** Window lengths for the labels `usageWindowLabel` produces. "monthly" is 30 days, as there. */
export const WINDOW_SECONDS = Object.freeze({ "5h": 18_000, weekly: 604_800, monthly: 2_592_000 });

/** Seconds in a window label ("5h", "weekly", "Codex Spark · 5h", "2w", "90m", "45s"), or null. */
export function windowSeconds(label) {
	if (typeof label !== "string") return null;
	const last = label.split("·").pop().trim();
	if (Object.hasOwn(WINDOW_SECONDS, last)) return WINDOW_SECONDS[last];
	const m = /^(\d+)(w|h|m|s)$/.exec(last);
	if (!m) return null;
	const n = Number(m[1]);
	if (!(n > 0)) return null;
	return n * { w: 604_800, h: 3_600, m: 60, s: 1 }[m[2]];
}

/** Milliseconds from a number (ms) or a date string; null when neither. */
export function toMs(value) {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value !== "string" || value.trim() === "") return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
}

const finite = (v) => {
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	}
	return null;
};

/**
 * Pace marker for one window.
 * @param {{ remainingPercent:number, resetAt?:string|number, windowSeconds?:number, window?:string }} w
 * @param {{ now:number, tolerance?:number }} opts tolerance: percentage points still counted as "on pace" (default 5)
 * @returns {{ elapsedPercent:number, usedPercent:number, delta:number, state:"under"|"on"|"over" } | null}
 *   null when the window length or reset time is unknown, or the reset is not in the window ahead.
 */
export function paceMarker(w, { now, tolerance = 5 } = {}) {
	const remaining = finite(w?.remainingPercent);
	const seconds = finite(w?.windowSeconds) ?? windowSeconds(w?.window);
	const resetMs = toMs(w?.resetAt);
	const nowMs = toMs(now);
	if (remaining === null || remaining < 0 || remaining > 100 || !(seconds > 0) || resetMs === null || nowMs === null) return null;
	const lengthMs = seconds * 1000;
	const leftMs = resetMs - nowMs;
	if (leftMs <= 0 || leftMs > lengthMs) return null;
	const elapsedPercent = round1(((lengthMs - leftMs) / lengthMs) * 100);
	const usedPercent = round1(100 - remaining);
	const delta = round1(usedPercent - elapsedPercent);
	const state = delta > tolerance ? "over" : delta < -tolerance ? "under" : "on";
	return { elapsedPercent, usedPercent, delta, state };
}

/** Least-squares slope (units per ms) of `remaining` over `at`; null with fewer than two distinct times. */
function slope(points) {
	const n = points.length;
	if (n < 2) return null;
	const mx = points.reduce((s, p) => s + p.at, 0) / n;
	const my = points.reduce((s, p) => s + p.remaining, 0) / n;
	let num = 0;
	let den = 0;
	for (const p of points) {
		num += (p.at - mx) * (p.remaining - my);
		den += (p.at - mx) ** 2;
	}
	return den > 0 ? num / den : null;
}

/** Valid readings sorted by time, cut to those after the last rise of more than `riseEpsilon` (reset or top-up). */
export function currentSegment(readings, { riseEpsilon = 0.5 } = {}) {
	const pts = (Array.isArray(readings) ? readings : [])
		.map((r) => ({ at: toMs(r?.at), remaining: finite(r?.remaining) }))
		.filter((p) => p.at !== null && p.remaining !== null)
		.sort((a, b) => a.at - b.at);
	let start = 0;
	for (let i = 1; i < pts.length; i++) if (pts[i].remaining - pts[i - 1].remaining > riseEpsilon) start = i;
	return pts.slice(start);
}

/**
 * Run-out forecast.
 * @param {{ at:number|string, remaining:number|string }[]} readings  oldest first or not; percents or amounts
 * @param {{ now:number, resetAt?:string|number, windowSeconds?:number, remaining?:number, minSpanMs?:number }} opts
 *   remaining: the current value when it is not the newest reading; windowSeconds + resetAt allow the
 *   window-average fallback (percent windows only: it assumes the window started at 100).
 * @returns {{ ratePerHour:number, runOutAt:string|null, beforeReset:boolean|null, basis:"readings"|"window-average" } | null}
 *   ratePerHour is spend per hour (>= 0). runOutAt null = not spending. null overall = not enough to say.
 */
export function runOutForecast(readings, { now, resetAt, windowSeconds: seconds, remaining, minSpanMs = 10 * 60_000, riseEpsilon } = {}) {
	const nowMs = toMs(now);
	if (nowMs === null) return null;
	const resetMs = toMs(resetAt);
	let seg = currentSegment(readings, { riseEpsilon }).filter((p) => p.at <= nowMs);
	const given = finite(remaining);
	// The current value rose above the newest reading: a reset or top-up since, so the readings say nothing.
	if (given !== null && seg.length && given - seg[seg.length - 1].remaining > (riseEpsilon ?? 0.5)) seg = [];
	if (given !== null && seg.length && seg[seg.length - 1].at < nowMs) seg = [...seg, { at: nowMs, remaining: given }];
	const current = given ?? (seg.length ? seg[seg.length - 1].remaining : null);
	if (current === null) return null;
	let perMs = null;
	let basis = null;
	if (seg.length >= 2 && seg[seg.length - 1].at - seg[0].at >= minSpanMs) {
		const s = slope(seg);
		if (s !== null) {
			perMs = Math.max(0, -s);
			basis = "readings";
		}
	}
	if (perMs === null && seconds > 0 && resetMs !== null) {
		const lengthMs = seconds * 1000;
		const elapsed = lengthMs - (resetMs - nowMs);
		if (elapsed > 0 && elapsed <= lengthMs && current >= 0 && current <= 100) {
			perMs = (100 - current) / elapsed;
			basis = "window-average";
		}
	}
	if (perMs === null) return null;
	const ratePerHour = round2(perMs * HOUR_MS);
	if (current <= 0) return { ratePerHour, runOutAt: new Date(nowMs).toISOString(), beforeReset: resetMs === null ? null : true, basis };
	if (perMs <= 0) return { ratePerHour: 0, runOutAt: null, beforeReset: resetMs === null ? null : false, basis };
	const outMs = nowMs + current / perMs;
	return {
		ratePerHour,
		runOutAt: new Date(outMs).toISOString(),
		beforeReset: resetMs === null ? null : outMs < resetMs,
		basis,
	};
}

/**
 * Pace and forecast for one usage-page window. `history` = earlier readings of the same window
 * ({ at, remaining: remainingPercent }); may be empty.
 */
export function forecastWindow(w, history = [], { now } = {}) {
	const seconds = windowSeconds(w?.window);
	return {
		pace: paceMarker({ ...w, windowSeconds: seconds ?? undefined }, { now }),
		forecast: runOutForecast(history, { now, resetAt: w?.resetAt, windowSeconds: seconds ?? undefined, remaining: w?.remainingPercent }),
	};
}

function round1(n) {
	return Math.round(n * 10) / 10;
}
function round2(n) {
	return Math.round(n * 100) / 100;
}
