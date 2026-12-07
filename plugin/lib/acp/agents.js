/**
 * The agents on this computer: registry entries matched to installed commands, how to start each one, and a health
 * check (T-88, plan §5.13, D22).
 *
 * States (docs/archive/EXECUTION-R5.md T-88): `not-installed` (no command, or Claude/Codex without their adapter: then
 * `adapter.installed` is false and `command.found` true, so the app can offer the install), `not-logged-in`,
 * `ready`, `error`. The health check starts the agent once, runs `initialize` and reads the name and version it
 * reports; that self-reported name is the one the app shows (D22). For Claude and Codex it also asks the agent's own
 * CLI whether it is logged in (`claude auth status`, `codex login status`); other agents say so only when a session
 * starts (`-32000 Authentication required`), and the Hub then marks them with `markNotLoggedIn`. Login is not ours:
 * we only report it (D22 note, "log in on the computer"). An API key in the environment counts as configured.
 *
 * The check starts the agent, so it runs only for agents the caller allows (`list({ check })`): an agent whose
 * "connect" switch is off is never started (T-89); it is listed as found, `checked: false`, with `state: null`
 * (or `not-installed` when its command or adapter is missing).
 */
import { execFile } from "node:child_process";
import { delimiter } from "node:path";
import { AcpClient, isAuthError, spawnPlan } from "./client.js";
import { ADAPTERS, adapterEntry } from "./install.js";
import { acpDir, commonBinDirs, isRefusedCommand, loadRegistry, matchInstalled, trustedAgents } from "./registry.js";

const HEALTH_TTL_MS = 10 * 60_000;
/** How long a health check waits for `initialize` (a cold `npx`-style start can be slow). */
export const DEFAULT_HEALTH_TIMEOUT_MS = 20_000;
const ALWAYS_LISTED = new Set(Object.keys(ADAPTERS)); // Claude and Codex show up even when absent, with install hints

/** Environment for a started agent: ours, with the usual install folders appended to PATH (GUI apps lack them). */
function agentEnv(base = process.env, extra = {}) {
	const env = { ...base, ...extra };
	const extraDirs = commonBinDirs({ env: base });
	const key = process.platform === "win32" && env.PATH === undefined && env.Path !== undefined ? "Path" : "PATH";
	const parts = String(env[key] ?? "").split(delimiter).filter(Boolean);
	for (const d of extraDirs) if (!parts.includes(d)) parts.push(d);
	env[key] = parts.join(delimiter);
	return env;
}

const run = (command, args, { env, timeoutMs = 10_000 } = {}) => new Promise((resolve) => {
	try {
		const plan = spawnPlan(command, args);
		execFile(plan.command, plan.args, { env, timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true, shell: plan.shell }, (err, stdout, stderr) => {
			resolve({ code: err ? (err.code ?? err.signal ?? 1) : 0, out: `${stdout}\n${stderr}` });
		}).stdin?.end();
	} catch (e) {
		resolve({ code: e.code ?? 1, out: "" });
	}
});

/** Is the agent under an adapter logged in? `true` / `false`; `null` = can't tell. Reads only the yes/no. */
export async function adapterLoggedIn(id, commandPath, { env = process.env, runImpl = run } = {}) {
	if (id === "claude-acp") {
		if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX) return true;
		const r = await runImpl(commandPath, ["auth", "status"], { env });
		const m = /"loggedIn"\s*:\s*(true|false)/.exec(r.out);
		return m ? m[1] === "true" : null;
	}
	if (id === "codex-acp") {
		if (env.OPENAI_API_KEY || env.CODEX_API_KEY) return true;
		const r = await runImpl(commandPath, ["login", "status"], { env });
		if (/not logged in/i.test(r.out)) return false;
		if (/logged in/i.test(r.out)) return true;
		return null;
	}
	return null;
}

/**
 * @param {{ dir?:string, env?:object, fetchImpl?:Function, offline?:boolean, now?:()=>number, healthTimeoutMs?:number,
 *   clientFactory?:(spec)=>AcpClient, loginCheck?:typeof adapterLoggedIn, registry?:()=>Promise<{agents:object[]}>,
 *   trusted?:object[], findOpts?:object, track?:(client:AcpClient, agentId:string)=>object|void }} [opts]
 * `registry` is discovery (ids, names); `trusted` (default: the bundled snapshot) decides how an agent is started.
 */
