/**
 * HTTP routes: read-only git views.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { requireGet, sendJson } from "../http-util.js";
import { mobileRemoteStateDir } from "../auto-config.js";
import { createGitWriteService } from "../git-write-service.js";
import { hasHostCoordinate, localSessionDirectory } from "../workspace-compat.js";
import { turnCheckpoints } from "../checkpoints.js";
import { isProtectedPath } from "../protected-paths.js";
import { NOT_HANDLED } from "./route-groups.js";

/** T-221: the write side, one per Git read service (made on first use, so lib/index.js needs no new line). */
const writers = new WeakMap();
export function gitWriterFor(deps) {
	if (deps.gitWrite) return deps.gitWrite;
	let writer = writers.get(deps.gitRead);
	if (!writer) {
		const sessionCwd = (id) => localSessionDirectory(deps.ctx, deps.ctx.get("sessions")?.get?.(id)) ?? null;
		writer = createGitWriteService({ gitRead: deps.gitRead, dir: mobileRemoteStateDir(), sessionCwd });
		writers.set(deps.gitRead, writer);
	}
	return writer;
}

/** Stable codes of the write routes; anything else is reported as `git-command-failed` (never Git's own words). */
const WRITE_CODES = new Set(["bad-request", "session-not-found", "repository-not-authorized", "not-git-repository", "git-provider-unavailable", "git-unavailable", "path-protected", "git-busy",
	"isolation-no-commit", "isolation-limit", "isolation-changed", "isolation-not-found", "isolation-dirty", "isolation-has-work", "merge-conflict", "merge-detached", "merge-branch-changed", "merge-in-progress", "merge-failed", "original-dirty", "commit-identity-missing",
	"force-not-allowed", "branch-invalid", "branch-not-found", "switch-dirty", "switch-would-overwrite", "switch-branch-in-use",
	"commit-message-invalid", "commit-conflicted", "nothing-to-commit", "commit-failed", "path-invalid",
	"push-detached", "push-no-remote", "push-remote-unknown", "push-no-upstream", "push-invalid", "push-approval-not-found", "push-approval-expired", "push-stale",
	"push-rejected", "push-auth-failed", "push-network", "push-failed",
	"gh-missing", "gh-signed-out", "pr-not-github", "pr-on-default-branch", "pr-not-pushed", "pr-no-commits", "pr-title-invalid", "pr-network", "pr-failed"]);

/** T-221: POST /git/isolate, /git/isolation/finish, /git/switch, /git/commit, /git/push/preview, /git/push; GET /git/isolation.
 *  T-312: POST /git/pr/status, /git/pr/context, /git/pr/create. T-319: POST /git/changes, /git/changes/diff. */
async function handleGitWrite(deps, req, res, url, rest, method) {
	const { ctx, error, readJson } = deps;
	const post = rest !== "/git/isolation";
	if (post ? method !== "POST" : method !== "GET" && method !== "HEAD") {
		if (post) req.resume?.();
		return error(res, 405, "method-not-allowed");
	}
	const body = post ? await readJson(req, res) : null;
	if (post && body === undefined) return;
	if (hasHostCoordinate(body)) return error(res, 400, "unsupported-host");
	// Isolation starts with one local folder and finishes by its opaque ID.
	// The remaining write routes use a session-bound repository exclusively.
	const isolated = rest === "/git/isolate" || rest === "/git/isolation/finish";
	if (body?.workspaceId != null || body?.folder != null || (rest !== "/git/isolate" && body?.cwd != null)
		|| (isolated && (body?.sessionId != null || body?.repositoryId != null))
		|| (rest !== "/git/isolation/finish" && body?.isolationId != null)) return error(res, 400, "invalid-git-location");
	const writer = gitWriterFor(deps);
	try {
		let value;
		if (rest === "/git/isolate") value = await writer.isolate(body);
		else if (rest === "/git/isolation/finish") value = await writer.finish(body);
		else if (rest === "/git/switch") value = await writer.switchBranch(body);
		else if (rest === "/git/commit") value = await writer.commit(body);
		else if (rest === "/git/push/preview") value = await writer.pushPreview(body);
		else if (rest === "/git/push") value = await writer.push(body);
		else if (rest === "/git/changes") value = await writer.changes(body);
		else if (rest === "/git/changes/diff") value = await writer.changeDiff(body);
		else if (rest === "/git/pr/status") value = await writer.prStatus(body);
		else if (rest === "/git/pr/context") value = await writer.prContext(body);
		else if (rest === "/git/pr/create") value = await writer.prCreate(body);
		else {
			const sessionId = url.searchParams.get("sessionId") ?? "";
			if (!sessionId) return error(res, 400, "bad-request", "sessionId is required");
			value = { isolation: await writer.isolationOf(sessionId) };
		}
		sendJson(res, 200, { ok: true, ...value });
	} catch (err) {
		const code = WRITE_CODES.has(err?.code) ? err.code : "git-command-failed";
		const status = Number(err?.status);
		ctx.logger?.warn?.(`mobile-remote: Git request failed (${code}): ${err?.code ?? err?.message ?? err}`);
		const httpStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 409;
		// `switch-dirty` says how many tracked files would be carried over.
		if (code === "switch-dirty" && Number.isInteger(err.changes)) return sendJson(res, httpStatus, { error: code, changes: err.changes });
		return error(res, httpStatus, code);
	}
}

