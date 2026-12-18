/**
 * Quota per agent, wired in (T-134). One object per plugin: reads, keeps readings for the forecast, sends the 20% / 5%
 * alerts, and answers `GET /api/quota/agents` (lib/routes/usage.js), listed as feature `agent-quota` while
 * `quota.enabled` is on (default on).
 *
 * Readers (official or documented only; docs/research/quota-sources-2026-12-03.md):
 *   claude-acp  the user's `claude`: local `/usage`, `usage_report` (lib/quota/claude-code.js). Pro / Max logins.
 *   codex-acp   the user's `codex app-server`: `account/rateLimits/read` (lib/quota/codex-app-server.js).
 *   dsh         DSH's own providers through `queryAccountUsage` (DeepSeek balance, OpenCode Go windows).
 * Every other agent has no official route a program can read (Antigravity: an interactive panel only; Cursor: the
 * Admin API, teams only, consumption only), so it is never listed. An agent is listed only when its reader answered
 * with something to show: the phone never gets "unavailable" rows.
 *
 * GET /api/quota/agents[?refresh=1] → { ok, fetchedAt, agents: [{ agent, name, fetchedAt, sources: [source] }] }
 *   source = { id, title, kind: "quota" | "balance", windows?: [{ window, remainingPercent, resetAt?, limited?, pace,
 *              forecast }], credits?, plan?, amount?, currency? }   (pace / forecast: lib/quota/forecast.js)
 *
 * Polling: every 5 minutes while a phone is connected, every 15 otherwise (alerts reach a phone by push), and only while
 * a phone is connected or registered for push. A program that is not installed is never started; one that is installed
 * but answered nothing is asked again after 30 minutes. A window that first goes below 20% or 5% is read again a
 * minute later (lib/quota/alerts.js). State: `<state dir>/quota-state.json` (0600, written atomically).
 */
