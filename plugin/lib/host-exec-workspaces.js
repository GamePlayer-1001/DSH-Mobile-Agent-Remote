/**
 * T-423 (owner's option A, 2026-12-28): folders on other computers on DSH 0.4, as the computer's DSH has them.
 * Mock-up: docs/research/mockups-2026-12-28-t423-runs-on/ (frames A1-A6, C1).
 *
 * DSH 0.4 (checked on 0.4.0-rc.1, `@deepseek-ai/dsh-client-ui-exec-host`, off unless the profile lists the bundle) moved
 * "Runs on" from the conversation to the workspace. A folder on an execution host (one per concrete `Host` alias of the
 * computer's `~/.ssh/config`) becomes a workspace: an empty local directory `<store>/<id>/<title>` beside a marker
 * `<store>/<id>.json` = `{host, cwd, directory}`. Every new conversation whose header `cwd` is that directory runs its
 * tools on that host (the host half listens to `agent/created`), and a conversation cannot change host. The host's Remote
 * service `execHostOption` has `watchHosts` (stream), `connect(handle)` (stream of stages and log lines),
 * `listDirectories(handle, path?)` and `createWorkspace(handle, cwd)`. DSH 0.3's per-conversation endpoints
 * (`state`, `setSelection`, `clearSelection`) are gone there; lib/host-exec-host.js keeps serving those on 0.3.
 *
 * What reaches the phone: host handles and display names (the alias), folder paths on the host, and stage words. Never
 * the connection's diagnostic log, users, host names, ports, keys or anything else of `~/.ssh/config` (D36, D79), and
 * nothing of the host's own error message but a known reason word.
 *
 * Routes (under /api; the `/exec-host/dirs` listing is lib/host-exec-host.js's, the same call on 0.3 and 0.4):
 *   GET  /exec-host/workspaces → { ok, available, hosts: [{handle, displayName, connected, home?}],
 *                                  workspaces: [{path, title, host, displayName, cwd}] }
 *        `available`: this DSH has the workspace model and its execution-host bundle is on. `workspaces` are the
 *        registered workspaces (also those added on the computer) whose directory is a remote placeholder.
 *   POST /exec-host/connect { host } → { ok, host, state: connecting|open|failed, stage?, step, steps, error?, reason? }
 *        starts (or joins) opening the host's connection and answers once it settles or after a short wait.
 *   GET  /exec-host/connect?host= → the same state; `state: "idle"` when nothing was started.
 *   POST /exec-host/connect { host, cancel: true } → stops waiting for it.
 *   POST /exec-host/workspaces { host, cwd } → { ok, workspace } creates (or finds) the workspace of that folder and
 *        registers it in the computer's workspace list, as the computer's "Open" does.
 *   Errors: 400 bad-request; 403 write-not-allowed; 404 exec-host-unknown / exec-host-not-a-directory {parent};
 *   503 exec-host-off / exec-host-unavailable {reason}; 500 exec-host-workspace-failed; 502 exec-host-failed.
 */
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { sendError, sendJson } from "./http-util.js";
import { isEndpointUnavailable } from "./rpc-adapter.js";
import { isSshAlias } from "./ssh-hosts.js";
import { workspaceDirectory } from "./workspace-dirs.js";

const STAGES = ["connect", "platform", "node", "daemon", "ripgrep", "start"];
const MAX_HOSTS = 200;
const MAX_WORKSPACES = 500;
const MAX_PATH = 4096;
const MAX_ATTEMPTS = 32;
const MARKER_BYTES = 64 * 1024;
const HOSTS_TIMEOUT_MS = 5000;
const HOSTS_FRESH_MS = 10_000;
/** A POST waits this long, so a connection that is already open goes straight to the folders (no progress flash). */
const CONNECT_WAIT_MS = 1500;
/** An attempt nobody asks about for this long is stopped; the phone polls about once a second. */
const CONNECT_IDLE_MS = 45_000;
const CONNECT_MAX_MS = 15 * 60_000;
const ID_RE = /^[0-9a-f]{16}$/u;
const REASON_RE = /^[A-Za-z]{1,40}$/u;

const text = (v, max) => (typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\0") ? v : null);
/** An absolute path in either syntax (the remote machine may be Windows). */
export const absolutePath = (v) => {
	const p = text(v, MAX_PATH);
	return p && (p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p)) ? p : null;
};
const get = (fn) => {
	try { return fn(); } catch { return undefined; }
};

