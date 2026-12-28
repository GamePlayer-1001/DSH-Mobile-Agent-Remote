/**
 * Quota per agent, wired in (T-134). One object per plugin: reads, keeps readings for the forecast, sends the 20% / 5%
 * alerts, and answers `GET /api/quota/agents` (lib/routes/usage.js), listed as feature `agent-quota` while
 * `quota.enabled` is on (default on).
 *
 * Readers (official or documented only; docs/research/quota-sources-2026-12-03.md):
 *   claude-acp  the user's `claude`: local `/usage`, `usage_report` (lib/quota/claude-code.js). Pro / Max logins.
 *   codex-acp   the user's `codex app-server`: `account/rateLimits/read` (lib/quota/codex-app-server.js).
 *   dsh         DSH's own providers through `queryAccountUsage` (DeepSeek balance, OpenCode Go windows).
 *   minimax-code the user's `mmx quota show --output json` (lib/quota/minimax.js; T-230).
 *   antigravity-acp the user's `agy usage --json`, agy 1.5.22 and newer (lib/quota/antigravity.js; T-377).
 *   cockpit     T-230 (D87, feature `agent-quota-cockpit`): what Cockpit Tools already keeps, through its `cockpit-cli`
 *               (lib/quota/cockpit.js); one source per account, `from: "cockpit"`, never alerts.
 *               T-258 (D100): with `quota.accountSwitch` on, a source names its account and `switchAccount` may run the one
 *               command `cockpit-cli account switch <platform> <id>` (see cockpit.js).
 *   T-316       several config folders of Claude Code / Codex (`quota.accountDirs`, lib/quota/account-dirs.js): one
 *               source per folder, the same switch (platform "dir:<agent>"). After any switch the agent's idle Hub
 *               sessions end and reopen under the new account at their next message (`hub().endIdle`, D116).
 *               The answer's `accountSwitch` { enabled, agents } names the agents with 2 or more accounts here, so
 *               the phone can say "turn it on at the computer" without listing them while the setting is off.
 * Every other agent has no official route a program can read (Cursor: the
 * Admin API, teams only, consumption only), so it is never listed. An agent is listed only when its reader answered
 * with something to show.
 * T-387: a reader that could not read says why, in `unavailable: [{ agent, name, reason }]` beside `agents` (reasons:
 * lib/quota/run-json.js UNAVAILABLE_REASONS; `not-found` when the program is not on this computer). Agents whose vendor
 * offers no plan API a program may read (NO_PLAN_API: Grok Build) are always there with `not-supported`.
 *
 * GET /api/quota/agents[?refresh=1] → { ok, fetchedAt, agents: [{ agent, name, fetchedAt, routedVia?, from?, limited?, sources }],
 *                                      magpie: { enabled, detected } }
 *   routedVia (T-184 option 2, feature `agent-quota-routed`): "magpie" | "local-gateway" when the agent's own config
 *   sends it through a gateway on this computer (lib/quota/routing.js); the row is then per account, not per agent.
 *   Agent "magpie" (T-184 option 3, feature `agent-quota-magpie`, `from: "magpie"`): magpie's kept readings, only while
 *   the switch is on (`quota.magpie`, or the phone's `POST /api/quota/magpie`); never alerts (lib/quota/magpie.js).
 *   source = { id, title, kind: "quota" | "balance", windows?: [{ window, remainingPercent, resetAt?, limited?, pace,
 *              forecast }], credits?, plan?, amount?, currency? }   (pace / forecast: lib/quota/forecast.js)
 *
 * T-230 (feature `agent-quota-alerts`): three more alerts (lib/quota/watch.js: reset early, a sudden drop, dropping while
 * no task runs here) and the phone's settings for all of them, `GET|POST /api/quota/alerts` → { ok, prefs }, kept in
 * the state file. Alerts respect quiet hours (`o.quiet`): a 20% / 5% alert waits and fires after them; the three
 * event alerts are held (at most HOLD_MAX, for HOLD_MS) and go out together once quiet hours end.
 *
 * Polling: every 5 minutes while a phone is connected, every 15 otherwise (alerts reach a phone by push), and only while
 * a phone is connected or registered for push. A program that is not installed is never started; one that is installed
 * but answered nothing is asked again after 30 minutes. A window that first goes below 20% or 5% is read again a
 * minute later (lib/quota/alerts.js). State: `<state dir>/quota-state.json` (0600, written atomically).
 */
