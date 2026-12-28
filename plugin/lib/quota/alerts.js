/**
 * 20% / 5% quota alerts (T-134). Pure: the caller keeps `state` on disk and sends the push.
 *
 * Rule (owner, docs/PLAN.md T-134): an alert fires when two readings at least a minute apart are both below the
 * level; once per agent, bucket (source) and window, until that window is refilled (a reset or a top-up lifts it
 * at least REARM points above the level again). When a window drops below 5% at once, only the 5% alert goes out and
 * the 20% one counts as sent. Everything that fires in one step is merged into one push by the caller.
 *
 * T-230: the levels can be changed from the phone (`opts.levels`, up to two; [] = off); 20 and 5 stay the default.
 *
 * state = { [key]: { below: { [level]: firstAtMs }, sent: { [level]: atMs }, seen: atMs } }
 * key   = `${agent}|${source}|${window}`
 */

export const LEVELS = Object.freeze([5, 20]); // checked low first, so a drop past both sends one alert
export const CONFIRM_MS = 60_000;
/** A reading taken a little early still counts as "a minute apart" (timers drift). */
const CONFIRM_SLACK_MS = 5_000;
export const REARM = 5;
const FORGET_MS = 8 * 86_400_000;

export const alertKey = (r) => `${r.agent}|${r.source ?? ""}|${r.window}`;

/**
 * Feed one round of readings.
 * @param {object} state  mutated in place (and returned)
 * @param {{ agent:string, source?:string, window:string, remainingPercent:number, resetAt?:string }[]} readings
 * @param {{ now:number, canFire?:boolean, levels?:number[] }} opts canFire false: track but fire nothing (no phone to tell yet)
 * @returns {{ state:object, fired:{ key, agent, source, window, level, remainingPercent, resetAt? }[], confirm:boolean }}
 *   confirm: a reading went below a level for the first time; read again in a minute.
 */
export function stepAlerts(state, readings, { now, canFire = true, levels: wanted = LEVELS } = {}) {
	const s = state && typeof state === "object" ? state : {};
	const levels = [...new Set((Array.isArray(wanted) ? wanted : LEVELS).filter((l) => typeof l === "number" && l > 0 && l <= 100))].sort((a, b) => a - b);
	const fired = [];
	let confirm = false;
	for (const r of Array.isArray(readings) ? readings : []) {
		const rem = r?.remainingPercent;
		if (typeof r?.agent !== "string" || typeof r?.window !== "string" || typeof rem !== "number" || !Number.isFinite(rem)) continue;
		const key = alertKey(r);
		const e = (s[key] ??= { below: {}, sent: {} });
		e.below ??= {};
		e.sent ??= {};
		e.seen = now;
		for (const m of [e.below, e.sent]) for (const k of Object.keys(m)) if (!levels.includes(Number(k))) delete m[k];
		for (const level of levels) {
			if (rem >= level) {
				delete e.below[level];
				if (e.sent[level] !== undefined && rem >= level + REARM) delete e.sent[level];
				continue;
			}
			if (e.sent[level] !== undefined) continue;
			if (e.below[level] === undefined) {
				e.below[level] = now;
				confirm = true;
				continue;
			}
			if (now - e.below[level] < CONFIRM_MS - CONFIRM_SLACK_MS || !canFire) {
				confirm ||= canFire;
				continue;
			}
			fired.push({ key, agent: r.agent, source: r.source ?? "", window: r.window, level, remainingPercent: rem, ...(r.resetAt ? { resetAt: r.resetAt } : {}), firstBelow: e.below[level], firedAt: now });
			e.sent[level] = now;
			delete e.below[level];
			for (const higher of levels) if (higher > level && e.sent[higher] === undefined) { e.sent[higher] = now; delete e.below[higher]; }
		}
	}
	for (const [k, e] of Object.entries(s)) if (!(now - (e?.seen ?? 0) < FORGET_MS)) delete s[k];
	return { state: s, fired, confirm };
}

/** The push did not reach any phone: take the fired alerts back, so the next confirmed reading tries again. */
export function unfire(state, fired) {
	for (const f of fired ?? []) {
		const e = state?.[f.key];
		if (!e || e.sent[f.level] !== f.firedAt) continue;
		for (const [level, at] of Object.entries(e.sent)) if (Number(level) >= f.level && at === f.firedAt) delete e.sent[level];
		e.below[f.level] = f.firstBelow ?? 0;
	}
	return state;
}
