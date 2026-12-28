/**
 * T-130 (1), T-374 (D130): "seems stuck" alerts, by kind.
 *
 * Four kinds, each its own rule and its own words (lib/push-copy.js `detail.stalled*`, and the app's inbox):
 *   silent    a running turn produced no event for a while (`stallAlert.minutes`, default 15)
 *   repeated  the same tool error came back REPEAT_ERRORS times in one turn
 *   overdue   a turn ran far past what this agent's turns usually take (OVERDUE_FACTOR × the median of its last
 *             finished turns, at least OVERDUE_MIN_MS; OVERDUE_DEFAULT_MS while fewer than MIN_SAMPLES are known)
 *   one-turn  a turn ended with steps of its own plan still open (and no question to the user at the end), or was
 *             cut off (max tokens, max turn requests); told once the session stayed idle for ONE_TURN_GRACE_MS
 * Never a stall: a command or build that is still running (its time is not counted in "overdue" either, and a
 * command that streams output makes no session event), a session waiting for an approval or an answer (that has its
 * own notification), a sub-agent or a delegated session (its parent is the one the user follows).
 *
 * What the phone is told: one push (`stalled`, through pushSend: the sealed phone push and the PC-side channels) and
 * one entry in the in-app notification list (`text.key` = `stalled-<kind>`), where the app offers two actions, both
 * only on the user's tap: "Nudge it" (POST /api/stall/nudge, lib/routes/stall.js) and "Another agent takes a
 * read-only look" (POST /api/agents/handoff with `peek: true`, lib/acp/parallel.js). Nothing is sent to an agent
 * from here, with one exception the user switches on: a turn that stopped because the agent's usage limit was used
 * up is continued once after the limit resets (`resumeAfterLimit` in the phone's assistant preferences, off by
 * default; it spends the user's quota, which the phone says before it is turned on).
 *
 * No timer of its own: lib/index.js calls `tick()` from its 30-second sweep. Facts come from the session events the
 * plugin already sees: the event log of an Agent Hub session (lib/acp/hub.js `s.events`) and, for DSH sessions, the
 * events of their latest turn, kept here from `session/event` (`activityMap` for the time of the last one). One alert
 * per stall, and per session and kind at most one an hour (cool-down). Nothing here reads or sends session content
 * beyond ids, times, counts and the title.
 */
import { summarizeEvent } from "./timeline.js";
import { SHELL_TOOLS } from "./turn-result.js";

/** Silence that counts as stuck. Config: `stallAlert.minutes`. */
export const STALL_AFTER_MS = 15 * 60_000;
/** At most one alert per session and kind in this window. */
export const STALL_COOLDOWN_MS = 60 * 60_000;
/** The same tool error this many times in one turn. */
export const REPEAT_ERRORS = 3;
export const OVERDUE_FACTOR = 4;
export const OVERDUE_MIN_MS = 30 * 60_000;
export const OVERDUE_DEFAULT_MS = 2 * 60 * 60_000;
export const MIN_SAMPLES = 3;
const MAX_SAMPLES = 20;
/** A turn that stopped early is told when the session stayed idle this long, and only within ONE_TURN_WINDOW_MS. */
export const ONE_TURN_GRACE_MS = 2 * 60_000;
const ONE_TURN_WINDOW_MS = 30 * 60_000;
/** A used-up limit is continued this long after its reset time, and not after RESUME_MAX_MS. */
export const RESUME_MARGIN_MS = 60_000;
const RESUME_MAX_MS = 7 * 24 * 60 * 60_000;
export const RESUME_TEXT = "The usage limit has reset. Please carry on from where you stopped.";
export const STALL_KINDS = Object.freeze(["silent", "repeated", "overdue", "one-turn"]);
const MAX_TRACKED = 512;
const MAX_TURN_EVENTS = 400;
const OBSERVED = new Set(["turn/start", "turn/end", "tool/call", "tool/result", "todo/write", "assistant/message"]);

/** `{ enabled, afterMs }` from the plugin config (`stallAlert: { enabled?: boolean, minutes?: number }`). */
export function stallConfig(config) {
	const c = config?.stallAlert ?? {};
	const minutes = Number(c.minutes);
	return { enabled: c.enabled !== false, afterMs: Number.isFinite(minutes) && minutes >= 2 && minutes <= 24 * 60 ? minutes * 60_000 : STALL_AFTER_MS };
}