import { spawn } from "node:child_process";
import { delimiter, join } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { queryAccountUsage } from "../account-usage-query.js";
import { spawnPlan } from "../acp/client.js";
import { commonBinDirs, findCommand } from "../acp/registry.js";
import { writeState } from "../proactive.js";
import { registerFeature } from "../protocol.js";
import { CONFIRM_MS, stepAlerts, unfire } from "./alerts.js";
import { quotaAlertCopy } from "./copy.js";
import { mergeAlertPrefs, readAlertPrefs, stepWatch, unwatch } from "./watch.js";
import { readClaudeQuota } from "./claude-code.js";
import { readCodexQuota } from "./codex-app-server.js";
import { readMagpieQuotas } from "./magpie.js";
import { readMinimaxQuota } from "./minimax.js";
import { readAntigravityQuota } from "./antigravity.js";
import { readGrokQuota } from "./grok.js";
import { COCKPIT_HUB_AGENTS, cockpitAgentBusy, readCockpitQuotas, switchCockpitAccount } from "./cockpit.js";
import { DIR_AGENTS, DIR_PLATFORM, dirAccounts, dirAgentOf, dirInUse, launchEnvFor } from "./account-dirs.js";
import { runJson, runOk } from "./run-json.js";
import { claudeRouting, codexRouting } from "./routing.js";
import { forecastWindow } from "./forecast.js";

const launchVar = (agent) => DIR_AGENTS[agent];

export const STATE_FILE = "quota-state.json";
export const POLL_MS = 5 * 60_000;
export const IDLE_POLL_MS = 15 * 60_000;
export const FRESH_MS = 60_000;
export const RETRY_UNDETECTED_MS = 30 * 60_000;
const FIRST_POLL_MS = 30_000;
const KEEP_READINGS_MS = 8 * 86_400_000;
const MIN_READING_GAP_MS = 4 * 60_000;
const MAX_READINGS = 300;
export const BUSY_SAMPLE_MS = 60_000;
export const HOLD_MS = 12 * 3_600_000;
/** How long an agent's "quota used up" is shown when it named no reset time (T-309 rule 5). */
export const LIMIT_KEEP_MS = 60 * 60_000;
const HOLD_MAX = 8;

/** Started programs get the usual install folders on PATH too (a GUI-started DSH lacks them; `codex` is a node script). */
function programEnv(base = process.env) {
	const env = { ...base };
	const key = process.platform === "win32" && env.PATH === undefined && env.Path !== undefined ? "Path" : "PATH";
	const parts = String(env[key] ?? "").split(delimiter).filter(Boolean);
	for (const d of commonBinDirs({ env: base })) if (!parts.includes(d)) parts.push(d);
	env[key] = parts.join(delimiter);
	return env;
}

/** spawn through spawnPlan, so a Windows `.cmd` install starts too. Tests give the platform and the spawn. */
export const planSpawner = ({ platform = process.platform, spawnImpl = spawn } = {}) => (command, args, opts) => {
	const p = spawnPlan(command, args, platform);
	return spawnImpl(p.command, p.args, { ...opts, shell: p.shell });
};
const planSpawn = planSpawner();

/**
 * The agents with a reader. `program`: the command to look for; null = read in-process. `routing`: T-184, whether the
 * agent's config sends it through a local gateway. `magpie`: read only while the magpie switch is on.
 * `spawnImpl` starts the programs (tests: `planSpawner` with their own platform and spawn).
 */
export const agentReaders = (spawnImpl = planSpawn) => Object.freeze({
	// T-316: `extra` is the account folder's variable (lib/quota/account-dirs.js) when several are listed.
	"claude-acp": { name: "Claude Code", program: "claude", source: { id: "claude-code", title: "Claude Code", kind: "quota" }, read: (command, extra) => readClaudeQuota({ command, spawnImpl, env: { ...programEnv(), ...extra } }), routing: () => claudeRouting() },
	"codex-acp": { name: "Codex", program: "codex", source: { id: "codex", title: "Codex", kind: "quota" }, read: (command, extra) => readCodexQuota({ command, spawnImpl, env: { ...programEnv(), ...extra } }), routing: () => codexRouting() },
	"minimax-code": { name: "MiniMax Code", program: "mmx", source: { id: "minimax", title: "MiniMax", kind: "quota" }, read: (command) => readMinimaxQuota({ command, spawnImpl, env: programEnv() }) },
	"antigravity-acp": { name: "Antigravity", program: "agy", source: { id: "antigravity", title: "Antigravity", kind: "quota" }, read: (command) => readAntigravityQuota({ command, spawnImpl, env: programEnv() }) },
	// 2026-12-25: `grok usage --json` answers only where Grok runs through its background service; elsewhere `not-supported`.
	"grok-build": { name: "Grok Build", program: "grok", source: { id: "grok", title: "Grok Build", kind: "quota" }, read: (command) => readGrokQuota({ command, spawnImpl, env: programEnv() }) },
	dsh: { name: "DSH", program: null },
	cockpit: { name: "Cockpit Tools", program: "cockpit-cli", from: "cockpit", read: (command) => readCockpitQuotas({ command, run: (c, a) => runJson(c, a, { spawnImpl, env: programEnv() }) }) },
	magpie: { name: "magpie", program: null, magpie: true, read: () => readMagpieQuotas() },
});
export const AGENT_READERS = agentReaders();