import { spawn } from "node:child_process";
import { delimiter, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { queryAccountUsage } from "../account-usage-query.js";
import { spawnPlan } from "../acp/client.js";
import { commonBinDirs, findCommand } from "../acp/registry.js";
import { writeState } from "../proactive.js";
import { registerFeature } from "../protocol.js";
import { quotaCopy } from "../push-copy.js";
import { CONFIRM_MS, stepAlerts, unfire } from "./alerts.js";
import { readClaudeQuota } from "./claude-code.js";
import { readCodexQuota } from "./codex-app-server.js";
import { forecastWindow } from "./forecast.js";

export const STATE_FILE = "quota-state.json";
export const POLL_MS = 5 * 60_000;
export const IDLE_POLL_MS = 15 * 60_000;
export const FRESH_MS = 60_000;
export const RETRY_UNDETECTED_MS = 30 * 60_000;
const FIRST_POLL_MS = 30_000;
const KEEP_READINGS_MS = 8 * 86_400_000;
const MIN_READING_GAP_MS = 4 * 60_000;
const MAX_READINGS = 300;

/** Started programs get the usual install folders on PATH too (a GUI-started DSH lacks them; `codex` is a node script). */
function programEnv(base = process.env) {
	const env = { ...base };
	const key = process.platform === "win32" && env.PATH === undefined && env.Path !== undefined ? "Path" : "PATH";
	const parts = String(env[key] ?? "").split(delimiter).filter(Boolean);
	for (const d of commonBinDirs({ env: base })) if (!parts.includes(d)) parts.push(d);
	env[key] = parts.join(delimiter);
	return env;
}

/** spawn through spawnPlan, so a Windows `.cmd` install starts too. */
const planSpawn = (command, args, opts) => {
	const p = spawnPlan(command, args);
	return spawn(p.command, p.args, { ...opts, shell: p.shell });
};

/** The agents with a reader. `program`: the command to look for; null = read in-process. */
export const AGENT_READERS = Object.freeze({
	"claude-acp": { name: "Claude Code", program: "claude", source: { id: "claude-code", title: "Claude Code", kind: "quota" }, read: (command) => readClaudeQuota({ command, spawnImpl: planSpawn, env: programEnv() }) },
	"codex-acp": { name: "Codex", program: "codex", source: { id: "codex", title: "Codex", kind: "quota" }, read: (command) => readCodexQuota({ command, spawnImpl: planSpawn, env: programEnv() }) },
	dsh: { name: "DSH", program: null },
});

/** DSH's own sources that have something to show (an amount or windows), in the usage page's shape. */
export function dshSources(body) {
	return (Array.isArray(body?.sources) ? body.sources : []).filter((s) => s && typeof s.id === "string" && ((Array.isArray(s.windows) && s.windows.length > 0) || (s.kind === "balance" && typeof s.amount === "string")));
}

function loadState(file) {
	try {
		if (!existsSync(file)) return { version: 1, readings: {}, alerts: {} };
		const s = JSON.parse(readFileSync(file, "utf8"));
		if (s?.version !== 1) throw new Error("version");
		return { version: 1, readings: typeof s.readings === "object" && s.readings ? s.readings : {}, alerts: typeof s.alerts === "object" && s.alerts ? s.alerts : {} };
	} catch {
		return { version: 1, readings: {}, alerts: {} };
	}
}

/**
 * @param {string} dir  the plugin's state directory
 * @param {object} config the live plugin config (`config.quota`)
 * @param {object} ctx  host context (credentials and settings for the DSH sources; `ctx.effect` for disposal)
 * @param {() => object} phonePush  the phone push (lib/phone-push.js)
 * @param {() => boolean} connected  a phone is connected now
 * @param {object} [o] tests: readers, accountUsage, findCommandImpl, now, timers, logger, register
 */
export function createQuota(dir, config, ctx, phonePush = () => null, connected = () => false, o = {}) {
	const { readers = AGENT_READERS, accountUsage = (c) => queryAccountUsage(c, {}, { codexConnect: config?.quota?.codexConnect === true }),
		findCommandImpl = findCommand, now = Date.now, timers = { setTimeout, clearTimeout }, logger = ctx?.logger, register = registerFeature } = o;
	const enabled = config?.quota?.enabled !== false;
	const file = dir ? join(dir, STATE_FILE) : null;
	const state = enabled && file ? loadState(file) : { version: 1, readings: {}, alerts: {} };
	const cache = new Map(); // agent -> { at, sources|null }
	let inFlight = null;
	let pollTimer = null;
	let confirmTimer = null;
	let disposed = false;
	const unregister = enabled ? register("agent-quota") : () => {};

	function save() {
		if (!file) return;
		try {
			writeState(file, state);
		} catch (err) {
			logger?.warn?.(`mobile-remote: quota state not saved: ${err?.code ?? err?.message ?? err}`);
		}
	}

	async function readAgent(agent, r) {
		if (r.program === null) {
			const body = await accountUsage(ctx);
			const sources = dshSources(body);
			return sources.length ? sources : null;
		}
		const command = findCommandImpl(r.program);
		if (!command) return null;
		const q = await r.read(command);
		return q ? [{ ...r.source, ...q }] : null;
	}

	/** Read every agent whose cached answer is older than `maxAgeMs` (undetected ones: RETRY_UNDETECTED_MS). */
	function refresh({ maxAgeMs = FRESH_MS, retryMs = RETRY_UNDETECTED_MS } = {}) {
		if (inFlight) return inFlight;
		inFlight = (async () => {
			const t = now();
			const fresh = new Set();
			await Promise.all(Object.entries(readers).map(async ([agent, r]) => {
				const c = cache.get(agent);
				if (c && t - c.at < (c.sources ? maxAgeMs : retryMs)) return;
				let sources = null;
				try {
					sources = await readAgent(agent, r);
				} catch {
					sources = null;
				}
				cache.set(agent, { at: now(), sources });
				fresh.add(agent);
			}));
			record(fresh);
		})().finally(() => { inFlight = null; });
		return inFlight;
	}

	/** Append this round's fresh windows to the readings (for the forecast) and run the alerts on them. */
	function record(fresh) {
		const t = now();
		const rows = [];
		for (const [agent, c] of cache) {
			if (!fresh.has(agent)) continue;
			for (const s of c.sources ?? []) {
				for (const w of s.windows ?? []) {
					const row = { agent, source: s.id, window: w.window, remainingPercent: w.remainingPercent, resetAt: w.resetAt };
					rows.push(row);
					const key = `${agent}|${s.id}|${w.window}`;
					const list = (state.readings[key] ??= []);
					const last = list.at(-1);
					const point = { at: c.at, remaining: w.remainingPercent };
					if (last && c.at - last.at < MIN_READING_GAP_MS && w.remainingPercent <= last.remaining) list[list.length - 1] = { ...point, at: last.at };
					else if (!last || c.at > last.at) list.push(point);
					while (list.length > MAX_READINGS) list.shift();
				}
			}
		}
		for (const [key, list] of Object.entries(state.readings)) {
			const kept = list.filter((p) => t - p.at < KEEP_READINGS_MS);
			if (kept.length) state.readings[key] = kept;
			else delete state.readings[key];
		}
		const push = phonePush();
		const { fired, confirm } = stepAlerts(state.alerts, rows, { now: t, canFire: push?.active === true });
		save();
		if (fired.length) void deliver(fired);
		if (confirm && !confirmTimer && !disposed) {
			confirmTimer = timers.setTimeout(() => { confirmTimer = null; void refresh({ maxAgeMs: 0 }).catch(() => {}); }, CONFIRM_MS + 1_000);
			confirmTimer?.unref?.();
		}
	}

	async function deliver(fired) {
		const items = fired.map((f) => ({ name: readers[f.agent]?.name ?? f.agent, window: f.window, remainingPercent: f.remainingPercent }));
		const copy = quotaCopy(items);
		const words = copy("en-US");
		let sent = 0;
		try {
			sent = await phonePush()?.notify?.({ kind: "reminder", title: words.title, body: words.body, copy }) ?? 0;
		} catch {
			sent = 0;
		}
		if (sent > 0) return;
		unfire(state.alerts, fired);
		save();
	}

	/** The route's answer: detected agents only, every window with its pace and forecast. */
	function answer() {
		const t = now();
		const agents = [];
		for (const [agent, r] of Object.entries(readers)) {
			const c = cache.get(agent);
			if (!c?.sources?.length) continue;
			const sources = c.sources.map((s) => (Array.isArray(s.windows) ? {
				...s,
				windows: s.windows.map((w) => ({ ...w, ...forecastWindow(w, state.readings[`${agent}|${s.id}|${w.window}`] ?? [], { now: t }) })),
			} : s));
			agents.push({ agent, name: r.name, fetchedAt: new Date(c.at).toISOString(), sources });
		}
		return { ok: true, fetchedAt: new Date(t).toISOString(), agents };
	}

	function schedule(ms) {
		if (!enabled || disposed) return;
		pollTimer = timers.setTimeout(async () => {
			pollTimer = null;
			const phone = connected();
			if (phone || phonePush()?.active === true) await refresh({ maxAgeMs: 0 }).catch(() => {});
			schedule(phone ? POLL_MS : IDLE_POLL_MS);
		}, ms);
		pollTimer?.unref?.();
	}
	schedule(FIRST_POLL_MS);

	const api = {
		enabled,
		/** GET /api/quota/agents: `force` re-reads detected agents and retries undetected ones after 2 minutes. */
		async agents({ force = false } = {}) {
			if (!enabled) return null;
			await refresh(force ? { maxAgeMs: 2_000, retryMs: 2 * 60_000 } : {});
			return answer();
		},
		dispose() {
			disposed = true;
			if (pollTimer) timers.clearTimeout(pollTimer);
			if (confirmTimer) timers.clearTimeout(confirmTimer);
			pollTimer = confirmTimer = null;
			unregister();
		},
		/** Tests. */
		get state() { return state; },
		refresh,
	};
	try { ctx?.effect?.(() => () => api.dispose()); } catch { /* an older host: the timers are unref'd */ }
	return api;
}