const isCommand = (d) => d?.kind === "execute" || SHELL_TOOLS.has(String(d?.name ?? "").toLowerCase());
/** An error's identity: the tool and the first line of its text, spaces and long ids folded. */
const errorSig = (d) => `${String(d?.name ?? "").toLowerCase()}|${String(d?.text ?? "").replace(/\b[0-9a-f]{8,}\b/gi, "#").replace(/\s+/g, " ").trim().slice(0, 200)}`;
const replyText = (d) => (typeof d?.text === "string" ? d.text : (Array.isArray(d?.message?.content) ? d.message.content : []).filter((b) => b?.type === "text").map((b) => b.text ?? "").join(""));
/** How a turn ended, in the Hub's words (ACP stop reasons); a DSH `reason.kind` is mapped onto them. */
const DSH_END = { completed: "end_turn", "max-tokens": "max_tokens", aborted: "cancelled", blocked: "blocked", error: "error", interrupted: "error" };
const endKind = (d) => (typeof d?.stopReason === "string" ? d.stopReason : DSH_END[d?.reason?.kind] ?? (typeof d?.reason === "string" ? d.reason : "unknown"));

/**
 * What the latest turn in [events] (`{ type, data, time }`, oldest first) shows, or null before any turn started:
 * `{ turn, startedAt, end?: { at, kind, resetAt? }, commandOpen, workMs, repeat?: { sig, count }, stepsLeft, asked }`.
 * `workMs`: the turn's time so far without the time its commands ran.
 */
export function turnFacts(events, now) {
	if (!Array.isArray(events)) return null;
	let i = events.length - 1;
	while (i >= 0 && events[i]?.type !== "turn/start") i--;
	if (i < 0) return null;
	const startedAt = Number(events[i].time) || 0;
	const f = { turn: events[i].data?.turn ?? null, startedAt, end: null, commandOpen: false, workMs: 0, repeat: null, stepsLeft: 0, asked: false };
	const open = new Map();
	const errors = new Map();
	let commandMs = 0;
	let todos = null;
	let reply = "";
	for (const e of events.slice(i + 1)) {
		const d = e?.data ?? {};
		const at = Number(e?.time) || 0;
		if (e?.type === "tool/call" && isCommand(d)) open.set(String(d.callId ?? `#${open.size}`), at);
		else if (e?.type === "tool/result") {
			const id = String(d.callId ?? "");
			if (open.has(id)) {
				commandMs += Math.max(0, at - open.get(id));
				open.delete(id);
			}
			if (d.isError === true) {
				const sig = errorSig(d);
				const count = (errors.get(sig) ?? 0) + 1;
				errors.set(sig, count);
				if (count >= REPEAT_ERRORS && count > (f.repeat?.count ?? 0)) f.repeat = { sig, count };
			}
		} else if (e?.type === "todo/write") todos = Array.isArray(d.todos) ? d.todos : null;
		else if (e?.type === "assistant/message") {
			const text = replyText(d).trim();
			if (text) reply = text;
		} else if (e?.type === "turn/end") {
			f.end = { at, kind: endKind(d), ...(typeof d.resetAt === "string" ? { resetAt: d.resetAt } : {}) };
			break;
		}
	}
	const until = f.end?.at ?? now;
	f.commandOpen = !f.end && open.size > 0;
	const openMs = f.commandOpen ? until - Math.min(...open.values()) : 0;
	f.workMs = Math.max(0, until - startedAt - commandMs - openMs);
	f.stepsLeft = (todos ?? []).filter((t) => t?.status !== "completed").length;
	f.asked = /[?？]$/.test(reply);
	return f;
}

/**
 * Agent Hub sessions: `{ sid, agent, running, lastAt, waiting, title, facts }`, idle ones too (a turn that stopped
 * early, a used-up limit). The hub's `sessions` map is absent while it is off.
 */
