/**
 * Token history (T-135): token use rolled up by day, agent and model, kept on this computer and sent only to the phone.
 *
 * One source, so the numbers agree with the session panel by construction:
 *   - DSH sessions: every `assistant/message` that carries `usage`, folded with `addTokenUsage`, the same helper
 *     `GET /api/usage` uses for one session's totals (lib/routes/usage.js). The model is the message's own
 *     `source` ({ provider, model }); the day is the event's `time` in this computer's local time.
 *   - Speed and time to first token come from the message's timed stream (the host's compact records: `time0` plus
 *     `dt` gaps). Speed = output tokens / (last token - first token); time to first token = first token - the step's
 *     `step/start`. Short or tiny replies are not sampled (too noisy). Medians are kept as 1 tok/s and 100 ms buckets.
 *   - Agent Hub (ACP) sessions: the `usage` of each `session/prompt` answer, once per turn (lib/acp/hub.js). Agents
 *     report different fields or none; only token counts that are there are added.
 *
 * Incremental: per DSH session the last folded `seq` is stored, and a live event past it is added once. The first live
 * event of a session in a run first folds the session's own events past that seq (all of them for a new session). Backfill: once after start, sessions the history has
 * never seen are read through the host's `sessionQuery` (one at a time, in the background) and folded.
 *
 * No prices: a cost appears only when T-134 brings published prices. Nothing here sends anything anywhere; the file is
 * `<state dir>/usage-history.json`.
 *
 * Route (under /api, lib/routes/usage.js), listed as the dynamic feature `usage-history` while
 * `usageHistory.enabled` is on (default on):
 *   GET /usage/history?days=14  (1..400)
 *     → { ok, today, tzOffsetMinutes, days: [{ date, rows: [row] }], models: [row], all, backfill: { running, done, total } }
 *     (`all`: every row of the range merged, its medians over all samples; no agent or model)
 *     row = { agent, provider?, model?, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens,
 *             messages, speedMedian?, speedSamples, ttftMedianMs?, ttftSamples }
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerFeature } from "./protocol.js";

export const USAGE_FILE = "usage-history.json";
export const TOKEN_KEYS = Object.freeze(["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"]);
export const KEEP_DAYS = 400;
export const MAX_DAYS = 400;
/** A reply shorter than this, or written faster than this, says nothing about speed. */
export const MIN_SPEED_TOKENS = 20;
export const MIN_SPEED_MS = 250;
const MAX_SPEED_BUCKET = 5000; // tok/s
const TTFT_BUCKET_MS = 100;
const MAX_TTFT_BUCKET = 1200; // 120 s
const SAVE_DELAY_MS = 5000;
const BACKFILL_DELAY_MS = 20_000;
const BACKFILL_PAUSE_MS = 50;
const LIST_BUDGET_MS = 12_000;

const count = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** Zeroed totals in the shape `GET /api/usage` answers. */
export function emptyTotals() {
	return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, messages: 0 };
}

/** Add one message's `usage` to `total` (shared with `GET /api/usage`, so session totals and history agree). */
export function addTokenUsage(total, u) {
	total.inputTokens += u?.inputTokens ?? 0;
	total.outputTokens += u?.outputTokens ?? 0;
	total.cacheReadTokens += u?.cacheReadTokens ?? 0;
	total.cacheWriteTokens += u?.cacheWriteTokens ?? 0;
	total.reasoningTokens += u?.reasoningTokens ?? 0;
	total.messages += 1;
	return total;
}

/** Whether an event is one the token totals count. */
export const isUsageEvent = (event) => event?.type === "assistant/message" && event.data?.usage !== void 0;

/** First and last token time in a host compact stream (text, reasoning and tool-call runs), or null. */
export function streamTiming(stream) {
	if (!Array.isArray(stream)) return null;
	let first = null;
	let last = null;
	for (const r of stream) {
		if (!r || typeof r !== "object") continue;
		if (r.type !== "text-chunks" && r.type !== "reasoning-chunks" && r.type !== "tool-call-chunks") continue;
		if (typeof r.time0 !== "number" || !Number.isFinite(r.time0)) continue;
		let end = r.time0;
		if (Array.isArray(r.dt)) for (const d of r.dt) if (typeof d === "number" && Number.isFinite(d)) end += d;
		if (first === null || r.time0 < first) first = r.time0;
		if (last === null || end > last) last = end;
	}
	return first === null ? null : { first, last };
}