/** The host's refusal as [status, code, reason?]. */
export function workspaceFailureOf(err) {
	const code = err?.code;
	const reason = typeof err?.details?.reason === "string" && REASON_RE.test(err.details.reason) ? err.details.reason : undefined;
	if (isEndpointUnavailable(err)) return [503, "exec-host-off"];
	if (code === "execHostOption/unknown-host") return [404, "exec-host-unknown"];
	if (code === "execHostOption/not-a-directory") return [404, "exec-host-not-a-directory"];
	if (code === "execHostOption/unavailable") return [503, "exec-host-unavailable", reason];
	if (code === "execHostOption/workspace-failed") return [500, "exec-host-workspace-failed"];
	if (err?.name === "TimeoutError" || err?.name === "AbortError") return [504, "exec-host-timeout"];
	return [502, "exec-host-failed"];
}

/**
 * The marker of one placeholder directory, or null: `<store>/<id>/<title>` with `<store>/<id>.json` naming the host,
 * the folder there and the same title. `stores` are the spellings of the store (as configured and its real path);
 * empty = unknown, then the layout alone decides.
 */
export function remoteWorkspaceOf(path, stores = []) {
	const p = absolutePath(path);
	if (!p) return null;
	const id = basename(dirname(p));
	const store = dirname(dirname(p));
	if (!ID_RE.test(id) || store === dirname(p)) return null;
	if (stores.length > 0 && !stores.includes(store)) return null;
	let marker;
	try {
		const raw = readFileSync(join(store, `${id}.json`));
		if (raw.length > MARKER_BYTES) return null;
		marker = JSON.parse(raw.toString("utf8"));
	} catch {
		return null;
	}
	const host = marker?.host;
	const cwd = absolutePath(marker?.cwd);
	if (!isSshAlias(host) || !cwd || marker?.directory !== basename(p)) return null;
	return { host, cwd };
}

/** First item of a stream, or `undefined` once `ms` pass; the stream is always aborted after. */
async function firstOf(open, ms) {
	const abort = new AbortController();
	const timer = setTimeout(() => abort.abort(Object.assign(new Error("timed out"), { name: "TimeoutError" })), ms);
	timer.unref?.();
	try {
		const stream = await open(abort.signal);
		const it = stream[Symbol.asyncIterator]();
		const first = await Promise.race([
			it.next(),
			new Promise((_, reject) => abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true })),
		]);
		return first?.done ? undefined : first?.value;
	} finally {
		clearTimeout(timer);
		abort.abort();
	}
}

/**
 * @param deps.service        () => the host's `execHostOption` service (read for its presence and its store only;
 *                            every call goes through the gateway).
 * @param deps.apiRpc         unary gateway call (`execHostOption.createWorkspace`).
 * @param deps.apiStream      (endpoint, args, signal) => async iterable (`execHostOption/watchHosts`, `/connect`).
 * @param deps.workspaces     () => the host's `workspaceRegistry`.
 */