export function hubStallCandidates(hub, now = Date.now()) {
	const sessions = hub?.sessions;
	if (!sessions || typeof sessions.values !== "function") return [];
	const out = [];
	for (const s of sessions.values()) {
		if (!s || s.parentId || s.farewell || s.client?.exited || s.endReason) continue;
		const events = Array.isArray(s.events) ? s.events : [];
		if (s.turnRunning !== true && events.length === 0) continue;
		const last = events[events.length - 1]?.time;
		out.push({ sid: s.id, agent: s.agentId ?? "", running: s.turnRunning === true, lastAt: Number.isFinite(last) ? last : 0,
			waiting: (s.approvals?.size ?? 0) > 0 || (s.questions?.size ?? 0) > 0, title: s.title || s.agentId || "", facts: turnFacts(events, now) });
	}
	return out;
}

/** Keeps the events of each DSH session's latest turn, as the timeline sends them (`turnLog`: sid → events). */
export function observeDshEvent(turnLog, session, event, at) {
	if (!OBSERVED.has(event?.type) || typeof session?.id !== "string" || session.header?.origin === "subagent") return;
	const e = { type: event.type, data: summarizeEvent(event).data ?? {}, time: at };
	if (event.type === "turn/start") {
		turnLog.delete(session.id);
		turnLog.set(session.id, [e]);
		while (turnLog.size > MAX_TRACKED) turnLog.delete(turnLog.keys().next().value);
		return;
	}
	const list = turnLog.get(session.id);
	if (list && list.length < MAX_TURN_EVENTS) list.push(e);
	else if (list && event.type === "turn/end") list[list.length - 1] = e; // a very long turn still records its end
}

/**
 * DSH sessions: those with a running agent (`running`: their ids; `activity`: lib/index.js `activityMap`, sid → last
 * event time; `pending`: the pending approval and question entries) and those whose latest turn, seen here, ended.
 */
export function dshStallCandidates({ running = [], activity, pending = [], sessions, turnLog = new Map(), now = Date.now() }) {
	const waiting = new Set(pending.map((e) => e?.sessionId));
	const live = new Set(running.filter((sid) => typeof sid === "string" && sid !== "" && sessions?.get?.(sid)?.header?.origin !== "subagent"));
	const out = [...live].map((sid) => ({ sid, agent: "dsh", running: true, lastAt: activity?.get?.(sid) ?? 0, waiting: waiting.has(sid), facts: turnFacts(turnLog.get(sid), now) }));
	for (const [sid, events] of turnLog) {
		if (live.has(sid)) continue;
		const facts = turnFacts(events, now);
		if (!facts?.end || now - facts.end.at > RESUME_MAX_MS) turnLog.delete(sid);
		else out.push({ sid, agent: "dsh", running: false, lastAt: facts.end.at, waiting: waiting.has(sid), facts });
	}
	return out;
}

/** The plugin config, read on every tick (a reload changes it): `createStallWatch({ ...stallOptions(() => config) })`. */
export const stallOptions = (configOf) => ({ enabled: () => stallConfig(configOf()).enabled, afterMs: () => stallConfig(configOf()).afterMs });

