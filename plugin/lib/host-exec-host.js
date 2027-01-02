/**
 * T-336: "Runs on" for one conversation (D118): this computer, or one of the user's saved SSH computers, for the
 * conversation's tools and files. Finding: docs/research/t336-exec-host-2026-12-14.md.
 *
 * What the host exposes (DSH 0.3.0-rc.1, off by default: the hidden, experimental bundle
 * `@deepseek-ai/dsh-client-ui-exec-host`, switched on only in the profile's configuration):
 *   - the gateway endpoints `execHostOption/{state,listDirectories,setSelection,clearSelection}`, the ones the desktop's
 *     New Session option calls. `sessionId` is a lookup of an OPEN conversation; a closed one is opened first through
 *     `sessionController.resolveAgent` (only when the phone changes it, never to read it).
 *   - the core session projection `workingDirectoryHost` ({id, cwd} | null), present on every 0.3 host: how a closed
 *     conversation's choice is read without opening it.
 * DSH 0.4 (checked on 0.4.0-rc.1) took the per-conversation choice away: a remote computer belongs to a workspace there
 * (`execHostOption/{connect,createWorkspace,watchHosts,listDirectories}`), and `state`, `setSelection` and
 * `clearSelection` are gone. A change then answers `exec-host-off`; reading answers `available: false, fixed: true`
 * with the hosts and the conversation's host and folder when its bundle is on (T-423, lib/host-exec-workspaces.js,
 * which also serves `/exec-host/workspaces` and `/exec-host/connect`).
 * DSH runs the system `ssh` with the user's own config, keys and agent; this plugin never reads, stores or sends keys,
 * users, ports or proxy settings (D36, D79). Host handles pass only as plain aliases (`isSshAlias`: no wildcard, no
 * shell metacharacter), and nothing here runs a shell. The phone never switches the bundle on.
 *
 * Routes (under /api):
 *   GET  /exec-host?sessionId=        → { ok, sessionId, available, open, fixed?, hosts: [{handle, displayName}], selection: {host, cwd} | null }
 *        `fixed` (0.4): the conversation runs where its workspace is and cannot move.
 *   GET  /exec-host/dirs?host=&path=  → { ok, host, path, home, crumbs: [{name, path}], directories: [{name, path, hidden}], truncated }
 *   POST /exec-host/select { sessionId, host: alias | null, cwd?, confirm: true } → { ok, selection }
 *   Errors: 403 confirm-required / write-not-allowed; 404 session-not-found / exec-host-unknown /
 *   exec-host-not-a-directory {parent}; 409 exec-host-refused {reason}; 503 exec-host-off / exec-host-unavailable {reason}.
 *   A reason word is also the `detail`; nothing of the host's own message is sent.
 */
import { sendError, sendJson } from "./http-util.js";
import { createExecWorkspaces } from "./host-exec-workspaces.js";
import { isEndpointUnavailable } from "./rpc-adapter.js";
import { isSshAlias } from "./ssh-hosts.js";

const OBSERVE_TIMEOUT_MS = 8000;
const MAX_HOSTS = 200;
const MAX_DIRS = 1000;
const MAX_PATH = 4096;
const SESSION_RE = /^[^\s/\\]{1,256}$/u;

const text = (v, max) => (typeof v === "string" && v.length <= max && !v.includes("\0") ? v : null);
/** An absolute path in either syntax (the remote machine may be Windows). */
const absolutePath = (v) => {
	const p = text(v, MAX_PATH);
	return p && (p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p)) ? p : null;
};
const selectionOf = (raw) => {
	const host = raw?.host ?? raw?.id;
	const cwd = text(raw?.cwd, MAX_PATH);
	return isSshAlias(host) && cwd ? { host, cwd } : null;
};
const hostsOf = (list) => (Array.isArray(list) ? list : [])
	.filter((h) => h && h.local !== true && isSshAlias(h.handle))
	.slice(0, MAX_HOSTS)
	.map((h) => ({ handle: h.handle, displayName: text(h.displayName, 128) || h.handle }));
const dirsOf = (list, max) => (Array.isArray(list) ? list : [])
	.filter((d) => text(d?.name, 1024) && absolutePath(d?.path))
	.slice(0, max)
	.map((d) => ({ name: d.name, path: d.path, hidden: d.hidden === true }));