/** T-387: Hub agents whose allowance no program can read; always shown as `not-supported`. None since Grok Build got a reader (lib/quota/grok.js). */
export const NO_PLAN_API = Object.freeze({});

/** Reasons that may be gone at the next try (lib/quota/run-json.js UNAVAILABLE_REASONS). */
const TRANSIENT_REASONS = new Set(["timeout", "failed"]);

/** Never alert on these agents' windows (second-hand readings). */
const NO_ALERTS = new Set(["magpie", "cockpit"]);

/** DSH's own sources that have something to show (an amount or windows), in the usage page's shape. */
export function dshSources(body) {
	return (Array.isArray(body?.sources) ? body.sources : []).filter((s) => s && typeof s.id === "string" && ((Array.isArray(s.windows) && s.windows.length > 0) || (s.kind === "balance" && typeof s.amount === "string")));
}

const emptyState = () => ({ version: 1, readings: {}, alerts: {}, watch: {}, held: [] });
/** T-258: how many account-switch audit lines the state file keeps (labels and results only, never an id). */
export const MAX_SWITCH_AUDIT = 20;

/** The state file holds bounded lists (readings, alerts, audit); anything bigger was not written by us. */
export const MAX_STATE_FILE_BYTES = 2 * 1024 * 1024;

export function loadState(file) {
	try {
		if (!existsSync(file)) return emptyState();
		// Read nothing larger than the bound: a huge or hostile file would otherwise be parsed in full at every start.
		if (statSync(file).size > MAX_STATE_FILE_BYTES) return emptyState();
		const s = JSON.parse(readFileSync(file, "utf8"));
		if (s?.version !== 1) throw new Error("version");
		const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
		const entries = (v) => object(v) ? Object.entries(v) : [];
		const windows = (v) => entries(v).filter(([key]) => key.includes("|"));
		const timestamps = (v) => Object.fromEntries(entries(v).filter(([, at]) => Number.isFinite(at)));
		const state = emptyState();
		for (const [key, list] of windows(s.readings)) {
			if (Array.isArray(list)) state.readings[key] = list.filter((p) => Number.isFinite(p?.at) && Number.isFinite(p.remaining)).slice(-MAX_READINGS);
		}
		for (const [key, e] of windows(s.alerts)) {
			if (Number.isFinite(e?.seen)) state.alerts[key] = { seen: e.seen, below: timestamps(e.below), sent: timestamps(e.sent) };
		}
		for (const [key, e] of windows(s.watch)) {
			if (Number.isFinite(e?.seen) && Array.isArray(e.pts)) {
				const row = { seen: e.seen, pts: e.pts.filter((p) => Number.isFinite(p?.at) && Number.isFinite(p.rem)) };
				for (const name of ["early", "resetAt"]) if (typeof e[name] === "string") row[name] = e[name];
				for (const name of ["dropAt", "idleAt"]) if (Number.isFinite(e[name])) row[name] = e[name];
				state.watch[key] = row;
			}
		}
		if (Array.isArray(s.held)) state.held = s.held.filter((e) => ["early", "drop", "idle"].includes(e?.type) &&
			typeof e.agent === "string" && typeof e.window === "string" && Number.isFinite(e.at) && Number.isFinite(e.remainingPercent)).slice(-HOLD_MAX);
		if (Array.isArray(s.switches)) state.switches = s.switches.filter(object).slice(-MAX_SWITCH_AUDIT);
		if (typeof s.magpie === "boolean") state.magpie = s.magpie;
		if (object(s.dirChoice)) state.dirChoice = Object.fromEntries(Object.entries(s.dirChoice).filter(([k, v]) => typeof v === "string" && dirAgentOf(`${DIR_PLATFORM}${k}`)));
		if (object(s.alertPrefs)) state.alertPrefs = readAlertPrefs(s.alertPrefs);
		return state;
	} catch {
		return emptyState();
	}
}

