/**
 * T-130 (1): "seems stuck" alert. A session whose turn is running but which has produced no event for a while
 * gets one notification (kind `stalled`, through pushSend: the sealed phone push and the PC-side channels).
 *
 * No timer of its own: lib/index.js calls `tick()` from its existing 30-second sweep. The last event time comes
 * from what the plugin already keeps: `activityMap` for DSH sessions (touched on every session event), the event
 * log of an Agent Hub session (lib/acp/hub.js `s.events`) for ACP ones. A turn that started after its session's
 * last event counts from when this watch first saw it running, so a new turn on an old session is not "stuck".
 *
 * Not stuck: a session waiting for an approval or an answer (that has its own notification), a sub-agent or a
 * delegated session (its parent is the one the user follows). One alert per stall, and at most one per session
 * per hour (cool-down). Nothing here reads or sends session content: ids, times and the title only.
 */

/** Silence that counts as stuck (owner decision pending, see the T-130 report). Config: `stallAlert.minutes`. */
export const STALL_AFTER_MS = 15 * 60_000;
/** At most one alert per session in this window. */
export const STALL_COOLDOWN_MS = 60 * 60_000;
const MAX_TRACKED = 512;

/** `{ enabled, afterMs }` from the plugin config (`stallAlert: { enabled?: boolean, minutes?: number }`). */
export function stallConfig(config) {
	const c = config?.stallAlert ?? {};
	const minutes = Number(c.minutes);
	return { enabled: c.enabled !== false, afterMs: Number.isFinite(minutes) && minutes >= 2 && minutes <= 24 * 60 ? minutes * 60_000 : STALL_AFTER_MS };
}

/** Agent Hub sessions with a running turn: `{ sid, lastAt, waiting, title }`. The hub's `sessions` map is absent while it is off. */
export function hubStallCandidates(hub) {
	const sessions = hub?.sessions;
	if (!sessions || typeof sessions.values !== "function") return [];
	const out = [];
	for (const s of sessions.values()) {
		if (s?.turnRunning !== true || s.parentId || s.farewell || s.client?.exited) continue;
		const last = s.events?.[s.events.length - 1]?.time;
		out.push({ sid: s.id, lastAt: Number.isFinite(last) ? last : 0, waiting: (s.approvals?.size ?? 0) > 0 || (s.questions?.size ?? 0) > 0, title: s.title || s.agentId || "" });
	}
	return out;
}

/**
 * DSH sessions with a running agent: `running` = their ids, `activity` = lib/index.js `activityMap` (sid → last event
 * time), `pending` = the pending approval and question entries (`sessionId`), `sessions` = the host's session map.
 */
export function dshStallCandidates({ running = [], activity, pending = [], sessions }) {
	const waiting = new Set(pending.map((e) => e?.sessionId));
	return running
		.filter((sid) => typeof sid === "string" && sid !== "" && sessions?.get?.(sid)?.header?.origin !== "subagent")
		.map((sid) => ({ sid, lastAt: activity?.get?.(sid) ?? 0, waiting: waiting.has(sid) }));
}

/** The plugin config, read on every tick (a reload changes it): `createStallWatch({ ...stallOptions(() => config) })`. */
export const stallOptions = (configOf) => ({ enabled: () => stallConfig(configOf()).enabled, afterMs: () => stallConfig(configOf()).afterMs });

/**
 * @param {object} o
 * @param {() => Array<{sid: string, lastAt: number, waiting?: boolean, title?: string}>} o.candidates sessions whose turn runs now
 * @param {(sid: string, minutes: number, title: string) => Promise<boolean>|boolean} o.alert true = it reached someone
 */
export function createStallWatch({ candidates, alert, enabled = () => true, afterMs = () => STALL_AFTER_MS, cooldownMs = STALL_COOLDOWN_MS, now = Date.now, logger = {} }) {
	const firstSeen = new Map(); // sid -> when this watch first saw its turn running
	const alerted = new Map(); // sid -> { at, quietSince }: the last alert and the silence it was about
	const inFlight = new Set();
	const trim = (m) => { while (m.size > MAX_TRACKED) m.delete(m.keys().next().value); };

	return {
		/** One look at the running sessions; returns the ids alerted (for tests). */
		async tick() {
			if (!enabled()) return [];
			const t = now();
			let list;
			try {
				list = candidates() ?? [];
			} catch (err) {
				logger.warn?.(`mobile-remote: stall check failed (${err?.name ?? "error"})`);
				return [];
			}
			const running = new Set(list.map((c) => c.sid));
			for (const sid of firstSeen.keys()) if (!running.has(sid)) firstSeen.delete(sid);
			for (const [sid, a] of alerted) if (!running.has(sid) && t - a.at >= cooldownMs) alerted.delete(sid);
			const fired = [];
			for (const c of list) {
				if (typeof c.sid !== "string" || c.sid === "") continue;
				if (!firstSeen.has(c.sid)) firstSeen.set(c.sid, t);
				if (c.waiting) continue;
				const quietSince = Math.max(Number(c.lastAt) || 0, firstSeen.get(c.sid));
				const silent = t - quietSince;
				if (silent < afterMs()) continue;
				const last = alerted.get(c.sid);
				if (last && (last.quietSince === quietSince || t - last.at < cooldownMs)) continue;
				if (inFlight.has(c.sid)) continue;
				inFlight.add(c.sid);
				try {
					if (await alert(c.sid, Math.floor(silent / 60_000), c.title ?? "")) {
						alerted.set(c.sid, { at: t, quietSince });
						fired.push(c.sid);
						logger.info?.("mobile-remote: [stall] a running session has been silent; alert sent");
					}
				} catch (err) {
					logger.warn?.(`mobile-remote: stall alert failed (${err?.name ?? "error"})`);
				} finally {
					inFlight.delete(c.sid);
				}
			}
			trim(firstSeen);
			trim(alerted);
			return fired;
		},
	};
}

/** The plugin's watch over DSH sessions and Agent Hub sessions; [asks] are the pending approval and question maps. */
export function createDshStallWatch({ config, logger, running, activity, asks, sessions, hub, push, titleOf }) {
	return createStallWatch({ ...stallOptions(config), logger,
		candidates: () => [...dshStallCandidates({ running: running(), activity, pending: asks.flatMap((m) => [...m.values()]), sessions: sessions() }), ...hubStallCandidates(hub)],
		alert: (sid, min, title) => push("stalled", sid, title || titleOf(sid), `已有 ${min} 分钟没有新输出`) });
}
