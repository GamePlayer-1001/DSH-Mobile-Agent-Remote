/**
 * HTTP routes: the host's own services on the phone (plan appendix D): scheduled tasks (/schedules, #12),
 * the Agent Team board (/team/tasks, #6), host plugins (/host-plugins, #13, never installs) and session search
 * (/session-search, #8: the host's own index or text scan, nothing stored) and search inside one conversation
 * (/session-find, lib/host-session-find.js), plus the session panel (/session-info, /session-rename,
 * lib/host-session-info.js).
 *
 * The handlers live in lib/host-schedule.js, lib/host-team.js and lib/host-plugins.js; they are built once per
 * plugin instance (keyed on its routeDeps) and read the host services lazily through `ctx.get`. The path check
 * here is synchronous, so a request that is not one of these sets miss.now without awaiting (see runRouteGroups
 * in ./route-groups.js), and the owning handler attaches its body listener in the same tick.
 */
import { createHostPluginRoutes } from "../host-plugins.js";
import { createScheduleRoutes } from "../host-schedule.js";
import { createSessionFindRoute } from "../host-session-find.js";
import { createSessionInfoRoutes } from "../host-session-info.js";
import { createSessionSearchRoutes } from "../host-session-search.js";
import { createTeamRoutes } from "../host-team.js";
import { NOT_HANDLED } from "./route-groups.js";

const owns = (rest, prefix) => rest === prefix || rest.startsWith(`${prefix}/`);
const built = new WeakMap();

function handlersFor(deps) {
	let h = built.get(deps);
	if (h) return h;
	const ctx = deps.ctx;
	const logger = ctx?.logger;
	h = {
		schedules: createScheduleRoutes({ service: () => ctx.get("schedule"), logger }),
		search: createSessionSearchRoutes({
			service: () => ctx.get("sessionQuery"),
			// T-137: the Agent Hub's held histories too (read when asked: the Hub can be switched on later).
			agentSearch: (req, q, limit) => (deps.agentHub?.enabled === true ? deps.agentHub.searchHistory?.(req, q, limit) ?? [] : []),
			logger,
		}),
		find: createSessionFindRoute({
			sessions: () => ctx.get("sessions"),
			query: () => ctx.get("sessionQuery"),
			eventsOf: (s) => deps.eventsOf(s),
			loadDormantSession: (q, id) => deps.loadDormantSession(q, id),
			logger,
		}),
		info: createSessionInfoRoutes({
			sessions: () => ctx.get("sessions"),
			projections: () => ctx.get("sessionProjections"),
			query: () => ctx.get("sessionQuery"),
			changes: () => ctx.get("workspaceChanges"),
			titles: () => ctx.get("sessionTitle"),
			eventsOf: (s) => deps.eventsOf(s),
			apiRpc: (...args) => deps.apiRpc(...args),
			readJson: (req, res) => deps.readJson(req, res),
			queue: () => deps.turnOutlineQueue,
			logger,
		}),
		team: createTeamRoutes({ service: () => ctx.get("agentTeams"), agents: () => ctx.get("agents"), logger }),
		plugins: createHostPluginRoutes({
			manager: () => ctx.get("pluginManager"),
			configEditor: () => ctx.get("configEditor"),
			selfEntryId: () => ctx.fiber?.entry?.id,
			// handleApi has already rejected an unauthenticated request when auth is on (token or paired relay).
			// With auth off (loopback-only server) plugin changes are refused: they need a paired phone.
			writeAllowed: () => deps.authEnabled === true,
			logger,
		}),
	};
	built.set(deps, h);
	return h;
}

export async function handleHostServicesRoutes(deps, req, res, url, rest, method, miss) {
	let pick;
	if (owns(rest, "/schedules")) pick = "schedules";
	else if (rest === "/team/tasks") pick = "team";
	else if (owns(rest, "/host-plugins")) pick = "plugins";
	else if (rest === "/session-search") pick = "search";
	else if (rest === "/session-find") pick = "find";
	else if (rest === "/session-info" || rest === "/session-rename") pick = "info";
	if (!pick) {
		miss.now = true;
		return NOT_HANDLED;
	}
	if (await handlersFor(deps)[pick](req, res, rest, method, url)) return;
	return NOT_HANDLED;
}