export function createAgentCatalog({
	dir = acpDir(), env = process.env, fetchImpl, offline = false, now = Date.now, healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
	clientFactory = (spec) => new AcpClient(spec, { clientInfo: { name: "dsh-mobile-remote", version: "health-check" } }),
	loginCheck = adapterLoggedIn, registry, trusted, findOpts = {}, track,
} = {}) {
	let matched = null; // id -> matched entry
	let registrySource = null;
	let matchedAt = 0;
	const health = new Map(); // id -> { state, name?, version?, detail?, at }
	const inflight = new Map();

	async function refreshMatches(force = false) {
		if (matched && !force && now() - matchedAt < HEALTH_TTL_MS) return matched;
		const reg = registry ? await registry() : await loadRegistry({ dir, fetchImpl, offline, now });
		registrySource = reg.source ?? null;
		const found = matchInstalled(reg.agents ?? [], { env, ...findOpts, trusted: trusted ?? trustedAgents() });
		matched = new Map(found.filter((a) => a.commandPath || ALWAYS_LISTED.has(a.id)).map((a) => [a.id, a]));
		matchedAt = now();
		return matched;
	}

	/** How to start an agent, or null with the reason. `cwd` is the session's folder. */
	function launchSpecOf(a, cwd) {
		if (!a?.commandPath) return { spec: null, reason: "not-installed" };
		if (a.adapter) {
			const entry = adapterEntry(a.id, dir);
			if (!entry) return { spec: null, reason: "adapter-missing" };
			const adapter = ADAPTERS[a.id];
			return { spec: { command: process.execPath, args: [entry], env: agentEnv(env, { [adapter.envVar]: a.commandPath }), cwd } };
		}
		if (isRefusedCommand(a.commandPath)) return { spec: null, reason: "not-installed" };
		return { spec: { command: a.commandPath, args: [...a.launch.args], env: agentEnv(env, a.launch.env), cwd } };
	}

	async function checkHealth(a) {
		const { spec, reason } = launchSpecOf(a, undefined);
		if (!spec) return { state: "not-installed", detail: reason, at: now() };
		let client;
		let entry; // the Hub's process table: a switch-off or a revoke ends the check
		try {
			client = clientFactory(spec);
			entry = track?.(client, a.id);
			const info = await client.initialize({ timeoutMs: healthTimeoutMs });
			const name = typeof info?.agentInfo?.title === "string" && info.agentInfo.title !== "" ? info.agentInfo.title : typeof info?.agentInfo?.name === "string" ? info.agentInfo.name : null;
			const version = typeof info?.agentInfo?.version === "string" ? info.agentInfo.version : null;
			const out = { state: "ready", name, version, protocolVersion: info?.protocolVersion ?? null, at: now(), capabilities: capabilitiesOf(info) };
			if (a.adapter) {
				const logged = await loginCheck(a.id, a.commandPath, { env: spec.env });
				if (logged === false) out.state = "not-logged-in";
			}
			return out;
		} catch (err) {
			if (entry?.endedBy) return { state: "error", detail: "stopped", at: now(), stopped: true }; // not kept: the agent did nothing wrong
			if (isAuthError(err)) return { state: "not-logged-in", at: now() };
			return { state: "error", detail: err?.code === "timeout" ? "timeout" : err?.code === "exited" ? "exited" : "failed", at: now() };
		} finally {
			client?.kill();
		}
	}

	async function healthOf(a, force) {
		const h = health.get(a.id);
		if (!force && h && now() - h.at < HEALTH_TTL_MS) return h;
		if (inflight.has(a.id)) return inflight.get(a.id);
		const p = checkHealth(a).then((r) => {
			if (!r.stopped) health.set(a.id, r);
			return r;
		}).finally(() => inflight.delete(a.id));
		inflight.set(a.id, p);
		return p;
	}

	const view = (a, h) => {
		const adapter = a.adapter ? ADAPTERS[a.id] : null;
		const missing = !a.commandPath ? "not-installed" : adapter && !adapterEntry(a.id, dir) ? "adapter-missing" : null;
		return {
			id: a.id,
			// The name the agent reports about itself (D22); the registry's name until it has been started once.
			name: h?.name ?? a.name,
			version: h?.version ?? null,
			state: h?.state ?? (missing ? "not-installed" : null),
			checked: Boolean(h),
			...(!h && missing ? { detail: missing } : {}),
			...(h?.detail ? { detail: h.detail } : {}),
			command: { name: a.commandName, found: Boolean(a.commandPath) },
			adapter: adapter ? { required: true, installed: Boolean(adapterEntry(a.id, dir)), version: adapter.version, approxMb: adapter.approxMb } : null,
			...(h?.capabilities ? { capabilities: h.capabilities } : {}),
		};
	};

	return {
		/**
		 * All listed agents with their states. Health checks (they start the agent) run in parallel, cached 10 minutes,
		 * only for the ids `check` allows; `cached`: the others show the last result found, if any (never a new check).
		 */
		async list({ refresh = false, check = () => true, cached = false } = {}) {
			const m = await refreshMatches(refresh);
			const all = [...m.values()];
			const hs = await Promise.all(all.map((a) => (check(a.id) ? healthOf(a, refresh) : cached ? health.get(a.id) ?? null : null)));
			return all.map((a, i) => view(a, hs[i]));
		},
		/** One agent's view, or null when it is not on this computer and not always listed. */
		async get(id, { refresh = false, check = true } = {}) {
			const m = await refreshMatches(false);
			const a = m.get(id);
			if (!a) return null;
			return view(a, check ? await healthOf(a, refresh) : null);
		},
		has: async (id) => (await refreshMatches(false)).has(id),
		async launchSpec(id, { cwd } = {}) {
			const a = (await refreshMatches(false)).get(id);
			return launchSpecOf(a, cwd);
		},
		/** The Hub learnt that the agent wants a login (an auth error on session/new or prompt). */
		markNotLoggedIn(id) {
			const h = health.get(id);
			health.set(id, { ...(h ?? {}), state: "not-logged-in", at: now() });
		},
		/** The Hub could not start it for a session (`exited` / `timeout`): shown as `error` with that reason. */
		markFailed(id, detail) {
			health.set(id, { ...(health.get(id) ?? {}), state: "error", detail, at: now() });
		},
		/** It started after all: a failure marked above is forgotten (the next list checks it again). */
		markStarted(id) {
			if (health.get(id)?.state === "error") health.delete(id);
		},
		forgetHealth(id) {
			if (id === undefined) health.clear();
			else health.delete(id);
		},
		get registrySource() {
			return registrySource;
		},
	};
}

/** The few capability bits the app needs (images, history, list), from `initialize`. */
function capabilitiesOf(info) {
	const c = info?.agentCapabilities ?? {};
	return {
		image: Boolean(c.promptCapabilities?.image),
		loadSession: Boolean(c.loadSession),
		listSessions: Boolean(c.sessionCapabilities?.list),
		closeSession: Boolean(c.sessionCapabilities?.close),
	};
}