/** The host's refusal as [status, code, reason?]: nothing of its message reaches the phone but a known reason word. */
function failureOf(err) {
	const code = err?.code;
	const reason = typeof err?.details?.reason === "string" && /^[A-Za-z]{1,40}$/.test(err.details.reason) ? err.details.reason : undefined;
	if (isEndpointUnavailable(err)) return [503, "exec-host-off"];
	if (code === "gateway/lookup-not-found") return [404, "session-not-found"];
	if (code === "execHostOption/unknown-host") return [404, "exec-host-unknown"];
	if (code === "execHostOption/not-a-directory") return [404, "exec-host-not-a-directory"];
	if (code === "execHostOption/refused") return [409, "exec-host-refused", reason];
	if (code === "execHostOption/unavailable") return [503, "exec-host-unavailable", reason];
	if (err?.name === "TimeoutError" || err?.name === "AbortError") return [504, "exec-host-timeout"];
	return [502, "exec-host-failed"];
}

const get = (fn) => {
	try { return fn(); } catch { return undefined; }
};
/** The conversation's recorded choice from the core projection, without opening it (also lib/acp/dsh-source.js, T-356). */
export async function projectedSelectionOf({ sessions, projections, query, queue }, sessionId) {
	const live = get(() => sessions()?.get(sessionId));
	if (live) return selectionOf(get(() => projections().snapshot(live, ["workingDirectoryHost"]).values.workingDirectoryHost));
	const svc = get(query);
	if (typeof svc?.observeSession !== "function") return null;
	const signal = AbortSignal.timeout(OBSERVE_TIMEOUT_MS);
	const observe = () => svc.observeSession(sessionId, { projectionMode: "all", signal });
	const q = queue && get(queue);
	let lease;
	try {
		lease = await (q ? q.run(observe, { signal }) : observe());
		return selectionOf(lease?.projections?.values?.workingDirectoryHost);
	} catch {
		return null;
	} finally {
		get(() => lease?.[Symbol.dispose]?.());
	}
}

