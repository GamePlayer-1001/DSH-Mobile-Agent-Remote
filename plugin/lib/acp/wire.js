/**
 * The Agent Hub inside the plugin (R5, T-88–T-90, plan §5.13): created by lib/index.js, owns the `/api/agents*`
 * handlers (lib/routes/agent-hub.js claims the prefix), the `agents` feature flag in `/bootstrap` and the SSE
 * `hello`, and everything it starts. Kept out of lib/index.js on purpose (that file is on a size ratchet).
 *
 * Off (`agentHub.enabled: false`, the default) it creates nothing: no registry read, no process, no feature, and
 * every route answers 404 `not-found`, so behaviour is 3.5.x's.
 *
 * Permissions are enforced here, on the computer, never by the app (D23, rule 4 of docs/archive/EXECUTION-R5.md §0):
 *   - who asks: `deviceOf(req)`. A request relayed for a paired device carries its id (lib/relay/serve.js); its
 *     pairing record says "phone" or "computer" (lib/relay/devices.js). A request without one is this computer's own
 *     desktop or a phone on the access token: the owner, so a phone. A relayed id that is no longer paired is nobody.
 *   - an agent a device may not see is absent from every list and every route answers 404 `agent-not-found` for
 *     it, exactly as for an agent that does not exist (a forged id learns nothing);
 *   - a computer device may only read the agents allowed into the discussion; any switch change, install or session
 *     write (create, send, respond, config, cancel, release: lib/acp/hub.js) from one is 403.
 *
 * Frames. Hub frames go only to `/events` streams that asked for them with the request header `x-dsh-agents: 1`
 * (an app that knows the Agent Hub, T-91). A 3.5.x app never sends it, so it never sees an agent frame, whatever the
 * switches say: behaviour stays 3.5.x's for it.
 *
 * Tests inject through `ctx.agentHubTest` ({ catalog, dir, deviceOf, … }), read the same guarded way as
 * lib/index.js's testHook.
 */
import { ConfigOptionsCache } from "./config-cache.js";
import { sendJson } from "../http-util.js";
import { registerFeature } from "../protocol.js";
import { peersOf } from "../peer/index.js";
import { createAgentCatalog } from "./agents.js";
import { createHubSetting } from "./hub-setting.js";
import { createSessionHub, parseHubSessionId } from "./hub.js";
import { ADAPTERS, installAdapter, mirrorUrl } from "./install.js";
import { createParallelRoutes } from "./parallel.js";
import { serveResultFile } from "./result-files.js";
import { ProcessTable } from "./processes.js";
import { TeamBoard } from "./team.js";
import { acpDir } from "./registry.js";
import { createDiscussion } from "./roundtable.js";
import { hex, sha256 } from "../relay/crypto.js";
import { AGENT_ID, DSH_AGENT_ID, SwitchStore, visibleTo } from "./switches.js";

