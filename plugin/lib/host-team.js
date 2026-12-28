/**
 * Agent Team task board from the phone (plan appendix D #6). The board is read-only; Team mode can be switched
 * per conversation (T-330).
 *
 * What the host exposes (checked 2026-11-25 on 0.2.2-rc.5 and 0.2.3-alpha.2): `@deepseek-ai/dsh-agent-team`
 * registers `ctx.agentTeams` (TeamService, mounted by dsh-base). Every method takes the exact LIVE calling Agent:
 *   isEnabled(agent)   whether Team mode is on for the agent's tree (saved on the root session)
 *   listTasks(agent)   the shared board of the tree's root: non-deleted tasks in creation order
 *                      { id, revision, subject, description, status: pending|in_progress|completed,
 *                        blockedBy, writeScopes, ownerId?, ownerName?, ready, writeScopeWarnings }
 * Task mutations exist (createTask / updateTask) but need a live member Agent as the actor and its authority
 * rules (owner or lead); the phone is neither, so it only reads. Team members are subagents: their conversations
 * are already listed by /api/subagents and open like any session; a task's ownerId is such a session id.
 * There is no read for a dormant tree (the board lives in the lead's session log, read through a projection that
 * needs the live session), so a session that is not active answers `tasks: null`, like /api/todos.
 *
 * Team mode (T-330): `agentTeams/setEnabled(agentId, enabled)`, a @Remote method of the same service, so it is
 * called through the gateway. Only the tree's live root may change it (the host refuses a teammate). Turning it
 * off keeps the teammates and the board, but the service then refuses `listTasks` (TEAM_DISABLED): the board is read
 * from the root session's `agentTeam` projection instead, the view the desktop shows. The published 0.2.2-rc.5 and 0.2.3-alpha.4 have it as 0.3.0-rc.1 does;
 * a host without it answers 503 and `canSet` is false, so the phone shows no switch.
 *
 * Routes (under /api):
 *   GET /team/tasks?sessionId=<any member of the tree>
 *     → { ok, sessionId, enabled: boolean|null, canSet: boolean, tasks: [task] | null }
 *       (`canSet`: this is a live root session and the host has setEnabled)
 *   POST /team/enabled { sessionId, enabled }
 *     → { ok, sessionId, enabled }
 *     409 session-not-active (not live) / team-lead-required (a teammate's session); 503 team-switch-unavailable.
 *   503 team-unavailable when the host has no Team service.
 */
import { sendError, sendJson } from "./http-util.js";
import { isEndpointUnavailable, rpcError } from "./rpc-adapter.js";

/** Feature name in /bootstrap `features` (the app's PluginFeature.agentTeam). */

const MAX_TASKS = 256; // the host's default maxTasks
const TEXT_MAX = 4000;

const str = (v) => (typeof v === "string" ? v : undefined);
const clamp = (s, max) => (typeof s === "string" && s.length > max ? `${s.slice(0, max)}…` : s);

/** The fields of one TeamTaskView the phone shows. */
export function teamTaskView(t) {
	if (!t || typeof t !== "object" || typeof t.id !== "string") return null;
	return {
		id: t.id,
		subject: clamp(str(t.subject) ?? "", 500),
		description: clamp(str(t.description) ?? "", TEXT_MAX),
		status: ["pending", "in_progress", "completed"].includes(t.status) ? t.status : "unknown",
		ready: t.ready === true,
		blockedBy: Array.isArray(t.blockedBy) ? t.blockedBy.filter((x) => typeof x === "string").slice(0, 64) : [],
		ownerId: str(t.ownerId) ?? null,
		ownerName: str(t.ownerName) ?? null,
		writeScopes: Array.isArray(t.writeScopes) ? t.writeScopes.filter((x) => typeof x === "string").slice(0, 32) : [],
		warnings: Array.isArray(t.writeScopeWarnings) ? t.writeScopeWarnings.filter((x) => typeof x === "string").slice(0, 16) : [],
	};
}

/**
 * @param {{ service: () => any, agents: () => any, apiRpc?: Function, readJson?: Function, projections?: () => any,
 *   subagents?: () => any, logger?: any }} deps
 *   `service()` is the host's ctx.agentTeams or undefined; `agents()` the host's agent registry (live agents);
 *   `apiRpc` the plugin's gateway door (lib/rpc-adapter.js); `projections()` / `subagents()` are read for the board
 *   of a tree whose Team mode is off.
 */
