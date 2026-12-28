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
import { createAgentChoices } from "./agent-choices.js";
import { sendJson } from "../http-util.js";
import { registerFeature } from "../protocol.js";
import { adapterLoggedIn, createAgentCatalog } from "./agents.js";
import { createHubSetting } from "./hub-setting.js";
import { turnCheckpoints } from "../checkpoints.js"; // T-311
import { createSessionHub, parseHubSessionId, phoneMayUseMode } from "./hub.js";
import { ADAPTERS, adapterEntry, installAdapter, mirrorUrl, usableAdapterEntry } from "./install.js";
import { createParallelRoutes } from "./parallel.js";
import { createTemplateRuns } from "./template-run.js"; // T-366, T-367
import { serveResultFile } from "./result-files.js";
import { ProcessTable } from "./processes.js";
import { TeamBoard } from "./team.js";
import { acpDir } from "./registry.js";
import { handoffMessages } from "./handoff-context.js";
import { createCollab } from "./collab/index.js"; // T-390: 协同 replaces the team discussion
import { createCollabRemote } from "./collab/remote/index.js"; // T-390 H3: seats on another computer
import { peersOf } from "../peer/index.js";
import { mutualPeerOfDevice } from "../routes/intro.js";
import { createSession } from "../routes/sessions.js"; // T-390: a DSH seat is a real DSH conversation
import { dshConversationMessages } from "../conversation-mentions.js";
import { createDshSource } from "./dsh-source.js"; // T-356
import { createHandoffStore } from "./handoff-store.js"; // T-356
import { createOutsideAccess, handleOutsideRoutes } from "./outside.js"; // T-317
import { AGENT_ID, DSH_AGENT_ID, SwitchStore, visibleTo } from "./switches.js";
import { quietAllows } from "../quiet-stream.js";
import { setComputerName } from "./briefs.js"; // T-375: the computer a [dsh-source] line names
import { createAgentPhoneTools } from "./phone-tools.js";
import { channelLaunchEnv, composeLaunchEnv, createChannelShares } from "../model-channels.js"; // T-394

