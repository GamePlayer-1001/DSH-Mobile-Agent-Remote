/**
 * HTTP routes: the host's own services on the phone (plan appendix D): scheduled tasks (/schedules, #12),
 * the Agent Team board and mode switch (/team/tasks, #6; /team/enabled, T-330), host plugins (/host-plugins, #13; market installs under T-189's rules, T-339) and session search
 * (/session-search, #8: the host's own index or text scan, nothing stored) and search inside one conversation
 * (/session-find, lib/host-session-find.js), plus the session panel (/session-info, /session-rename,
 * lib/host-session-info.js) the task timeline (/timeline, T-332, lib/host-timeline.js)
 * and where a conversation's tools run (/exec-host, T-336, lib/host-exec-host.js; DSH 0.4's remote workspaces, T-423,
 * lib/host-exec-workspaces.js).
 *
 * The handlers live in lib/host-schedule.js, lib/host-team.js and lib/host-plugins.js; they are built once per
 * plugin instance (keyed on its routeDeps) and read the host services lazily through `ctx.get`. The path check
 * here is synchronous, so a request that is not one of these sets miss.now without awaiting (see runRouteGroups
 * in ./route-groups.js), and the owning handler attaches its body listener in the same tick.
 */
import { mobileRemoteStateDir } from "../auto-config.js";
import { createPluginMarket } from "../host-plugin-market.js";
import { createExecHostRoutes } from "../host-exec-host.js";
import { createHostPluginRoutes } from "../host-plugins.js";
import { createBulkRestart } from "../host-plugins-restart.js";
import { createScheduleRoutes } from "../host-schedule.js";
import { createSessionFindRoute } from "../host-session-find.js";
import { createSessionInfoRoutes } from "../host-session-info.js";
import { createSessionSearchRoutes } from "../host-session-search.js";
import { createTeamRoutes } from "../host-team.js";
import { createTimelineRoutes } from "../host-timeline.js";
import { phoneAuthorization, phoneOnly } from "./plugin-update.js";
import { updateControl } from "../update-control.js";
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
			agentSearch: (req, q, limit, opts) => (deps.agentHub?.enabled === true ? deps.agentHub.searchHistory?.(req, q, limit, opts) ?? [] : []),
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
		team: createTeamRoutes({
			service: () => ctx.get("agentTeams"),
			agents: () => ctx.get("agents"),
			projections: () => ctx.get("sessionProjections"),
			subagents: () => ctx.get("subagents"),
			apiRpc: (...args) => deps.apiRpc(...args),
			readJson: (req, res) => deps.readJson(req, res),
			logger,
		}),
		timeline: createTimelineRoutes({
			timeline: () => ctx.get("timeline"),
			sessions: () => ctx.get("sessions"),
			projections: () => ctx.get("sessionProjections"),
			query: () => ctx.get("sessionQuery"),
			agents: () => ctx.get("agents"),
			manager: () => ctx.get("pluginManager"),
			apiRpc: (...args) => deps.apiRpc(...args),
			readJson: (req, res) => deps.readJson(req, res),
			queue: () => deps.turnOutlineQueue,
			writeAllowed: () => deps.authEnabled === true,
			logger,
		}),
		execHost: createExecHostRoutes({
			apiRpc: (...args) => deps.apiRpc(...args),
			// T-423 (DSH 0.4): the host-list and connection streams, the service (for its presence and store) and the
			// workspace list a new remote folder joins.
			apiStream: (endpoint, args, signal) => deps.hostGateway.stream(endpoint, args, { signal }),
			execHostOption: () => ctx.get("execHostOption"),
			workspaceRegistry: () => ctx.get("workspaceRegistry"),
			toolExecHosts: () => ctx.get("toolExecHosts"),
			sessions: () => ctx.get("sessions"),
			projections: () => ctx.get("sessionProjections"),
			query: () => ctx.get("sessionQuery"),
			// Opens a closed conversation (as showing it on the desktop does) before its choice changes.
			openSession: async (id) => {
				const controller = ctx.get("sessionController");
				if (typeof controller?.resolveAgent !== "function") return false;
				const r = await controller.resolveAgent(id);
				return Boolean(r) && !("error" in r);
			},
			readJson: (req, res) => deps.readJson(req, res),
			queue: () => deps.turnOutlineQueue,
			writeAllowed: () => deps.authEnabled === true,
			logger,
		}),
		plugins: createHostPluginRoutes({
			manager: () => ctx.get("pluginManager"),
			configEditor: () => ctx.get("configEditor"),
			selfEntryId: () => ctx.fiber?.entry?.id,
			// handleApi has already rejected an unauthenticated request when auth is on (token or paired relay).
			// With auth off (loopback-only server) plugin changes are refused: they need a paired phone.
			writeAllowed: () => deps.authEnabled === true,
			stateDir: deps.stateDir ?? mobileRemoteStateDir(),
			// T-339: installs only for a paired phone over an encrypted path, as the self-update (T-189).
			market: createPluginMarket({
				streamEpoch: deps.streamLog?.epoch,
				control: updateControl(deps),
				authorize: (req) => phoneAuthorization(deps, req),
				stateDir: deps.stateDir ?? mobileRemoteStateDir(),
				market: () => ctx.get("pluginMarket"),
				manager: () => ctx.get("pluginManager"),
				allowed: (req) => phoneOnly(deps, req),
				onProgress: (listener) => (typeof ctx?.on === "function" ? ctx.on("plugin-manager/install-state", listener) : undefined),
				logger,
			}),
			// T-403: restart DSH from the phone after a bulk switch-off or its undo, under the same rules as T-189.
			restart: createBulkRestart({
				control: updateControl(deps),
				allowed: (req) => phoneOnly(deps, req),
				authorize: (req) => phoneAuthorization(deps, req),
				stateDir: deps.stateDir ?? mobileRemoteStateDir(),
				logger,
			}),
			logger,
		}),
	};
	built.set(deps, h);
	return h;
}

export async function handleHostServicesRoutes(deps, req, res, url, rest, method, miss) {
	let pick;
	if (owns(rest, "/schedules")) pick = "schedules";
	else if (rest === "/team/tasks" || rest === "/team/enabled") pick = "team";
	else if (owns(rest, "/host-plugins")) pick = "plugins";
	else if (rest === "/session-search") pick = "search";
	else if (rest === "/session-find") pick = "find";
	else if (rest === "/session-info" || rest === "/session-rename") pick = "info";
	else if (owns(rest, "/timeline")) pick = "timeline";
	else if (owns(rest, "/exec-host")) pick = "execHost";
	if (!pick) {
		miss.now = true;
		return NOT_HANDLED;
	}
	if (await handlersFor(deps)[pick](req, res, rest, method, url)) return;
	return NOT_HANDLED;
}