/** T-311: stable codes of the checkpoint routes. */
const CHECKPOINT_CODES = new Set(["bad-request", "session-not-found", "repository-not-authorized", "not-git-repository", "git-provider-unavailable", "git-unavailable", "path-protected",
	"checkpoint-not-found", "checkpoint-preview-not-found", "checkpoint-preview-expired", "checkpoint-stale", "checkpoint-too-large", "checkpoint-restore-conflict",
	"conversation-rollback-unsupported", "turn-running"]);

/**
 * T-311 (lib/checkpoints.js): GET /git/checkpoints?sessionId=[&cwd=], POST /git/checkpoints/preview, /git/checkpoints/restore.
 * A session the asking phone may use (an Agent Hub one: one it may send to), in a folder of a registered workspace
 * (the Git browser's check), never a protected one. The folder is the one its turns ran in; after a restart the
 * phone's `cwd` stands in (it finds nothing but that session's own checkpoints).
 */
async function handleCheckpoints(deps, req, res, url, rest, method) {
	const { ctx, error, readJson } = deps;
	const store = deps.checkpoints ?? turnCheckpoints;
	const get = rest === "/git/checkpoints";
	if (get ? method !== "GET" && method !== "HEAD" : method !== "POST") {
		if (!get) req.resume?.();
		return error(res, 405, "method-not-allowed");
	}
	const body = get ? { sessionId: url.searchParams.get("sessionId") ?? "", cwd: url.searchParams.get("cwd") ?? undefined } : await readJson(req, res);
	if (body === undefined) return;
	if (hasHostCoordinate(body)) return error(res, 400, "unsupported-host");
	if (body?.workspaceId != null || body?.folder != null) return error(res, 400, "invalid-git-location");
	try {
		const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
		if (!sessionId) throw Object.assign(new Error("bad-request"), { status: 400, code: "bad-request" });
		const hub = sessionId.startsWith("acp:");
		const session = hub ? undefined : ctx.get("sessions")?.get?.(sessionId);
		const known = hub ? deps.agentHub?.maySend?.(req, sessionId) === true : Boolean(session);
		if (!known) throw Object.assign(new Error("session-not-found"), { status: 404, code: "session-not-found" });
		const isSessionRunning = () => {
			if (hub) return deps.agentHub?.sessions?.get?.(sessionId)?.turnRunning === true;
			const status = ctx.get("agents")?.get?.(sessionId)?.status;
			return status === "running" || status === "busy";
		};
		if (rest === "/git/checkpoints/restore" && body.confirm === true && (store.isRunning?.(sessionId) || isSessionRunning())) {
			return error(res, 409, "turn-running");
		}
		const cwd = hub ? store.cwdOf(sessionId, body.cwd) : localSessionDirectory(ctx, session);
		if (body.cwd != null && body.cwd !== cwd) return error(res, 409, "workspace-mismatch");
		if (typeof cwd !== "string" || isProtectedPath(cwd)) throw Object.assign(new Error("path-protected"), { status: 403, code: typeof cwd === "string" ? "path-protected" : "bad-request" });
		try {
			await deps.gitRead.authorizeFolder(cwd, session);
		} catch (err) {
			if (get && err?.code === "not-git-repository") return sendJson(res, 200, { ok: true, available: false, reason: "not-git", checkpoints: [] });
			throw err;
		}
		const args = { ...body, sessionId, cwd };
		const value = get ? await store.list(args) : rest === "/git/checkpoints/preview" ? await store.preview(args) : await store.restore({ ...args, isSessionRunning });
		sendJson(res, 200, { ok: true, ...value });
	} catch (err) {
		const code = CHECKPOINT_CODES.has(err?.code) ? err.code : "git-command-failed";
		const status = Number(err?.status);
		ctx.logger?.warn?.(`mobile-remote: checkpoint request failed (${code}): ${err?.code ?? err?.message ?? err}`);
		return error(res, Number.isInteger(status) && status >= 400 && status <= 599 ? status : 409, code);
	}
}

