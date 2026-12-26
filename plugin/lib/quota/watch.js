/**
 * T-230: three quota alerts beside the 20% / 5% ones (lib/quota/alerts.js). Pure: the caller keeps `state` on disk,
 * samples whether a task is running, and sends the push.
 *
 *   early  the window was refilled (up by EARLY_RISE points or more) while its last known reset time was still more
 *          than EARLY_MARGIN_MS away: the vendor reset it early (or a top-up landed). Once per window cycle.
 *   drop   it fell by `dropPoints` or more within `dropMinutes` (defaults 20 points in 30 minutes). Then quiet for
 *          DROP_COOLDOWN_MS on that window.
 *   idle   it fell by IDLE_POINTS or more while no task ran on this computer, counted from the first reading taken
 *          IDLE_GRACE_MS after the last task (usage can show up a few minutes late). Then quiet for IDLE_COOLDOWN_MS.
 *          When idle and drop both match, only idle goes out (it says more), and it starts the drop cooldown too.
 *
 * state = { [key]: { pts: [{ at, rem }], resetAt?: string, early?: string, dropAt?: number, idleAt?: number, seen } }
 * key   = `${agent}|${source}|${window}` (alertKey)
 */
import { alertKey } from "./alerts.js";

export const EARLY_RISE = 20;
export const EARLY_MARGIN_MS = 15 * 60_000;
export const DROP_COOLDOWN_MS = 3 * 3_600_000;
export const IDLE_POINTS = 3;
export const IDLE_GRACE_MS = 10 * 60_000;
export const IDLE_COOLDOWN_MS = 6 * 3_600_000;
const KEEP_PTS_MS = 4 * 3_600_000;
const MAX_PTS = 64;
const FORGET_MS = 8 * 86_400_000;

/** The alert settings the phone can change (`POST /api/quota/alerts`), with their defaults and bounds. */
export const ALERT_DEFAULTS = Object.freeze({ levels: Object.freeze([20, 5]), early: true, drop: true, dropPoints: 20, dropMinutes: 30, idle: true });
export const ALERT_BOUNDS = Object.freeze({ level: [1, 50], dropPoints: [5, 80], dropMinutes: [10, 240], maxLevels: 2 });

const intIn = (v, [lo, hi]) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);

/**
 * Settings merged over the defaults. Strict: anything out of bounds makes the whole patch invalid (returns null), so a
 * bad request never half-applies. `levels`: up to two distinct whole percentages, [] turns the level alerts off.
 */
export function mergeAlertPrefs(base, patch) {
	const out = { ...ALERT_DEFAULTS, ...(base && typeof base === "object" ? base : {}) };
	if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null;
	for (const [k, v] of Object.entries(patch)) {
		if (k === "levels") {
			if (!Array.isArray(v) || v.length > ALERT_BOUNDS.maxLevels) return null;
			const ls = v.map((x) => intIn(x, ALERT_BOUNDS.level));
			if (ls.includes(null) || new Set(ls).size !== ls.length) return null;
			out.levels = ls.sort((a, b) => b - a);
		} else if (k === "early" || k === "drop" || k === "idle") {
			if (typeof v !== "boolean") return null;
			out[k] = v;
		} else if (k === "dropPoints" || k === "dropMinutes") {
			const n = intIn(v, ALERT_BOUNDS[k]);
			if (n === null) return null;
			out[k] = n;
		} else return null;
	}
	return { levels: [...out.levels], early: out.early, drop: out.drop, dropPoints: out.dropPoints, dropMinutes: out.dropMinutes, idle: out.idle };
}

/** Kept settings read back from disk: anything unreadable falls back to the default for that field. */
export function readAlertPrefs(saved) {
	const out = { ...ALERT_DEFAULTS, levels: [...ALERT_DEFAULTS.levels] };
	if (!saved || typeof saved !== "object") return out;
	for (const [k, v] of Object.entries(saved)) {
		const one = mergeAlertPrefs(out, { [k]: v });
		if (one) Object.assign(out, one);
	}
	return out;
}