export function createExecHostRoutes({ apiRpc, apiStream, execHostOption, workspaceRegistry, toolExecHosts, sessions, projections, query, openSession, readJson, queue, writeAllowed, logger }) {
	// T-423: DSH 0.4's workspaces on other computers.
	const workspaces = createExecWorkspaces({
		service: execHostOption ?? (() => undefined),
		apiRpc,
		apiStream: apiStream ?? (async () => { throw Object.assign(new Error("no stream"), { code: "gateway/invocation-unavailable" }); }),
		workspaces: workspaceRegistry ?? (() => undefined),
		readJson,
		writeAllowed,
		logger,
	});
	const fail = (res, err, extra = {}) => {
		const [status, code, reason] = failureOf(err);
		if (status >= 502) logger?.debug?.(`mobile-remote: exec-host ${code}: ${err?.code ?? err?.name ?? "failed"}`);
		const parent = code === "exec-host-not-a-directory" ? absolutePath(err?.details?.parent) : null;
		// `detail` repeats the reason word: the app keeps only `error` and `detail` of a failed reply.
		sendJson(res, status, { error: code, ...(reason ? { reason, detail: reason } : {}), ...(parent ? { parent } : {}), ...extra });
	};

	const projectedSelection = (sessionId) => projectedSelectionOf({ sessions, projections, query, queue }, sessionId);

	async function read(res, sessionId) {
		try {
			const state = await apiRpc("execHostOption.state", { sessionId });
			return sendJson(res, 200, { ok: true, sessionId, available: true, open: true, hosts: hostsOf(state?.hosts), selection: selectionOf(state?.selection) });
		} catch (err) {
			const closed = err?.code === "gateway/lookup-not-found";
			if (!closed && !isEndpointUnavailable(err)) return fail(res, err);
			// DSH 0.4: where the conversation's workspace is; read-only (a conversation cannot change host there).
			if (!closed && workspaces.hasModel()) {
				const live = get(() => sessions()?.get(sessionId));
				const cwd = get(() => live?.header?.cwd);
				const found = await workspaces.forSession(typeof cwd === "string" ? cwd : null);
				const selection = (await projectedSelection(sessionId)) ?? found?.selection ?? null;
				return sendJson(res, 200, { ok: true, sessionId, available: false, open: Boolean(live), fixed: true, hosts: hostsOf(found?.hosts), selection });
			}
			// Closed conversation (or the option is off): the host list from the same service the option reads.
			const service = closed ? get(toolExecHosts) : undefined;
			const hosts = typeof service?.hosts === "function" ? hostsOf(get(() => service.hosts())) : [];
			sendJson(res, 200, { ok: true, sessionId, available: closed && typeof service?.set === "function", open: false, hosts, selection: await projectedSelection(sessionId) });
		}
	}

	async function dirs(res, url) {
		if (writeAllowed() !== true) return sendError(res, 403, "write-not-allowed", "needs a paired phone");
		const host = url?.searchParams?.get("host") ?? "";
		const rawPath = url?.searchParams?.get("path");
		const path = rawPath ? absolutePath(rawPath) : undefined;
		if (!isSshAlias(host) || path === null) return sendError(res, 400, "bad-request", "host must be a plain alias and path absolute");
		try {
			const l = await apiRpc("execHostOption.listDirectories", path === undefined ? { handle: host } : { handle: host, path });
			const at = absolutePath(l?.path);
			if (!at) return sendError(res, 502, "exec-host-failed");
			workspaces.noteHome(host, l?.home);
			sendJson(res, 200, {
				ok: true, host, path: at, home: absolutePath(l?.home) ?? at,
				crumbs: dirsOf(l?.crumbs, 64).map(({ name, path: p }) => ({ name, path: p })),
				directories: dirsOf(l?.directories, MAX_DIRS),
				truncated: l?.truncated === true || (Array.isArray(l?.directories) && l.directories.length > MAX_DIRS),
			});
		} catch (err) {
			fail(res, err);
		}
	}

	async function select(req, res) {
		const body = await readJson(req, res);
		if (body === undefined) return;
		const sessionId = typeof body?.sessionId === "string" && SESSION_RE.test(body.sessionId) ? body.sessionId : "";
		if (!sessionId) return sendError(res, 400, "bad-request", "missing sessionId");
		const local = body?.host === null;
		const cwd = local ? null : absolutePath(body?.cwd);
		if (!local && (!isSshAlias(body?.host) || !cwd)) return sendError(res, 400, "bad-request", "host must be a plain alias or null, cwd an absolute folder");
		if (body.confirm !== true) return sendError(res, 403, "confirm-required", "the phone asks the user first");
		if (writeAllowed() !== true) return sendError(res, 403, "write-not-allowed", "needs a paired phone");
		const change = () => (local
			? apiRpc("execHostOption.clearSelection", { sessionId })
			: apiRpc("execHostOption.setSelection", { sessionId, handle: body.host, cwd }));
		let result;
		try {
			try {
				result = await change();
			} catch (err) {
				// A closed conversation: open it as the desktop does when it is shown, then try once more.
				if (err?.code !== "gateway/lookup-not-found" || typeof openSession !== "function") throw err;
				const opened = await openSession(sessionId);
				if (!opened) throw err;
				result = await change();
			}
		} catch (err) {
			return fail(res, err);
		}
		sendJson(res, 200, { ok: true, selection: local ? null : selectionOf(result) ?? { host: body.host, cwd } });
	}

	return async function handleExecHost(req, res, rest, method, url) {
		if (await workspaces.handle(req, res, rest, method, url)) return true;
		if (rest === "/exec-host" || rest === "/exec-host/dirs") {
			if (method !== "GET" && method !== "HEAD") { sendError(res, 405, "method-not-allowed"); return true; }
			if (rest === "/exec-host/dirs") { await dirs(res, url); return true; }
			const sessionId = url?.searchParams?.get("sessionId") ?? "";
			if (!SESSION_RE.test(sessionId)) { sendError(res, 400, "bad-request", "missing sessionId"); return true; }
			await read(res, sessionId);
			return true;
		}
		if (rest === "/exec-host/select") {
			if (method !== "POST") { sendError(res, 405, "method-not-allowed"); return true; }
			await select(req, res);
			return true;
		}
		return false;
	};
}