/**
 * @param {string} dir  the plugin's state directory
 * @param {object} config the live plugin config (`config.quota`)
 * @param {object} ctx  host context (credentials and settings for the DSH sources; `ctx.effect` for disposal)
 * @param {() => object} phonePush  the phone push (lib/phone-push.js)
 * @param {() => boolean} connected  a phone is connected now
 * @param {object} [o] busy: () => a task runs on this computer now; quiet: () => quiet hours now (T-230);
 *   agentBusy: (platform) => an agent turn that a Cockpit account switch would change runs now (T-258);
 *   channels: the user's own push channels (lib/quota/channels.js, T-134);
 *   tests: readers, accountUsage, findCommandImpl, now, timers, logger, register, cockpitRun, cockpitSwitch
 */
export function createQuota(dir, config, ctx, phonePush = () => null, connected = () => false, o = {}) {
	const { readers = AGENT_READERS, accountUsage = (c) => queryAccountUsage(c, {}, { codexConnect: config?.quota?.codexConnect === true }),
		findCommandImpl = findCommand, now = Date.now, timers = { setTimeout, clearTimeout }, logger = ctx?.logger, register = registerFeature,
		busy = () => false, quiet = () => false, hub = () => null, agentBusy = (platform) => cockpitAgentBusy(hub(), platform), cockpitRun = (c, a) => runJson(c, a, { spawnImpl: planSpawn, env: programEnv() }),
		cockpitSwitch = (c, a) => runOk(c, a, { spawnImpl: planSpawn, env: programEnv() }), onChanged = null, channels = null } = o;
	const enabled = config?.quota?.enabled !== false;
	const file = dir ? join(dir, STATE_FILE) : null;
	const state = enabled && file ? loadState(file) : emptyState();
	const cache = new Map(); // agent -> { at, sources|null }
	let inFlight = null;
	let pollTimer = null;
	let confirmTimer = null;
	let disposed = false;
	let switching = false; // T-258: one switch at a time
	let lastShown = null; // T-134: the signature of the answer the phone was last told about (`onChanged`)
	// T-230: when a task last ran here (sampled every minute); before the first sample, since we started.
	let lastBusyAt = now();
	let busyTimer = null;
	const sampleBusy = () => { let b = false; try { b = busy() === true; } catch { /* unknown: not busy */ } if (b) lastBusyAt = now(); return b; };
	const unregisters = enabled ? ["agent-quota", "agent-quota-routed", "agent-quota-magpie", "agent-quota-alerts", "agent-quota-cockpit"].map((f) => register(f)) : [];
	const prefs = () => state.alertPrefs ?? readAlertPrefs(null);
	const unregister = () => { for (const u of unregisters) u(); };
	/** T-184: the phone's choice (kept in the state file) wins over `quota.magpie`; off unless one says on. */
	/** T-258 (D100): "Allow the phone to switch accounts", the computer's own setting `quota.accountSwitch`; off unless on. */
	const switchOn = () => enabled && config?.quota?.accountSwitch === true;
	const magpieOn = () => (typeof state.magpie === "boolean" ? state.magpie : config?.quota?.magpie === true);

	function save() {
		if (!file) return;
		try {
			writeState(file, state);
		} catch (err) {
			logger?.warn?.(`mobile-remote: quota state not saved: ${err?.code ?? err?.message ?? err}`);
		}
	}

	async function readAgent(agent, r) {
		if (r.magpie) {
			if (!magpieOn()) return null;
			const sources = await r.read();
			return sources?.length ? sources : null;
		}
		if (r.program === null) {
			const body = await accountUsage(ctx);
			const sources = dshSources(body);
			return sources.length ? sources : null;
		}
		const command = findCommandImpl(r.program);
		if (!command) return { reason: "not-found" }; // T-387
		const dirs = dirAccounts(config, agent);
		if (dirs.length >= 2) return readDirs(agent, r, command, dirs);
		const q = await r.read(command, dirs.length ? { ...launchEnvFor(config, state.dirChoice, agent) } : undefined);
		if (Array.isArray(q)) return q.length ? q : null; // a reader of several accounts (Cockpit Tools)
		if (q?.unavailable) return { reason: q.unavailable, detail: q.detail };
		// The program is there and answered nothing to show: a reason too, never a bare "no data yet" on the phone.
		return q ? [{ ...r.source, ...q }] : { reason: "no-data" };
	}

	/** T-316: one source per account folder, each read with its own variable; a folder that answered nothing is left out. */
	async function readDirs(agent, r, command, dirs) {
		const out = [];
		let reason = null;
		for (const a of dirs) {
			let q = null;
			try { q = await r.read(command, { [launchVar(agent)]: a.dir }); } catch { q = null; }
			if (q?.unavailable) { reason ??= q.unavailable; continue; }
			if (q) out.push({ ...r.source, ...q, id: `${r.source.id}-${a.id}`, title: `${r.source.title} · ${a.label}`, account: { platform: `${DIR_PLATFORM}${agent}`, id: a.id, label: a.label } });
		}
		return out.length ? out : reason ? { reason } : null;
	}

	/**
	 * Read every agent whose cached answer is older than `maxAgeMs` (undetected ones: RETRY_UNDETECTED_MS). A read that
	 * timed out or failed is passing, not a fact about the computer: it is asked again after `transientMs` (the next
	 * poll; at once when the phone asks with `refresh=1`), so one slow start does not hide an agent for half an hour.
	 */
	function refresh({ maxAgeMs = FRESH_MS, retryMs = RETRY_UNDETECTED_MS, transientMs = POLL_MS - 1_000 } = {}) {
		if (inFlight) return inFlight;
		inFlight = (async () => {
			const t = now();
			const fresh = new Set();
			await Promise.all(Object.entries(readers).map(async ([agent, r]) => {
				const c = cache.get(agent);
				const wait = c?.sources ? maxAgeMs : TRANSIENT_REASONS.has(c?.reason) ? Math.min(retryMs, transientMs) : retryMs;
				if (c && t - c.at < wait) return;
				let sources = null;
				let routedVia = null;
				let reason = null;
				try {
					sources = await readAgent(agent, r);
				} catch {
					sources = null;
					reason = "failed";
				}
				if (sources && !Array.isArray(sources)) { // T-387: `{ reason }` from readAgent
					reason = sources.reason ?? null;
					// Why, in the computer's log: the phone only gets the reason's name.
					if (reason && reason !== "not-found" && c?.reason !== reason) logger?.warn?.(`mobile-remote: quota: ${agent} not read: ${reason}${sources.detail ? ` (${sources.detail})` : ""}`);
					sources = null;
				}
				try {
					routedVia = typeof r.routing === "function" ? r.routing() ?? null : null;
				} catch {
					routedVia = null;
				}
				cache.set(agent, { at: now(), sources, routedVia, ...(reason ? { reason } : {}) });
				fresh.add(agent);
			}));
			record(fresh);
			announce(fresh);
		})().finally(() => { inFlight = null; });
		return inFlight;
	}

	/**
	 * T-134: tell the phone when what a quota line shows changed (a percentage, a limit, the account in use). It reuses the
	 * connection's own frame channel (`onChanged`), sends the same body as `GET /api/quota/agents` and nothing new is read.
	 * Only while a phone is connected, and not for the first answer after start (the phone asks for that itself).
	 */
	function announce(fresh) {
		if (!onChanged || fresh.size === 0 || disposed) return;
		let body;
		try { body = answer(); } catch { return; }
		const sig = JSON.stringify(body.agents.map((a) => [a.agent, a.sources.map((x) => [x.id, x.account?.id ?? null, x.account?.current === true, (x.windows ?? []).map((w) => [w.window, w.remainingPercent, w.limited === true])])]));
		const first = lastShown === null;
		if (sig === lastShown) return;
		lastShown = sig;
		let phone = false;
		try { phone = connected() === true; } catch { phone = false; }
		if (first || !phone) return;
		try { onChanged(body); } catch { /* a broken sink must not stop a refresh */ }
	}

	/** Append this round's fresh windows to the readings (for the forecast) and run the alerts on them. */
	function record(fresh) {
		const push = phonePush();
		const isQuiet = (() => { try { return quiet() === true; } catch { return false; } })();
		// T-134: the user's own push channels count as a way to be told, with the same quiet hours as the phone.
		const canFire = (push?.active === true || channels?.active?.() === true) && !isQuiet;
		if (!fresh.size && !(canFire && state.held.length)) return;
		const t = now();
		const rows = [];
		for (const [agent, c] of cache) {
			if (!fresh.has(agent)) continue;
			for (const s of c.sources ?? []) {
				for (const w of s.windows ?? []) {
					const row = { agent, source: s.id, window: w.window, remainingPercent: w.remainingPercent, resetAt: w.resetAt };
					if (!NO_ALERTS.has(agent)) rows.push(row);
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
		const p = prefs();
		// Quiet hours (or no phone yet): a level alert stays pending and fires after them; event alerts wait in `held`.
		const { fired, confirm } = stepAlerts(state.alerts, rows, { now: t, canFire, levels: p.levels });
		const busyNow = sampleBusy();
		const events = stepWatch(state.watch, rows, { now: t, prefs: p, idleSince: busyNow ? null : lastBusyAt }).fired;
		if (!canFire) {
			state.held = [...(state.held ?? []), ...events.map((e) => ({ ...e, at: t }))].filter((e) => t - (e.at ?? 0) < HOLD_MS).slice(-HOLD_MAX);
			save();
		} else {
			const held = (state.held ?? []).filter((e) => p[e?.type] === true && t - e.at < HOLD_MS);
			state.held = [];
			save();
			if (fired.length || events.length || held.length) void deliver(fired, [...held, ...events]);
		}
		if (confirm && !confirmTimer && !disposed) {
			confirmTimer = timers.setTimeout(() => { confirmTimer = null; void refresh({ maxAgeMs: 0 }).catch(() => {}); }, CONFIRM_MS + 1_000);
			confirmTimer?.unref?.();
		}
	}

	async function deliver(fired, events = []) {
		const name = (f) => readers[f.agent]?.name ?? f.agent;
		const items = [
			...events.map((e) => ({ type: e.type, name: name(e), window: e.window, remainingPercent: e.remainingPercent, points: e.points, minutes: e.minutes })),
			...fired.map((f) => ({ type: "level", name: name(f), window: f.window, remainingPercent: f.remainingPercent })),
		];
		const copy = quotaAlertCopy(items);
		const words = copy("en-US");
		let sent = 0;
		try {
			sent = await phonePush()?.notify?.({ kind: "reminder", title: words.title, body: words.body, copy }) ?? 0;
		} catch {
			sent = 0;
		}
		// A channel that fails never takes the phone's alert back; the alert is taken back only when nobody got it.
		try { sent += await channels?.notify?.(copy) ?? 0; } catch { /* one broken channel: the others and the phone stand */ }
		if (sent > 0) return;
		unfire(state.alerts, fired);
		unwatch(state.watch, events);
		save();
	}

	/**
	 * T-309 rule 5: agents whose turn just failed on a used-up quota (lib/acp/usage-limit.js), until the reset (or for
	 * LIMIT_KEEP_MS when the agent named none). A row with a reader is marked `limited` and read again at the next
	 * request; an agent without a reading (say an older Antigravity) gets a row of its own with the one fact it told us.
	 */
	const limits = new Map(); // agent -> { name, resetAt?, at }
	const limitOf = (agent, t) => {
		const l = limits.get(agent);
		if (l && (l.resetAt ? Date.parse(l.resetAt) > t : t - l.at < LIMIT_KEEP_MS)) return l;
		limits.delete(agent);
		return null;
	};
	/** The route's answer: detected agents only, every window with its pace and forecast. */
	function answer() {
		const t = now();
		const agents = [];
		let detected = false;
		for (const [agent, r] of Object.entries(readers)) {
			const c = cache.get(agent);
			if (c?.routedVia === "magpie") detected = true;
			if (!c?.sources?.length || (r.magpie && !magpieOn())) continue;
			const sources = c.sources.map((raw) => {
				// T-258 (D100 rule 2): the account an app may switch to is named only while this computer's setting is on.
				const { account, ...s } = raw;
				if (!account || !switchOn()) return s;
				// T-316: the folder in use can change without a new reading (a switch): it is marked here, not when read.
				const dirAgent = dirAgentOf(account.platform);
				return { ...s, account: dirAgent ? { ...account, ...(dirInUse(config, state.dirChoice, dirAgent)?.id === account.id ? { current: true } : {}) } : account };
			}).map((s) => (Array.isArray(s.windows) ? {
				...s,
				windows: s.windows.map((w) => ({ ...w, ...forecastWindow(w, state.readings[`${agent}|${s.id}|${w.window}`] ?? [], { now: t }) })),
			} : s));
			const l = limitOf(agent, t);
			agents.push({ agent, name: r.name, fetchedAt: new Date(c.at).toISOString(), ...(c.routedVia ? { routedVia: c.routedVia } : {}), ...(r.magpie ? { from: "magpie" } : r.from ? { from: r.from } : {}), sources, ...(l ? { limited: l.resetAt ? { resetAt: l.resetAt } : {} } : {}) });
		}
		for (const agent of [...limits.keys()]) {
			const l = limitOf(agent, t);
			if (!l || agents.some((a) => a.agent === agent)) continue;
			const window = { window: "limit", remainingPercent: 0, limited: true, ...(l.resetAt ? { resetAt: l.resetAt } : {}) };
			agents.push({ agent, name: l.name, fetchedAt: new Date(l.at).toISOString(), from: "agent", limited: l.resetAt ? { resetAt: l.resetAt } : {}, sources: [{ id: "usage-limit", title: l.name, kind: "quota", windows: [window] }] });
		}
		// T-387: why the other agents with a reader show nothing; vendors without a plan API always.
		const unavailable = [];
		for (const [agent, r] of Object.entries(readers)) {
			const c = cache.get(agent);
			if (c?.reason && !c.sources?.length && !agents.some((a) => a.agent === agent)) unavailable.push({ agent, name: r.name, reason: c.reason });
		}
		for (const [agent, name] of Object.entries(NO_PLAN_API)) if (!readers[agent]) unavailable.push({ agent, name, reason: "not-supported" });
		return { ok: true, fetchedAt: new Date(t).toISOString(), agents, unavailable, magpie: { enabled: magpieOn(), detected }, accountSwitch: { enabled: switchOn(), agents: multiAccountAgents() } };
	}

	/** T-316: the Hub agents with 2 or more accounts on this computer (Cockpit Tools or config folders); no names. */
	function multiAccountAgents() {
		const out = new Set();
		for (const s of cache.get("cockpit")?.sources ?? []) for (const id of COCKPIT_HUB_AGENTS[s.account?.platform] ?? []) out.add(id);
		for (const agent of Object.keys(readers)) if (dirAccounts(config, agent).length >= 2) out.add(agent);
		return [...out].sort();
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
	function sampleLoop() {
		if (!enabled || disposed) return;
		busyTimer = timers.setTimeout(() => { busyTimer = null; sampleBusy(); sampleLoop(); }, BUSY_SAMPLE_MS);
		busyTimer?.unref?.();
	}
	sampleLoop();

	/** T-316 (D116): the agents' idle Hub sessions end, to reopen under the new account at their next message. */
	function endIdle(agents) {
		try { return agents.length ? hub()?.endIdle?.(agents) ?? 0 : 0; } catch { return 0; }
	}

	/** T-316: switch [agent]'s account folder; the same rules and audit as a Cockpit switch (D100). */
	async function switchDir(agent, id, audit) {
		const list = dirAccounts(config, agent);
		const target = list.find((a) => a.id === id);
		if (!target) return { ok: false, status: 404, code: "unknown-account" };
		if (list.length < 2) { audit("not-switchable"); return { ok: false, status: 409, code: "not-switchable" }; }
		const from = dirInUse(config, state.dirChoice, agent);
		if (from?.id === target.id) { audit("already-current"); return { ok: false, status: 409, code: "already-current" }; }
		let busyNow = true;
		try { busyNow = disposed || agentBusy(`${DIR_PLATFORM}${agent}`) === true; } catch { busyNow = true; }
		if (!switchOn()) return { ok: false, status: 403, code: "switch-off" };
		if (busyNow) { audit("refused-running"); return { ok: false, status: 409, code: "agent-busy" }; }
		state.dirChoice = { ...(state.dirChoice ?? {}), [agent]: target.id };
		audit("switched", { ...(from ? { from: from.label } : {}), to: target.label });
		cache.delete(agent);
		const moved = endIdle([agent]);
		await refresh({ maxAgeMs: FRESH_MS }).catch(() => {});
		return { ok: true, switched: { to: target.label, ...(from ? { from: from.label } : {}) }, agent: answer().agents.find((a) => a.agent === agent) ?? null, idleSessions: moved };
	}

	const api = {
		enabled,
		/** GET /api/quota/agents: `force` re-reads detected agents, retries undetected ones after 2 minutes and a read that timed out or failed at once. */
		async agents({ force = false } = {}) {
			if (!enabled) return null;
			await refresh(force ? { maxAgeMs: 2_000, retryMs: 2 * 60_000, transientMs: 2_000 } : {});
			return answer();
		},
		/** T-309 rule 5: an agent's turn failed on a used-up quota ({ agentId, name?, resetAt? }); the phone hears at once. */
		noteLimit({ agentId, name, resetAt } = {}) {
			if (!enabled || typeof agentId !== "string" || !agentId) return;
			const reset = typeof resetAt === "string" && Number.isFinite(Date.parse(resetAt)) ? resetAt : undefined;
			limits.set(agentId, { name: typeof name === "string" && name ? name.slice(0, 80) : readers[agentId]?.name ?? agentId, ...(reset ? { resetAt: reset } : {}), at: now() });
			while (limits.size > 32) limits.delete(limits.keys().next().value);
			cache.delete(agentId); // a reader's row is read again at the next request
			try { onChanged?.(answer()); } catch { /* the next poll tells the phone */ }
		},
		/** T-184: the magpie switch. Off forgets magpie's rows and readings; on reads magpie at the next request. */
		magpie() {
			return { enabled: magpieOn() };
		},
		setMagpie(on) {
			if (!enabled) return null;
			state.magpie = on === true;
			for (const key of Object.keys(state.readings)) if (key.startsWith("magpie|")) delete state.readings[key];
			for (const [agent, r] of Object.entries(readers)) if (r.magpie) cache.delete(agent);
			save();
			return { enabled: magpieOn() };
		},
		/** T-230: the alert settings (`GET /api/quota/alerts`), and a change from the phone; null: refused. */
		alertPrefs() {
			return enabled ? prefs() : null;
		},
		setAlertPrefs(patch) {
			if (!enabled) return null;
			const next = mergeAlertPrefs(prefs(), patch);
			if (!next) return null;
			state.alertPrefs = next;
			state.held = state.held.filter((e) => next[e?.type] === true);
			save();
			return next;
		},
		/** T-258: the recent account switches on this computer (the app's activity list); null while the setting is off. */
		switches() {
			return switchOn() ? { enabled: true, switches: [...(state.switches ?? [])].reverse() } : null;
		},
		/**
		 * T-258 (D100): `POST /api/quota/switch` { platform, id }. Resolves `{ ok:true, switched, agent? }` or
		 * `{ ok:false, status, code }`; the order of the checks is the order of the rules. Every attempt that got past
		 * the setting is written to the log and to the state file (labels and the result, never an account id).
		 */
		async switchAccount({ platform, id } = {}) {
			if (!switchOn()) return { ok: false, status: 403, code: "switch-off" };
			if (switching) return { ok: false, status: 409, code: "switch-running" };
			const r = readers.cockpit;
			const command = r?.program ? findCommandImpl(r.program) : null;
			const audit = (result, extra = {}) => {
				const line = { at: new Date(now()).toISOString(), platform: String(platform).slice(0, 40), result, ...extra };
				(state.switches ??= []).push(line);
				while (state.switches.length > MAX_SWITCH_AUDIT) state.switches.shift();
				save();
				try { logger?.info?.(`mobile-remote: quota account switch ${line.platform} ${result}${extra.to ? ` to ${extra.to}` : ""}`); } catch { /* the log is best effort */ }
			};
			const dirAgent = dirAgentOf(platform);
			switching = true;
			try {
				if (dirAgent) return await switchDir(dirAgent, id, audit);
				if (!command) return { ok: false, status: 404, code: "no-cockpit" };
				// Rule 4 only sees turns that run in our Hub: a Codex or Claude session started in a terminal outside it is not seen
				// as running, so this cannot refuse for it. Decided acceptable (owner, D100); it is written next to the setting in README.
				const beforeSwitch = () => {
					if (disposed || !switchOn()) return "switch-off";
					try { return agentBusy(platform) === true ? "agent-busy" : null; } catch { return "agent-busy"; }
				};
				const refused = beforeSwitch();
				const out = refused ? { ok: false, code: refused } :
					await switchCockpitAccount({ command, platform, id, beforeSwitch, run: cockpitRun, runSwitch: cockpitSwitch });
				if (!out.ok) {
					if (out.code === "agent-busy") { audit("refused-running"); return { ...out, status: 409 }; }
					if (out.code === "switch-off") return { ...out, status: 403 };
					if (out.code !== "unknown-platform" && out.code !== "unknown-account") audit(out.code === "switch-failed" ? "failed" : out.code);
					return { ok: false, status: out.code === "switch-failed" ? 502 : out.code === "already-current" || out.code === "not-switchable" ? 409 : 404, code: out.code };
				}
				audit("switched", { ...(out.from ? { from: out.from } : {}), to: out.to ?? "" });
				cache.delete("cockpit"); // read the quota again now: the account in use changed (rule 6)
				const moved = endIdle(COCKPIT_HUB_AGENTS[platform] ?? []);
				await refresh({ maxAgeMs: FRESH_MS }).catch(() => {});
				const body = answer();
				return { ok: true, switched: { to: out.to ?? null, ...(out.from ? { from: out.from } : {}) }, agent: body.agents.find((a) => a.agent === "cockpit") ?? null, idleSessions: moved };
			} finally {
				switching = false;
			}
		},
		/** T-316: the variable the Hub starts [agent] with (its account folder in use), or null. */
		launchEnv(agent) {
			return launchEnvFor(config, state.dirChoice, agent);
		},
		dispose() {
			disposed = true;
			if (pollTimer) timers.clearTimeout(pollTimer);
			if (confirmTimer) timers.clearTimeout(confirmTimer);
			if (busyTimer) timers.clearTimeout(busyTimer);
			pollTimer = confirmTimer = busyTimer = null;
			unregister();
		},
		/** Tests. */
		get state() { return state; },
		refresh,
	};
	try { ctx?.effect?.(() => () => api.dispose()); } catch { /* an older host: the timers are unref'd */ }
	return api;
}