/**
 * Feed one round of readings.
 * @param {object} state mutated in place
 * @param {{ agent, source?, window, remainingPercent, resetAt? }[]} readings
 * @param {{ now:number, prefs?:object, idleSince?:number|null }} opts idleSince: since when no task has run on this
 *   computer (ms), or null while one runs now
 * @returns {{ fired: { key, type:"early"|"drop"|"idle", agent, source, window, remainingPercent, points?, minutes? }[] }}
 */
export function stepWatch(state, readings, { now, prefs = ALERT_DEFAULTS, idleSince = null } = {}) {
	const s = state && typeof state === "object" ? state : {};
	const fired = [];
	for (const r of Array.isArray(readings) ? readings : []) {
		const rem = r?.remainingPercent;
		if (typeof r?.agent !== "string" || typeof r?.window !== "string" || typeof rem !== "number" || !Number.isFinite(rem)) continue;
		const key = alertKey(r);
		const e = (s[key] ??= { pts: [] });
		if (!Array.isArray(e.pts)) e.pts = [];
		e.seen = now;
		const base = { key, agent: r.agent, source: r.source ?? "", window: r.window, remainingPercent: rem };
		const prev = e.pts.at(-1);
		const knownReset = typeof e.resetAt === "string" ? Date.parse(e.resetAt) : NaN;
		if (prev && rem - prev.rem >= EARLY_RISE) {
			// Refilled. Early only when the reset we knew of was still well ahead; once per cycle.
			if (prefs.early && Number.isFinite(knownReset) && knownReset - now > EARLY_MARGIN_MS && e.early !== e.resetAt) {
				fired.push({ ...base, type: "early", points: Math.round(rem - prev.rem) });
				e.early = e.resetAt;
			}
			e.pts = [];
		} else if (prev && rem > prev.rem) {
			e.pts = []; // a small rise (rounding, a top-up): start the history again, never count across it
		}
		e.pts.push({ at: now, rem });
		e.pts = e.pts.filter((p) => now - p.at < KEEP_PTS_MS).slice(-MAX_PTS);
		if (typeof r.resetAt === "string" && Number.isFinite(Date.parse(r.resetAt))) e.resetAt = r.resetAt;

		let idleHit = null;
		if (prefs.idle && typeof idleSince === "number" && !(now - (e.idleAt ?? -Infinity) < IDLE_COOLDOWN_MS)) {
			const from = e.pts.find((p) => p.at >= idleSince + IDLE_GRACE_MS);
			if (from && from.at < now && from.rem - rem >= IDLE_POINTS) {
				idleHit = { ...base, type: "idle", points: Math.round(from.rem - rem), minutes: Math.round((now - from.at) / 60_000) };
			}
		}
		let dropHit = null;
		if (prefs.drop && !(now - (e.dropAt ?? -Infinity) < DROP_COOLDOWN_MS)) {
			const span = prefs.dropMinutes * 60_000;
			const top = e.pts.filter((p) => now - p.at <= span && p.at < now).reduce((m, p) => (m && m.rem >= p.rem ? m : p), null);
			if (top && top.rem - rem >= prefs.dropPoints) {
				dropHit = { ...base, type: "drop", points: Math.round(top.rem - rem), minutes: Math.max(1, Math.round((now - top.at) / 60_000)) };
			}
		}
		if (idleHit) {
			fired.push(idleHit);
			e.idleAt = now;
			e.dropAt = now; // the same fall: no drop alert on its heels
		} else if (dropHit) {
			fired.push(dropHit);
			e.dropAt = now;
		}
	}
	for (const [k, e] of Object.entries(s)) if (!(now - (e?.seen ?? 0) < FORGET_MS)) delete s[k];
	return { state: s, fired };
}

/** The push did not go out: take the event alerts back so the same change can fire again later. */
export function unwatch(state, fired) {
	for (const f of fired ?? []) {
		const e = state?.[f.key];
		if (!e) continue;
		if (f.type === "early") delete e.early;
		if (f.type === "drop") delete e.dropAt;
		if (f.type === "idle") { delete e.idleAt; delete e.dropAt; }
	}
	return state;
}