export function createAgentHub({ ctx, config, readJson, error, connections, relayPeerOf, relay = () => null, logger = ctx?.logger, dshDefaults, turnResults, onAsk = null, onSettled = null, usageHistory = null, onTurnEvent = null, dshReads = null, streamLog = null, onUsageLimit = null, launchEnv = null, notifyPhone = null, phoneParts = [] }) {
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
	const channelShares = createChannelShares({ dir }); // T-394: which agent uses which model channel (no key in it)
	const catalog = test.catalog ?? createAgentCatalog({
		dir,
		// T-394: an agent started with a model channel needs no login of its own (it is checked at the start).
		loginCheck: async (id, path, opts) => (channelShares.get(id) ? true : adapterLoggedIn(id, path, opts)),
		// The health check's process is in the table too (audit 12-01): "connect" off, a revoke or stopping the plugin ends it.
		track: (client, agentId) => {
			const entry = processes.add(client, { agentId, origin: "health", deviceId: null });
			entry.onEnd = (why) => { entry.endedBy = why; };
			return entry;
		},
	});
	const configCache = new ConfigOptionsCache({ dir });
	const choices = createAgentChoices(dir); // T-95 (b): each agent's permission and folder across restarts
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
	let outside = null; // T-317, created with the session hub below
	/** T-95 (b): a phone's view of the agent's last new-session mode and folder (`folderGone`: stored but unusable now). */
	const lastChoiceOf = (device, agentId) => {
		const c = device.kind === "phone" ? choices.hubChoice(agentId, (mode) => phoneMayUseMode(agentId, mode)) : null;
		return c ? { lastChoice: c } : {};
	};
	/** Is a relayed device still paired as what it was when its request came in? (The owner has no id: always.) */
	const pairedBase = test.isPaired ?? ((device) => {
		if (!device?.id) return true;
		const kindOf = relay()?.devices?.kindOf;
		return typeof kindOf !== "function" || kindOf.call(relay().devices, device.id) === device.kind;
	});
	/** T-317: an outside connection is "paired" while it is on and has not been cut. */
	const isPaired = (device) => (device?.outside ? outside?.isLive(device.id) === true : pairedBase(device));
	const wantsAgents = (req) => {
		const h = req?.headers?.["x-dsh-agents"];
		return (Array.isArray(h) ? h[0] : h) === "1";
	};

	/** A frame to the Hub-aware `/events` streams whose device `may` (its kind) hear it. */
	const sendTo = (may, frame) => {
		const frameFor = (res) => { // a function frame: per device kind
			const kind = wantsAgents(res.req) && deviceOf(res.req ?? {}).kind;
			return kind && may(kind) ? (typeof frame === "function" ? frame(kind) : frame) : null;
		};
		// T-225: numbered and kept for a stream that reconnects with a cursor (lib/event-stream-log.js); the same
		// renderer decides again at replay time whether that stream's device may see it.
		const render = streamLog ? streamLog.keep(frameFor, { type: typeof frame === "function" ? undefined : frame?.type }) : (res) => {
			const f = frameFor(res);
			return f ? `data: ${JSON.stringify(f)}\n\n` : null;
		};
		for (const res of connections ?? []) {
			if (res.dshQuiet && typeof frame !== "function" && !quietAllows(frame)) continue; // T-370
			const text = render(res);
			if (!text) continue;
			try {
				res.write(text);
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
			...(test.fetchImpl ? { fetchImpl: test.fetchImpl } : {}),
			signal: installAbort.signal,
			onProgress: (p) => {
				const frame = progressFrame(agentId, p);
				job.last = frame;
				broadcastPhones({ type: "mobile/frame", frame });
				for (const fn of job.listeners) fn(frame);
			},
		}).then((r) => {
			if (!r.ok) warn(`adapter install for ${agentId} failed (${r.reason}${r.detail ? `; ${r.detail}` : ""})`);
			if (r.ok && !r.already) hub.refreshAdapter(agentId);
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
			if (!agent?.command.found || !agent.adapter || adapterEntry(agentId, dir) || !switches.get(agentId).connect || installs.has(agentId)) return;
			const r = await startInstall(agentId).done;
			broadcastPhones({ type: "mobile/frame", frame: { type: "agent/install-result", agentId, ok: r.ok, ...(r.ok ? {} : { reason: r.reason }), agent: await catalog.get(agentId, { check: switches.get(agentId).connect }) } });
		} catch (err) {
			warn(`automatic adapter install for ${agentId} did not run (${err?.code ?? "error"})`);
		}
	}

	/**
	 * A plugin update moved an adapter's pin: install the new version in the background for the agents the phone may
	 * use. Until it is there, and when it fails (offline), the older one keeps working; the next start tries again.
	 */
	const updateTimer = setImmediate(() => {
		for (const id of Object.keys(ADAPTERS)) {
			if (switches.get(id).connect && !adapterEntry(id, dir) && usableAdapterEntry(id, dir)) void autoInstall(id);
		}
	});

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
		if (templateRuns.matches(sub)) return templateRuns.handle(req, res, url, sub, method, device);
		if (sub === "/outside" || sub === "/outside/cut") return handleOutsideRoutes(outside, { req, res, sub, method, device, readJson, error, isPaired });
		// T-390: the old team discussion is replaced by 协同 (an old app's calls get a clear answer, never a half-working page).
		if (sub === "/discussion" || sub.startsWith("/discussion/")) return error(res, collab ? 410 : 404, collab ? "discussion-replaced" : "not-found");
		if (sub === "/group" || sub.startsWith("/group/")) {
			if (!collab) return error(res, 404, "not-found");
			return collab.handle(req, res, url, sub, method, device);
		}
		if (sub.startsWith("/collab-remote/")) return collab ? collab.handleRemote(req, res, url, sub, method, device) : error(res, 404, "not-found"); // H3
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
			const agents = all.filter((a) => canSee(device.kind, a.id)).map((a) => ({ ...a, switches: switches.get(a.id), ...(configCache.get(a.id) ? { configOptions: configCache.get(a.id) } : {}), ...lastChoiceOf(device, a.id) }));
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
		get installing() { return installs.size > 0; },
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
		/**
		 * T-402: the sessions whose turn runs, shaped as `/bootstrap` lists DSH's own agents. The app takes that list as
		 * the whole truth (dsh-mobile-app/lib/store.dart `_syncAgentStatus`): a session it leaves out loses its stop
		 * button at every reconnect, return to the foreground or refresh, while its turn still runs.
		 */
		runningRows(req) {
			const { kind } = deviceOf(req);
			if (kind === "computer") return [];
			return [...hub.sessions.values()].filter((s) => s.turnRunning && !s.client?.exited && !s.endReason && canSee(kind, s.agentId))
				.map((s) => ({ id: s.id, sessionId: s.id, status: "running", hasPending: s.approvals.size + s.questions.size > 0, title: s.title || "" }));
		},
		/** For an `/events` stream that just connected: the unsettled approval and question cards it would have heard. */
		pendingFrames(req) {
			if (!wantsAgents(req)) return [];
			const { kind } = deviceOf(req);
			return hub.pendingFrames(kind);
		},
		handle,
		dispose() {
			installAbort.abort();
			clearImmediate(revokeTimer);
			clearImmediate(updateTimer);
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
	setComputerName(() => relay()?.name ?? config.relay?.name); // else the host name
	let collab = null; // T-390, made below once the Hub exists
	api.discussionEnabled = discussionOn;
	api.setting = setting;
	api.discussionBusy = () => collab?.busy() === true;
	const unregisterCollab = discussionOn ? ((a, b, c) => () => (a(), b(), c()))(registerFeature("collab"), registerFeature("collab-board"), registerFeature("collab-mentions")) : () => {}; // collab-mentions: the group @ picker's Files and Conversations tabs
	// T-390 H3: seats on another computer, behind its own switch (off until checked on two real computers).
	const remoteOn = discussionOn && (hubConfig.collabRemote === true || test.collabRemote != null);
	const unregisterRemote = remoteOn ? registerFeature("collab-remote") : () => {};
	const unregisterTeam = teamOn ? registerFeature("agent-delegate") : () => {};
	const unregisterParallel = registerFeature("agent-parallel");
	const unregisterReviewTogether = registerFeature("agent-review-together");
	const unregisterRunResults = registerFeature("agent-run-results");
	const unregisterTemplateSteps = registerFeature("agent-template-steps"); // T-366, T-367 (lib/acp/template-run.js)
	const unregisterFullAuto = registerFeature("agent-full-auto"); // T-241
	const unregisterHandoffWait = registerFeature("agent-handoff-wait"); // T-356
	const unregisterHandoffDsh = registerFeature("agent-handoff-dsh"); // T-356
	const phoneTools = phoneParts.length > 0 ? createAgentPhoneTools(phoneParts) : null; // T-365
	const hub = createSessionHub({
		receipts: () => api.receipts,
		team: teamOn ? { board, maxDelegations: test.maxDelegations ?? hubConfig.maxDelegations, delegationsPerHour: test.delegationsPerHour, now: test.teamNow, waitMs: test.delegateWaitMs } : null,
		catalog, processes, canSee, isPaired, canOpenCwd: (cwd) => parallel.canOpen(cwd), broadcastAgent, broadcastPhones, readJson, error, logger,
		idleMs: test.idleMs ?? Math.max(1, Number(hubConfig.idleMinutes) || 15) * 60_000,
		turnMs: test.turnMs,
		handoffTokens: hubConfig.handoffTokens, // T-310: the context budget when work moves to another agent
		handoffs: createHandoffStore(dir), // T-356
		acpV2: hubConfig.acpV2 === true, // T-313: offer ACP v2 (off by default; lib/acp/client.js says why)
		maxProcesses,
		clientFactory: test.clientFactory,
		turnResults: config.turnResult?.enabled !== false ? turnResults : null,
		checkpoints: Object.keys(test).length ? test.checkpoints ?? null : turnCheckpoints, // T-311 (lib/checkpoints.js); tests opt in
		configCache,
		choices,
		onAsk,
		onTurnUsage: usageHistory ? (u) => usageHistory.recordAcpTurn(u) : null,
		onSettled, // T-130 (2): an approval settled, so a pushed notice can be cleared
		onTurnEvent: phoneTools ? (s, e) => { phoneTools.onTurn(s, e); onTurnEvent?.(s, e); } : onTurnEvent, // T-333; T-365
		notifyTool: notifyPhone?.agentTool ?? null, // T-356: `notify_phone` for its sessions (lib/notify-phone.js)
		phoneTools, // T-365: the phone tools DSH's own agent has (lib/acp/phone-tools.js)
		launchEnv: composeLaunchEnv(launchEnv, channelLaunchEnv({ ctx, shares: channelShares, logger })), // T-316 account folder; T-394 channel
		onUsageLimit, // T-309 rule 5: a used-up quota goes to the quota row (lib/quota/service.js noteLimit)
		dshSource: dshReads ? (id) => createDshSource({ ctx, ...dshReads() })(id) : null, // T-356: "Continue with X" in a DSH chat
		dshConversation: dshReads ? (id) => dshConversationMessages({ ctx, ...dshReads() }, id) : null, // T-212: a DSH session's messages for an `@` conversation reference (lib/conversation-mentions.js)
		thumbs: () => config?.attachmentThumbs?.enabled !== false, // T-129
	});
	const parallel = createParallelRoutes({ hub, catalog, canSee, isPaired, error, dir });
	const templateRuns = createTemplateRuns({ hub, catalog, canSee, isPaired, error, readJson });
	// T-390 (协同): one group thread on this computer; its seats are this Hub's sessions and real DSH conversations.
	collab = discussionOn ? createCollab({
		dir, hub, catalog, canSee, isPaired, error, readJson, phones: broadcastPhones, board, logger, runner: test.collabRunner,
		deps: () => api.routeDeps ?? null, createSession: test.collabRunner ? null : createSession, handoffTokens: hubConfig.handoffTokens,
		remote: remoteOn ? test.collabRemote ?? createCollabRemote({
			dir, logger, peers: () => peersOf(relay()?.name ?? config.relay?.name, config.p2p?.stun), base: () => `${api.routeDeps?.basePath ?? ""}/api`,
			peerOf: (device) => (api.routeDeps ? mutualPeerOfDevice(api.routeDeps, device.id) : null),
			agents: async () => (await catalog.list({ check: (id) => canSee("computer", id) })).filter((a) => canSee("computer", a.id)).map((a) => ({ id: a.id, name: a.name })),
		}) : null,
		// The @ picker's conversations: as for a chat (T-212), an Agent Hub session the device may see, else a DSH one.
		readConversation: (ref, device) => (ref.id.startsWith("acp:") ? hub.conversationMessages(ref.id, device) : dshReads ? dshConversationMessages({ ctx, ...dshReads() }, ref.id) : null),
	}) : null;
	api.collab = collab;
	api.dshEvent = (session, event) => collab?.dshEvent(session, event); // lib/index.js: every DSH session event
	// T-317: the outside MCP endpoint (loopback, off unless turned on at the computer); its connections act as phones.
	const handleAs = async (req, res, url, sub, method, device) => {
		const leave = api.enterWork?.();
		if (leave === null) return error(res, 409, "update-running");
		try { return await hub.handle(req, res, url, sub, method, device); }
		finally { leave?.(); }
	};
	outside = createOutsideAccess({ dir: test.outsideDir ?? dir, handleAs, sessions: hub.sessions, canSee, catalog, processes, logger, watchMs: test.outsideWatchMs });
	api.outside = outside;
	api.parallelSwept = parallel.swept;
	api.parallelBusy = () => parallel.busy() || templateRuns.busy(); // an update waits for template runs too
	api.sessions = hub.sessions;
	api.channelShares = channelShares; // T-394 (lib/routes/model-channels.js)
	/** T-394: the agents installed here, by id and shown name, without starting any (the last health result only). */
	api.installedAgents = async () => (await catalog.list({ check: () => false, cached: true })).map((a) => ({ id: a.id, name: a.name ?? a.id }));
	api.endIdle = (ids) => hub.endIdle(ids); // T-316: an account switch moves the agent's idle sessions
	api.answerFromPush = (approvalId, outcome) => hub.answerFromPush(approvalId, outcome);
	api.stopFromPush = (sessionId, turn) => hub.stopFromPush(sessionId, turn); // T-131
	/** T-333: resume a turn a restart cut off (lib/routes/interrupted.js). Phones only. */
	api.maySend = (req, id) => {
		const device = deviceOf(req);
		return device.kind === "phone" && hub.maySend(id, device);
	};
	api.resumeTurn = (req, id, cwd, text) => {
		const device = deviceOf(req);
		if (device.kind !== "phone") throw Object.assign(new Error("phones only"), { status: 403, code: "device-not-allowed" });
		return hub.resumeTurn(id, cwd, text, device);
	};
	api.sendFromPush = (sessionId, text) => hub.sendFromPush(sessionId, text);
	/** T-137: `/session-search` also looks in the Hub's held histories (lib/host-session-search.js). */
	api.searchHistory = (req, query, limit, opts) => {
		const device = deviceOf(req);
		return device.kind === "nobody" ? [] : hub.searchHistory(query, device, limit, opts);
	};
	/** T-212: an Agent Hub conversation's messages for an `@` reference from a DSH session (lib/routes/send.js). */
	api.conversationMessages = (req, id) => {
		const device = deviceOf(req);
		return device.kind === "nobody" ? null : hub.conversationMessages(id, device);
	};
	/** T-337: a session's history for a copy into DSH (lib/routes/session-import.js); phones only. */
	api.historyForImport = (req, id, cwd) => {
		const device = deviceOf(req);
		if (device.kind !== "phone") throw Object.assign(new Error("phones only"), { status: 403, code: "device-not-allowed" });
		return hub.historyForImport(id, cwd, device);
	};
	/**
	 * T-356: an agent's session handed to DSH ("Continue with DSH"): the same history as above, cut to the hand-off
	 * budget and rules (lib/acp/handoff-context.js handoffMessages); refused while a turn runs.
	 */
	api.historyForHandoff = async (req, id, cwd) => {
		const read = await api.historyForImport(req, id, cwd);
		if (read.running) throw Object.assign(new Error("turn-running"), { status: 409, code: "turn-running" });
		return { ...read, messages: handoffMessages(read.events, { budgetTokens: hubConfig.handoffTokens }) };
	};
	api.importFailure = (res, err, id) => hub.failure(res, err, parseHubSessionId(id)?.agentId ?? "agent");
	/** T-212 (2): side questions on Agent Hub sessions (lib/side-question.js). */
	api.sideQuestionSupport = (req, id) => {
		const device = deviceOf(req);
		return device.kind === "phone" ? hub.sideQuestionSupport(id, device) : { available: false, reason: "device-not-allowed" };
	};
	api.sideQuestion = (req, id, text) => {
		const device = deviceOf(req);
		if (device.kind !== "phone") throw Object.assign(new Error("phones only"), { status: 403, code: "device-not-allowed" });
		return hub.sideQuestion(id, text, device);
	};
	api.sideQuestionAnswer = (req, id) => {
		const device = deviceOf(req);
		return device.kind === "nobody" ? null : hub.sideQuestionAnswer(id, device);
	};
	api.sideQuestionDrop = (req, id) => {
		const device = deviceOf(req);
		if (device.kind === "phone") hub.sideQuestionDrop(id, device);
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
		outside.dispose();
		parallel.dispose();
		void templateRuns.dispose();
		collab?.dispose();
		unregisterCollab();
		unregisterRemote();
		hub.endAll();
		unregisterParallel();
		unregisterReviewTogether();
		unregisterRunResults();
		unregisterTemplateSteps();
		unregisterFullAuto();
		unregisterHandoffWait();
		unregisterHandoffDsh();
		unregisterTeam();
		disposeBase();
	};
	test.onHub?.(api);
	return api;
}