/** This computer's local calendar day of `ms`, as YYYY-MM-DD. */
export function localDay(ms) {
	const d = new Date(ms);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * A fold over one DSH session's events, in order. Returns `step(event)`, which gives the sample an event adds to
 * the history (or null). Keeps only the step start times it needs for time to first token.
 */
export function createSessionFold({ agent = "dsh", fallbackTime = Date.now } = {}) {
	const stepStarts = new Map();
	let lastTime = null;
	return function step(event) {
		if (typeof event?.time === "number" && Number.isFinite(event.time)) lastTime = event.time;
		if (event?.type === "step/start") {
			stepStarts.set(`${event.data?.turn}:${event.data?.step}`, event.time);
			if (stepStarts.size > 8) stepStarts.delete(stepStarts.keys().next().value);
			return null;
		}
		if (!isUsageEvent(event)) return null;
		const u = event.data.usage;
		const source = event.data.message?.source;
		const timing = streamTiming(event.data.stream);
		const out = count(u?.outputTokens);
		let speed;
		if (timing && out >= MIN_SPEED_TOKENS && timing.last - timing.first >= MIN_SPEED_MS) speed = out * 1000 / (timing.last - timing.first);
		let ttftMs;
		const started = stepStarts.get(`${event.data.turn}:${event.data.step}`);
		if (timing && typeof started === "number" && timing.first >= started) ttftMs = timing.first - started;
		return {
			time: lastTime ?? fallbackTime(),
			agent,
			provider: typeof source?.provider === "string" ? source.provider : undefined,
			model: typeof source?.model === "string" ? source.model : undefined,
			usage: u,
			speed,
			ttftMs,
		};
	};
}

/** ACP `PromptResponse.usage` → the DSH token names. Null when it has no token count at all. */
export function acpTokenUsage(u) {
	if (!u || typeof u !== "object") return null;
	const pick = (...keys) => {
		for (const k of keys) if (typeof u[k] === "number" && Number.isFinite(u[k]) && u[k] >= 0) return u[k];
		return 0;
	};
	const usage = {
		inputTokens: pick("inputTokens", "input_tokens"),
		outputTokens: pick("outputTokens", "output_tokens"),
		cacheReadTokens: pick("cachedReadTokens", "cacheReadTokens", "cache_read_input_tokens"),
		cacheWriteTokens: pick("cachedWriteTokens", "cacheWriteTokens", "cache_creation_input_tokens"),
		reasoningTokens: pick("thoughtTokens", "reasoningTokens"),
	};
	return Object.values(usage).some((v) => v > 0) ? usage : null;
}

const rowKey = (agent, provider, model) => `${agent}\u0000${provider ?? ""}\u0000${model ?? ""}`;

function addBucket(hist, value) {
	const k = String(value);
	hist[k] = (hist[k] ?? 0) + 1;
}

/** Median of a bucket histogram { bucket: count }, or undefined when empty. */
export function histMedian(hist) {
	const entries = Object.entries(hist ?? {}).map(([k, n]) => [Number(k), n]).filter(([k, n]) => Number.isFinite(k) && n > 0).sort((a, b) => a[0] - b[0]);
	const total = entries.reduce((s, [, n]) => s + n, 0);
	if (total === 0) return undefined;
	const lo = Math.floor((total - 1) / 2);
	const hi = Math.floor(total / 2);
	let seen = 0;
	let a;
	for (const [k, n] of entries) {
		if (a === undefined && seen + n > lo) a = k;
		if (seen + n > hi) return (a + k) / 2;
		seen += n;
	}
	return a;
}

const histCount = (hist) => Object.values(hist ?? {}).reduce((s, n) => s + (Number.isFinite(n) ? n : 0), 0);

function mergeHist(into, from) {
	for (const [k, n] of Object.entries(from ?? {})) if (Number.isFinite(n) && n > 0) into[k] = (into[k] ?? 0) + n;
}

function emptyRow(agent, provider, model) {
	return { agent, ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...emptyTotals(), speed: {}, ttft: {} };
}

/** A stored row → what the phone gets (histograms become medians and sample counts). */
function publicRow(row) {
	const out = { agent: row.agent };
	if (row.provider) out.provider = row.provider;
	if (row.model) out.model = row.model;
	for (const k of [...TOKEN_KEYS, "messages"]) out[k] = row[k] ?? 0;
	const speed = histMedian(row.speed);
	const ttft = histMedian(row.ttft);
	if (speed !== undefined) out.speedMedian = speed;
	out.speedSamples = histCount(row.speed);
	if (ttft !== undefined) out.ttftMedianMs = ttft * TTFT_BUCKET_MS;
	out.ttftSamples = histCount(row.ttft);
	return out;
}

/** The empty history file. */
export const emptyStore = () => ({ version: 1, sessions: {}, days: {} });

/** Read the history file; a missing, broken or unknown file starts empty (it is a cache of the session logs). */
export function loadStore(file) {
	try {
		if (!existsSync(file)) return emptyStore();
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (parsed?.version !== 1 || typeof parsed.sessions !== "object" || typeof parsed.days !== "object" || !parsed.sessions || !parsed.days) return emptyStore();
		return parsed;
	} catch {
		return emptyStore();
	}
}

export function createUsageHistory({
	dir,
	enabled = true,
	query = () => null,
	eventsOf = (s) => (Array.isArray(s?.events) ? s.events : []),
	logger,
	now = Date.now,
	timers = { setTimeout, clearTimeout },
	backfillDelayMs = BACKFILL_DELAY_MS,
	backfillPauseMs = BACKFILL_PAUSE_MS,
	saveDelayMs = SAVE_DELAY_MS,
} = {}) {
	const file = dir ? join(dir, USAGE_FILE) : null;
	const store = enabled && file ? loadStore(file) : emptyStore();
	let saveTimer = null;
	let backfillTimer = null;
	let disposed = false;
	const backfill = { running: false, done: 0, total: 0 };
	const unregister = enabled ? registerFeature("usage-history") : () => {};

	function add(sample) {
		const day = localDay(sample.time);
		const rows = (store.days[day] ??= {});
		const key = rowKey(sample.agent, sample.provider, sample.model);
		const row = (rows[key] ??= emptyRow(sample.agent, sample.provider, sample.model));
		addTokenUsage(row, sample.usage);
		if (sample.speed !== undefined) addBucket(row.speed, Math.min(MAX_SPEED_BUCKET, Math.round(sample.speed)));
		if (sample.ttftMs !== undefined) addBucket(row.ttft, Math.min(MAX_TTFT_BUCKET, Math.round(sample.ttftMs / TTFT_BUCKET_MS)));
	}

	function prune() {
		const cutoff = localDay(now() - KEEP_DAYS * 86_400_000);
		for (const day of Object.keys(store.days)) if (day < cutoff) delete store.days[day];
	}

	function saveNow() {
		if (!enabled || !file) return;
		if (saveTimer) { timers.clearTimeout(saveTimer); saveTimer = null; }
		try {
			prune();
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
			renameSync(tmp, file);
		} catch (err) {
			logger?.warn?.(`mobile-remote: usage history not saved: ${err?.code ?? err?.message ?? err}`);
		}
	}

	function scheduleSave() {
		if (!enabled || disposed || saveTimer) return;
		saveTimer = timers.setTimeout(() => { saveTimer = null; saveNow(); }, saveDelayMs);
		saveTimer?.unref?.();
	}

	/** Fold a whole event list of one session from past its stored seq. Returns the samples added. */
	function foldEvents(sessionId, events, step = createSessionFold({ fallbackTime: now })) {
		const from = store.sessions[sessionId] ?? -1;
		let last = from;
		let added = 0;
		for (const event of events ?? []) {
			const seq = Number(event?.seq);
			const sample = step(event);
			if (!Number.isFinite(seq) || seq <= from) continue;
			if (seq > last) last = seq;
			if (sample) { add(sample); added += 1; }
		}
		store.sessions[sessionId] = last;
		if (added > 0 || last !== from) scheduleSave();
		return added;
	}

	const live = new Map(); // sessionId -> fold step, for sessions already in the history

	/** A live DSH session event (index.js onSessionEvent). */
	function observe(session, event) {
		if (!enabled || disposed || typeof session?.id !== "string") return;
		const id = session.id;
		try {
			let step = live.get(id);
			if (!step) {
				if (live.size >= 200) live.delete(live.keys().next().value);
				live.set(id, (step = createSessionFold({ fallbackTime: now })));
				// First event of this session in this run: fold what it holds past the stored seq (all of it when new;
				// turns made while the plugin was off otherwise). The event below counts only if it was not among it.
				foldEvents(id, eventsOf(session), step);
			}
			const sample = step(event);
			const seq = Number(event?.seq);
			if (!Number.isFinite(seq) || seq <= store.sessions[id]) return;
			store.sessions[id] = seq;
			if (sample) add(sample);
			if (sample || isUsageEvent(event)) scheduleSave();
		} catch (err) {
			logger?.debug?.(`mobile-remote: usage history ${id}: ${err?.message ?? err}`);
		}
	}

	/** An Agent Hub turn's usage (lib/acp/hub.js). */
	function recordAcpTurn({ agentId, model, usage, time } = {}) {
		if (!enabled || disposed || typeof agentId !== "string" || agentId === "") return;
		const tokens = acpTokenUsage(usage);
		if (!tokens) return;
		add({ time: typeof time === "number" ? time : now(), agent: agentId, model: typeof model === "string" && model ? model : undefined, usage: tokens });
		scheduleSave();
	}

	/** Fold every session the history has not seen, one at a time. */
	async function runBackfill() {
		const svc = query();
		if (!enabled || disposed || typeof svc?.listSessions !== "function" || typeof svc?.readSession !== "function") return;
		backfill.running = true;
		try {
			const records = await svc.listSessions(AbortSignal.timeout(LIST_BUDGET_MS));
			const ids = (Array.isArray(records) ? records : []).map((r) => r?.header?.id).filter((id) => typeof id === "string" && id && !(id in store.sessions));
			backfill.total = ids.length;
			backfill.done = 0;
			for (const id of ids) {
				if (disposed) return;
				if (!(id in store.sessions)) {
					try {
						const snapshot = await svc.readSession(id);
						if (disposed) return;
						// It may have gone live (and been folded) while it was read.
						if (!(id in store.sessions)) foldEvents(id, eventsOf(snapshot));
					} catch (err) {
						logger?.debug?.(`mobile-remote: usage backfill ${id}: ${err?.code ?? err?.message ?? err}`);
					}
				}
				backfill.done += 1;
				if (backfillPauseMs > 0) await new Promise((r) => { const t = timers.setTimeout(r, backfillPauseMs); t?.unref?.(); });
			}
		} catch (err) {
			logger?.debug?.(`mobile-remote: usage backfill: ${err?.code ?? err?.message ?? err}`);
		} finally {
			backfill.running = false;
			if (!disposed) saveNow();
		}
	}

	if (enabled && backfillDelayMs !== null) {
		backfillTimer = timers.setTimeout(() => { backfillTimer = null; void runBackfill(); }, backfillDelayMs);
		backfillTimer?.unref?.();
	}

	/** The phone's view of the last `days` days (today included). */
	function history({ days = 14 } = {}) {
		const n = Math.min(MAX_DAYS, Math.max(1, Math.floor(Number(days)) || 14));
		const today = now();
		const out = [];
		const models = new Map();
		const all = emptyRow("all");
		for (let i = n - 1; i >= 0; i -= 1) {
			// Step back by calendar day at local noon, so a daylight-saving change never skips or repeats a day.
			const d = new Date(today);
			d.setHours(12, 0, 0, 0);
			d.setDate(d.getDate() - i);
			const date = localDay(d.getTime());
			const rows = Object.values(store.days[date] ?? {});
			if (rows.length === 0) continue;
			out.push({ date, rows: rows.map(publicRow) });
			for (const row of rows) {
				const key = rowKey(row.agent, row.provider, row.model);
				const sum = models.get(key) ?? emptyRow(row.agent, row.provider, row.model);
				for (const k of [...TOKEN_KEYS, "messages"]) sum[k] += row[k] ?? 0;
				mergeHist(sum.speed, row.speed);
				mergeHist(sum.ttft, row.ttft);
				models.set(key, sum);
				for (const k of [...TOKEN_KEYS, "messages"]) all[k] += row[k] ?? 0;
				mergeHist(all.speed, row.speed);
				mergeHist(all.ttft, row.ttft);
			}
		}
		return {
			ok: true,
			today: localDay(today),
			tzOffsetMinutes: -new Date(today).getTimezoneOffset(),
			days: out,
			models: [...models.values()].map(publicRow).sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens)),
			all: (({ agent, ...rest }) => rest)(publicRow(all)),
			backfill: { ...backfill },
		};
	}

	return {
		enabled,
		observe,
		recordAcpTurn,
		history,
		runBackfill,
		flush: saveNow,
		/** For tests: the stored seq of a session, or undefined. */
		seqOf: (id) => store.sessions[id],
		dispose() {
			if (disposed) return;
			if (backfillTimer) timers.clearTimeout(backfillTimer);
			const pending = saveTimer !== null;
			if (pending) saveNow();
			disposed = true;
			unregister();
		},
	};
}