const WRITE_ROUTES = new Set(["/git/isolate", "/git/isolation", "/git/isolation/finish", "/git/switch", "/git/push/preview", "/git/push",
	"/git/pr/status", "/git/pr/context", "/git/pr/create",
	"/git/changes", "/git/changes/diff"]);

export async function handleGitRoutes(deps, req, res, url, rest, method, miss) {
	const {
		ctx, error, gitRead,
	} = deps;
	if (rest.startsWith("/git/")) {
		const query = url.searchParams;
		if (hasHostCoordinate(query)) return error(res, 400, "unsupported-host");
		if (query.has("workspaceId") || query.has("folder") || (rest !== "/git/checkpoints" && query.has("cwd"))
			|| (method === "POST" && (query.has("sessionId") || query.has("repositoryId")))) return error(res, 400, "invalid-git-location");
	}
	if (rest === "/git/checkpoints" || rest === "/git/checkpoints/preview" || rest === "/git/checkpoints/restore") return handleCheckpoints(deps, req, res, url, rest, method); // T-311
	// GET /git/commit stays the read (commit details); POST /git/commit is the T-221 request.
	if (WRITE_ROUTES.has(rest) || (rest === "/git/commit" && method === "POST")) return handleGitWrite(deps, req, res, url, rest, method);
	if (new Set(["/git/capabilities", "/git/repository", "/git/branches", "/git/graph", "/git/commit", "/git/worktree", "/git/preview"]).has(rest)) {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId") ?? "";
		if (!sessionId) return error(res, 400, "bad-request", "sessionId is required");
		try {
			let value;
			if (rest === "/git/capabilities") value = { git: await gitRead.capabilitiesForSession(sessionId) };
			else if (rest === "/git/repository") value = await gitRead.repositoryForSession(sessionId);
			else {
				const repositoryId = url.searchParams.get("repositoryId") ?? "";
				if (!repositoryId) return error(res, 400, "bad-request", "repositoryId is required");
				if (rest === "/git/branches") value = await gitRead.branches(sessionId, repositoryId);
				else if (rest === "/git/worktree") value = await gitRead.worktree(sessionId, repositoryId, { cursor: url.searchParams.get("cursor") ?? undefined, snapshotId: url.searchParams.get("snapshotId") ?? undefined, since: url.searchParams.get("since") ?? undefined, limit: url.searchParams.get("limit") ?? undefined });
				else if (rest === "/git/preview") value = await gitRead.preview(sessionId, repositoryId, { kind: url.searchParams.get("kind"), snapshotId: url.searchParams.get("snapshotId"), path: url.searchParams.get("path"), oid: url.searchParams.get("oid") });
				else if (rest === "/git/graph") {
					let tips;
					const rawTips = url.searchParams.get("tips");
					if (rawTips !== null) {
						try { tips = JSON.parse(rawTips); } catch { return error(res, 400, "bad-request", "tips must be JSON"); }
					}
					value = await gitRead.graph(sessionId, repositoryId, { tips, snapshotId: url.searchParams.get("snapshotId") ?? undefined, cursor: url.searchParams.get("cursor") ?? undefined, limit: url.searchParams.get("limit") ?? undefined });
				} else if (rest === "/git/commit") value = await gitRead.commit(sessionId, repositoryId, url.searchParams.get("oid") ?? "", { filesCursor: url.searchParams.get("filesCursor") ?? undefined, filesLimit: url.searchParams.get("filesLimit") ?? undefined });
				else return error(res, 404, "not-found");
			}
			sendJson(res, 200, { ok: true, ...value });
		} catch (err) {
			// External providers may include host paths or credentials in messages:
			// only expose stable mobile error codes, never raw provider details.
			const known = new Set(["session-not-found", "workspace-not-allowed", "not-git-repository", "git-provider-unavailable", "repository-not-authorized", "graph-stale", "graph-tip-invalid", "graph-too-many-tips", "invalid-oid", "invalid-files-cursor", "git-command-failed", "git-output-too-large", "provider-incompatible", "preview-invalid", "preview-file-not-found", "worktree-stale"]);
			const code = known.has(err?.code) ? err.code : "git-provider-unavailable";
			const status = Number(err?.status);
			ctx.logger.warn?.(`mobile-remote: Git read failed (${code}): ${err?.message ?? err}`);
			return error(res, Number.isInteger(status) && status >= 400 && status <= 599 ? status : 503, code);
		}
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