export function createExecWorkspaces({ service, apiRpc, apiStream, workspaces: registry, readJson, writeAllowed, logger, now = () => Date.now() }) {
	/** handle → { state, stage, error, reason, abort, done, at, idle } */
	const attempts = new Map();
	/** Hosts whose connection opened in this run, and each host's home folder once a listing named it. */
	const connected = new Set();
	const homes = new Map();
	let hostsCache = null;

	/** DSH 0.4's workspace model with its bundle on: the service that creates workspaces is mounted. */
	const hasModel = () => typeof get(service)?.createWorkspace === "function";

	const stores = () => {
		const s = absolutePath(get(service)?.store);
		if (!s) return [];
		const real = get(() => realpathSync(s));
		return real && real !== s ? [s, real] : [s];
	};

	/** The listed execution hosts (first frame of `watchHosts`), cached briefly; null when they cannot be read. */
	async function hosts() {
		if (hostsCache && now() - hostsCache.at < HOSTS_FRESH_MS) return hostsCache.list;
		let raw;
		try {
			raw = await firstOf((signal) => apiStream("execHostOption/watchHosts", {}, signal), HOSTS_TIMEOUT_MS);
		} catch (err) {
			logger?.debug?.(`mobile-remote: exec-host hosts: ${err?.code ?? err?.name ?? "failed"}`);
			return null;
		}
		const list = (Array.isArray(raw) ? raw : [])
			.filter((h) => isSshAlias(h?.handle))
			.slice(0, MAX_HOSTS)
			.map((h) => ({ handle: h.handle, displayName: text(h.displayName, 128) ?? h.handle }));
		hostsCache = { at: now(), list };
		return list;
	}

	const nameOf = (list, handle) => list?.find((h) => h.handle === handle)?.displayName ?? handle;

	/** Registered workspaces whose directory stands for a folder on an execution host. */
	function remoteWorkspaces(list) {
		const known = stores();
		const out = [];
		for (const w of get(() => registry()?.list?.()) ?? []) {
			if (out.length >= MAX_WORKSPACES) break;
			const dir = workspaceDirectory(get(registry), w);
			const remote = remoteWorkspaceOf(dir, known);
			if (!remote) continue;
			out.push({ path: dir, title: text(w.title, 256) ?? basename(dir), host: remote.host, displayName: nameOf(list, remote.host), cwd: remote.cwd });
		}
		return out;
	}

	/** For lib/host-exec-host.js on 0.4: hosts with names, and the host of a placeholder directory. */
	async function forSession(cwd) {
		if (!hasModel()) return null;
		const list = await hosts();
		const remote = cwd ? remoteWorkspaceOf(cwd, stores()) : null;
		return { hosts: list ?? [], selection: remote ? { host: remote.host, cwd: remote.cwd } : null };
	}

	const noteHome = (handle, home) => {
		const h = absolutePath(home);
		if (!isSshAlias(handle) || !h) return;
		if (!homes.has(handle) && homes.size >= MAX_HOSTS) homes.delete(homes.keys().next().value);
		homes.set(handle, h);
		connected.add(handle);
	};

	const fail = (res, err) => {
		const [status, code, reason] = workspaceFailureOf(err);
		if (status >= 500) logger?.debug?.(`mobile-remote: exec-host ${code}: ${err?.code ?? err?.name ?? "failed"}`);
		const parent = code === "exec-host-not-a-directory" ? absolutePath(err?.details?.parent) : null;
		sendJson(res, status, { error: code, ...(reason ? { reason, detail: reason } : {}), ...(parent ? { parent } : {}) });
	};

	async function list(res) {
		if (!hasModel()) return sendJson(res, 200, { ok: true, available: false, hosts: [], workspaces: [] });
		const listed = await hosts();
		const ws = remoteWorkspaces(listed);
		const hostsOut = (listed ?? []).map((h) => ({
			...h,
			connected: connected.has(h.handle) || ws.some((w) => w.host === h.handle),
			...(homes.has(h.handle) ? { home: homes.get(h.handle) } : {}),
		}));
		sendJson(res, 200, { ok: true, available: listed !== null, hosts: hostsOut, workspaces: ws });
	}

	// ── Connection attempts ──
	const stateOf = (handle) => {
		const a = attempts.get(handle);
		if (!a) return { ok: true, host: handle, state: "idle", step: 0, steps: STAGES.length };
		const step = a.state === "open" ? STAGES.length : Math.max(0, STAGES.indexOf(a.stage ?? ""));
		return {
			ok: true, host: handle, state: a.state,
			...(a.stage ? { stage: a.stage } : {}),
			step, steps: STAGES.length,
			...(a.error ? { error: a.error } : {}),
			...(a.reason ? { reason: a.reason, detail: a.reason } : {}),
		};
	};

	const touch = (a) => {
		clearTimeout(a.idle);
		if (a.state !== "connecting") return;
		a.idle = setTimeout(() => a.abort.abort(Object.assign(new Error("nobody waits"), { name: "AbortError" })), CONNECT_IDLE_MS);
		a.idle.unref?.();
	};

	function start(handle) {
		const prev = attempts.get(handle);
		if (prev?.state === "connecting") return prev;
		attempts.delete(handle);
		while (attempts.size >= MAX_ATTEMPTS) {
			const [oldest, old] = attempts.entries().next().value;
			old.abort.abort();
			attempts.delete(oldest);
		}
		const abort = new AbortController();
		const cap = setTimeout(() => abort.abort(Object.assign(new Error("too long"), { name: "TimeoutError" })), CONNECT_MAX_MS);
		cap.unref?.();
		const a = { state: "connecting", stage: undefined, error: undefined, reason: undefined, abort, at: now(), idle: undefined };
		attempts.set(handle, a);
		a.done = (async () => {
			try {
				const stream = await apiStream("execHostOption/connect", { handle }, abort.signal);
				for await (const item of stream) {
					// Stages only: the diagnostic log stays on the computer (it can name users, addresses and paths).
					if (item?.kind === "stage" && STAGES.includes(item.stage)) a.stage = item.stage;
				}
				if (abort.signal.aborted) throw abort.signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" });
				a.state = "open";
				connected.add(handle);
			} catch (err) {
				a.state = "failed";
				const [, code, reason] = workspaceFailureOf(abort.signal.aborted ? abort.signal.reason ?? err : err);
				a.error = code;
				a.reason = reason;
				if (code === "exec-host-failed") logger?.debug?.(`mobile-remote: exec-host connect: ${err?.code ?? err?.name ?? "failed"}`);
			} finally {
				clearTimeout(cap);
				clearTimeout(a.idle);
			}
		})();
		touch(a);
		return a;
	}

	async function connect(req, res, method, url) {
		if (writeAllowed() !== true) return sendError(res, 403, "write-not-allowed", "needs a paired phone");
		if (method === "GET" || method === "HEAD") {
			const host = url?.searchParams?.get("host") ?? "";
			if (!isSshAlias(host)) return sendError(res, 400, "bad-request", "host must be a plain alias");
			const a = attempts.get(host);
			if (a) touch(a);
			return sendJson(res, 200, stateOf(host));
		}
		const body = await readJson(req, res);
		if (body === undefined) return;
		const host = body?.host;
		if (!isSshAlias(host)) return sendError(res, 400, "bad-request", "host must be a plain alias");
		if (body.cancel === true) {
			const a = attempts.get(host);
			if (a?.state === "connecting") a.abort.abort(Object.assign(new Error("cancelled"), { name: "AbortError" }));
			attempts.delete(host);
			return sendJson(res, 200, { ok: true, host, state: "idle", step: 0, steps: STAGES.length });
		}
		if (!hasModel()) return sendError(res, 503, "exec-host-off");
		const a = start(host);
		let timer;
		await Promise.race([a.done, new Promise((r) => { timer = setTimeout(r, CONNECT_WAIT_MS); timer.unref?.(); })]);
		clearTimeout(timer);
		sendJson(res, 200, stateOf(host));
	}

	async function create(req, res) {
		const body = await readJson(req, res);
		if (body === undefined) return;
		const host = body?.host;
		const cwd = absolutePath(body?.cwd);
		if (!isSshAlias(host) || !cwd) return sendError(res, 400, "bad-request", "host must be a plain alias and cwd an absolute folder");
		if (writeAllowed() !== true) return sendError(res, 403, "write-not-allowed", "needs a paired phone");
		if (!hasModel()) return sendError(res, 503, "exec-host-off");
		let local;
		try {
			local = absolutePath((await apiRpc("execHostOption.createWorkspace", { handle: host, cwd }))?.path);
		} catch (err) {
			return fail(res, err);
		}
		if (!local) return sendError(res, 502, "exec-host-failed");
		connected.add(host);
		// As the computer's "Open" does: the folder joins the workspace list (also shown on the computer).
		let ws = null;
		const reg = get(registry);
		try {
			ws = (await reg?.resolveByPath?.(local)) ?? null;
			if (!ws && typeof reg?.create === "function") ws = await reg.create(local);
		} catch (err) {
			logger?.debug?.(`mobile-remote: exec-host workspace registry: ${err?.code ?? err?.name ?? "failed"}`);
			return sendError(res, 500, "exec-host-workspace-failed");
		}
		const path = absolutePath(workspaceDirectory(reg, ws)) ?? local;
		const remote = remoteWorkspaceOf(path, stores()) ?? remoteWorkspaceOf(local, stores()) ?? { host, cwd };
		hostsCache = null;
		const listed = await hosts();
		sendJson(res, 200, {
			ok: true,
			workspace: { path, title: text(ws?.title, 256) ?? basename(path), host: remote.host, displayName: nameOf(listed, remote.host), cwd: remote.cwd },
		});
	}

	async function handle(req, res, rest, method, url) {
		if (rest === "/exec-host/workspaces") {
			if (method === "GET" || method === "HEAD") await list(res);
			else if (method === "POST") await create(req, res);
			else sendError(res, 405, "method-not-allowed");
			return true;
		}
		if (rest === "/exec-host/connect") {
			if (method !== "GET" && method !== "HEAD" && method !== "POST") { sendError(res, 405, "method-not-allowed"); return true; }
			await connect(req, res, method, url);
			return true;
		}
		return false;
	}

	return { handle, forSession, hasModel, noteHome, dispose: () => { for (const a of attempts.values()) a.abort.abort(); attempts.clear(); } };
}