const median = (xs) => {
	const s = [...xs].sort((a, b) => a - b);
	return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * @param {object} o
 * @param {() => Array<{sid: string, agent?: string, running?: boolean, lastAt: number, waiting?: boolean, title?: string, facts?: object|null}>} o.candidates
 *   sessions to look at (`running` absent = true, for callers that list running sessions only)
 * @param {(sid: string, stall: {kind: string, key: string, id: string, minutes?: number, count?: number, steps?: number}, title: string) => Promise<boolean>|boolean} o.alert
 *   true = it reached someone (else it is tried again on the next tick)
 * @param {() => boolean} [o.resumeOn] the user's "continue after the limit resets" switch; off by default
 * @param {(sid: string) => Promise<boolean>|boolean} [o.resume] sends RESUME_TEXT to the session
 */
export function createStallWatch({ candidates, alert, resume = () => false, resumeOn = () => false, enabled = () => true, afterMs = () => STALL_AFTER_MS, cooldownMs = STALL_COOLDOWN_MS, now = Date.now, logger = {} }) {
	const state = new Map(); // sid -> { runningSince, alerts: { kind: { at, key } }, last, learned, resumed }
	const samples = new Map(); // agent -> work times of its last finished turns
	const inFlight = new Set();
	const stateOf = (sid) => {
		if (!state.has(sid)) state.set(sid, { runningSince: undefined, alerts: {}, last: 0, learned: null, resumed: null });
		return state.get(sid);
	};
	const overdueAfter = (agent) => {
		const xs = samples.get(agent) ?? [];
		return xs.length >= MIN_SAMPLES ? Math.max(OVERDUE_MIN_MS, OVERDUE_FACTOR * median(xs)) : OVERDUE_DEFAULT_MS;
	};
	const learn = (c, f, st) => {
		if (f.end.kind !== "end_turn" || st.learned === f.turn) return;
		st.learned = f.turn;
		const xs = samples.get(c.agent ?? "") ?? [];
		xs.push(f.workMs);
		if (xs.length > MAX_SAMPLES) xs.shift();
		samples.set(c.agent ?? "", xs);
		while (samples.size > 64) samples.delete(samples.keys().next().value);
	};
	/** What a running turn shows now, most specific first. */
	const runningStalls = (c, f, st, t) => {
		const out = [];
		if (f?.repeat) out.push({ kind: "repeated", key: `${f.turn}:${f.repeat.sig}`, count: f.repeat.count });
		if (f?.commandOpen) return out; // a command or build is running: never "silent" nor "overdue"
		const quietSince = Math.max(Number(c.lastAt) || 0, st.runningSince);
		if (t - quietSince >= afterMs()) out.push({ kind: "silent", key: String(quietSince), minutes: Math.floor((t - quietSince) / 60_000) });
		if (f && f.workMs >= overdueAfter(c.agent ?? "")) out.push({ kind: "overdue", key: String(f.turn), minutes: Math.floor((t - f.startedAt) / 60_000) });
		return out;
	};
	const idleStalls = (f, t) => {
		const age = t - f.end.at;
		if (age < ONE_TURN_GRACE_MS || age > ONE_TURN_WINDOW_MS) return [];
		const k = f.end.kind;
		const early = (k === "end_turn" && f.stepsLeft > 0 && !f.asked) || k === "max_tokens" || k === "max_turn_requests";
		return early ? [{ kind: "one-turn", key: String(f.turn), steps: f.stepsLeft }] : [];
	};
	const maybeResume = async (c, f, st, t) => {
		if (f.end.kind !== "usage_limit" || st.resumed === f.turn) return;
		const at = Date.parse(f.end.resetAt ?? "");
		if (!Number.isFinite(at) || t < at + RESUME_MARGIN_MS || t - f.end.at > RESUME_MAX_MS || !resumeOn()) return;
		st.resumed = f.turn; // once, whatever happens
		try {
			if (await resume(c.sid)) logger.info?.("mobile-remote: [stall] a session stopped by its usage limit was continued after the reset");
		} catch (err) {
			logger.warn?.(`mobile-remote: continuing after the usage limit failed (${err?.name ?? "error"})`);
		}
	};

	return {
		/** One look at the sessions; returns the ids alerted (for tests). */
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
			const present = new Set(list.map((c) => c.sid));
			for (const [sid, st] of state) if (!present.has(sid) && t - st.last >= cooldownMs) state.delete(sid);
			const fired = [];
			for (const c of list) {
				if (typeof c.sid !== "string" || c.sid === "") continue;
				const st = stateOf(c.sid);
				const f = c.facts ?? null;
				const running = c.running !== false && !f?.end;
				if (!running) st.runningSince = undefined;
				else if (st.runningSince === undefined) st.runningSince = t;
				if (!running && f?.end) learn(c, f, st);
				if (c.waiting) continue;
				if (!running && f?.end) await maybeResume(c, f, st, t);
				const found = (running ? runningStalls(c, f, st, t) : f?.end ? idleStalls(f, t) : [])
					.find((s) => !st.alerts[s.kind] || (st.alerts[s.kind].key !== s.key && t - st.alerts[s.kind].at >= cooldownMs));
				if (!found || inFlight.has(c.sid)) continue;
				inFlight.add(c.sid);
				try {
					if (await alert(c.sid, { ...found, id: `${c.sid}:${found.kind}:${found.key}` }, c.title ?? "")) {
						st.alerts[found.kind] = { at: t, key: found.key };
						st.last = t;
						fired.push(c.sid);
						logger.info?.(`mobile-remote: [stall] ${found.kind}; alert sent`);
					}
				} catch (err) {
					logger.warn?.(`mobile-remote: stall alert failed (${err?.name ?? "error"})`);
				} finally {
					inFlight.delete(c.sid);
				}
			}
			while (state.size > MAX_TRACKED) state.delete(state.keys().next().value);
			return fired;
		},
	};
}

