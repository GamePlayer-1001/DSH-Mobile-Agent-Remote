/**
 * HTTP route: reply versions (T-195, D83), `GET|POST /api/reply-versions`. The store and its rules are in
 * lib/reply-versions.js. Listed as the feature `reply-versions`; an app without it regenerates in a new chat (T-160).
 *
 * GET  ?sessionId=          → `{ ok, v: 1, chat, leaf, versions: [{group, atSeq, index, count, active, sessions}] }`
 *      The chat's root follows each group's shown version down to `leaf`; any other session is shown as itself.
 * POST `{op: "fork", sessionId, atSeq}` forks DSH's session just after `atSeq` (inclusive cut, as /sessions/fork) and
 *      records the new session as a version → the view of the new session plus `sessionId` (the fork). The phone then
 *      sends the prompt (the same one, or the edited one) there.
 *      `{op: "select", group, index}` → the chat's view from its root, now landing on that version.
 *      `{op: "show", sessionId}` → the chat now opens on that session (a phone opened it from a notification).
 * A computer device (D23) gets nothing: it is refused before this route (lib/peer/computer-access.js) and here.
 */
import { mobileRemoteStateDir } from "../auto-config.js";
import { requirePost, sendJson } from "../http-util.js";
import { VersionError, createReplyVersions, versionableSession } from "../reply-versions.js";
import { rpcError } from "../rpc-adapter.js";
import { NOT_HANDLED } from "./route-groups.js";

const stores = new WeakMap();

/** The store of one plugin instance (tests pass their own state directory). */
export function replyVersionsOf(deps, { stateDir } = {}) {
	let store = stores.get(deps);
	if (!store) {
		store = createReplyVersions({ dir: stateDir ?? deps.stateDir ?? mobileRemoteStateDir(), logger: deps.ctx?.logger });
		stores.set(deps, store);
	}
	return store;
}

export async function handleReplyVersionsRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/reply-versions") {
		miss.now = true;
		return NOT_HANDLED;
	}
	const { apiRpc, error, readJson } = deps;
	if (deps.isComputerDevice?.(req)) return error(res, 403, "device-not-allowed", "only a paired phone may do this");
	const store = replyVersionsOf(deps);
	if (method === "GET" || method === "HEAD") {
		const sessionId = url.searchParams.get("sessionId") ?? "";
		if (!versionableSession(sessionId)) return error(res, 400, "missing-sessionId");
		sendJson(res, 200, { ok: true, v: 1, ...store.view(sessionId) });
		return;
	}
	if (requirePost(method, res)) return;
	const body = await readJson(req, res);
	if (body === undefined) return;
	if (!body || typeof body !== "object" || Array.isArray(body)) return error(res, 400, "bad-request", "a JSON object");
	try {
		switch (body.op) {
			case "fork": {
				const base = store.forkPoint(body.sessionId, body.atSeq);
				let child;
				try {
					child = await apiRpc("session.fork", { sessionId: base, atSeq: body.atSeq });
				} catch (err) {
					return error(res, ...rpcError(err, "fork-failed"));
				}
				if (!versionableSession(child?.sessionId)) return error(res, 502, "fork-failed", "DSH returned no session id");
				sendJson(res, 200, { ok: true, v: 1, ...store.addFork(base, body.atSeq, child.sessionId), sessionId: child.sessionId });
				return;
			}
			case "select":
				sendJson(res, 200, { ok: true, v: 1, ...store.select(body.group, body.index) });
				return;
			case "show":
				if (!versionableSession(body.sessionId)) return error(res, 400, "missing-sessionId");
				sendJson(res, 200, { ok: true, v: 1, ...store.show(body.sessionId) });
				return;
			default:
				return error(res, 400, "bad-op", "op is fork, select or show");
		}
	} catch (err) {
		if (err instanceof VersionError) return error(res, err.status, err.code, err.message);
		throw err;
	}
}