export function createAgentHub({ ctx, config, readJson, error, connections, relayPeerOf, relay = () => null, logger = ctx?.logger, dshDefaults, turnResults, onAsk = null, onSettled = null, onDiscussionEvent = null, usageHistory = null }) {
	let test = {};
	try {
		test = ctx?.agentHubTest ?? {};
	} catch {
		test = {};
	}
	// 0.35-hub-panel: the user's saved choice (desktop panel) overrides agentHub.enabled / roundtable; see ./hub-setting.js.
	const setting = createHubSetting({ configAgentHub: config?.agentHub, dir: test.settingDir });
	const hubConfig = setting.resolved;
	if (hubConfig.enabled !== true) return { enabled: false, setting, handle: async () => {}, pendingFrames: () => [], dispose() {} };
	const dir = test.dir ?? acpDir();
	const catalog = test.catalog ?? createAgentCatalog({
		dir,
		// The health check's process is in the table too (audit 12-01): "connect" off, a revoke or stopping the plugin ends it.
		track: (client, agentId) => {
			const entry = processes.add(client, { agentId, origin: "health", deviceId: null });
			entry.onEnd = (why) => { entry.endedBy = why; };
			return entry;
		},
	});
	const configCache = new ConfigOptionsCache({ dir });
	const mirror = mirrorUrl(hubConfig.npmRegistry);
	const switches = new SwitchStore({ dir });
	const processes = new ProcessTable();
	const unregister = registerFeature("agents");
	const installs = new Map(); // agent id -> { last, listeners:Set }
	const installAbort = new AbortController(); // dispose ends a running npm (audit F9)
	const warn = (m) => logger?.warn?.(`mobile-remote: agent hub: ${m}`);

	/** "phone" | "computer" | "nobody", and the paired device id when the request came through a pairing. */
	const deviceOf = test.deviceOf ?? ((req) => {
		const id = relayPeerOf?.(req) ?? null;
		if (!id) return { kind: "phone", id: null };
		const kind = relay()?.devices?.kindOf?.(id);
		return { kind: kind ?? "nobody", id };
	});
	const canSee = (kind, agentId) => visibleTo(kind, switches.get(agentId));
	/** Is a relayed device still paired as what it was when its request came in? (The owner has no id: always.) */
	const isPaired = test.isPaired ?? ((device) => {
		if (!device?.id) return true;
		const kindOf = relay()?.devices?.kindOf;
		return typeof kindOf !== "function" || kindOf.call(relay().devices, device.id) === device.kind;
	});
	const wantsAgents = (req) => {
		const h = req?.headers?.["x-dsh-agents"];
		return (Array.isArray(h) ? h[0] : h) === "1";
	};

	/** A frame to the Hub-aware `/events` streams whose device `may` (its kind) hear it. */
	const sendTo = (may, frame) => {
		const line = (kind) => `data: ${JSON.stringify(typeof frame === "function" ? frame(kind) : frame)}\n\n`; // a function: per device kind
		for (const res of connections ?? []) {
			const kind = wantsAgents(res.req) && deviceOf(res.req ?? {}).kind;
			if (!kind || !may(kind)) continue;
			try {
				res.write(line(kind));
			} catch {
				/* the generic broadcast drops dead streams */
			}
		}
	};
	/** A frame about one agent: only to the streams whose device may see that agent. */
	const broadcastAgent = (agentId, frame) => sendTo((kind) => canSee(kind, agentId), frame);
	/** A frame for phones only (switch states, installs). */
	const broadcastPhones = (frame) => sendTo((kind) => kind === "phone", frame);
	const canSeeResult = (kind, agentId) => kind === "phone" && canSee(kind, agentId);

	// ── switch changes (from the phone or the command line): end what may no longer run, within the 1 s rule ──
	const offSwitch = switches.onChange((agentId, now, before) => {
		if (before.connect && !now.connect) {
			const n = processes.endAgent(agentId, { reason: "connect-off" });
			if (n) warn(`${agentId}: "connect" turned off, ${n} process(es) ended`);
		}
		// Out of any running discussion (also when "connect" took it out, audit F7): what a host computer started ends;
		// its subtasks wait for reassignment (T-95).
		if (before.roundtable && !now.roundtable) {
			processes.endAgent(agentId, { origin: "computer", reason: "roundtable-off" });
			processes.endAgent(agentId, { origin: "team", reason: "roundtable-off" }); // its delegated sub-sessions (T-93)
			hub.leaveTeam(agentId);
			broadcastPhones({ type: "agent/roundtable-left", agentId, reassign: true });
		}
		if (before.roundtable !== now.roundtable) discussion?.switchChanged(agentId, now.roundtable);
		if (!before.connect && now.connect) void autoInstall(agentId);
		broadcastPhones({ type: "agent/switches", agentId, switches: now });
	});
	switches.watch();

	// ── a revoked device: all its agent processes end (T-90) ──
	let offRevoke = null;
	const attachRevoke = () => {
		if (offRevoke) return;
		const devices = relay()?.devices;
		if (devices?.onRevoke) offRevoke = devices.onRevoke((id) => {
			processes.endDevice(id);
			processes.endOrigin("health", "device-revoked"); // a health check is shared by the devices that asked for it
			parallel.revoke(id);
			discussion?.revoke(id);
		});
	};
	const revokeTimer = setImmediate(attachRevoke); // the relay is created after the hub in lib/index.js

	/** The agent's view if this device may see it, else null (the route answers 404 either way). */
	async function visibleAgent(kind, agentId) {
		if (!AGENT_ID.test(agentId) || !canSee(kind, agentId)) return null;
		return catalog.get(agentId, { check: switches.get(agentId).connect });
	}

	const progressFrame = (agentId, p) => ({ type: "agent/install", agentId, phase: p.phase, ...(p.bytes === undefined ? {} : { bytes: p.bytes }), ...(p.reason ? { reason: p.reason } : {}), ...(p.approxMb ? { approxMb: p.approxMb } : {}), elapsedMs: p.elapsedMs ?? 0 });

	function startInstall(agentId) {
		let job = installs.get(agentId);
		if (job) return job;
		job = { last: null, listeners: new Set(), done: null };
		installs.set(agentId, job);
		job.done = installAdapter(agentId, {
			dir,
			mirror,
			spawnImpl: test.spawnImpl,
			npm: test.npm,
			signal: installAbort.signal,
			onProgress: (p) => {
				const frame = progressFrame(agentId, p);
				job.last = frame;
				broadcastPhones({ type: "mobile/frame", frame });
				for (const fn of job.listeners) fn(frame);
			},
		}).then((r) => {
			if (!r.ok) warn(`adapter install for ${agentId} failed (${r.reason})`);
			catalog.forgetHealth(agentId);
			return r;
		}).finally(() => installs.delete(agentId));
		return job;
	}

	/** "Allow connecting from the phone" went on for an agent whose command is there but whose adapter is not: install it now. */
	async function autoInstall(agentId) {
		try {
			if (!ADAPTERS[agentId] || installs.has(agentId)) return;
			const agent = await catalog.get(agentId, { check: false });
			if (!agent?.command.found || !agent.adapter || agent.adapter.installed || !switches.get(agentId).connect || installs.has(agentId)) return;
			const r = await startInstall(agentId).done;
			broadcastPhones({ type: "mobile/frame", frame: { type: "agent/install-result", agentId, ok: r.ok, ...(r.ok ? {} : { reason: r.reason }), agent: await catalog.get(agentId, { check: switches.get(agentId).connect }) } });
		} catch (err) {
			warn(`automatic adapter install for ${agentId} did not run (${err?.code ?? "error"})`);
		}
	}

	async function handleInstall(req, res, agent) {
		if (!ADAPTERS[agent.id]) return error(res, 400, "no-install", "this agent needs no adapter: it is started with its own command");
		if (!agent.command.found) return error(res, 409, "agent-not-installed", "install the agent itself on the computer first");
		const job = startInstall(agent.id);
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
		const write = (frame) => {
			try {
				res.write(`data: ${JSON.stringify(frame)}\n\n`);
			} catch {
				/* the phone went away: the install goes on */
			}
		};
		if (job.last) write(job.last);
		job.listeners.add(write);
		res.on("close", () => job.listeners.delete(write));
		const r = await job.done;
		job.listeners.delete(write);
		// The health check starts the agent: only while its "connect" switch is on now (it may have gone off meanwhile).
		write({ type: "agent/install-result", agentId: agent.id, ok: r.ok, ...(r.ok ? {} : { reason: r.reason }), agent: await catalog.get(agent.id, { check: switches.get(agent.id).connect }) });
		res.end();
	}

	/** Settings view: every discovered agent with its install state and both switches (phones only). */
	async function switchesView() {
		const agents = await catalog.list({ check: (id) => switches.get(id).connect }); // never start what is not allowed
		return {
			ok: true,
			dsh: { id: DSH_AGENT_ID, switches: switches.get(DSH_AGENT_ID) },
			agents: agents.map((a) => ({ ...a, switches: switches.get(a.id) })),
		};
	}

	async function handle(req, res, url, sub, method) {
		const device = deviceOf(req);
		if (device.kind === "nobody") return error(res, 404, "not-found");
		if (sub === "/turn-result/file" || sub === "/turn-result/diff") {
			if (!turnResults || config.turnResult?.enabled === false) return error(res, 404, "not-found");
			if (device.kind !== "phone") return error(res, 403, "device-not-allowed");
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			const sessionId = url.searchParams.get("sessionId");
			const resultId = url.searchParams.get("resultId");
			const session = parseHubSessionId(sessionId);
			if (!session || !isPaired(device) || !canSeeResult(device.kind, session.agentId)) return error(res, 404, "result-file-not-found");
			const scope = turnResults.fileScope(sessionId, resultId);
			const allowed = () => !disposed && isPaired(device) && canSeeResult(device.kind, session.agentId) &&
				turnResults.fileScope(sessionId, resultId) === scope;
			return serveResultFile({ req, res, method, scope, path: url.searchParams.get("path"), diff: sub.endsWith("/diff"), allowed, error });
		}
		if (parallel.matches(sub)) return parallel.handle(req, res, url, sub, method, device);
		if (sub === "/discussion" || sub.startsWith("/discussion/")) {
			if (!discussion) return error(res, 404, "not-found");
			return discussion.handle(req, res, url, sub, method, device);
		}
		// Writes from a computer device never change anything here (D23).
		const phoneOnly = () => {
			if (device.kind === "phone") return false;
			error(res, 403, "device-not-allowed", "only a paired phone can change this");
			return true;
		};

		if (sub === "/switches") {
			if (method === "POST") {
				if (phoneOnly()) return;
				const body = await readJson(req, res);
				if (body === undefined) return;
				if (!isPaired(device)) return error(res, 404, "not-found"); // revoked while the body arrived
				const agentId = typeof body?.agent === "string" ? body.agent : "";
				if (agentId !== DSH_AGENT_ID && !(AGENT_ID.test(agentId) && (await catalog.has(agentId)))) return error(res, 404, "agent-not-found");
				const change = {};
				for (const k of ["connect", "roundtable"]) if (typeof body[k] === "boolean") change[k] = body[k];
				if (Object.keys(change).length === 0) return error(res, 400, "bad-request", "connect and/or roundtable (true/false)");
				let now;
				try {
					now = switches.set(agentId, change);
				} catch (err) {
					if (err?.code !== "switches-not-saved") throw err;
					// A switch-off is in effect anyway (its processes ended); a switch-on is not. Either way it says so.
					return sendJson(res, 500, { error: "switches-not-saved", detail: "the computer could not save the switch", applied: err.applied, agent: agentId, switches: err.switches });
				}
				return sendJson(res, 200, { ok: true, agent: agentId, switches: now });
			}
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			if (phoneOnly()) return;
			return sendJson(res, 200, await switchesView());
		}
		if (sub === "" || sub === "/") {
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			const all = await catalog.list({ refresh: device.kind === "phone" && url.searchParams.get("refresh") === "1", check: (id) => canSee(device.kind, id) });
			const agents = all.filter((a) => canSee(device.kind, a.id)).map((a) => ({ ...a, switches: switches.get(a.id), ...(configCache.get(a.id) ? { configOptions: configCache.get(a.id) } : {}) }));
			return sendJson(res, 200, { ok: true, agents, dsh: { switches: switches.get(DSH_AGENT_ID) }, registry: catalog.registrySource });
		}
		const install = /^\/([^/]+)\/install$/.exec(sub);
		if (install) {
			if (method !== "POST") return error(res, 405, "method-not-allowed");
			const agent = await visibleAgent(device.kind, install[1]);
			if (!agent) return error(res, 404, "agent-not-found");
			if (phoneOnly()) return;
			return handleInstall(req, res, agent);
		}
		return hub.handle(req, res, url, sub, method, device);
	}

	const api = {
		enabled: true,
		catalog,
		switches,
		processes,
		deviceOf,
		canSee,
		broadcastAgent,
		broadcastTurnResult(frame) {
			const session = parseHubSessionId(frame.sessionId);
			if (!session) return false;
			sendTo((kind) => canSeeResult(kind, session.agentId), frame);
			return true;
		},
		mayReplayTurnResult(req, frame) {
			const session = parseHubSessionId(frame.sessionId);
			return !session || (wantsAgents(req) && canSeeResult(deviceOf(req).kind, session.agentId));
		},
		/** For an `/events` stream that just connected: the unsettled approval and question cards it would have heard. */
		pendingFrames(req) {
			if (!wantsAgents(req)) return [];
			const { kind } = deviceOf(req);
			return [...hub.pendingFrames(kind), ...(kind === "phone" ? discussion?.pendingFrames() ?? [] : [])];
		},
		handle,
		dispose() {
			installAbort.abort();
			clearImmediate(revokeTimer);
			offSwitch();
			switches.stop();
			offRevoke?.();
			processes.endAll();
			unregister();
		},
	};
	// T-90: the sessions, behind the same gates. T-93: delegation (`agentHub.team`, on with the Hub; false = T-90's sessions).
	const teamOn = hubConfig.team !== false;
	const discussionOn = hubConfig.roundtable === true;
	const board = teamOn || discussionOn ? new TeamBoard({ dir }) : null;
	const maxProcesses = test.maxProcesses ?? Math.max(1, Number(hubConfig.maxProcesses) || 8);
	const localName = () => relay()?.name ?? config.relay?.name ?? "Computer";
	// F1: what another computer calls this one (lib/peer/index.js: the fingerprint of the key in its pairing link), so a phone can tell them apart.
	const ownId = () => test.ownId ?? (relay()?.identity?.x?.pub ? hex(sha256(relay().identity.x.pub)).slice(0, 16) : null);
	const discussion = discussionOn ? createDiscussion({
		onAsk: (a) => { test.onDiscussionAsk?.(a); return onAsk?.(a); },
		onNotify: (n) => { test.onDiscussionNotify?.(n); return onDiscussionEvent?.(n); },
		ctx, config, defaults: dshDefaults, board, catalog, switches, canSee, isPaired, processes, maxProcesses,
		peers: test.peers ?? (() => peersOf(localName(), config.p2p?.stun)), localName, ownId, phones: broadcastPhones, error, sharedGit: test.sharedGit,
	}) : null;
	api.discussionEnabled = discussionOn;
	api.setting = setting;
	api.discussionBusy = () => discussion?.busy() === true;
	const unregisterTeam = teamOn ? registerFeature("agent-delegate") : () => {};
	const unregisterParallel = registerFeature("agent-parallel");
	const unregisterReviewTogether = registerFeature("agent-review-together");
	const unregisterRunResults = registerFeature("agent-run-results");
	const hub = createSessionHub({
		team: teamOn ? { board, maxDelegations: test.maxDelegations ?? hubConfig.maxDelegations, delegationsPerHour: test.delegationsPerHour, now: test.teamNow, waitMs: test.delegateWaitMs } : null,
		catalog, processes, canSee, isPaired, canOpenCwd: (cwd) => parallel.canOpen(cwd), broadcastAgent, broadcastPhones, readJson, error, logger,
		idleMs: test.idleMs ?? Math.max(1, Number(hubConfig.idleMinutes) || 15) * 60_000,
		turnMs: test.turnMs,
		maxProcesses,
		clientFactory: test.clientFactory,
		respondDiscussion: discussion?.respond,
		turnResults: config.turnResult?.enabled !== false ? turnResults : null,
		configCache,
		onAsk,
		onTurnUsage: usageHistory ? (u) => usageHistory.recordAcpTurn(u) : null,
		onSettled, // T-130 (2): an approval settled, so a pushed notice can be cleared
		thumbs: () => config?.attachmentThumbs?.enabled !== false, // T-129
	});
	const parallel = createParallelRoutes({ hub, catalog, canSee, isPaired, error, dir });
	api.parallelSwept = parallel.swept;
	api.sessions = hub.sessions;
	api.answerFromPush = (approvalId, outcome) => hub.answerFromPush(approvalId, outcome);
	api.stopFromPush = (sessionId, turn) => hub.stopFromPush(sessionId, turn); // T-131
	api.sendFromPush = (sessionId, text) => hub.sendFromPush(sessionId, text);
	/** T-137: `/session-search` also looks in the Hub's held histories (lib/host-session-search.js). */
	api.searchHistory = (req, query, limit) => {
		const device = deviceOf(req);
		return device.kind === "nobody" ? [] : hub.searchHistory(query, device, limit);
	};
	/** `/attachment` with an `acp:` session id (lib/routes/send.js): images of a Hub session. */
	api.attachment = (req, res, sessionId, attachmentId) => {
		const device = deviceOf(req);
		if (!parseHubSessionId(sessionId) || device.kind === "nobody") return error(res, 404, "attachment-not-found");
		return hub.serveAttachment(req, res, device, sessionId, attachmentId);
	};
	const disposeBase = api.dispose;
	let disposed = false;
	api.dispose = () => {
		disposed = true;
		parallel.dispose();
		discussion?.dispose();
		hub.endAll();
		unregisterParallel();
		unregisterReviewTogether();
		unregisterRunResults();
		unregisterTeam();
		disposeBase();
	};
	test.onHub?.(api);
	return api;
}