/** The plugin's own (Simplified Chinese) detail line; lib/push-copy.js words it in each phone's language. */
export function stallDetail(stall) {
	switch (stall?.kind) {
		case "repeated": return `同一个错误已出现 ${stall.count} 次`;
		case "overdue": return `已运行 ${stall.minutes} 分钟，远超平时用时`;
		case "one-turn": return "一轮就停了，活还没做完";
		default: return `已有 ${stall?.minutes ?? 0} 分钟没有新输出`;
	}
}

/** The entry in the in-app notification list (as lib/index.js pushNotification writes them), with the kind for the app. */
export function noteStall(deps, { sid, title, stall, at }) {
	const { notifStore, readIds, broadcast } = deps;
	if (!notifStore) return;
	const id = `${sid}:stalled:${at}:${Math.random().toString(36).slice(2, 8)}`;
	const args = { ...(stall.minutes !== undefined ? { minutes: stall.minutes } : {}), ...(stall.count !== undefined ? { count: stall.count } : {}), ...(stall.steps !== undefined ? { steps: stall.steps } : {}) };
	const n = { id, kind: "stalled", sessionId: sid, title, detail: stallDetail(stall), time: at, text: { key: `stalled-${stall.kind}`, args } };
	notifStore.set(id, n);
	if (notifStore.size > (deps.NOTIF_MAX ?? 100)) {
		const oldest = [...notifStore.keys()].sort((a, b) => notifStore.get(a).time - notifStore.get(b).time)[0];
		notifStore.delete(oldest);
		readIds?.delete(oldest);
	}
	broadcast?.({ type: "notifications/changed" });
	broadcast?.({ type: "mobile/notify", notification: n });
}

/**
 * The plugin's watch over DSH sessions and Agent Hub sessions. [deps]: lib/index.js routeDeps (ctx, config,
 * activityMap, pendingApprovals, pendingQuestions, agentHub, assistantPrefs, notifStore, readIds, broadcast).
 * `stop()` ends the DSH event subscription.
 */
export function createDshStallWatch(deps, { logger, running, push, titleOf, now = Date.now, fed = false }) {
	const turnLog = new Map();
	const noted = new Set();
	let off = null;
	// `fed`: the plugin hands each event to `observe` from its one `session/event` listener (lib/index.js); hosts and
	// test stand-ins that keep a single listener per event name would otherwise lose the plugin's own.
	const observe = (session, event) => observeDshEvent(turnLog, session, event, now());
	try {
		if (!fed) off = deps.ctx?.on?.("session/event", observe);
	} catch { /* a host without session events: DSH sessions get the silence rule only */ }
	const watch = createStallWatch({ ...stallOptions(() => deps.config), logger, now,
		candidates: () => [
			...dshStallCandidates({ running: running(), activity: deps.activityMap, pending: [...deps.pendingApprovals.values(), ...deps.pendingQuestions.values()], sessions: deps.ctx?.get?.("sessions"), turnLog, now: now() }),
			...hubStallCandidates(deps.agentHub, now()),
		],
		alert: (sid, stall, title) => {
			const t = title || titleOf(sid);
			if (!noted.has(stall.id)) { // once, though the push may be tried again (quiet hours, no channel)
				noted.add(stall.id);
				if (noted.size > MAX_TRACKED) noted.delete(noted.values().next().value);
				noteStall(deps, { sid, title: t, stall, at: now() });
			}
			return push("stalled", sid, t, stallDetail(stall));
		},
		resumeOn: () => deps.assistantPrefs?.get?.()?.resumeAfterLimit === true,
		resume: (sid) => deps.agentHub?.sendFromPush?.(sid, RESUME_TEXT) === true,
	});
	return { tick: () => watch.tick(), observe, stop() { try { off?.(); } catch { /* ignore */ } turnLog.clear(); } };
}