export function createTeamRoutes({ service, agents, apiRpc, readJson, projections, subagents, logger }) {
	const get = (fn) => {
		try { return fn(); } catch { return undefined; }
	};
	// A teammate is a subagent: its conversation reads the board but the mode belongs to the root.
	const isRoot = (agent) => agent?.session?.header?.origin !== "subagent";
	const unavailable = (res) => sendError(res, 503, "team-switch-unavailable", "this computer's DSH cannot switch agent teams from the phone");

	/** The saved board of a tree with Team mode off: its root's projection, or null when that cannot be read. */
	function savedTasks(agent) {
		const root = get(() => subagents().rootOf(agent)) ?? (isRoot(agent) ? agent : undefined);
		const view = get(() => projections().snapshot(root.session, ["agentTeam"]).values.agentTeam);
		return Array.isArray(view?.tasks) ? view.tasks : null;
	}
	const views = (list) => (Array.isArray(list) ? list : []).slice(0, MAX_TASKS).map(teamTaskView).filter(Boolean);

	async function setEnabled(req, res) {
		const body = await readJson(req, res);
		if (body === undefined) return;
		const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
		const enabled = body?.enabled;
		if (!sessionId) return sendError(res, 400, "bad-request", "missing sessionId");
		if (typeof enabled !== "boolean") return sendError(res, 400, "bad-request", "enabled must be true or false");
		if (typeof get(service)?.setEnabled !== "function") return unavailable(res);
		const agent = get(() => agents()?.get?.(sessionId));
		if (!agent) return sendError(res, 409, "session-not-active", "the conversation is not running on the computer");
		if (!isRoot(agent)) return sendError(res, 409, "team-lead-required", "change team mode from the main conversation");
		try {
			await apiRpc("agentTeams.setEnabled", { sessionId, enabled });
			sendJson(res, 200, { ok: true, sessionId, enabled });
		} catch (err) {
			if (isEndpointUnavailable(err)) return unavailable(res);
			sendError(res, ...rpcError(err, "team-switch-failed"));
		}
	}

	return async function handleTeam(req, res, rest, method, url) {
		if (rest === "/team/enabled") {
			if (method !== "POST") { sendError(res, 405, "method-not-allowed"); return true; }
			await setEnabled(req, res);
			return true;
		}
		if (rest !== "/team/tasks") return false;
		if (method !== "GET" && method !== "HEAD") { sendError(res, 405, "method-not-allowed"); return true; }
		const svc = get(service);
		if (!svc || typeof svc.listTasks !== "function") {
			sendError(res, 503, "team-unavailable", "this computer's DSH does not offer agent teams");
			return true;
		}
		const sessionId = url?.searchParams?.get("sessionId") ?? "";
		if (!sessionId) { sendError(res, 400, "bad-request", "missing sessionId"); return true; }
		const agent = get(() => agents()?.get?.(sessionId));
		if (!agent) {
			sendJson(res, 200, { ok: true, sessionId, enabled: null, canSet: false, tasks: null });
			return true;
		}
		let enabled = null;
		try {
			if (typeof svc.isEnabled === "function") enabled = svc.isEnabled(agent) === true;
		} catch (err) {
			logger?.debug?.(`mobile-remote: team isEnabled ${sessionId}: ${err?.message ?? err}`);
		}
		const canSet = typeof svc.setEnabled === "function" && isRoot(agent);
		try {
			sendJson(res, 200, { ok: true, sessionId, enabled, canSet, tasks: views(await svc.listTasks(agent)) });
		} catch (err) {
			// The tree's root can be offline mid-restore; the board is then not readable, which is not an error.
			logger?.debug?.(`mobile-remote: team listTasks ${sessionId}: ${err?.message ?? err}`);
			const saved = err?.code === "TEAM_DISABLED" ? savedTasks(agent) : null;
			sendJson(res, 200, { ok: true, sessionId, enabled, canSet, tasks: saved && views(saved) });
		}
		return true;
	};
}
