/**
 * Phone actions core (plan §5.6, T-41).
 *
 *   agent → tool `phone_*` → SSE `phone-action-request` → the phone asks the user (Allow once /
 *   Allow this turn / Cancel, 30 s) → acts → `POST /m/api/phone-action-result` → the tool call resolves.
 *
 * - Tools are registered with the host's `ctx.tools.register` (DSH 0.2.2-rc.5 and later; the published
 *   `@deepseek-ai/dsh-subagent` uses it too). A host without it: no tools, no `phone-actions` feature, no error.
 * - The agent sees them only while a phone that announced it can answer is connected (lib/phone-announce.js);
 *   never for a phone without the announcement (an app from before it, or no phone).
 * - The request travels the same SSE pipeline as approvals (`broadcast`). No phone connected and no push (T-42):
 *   the call fails at once ("phone not connected"). With push (`canPush()`), `onRequest(frame)` sends it to the
 *   lock screen (T-35): Allow opens the app, which connects and gets the request again (`pendingFrames()`,
 *   replayed by lib/index.js `connect`); Cancel comes back through the relay (`cancelFromPush`).
 * - Every pending request ends: by the phone's result, by the agent's abort, or by the 35 s server timer
 *   (the phone gives up at 30 s). Nothing leaks if the phone vanishes.
 * - Action arguments are user data: never logged above debug and never put in telemetry. Logs carry ids and action kinds only.
 */
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { ACTIONS, TOOL_NAMES, TOOL_SPECS, validatePhoneAction } from "./phone-action-args.js";
import { PHONE_ACTIONS_FEATURE } from "./protocol.js";
import { createCapableTracker, GRACE_MS } from "./phone-announce.js";
import { readBody, sendError, sendJson } from "./http-util.js";

export const FEATURE = PHONE_ACTIONS_FEATURE;
/** How long the phone has to answer (it cancels itself at this point). */
export const ASK_MS = 30_000;
/** How long the plugin waits before giving up on a phone that vanished. */
export const PENDING_MS = 35_000;
const TOMBSTONE_MS = 10 * 60_000;
const MAX_TOMBSTONES = 256;
const MAX_PENDING = 16;
export const STATUSES = Object.freeze(["done", "cancelled", "timeout", "denied-permission", "unsupported", "error"]);
const DETAIL_MAX = 200;

const OUTPUT_SCHEMA = {
	type: "object",
	properties: { status: { type: "string", enum: [...STATUSES] }, detail: { type: "string" } },
	required: ["status"],
	additionalProperties: false,
};
// eslint-disable-next-line no-control-regex
const cleanDetail = (v) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, DETAIL_MAX) : "");
const sessionIdOf = (agent) => agent?.session?.id ?? String(agent?.id ?? "").replace(/^session:/, "");

/**
 * @param {object} o
 * @param {object} o.ctx the plugin context (`ctx.tools`, `ctx.on`, `ctx.effect`, `ctx.logger`)
 * @param {(frame: object) => void} o.broadcast sends one SSE frame to every connected phone
 * @param {() => boolean} o.phoneConnected
 * @param {string} [o.pcName]
 */
export const createPhoneActions = ({ ctx, broadcast, phoneConnected, pcName, canPush = () => false, onRequest = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, graceMs = GRACE_MS }) => {
	const pending = new Map(); // id -> { resolve, timer, action, offAbort }
	const settled = new Map(); // id -> at (answered ids: a second answer is a conflict, not "unknown")
	const turns = new Map(); // sessionId -> turn id (from the session's turn/start event)
	const name = pcName || hostname();
	let supported = false; // the host takes tools: reported as the `phone-actions` feature
	let native = false; // the host has the step-time `when`
	let toolDisposers = null; // non-null while the tools are registered
	let turnSeq = 0;

	const settle = (id, result, { byPhone = false } = {}) => {
		const entry = pending.get(id);
		if (!entry) return false;
		pending.delete(id);
		clearTimer(entry.timer);
		entry.offAbort?.();
		if (byPhone) {
			settled.set(id, now());
			if (settled.size > MAX_TOMBSTONES) settled.delete(settled.keys().next().value);
		}
		// Dismisses the sheet on every phone when the request ended (answered elsewhere, timeout, agent abort).
		broadcast({ type: "phone-action-resolved", id, status: result.status });
		ctx.logger?.debug?.(`mobile-remote: phone-action ${entry.action} ${id} → ${result.status}`);
		entry.resolve(result);
		return true;
	};

	const request = (action, args, exec) => {
		const pushed = !phoneConnected() && canPush();
		if (!phoneConnected() && !pushed) throw new Error("phone not connected: the DSH Mobile app is not connected to this computer right now, so this action cannot be done. Tell the user.");
		if (pending.size >= MAX_PENDING) throw new Error("too many phone actions are waiting for the user");
		const id = randomUUID();
		const sessionId = sessionIdOf(exec?.agent);
		const turnId = turns.get(sessionId);
		const at = now();
		return new Promise((resolve) => {
			const entry = { resolve, action, timer: null, offAbort: null };
			entry.timer = setTimer(() => settle(id, { status: "timeout", detail: "the phone did not answer in time" }), PENDING_MS);
			entry.timer.unref?.();
			const signal = exec?.signal;
			if (signal) {
				const onAbort = () => settle(id, { status: "cancelled", detail: "the agent stopped this call" });
				if (signal.aborted) queueMicrotask(onAbort);
				else {
					signal.addEventListener("abort", onAbort, { once: true });
					entry.offAbort = () => signal.removeEventListener("abort", onAbort);
				}
			}
			const frame = {
				type: "phone-action-request", id, pcName: name, action, args,
				expiresAt: at + ASK_MS,
				...(sessionId ? { sessionId } : {}),
				...(turnId ? { turnId } : {}),
			};
			entry.frame = frame;
			pending.set(id, entry);
			broadcast(frame);
			if (pushed) {
				try { onRequest(frame); } catch { /* the push is best effort; the 35 s timer still ends the call */ }
			}
		});
	};

	const toolFor = (action) => ({
		name: TOOL_NAMES[action],
		description: TOOL_SPECS[action].description,
		parameters: TOOL_SPECS[action].parameters,
		output: {
			schema: OUTPUT_SCHEMA,
			render: (_args, value) => [{ type: "text", text: `${TOOL_NAMES[action]}: ${value.status}${value.detail ? ` (${value.detail})` : ""}` }],
		},
		async execute(args, exec) {
			const v = validatePhoneAction(action, args);
			if (!v.ok) throw new Error(`invalid arguments: ${v.error}`);
			const result = await request(action, v.value, exec);
			return result.detail ? { status: result.status, detail: result.detail } : { status: result.status };
		},
	});

	const hostTools = () => {
		let tools;
		// A real cordis ctx throws on a service the plugin did not list in `inject`; `ctx.get` is how the rest of the plugin
		// reads host services (found on a real DSH 0.2.2-rc.5: reading `ctx.tools` alone never registered the tools).
		try { tools = ctx.get?.("tools"); } catch { tools = undefined; }
		if (typeof tools?.register !== "function") { try { tools = ctx.tools; } catch { tools = undefined; } }
		return typeof tools?.register === "function" ? tools : undefined;
	};
	/** All the tools or none. Returns the disposers, or null when the host refused one. */
	const addTools = (tools, options) => {
		const disposers = [];
		try {
			for (const action of ACTIONS) disposers.push(tools.register(toolFor(action), options));
		} catch (err) {
			for (const d of disposers) try { d?.(); } catch { /* ignore */ }
			ctx.logger?.warn?.(`mobile-remote: phone tools not registered (${err?.message ?? err})`);
			return null;
		}
		return disposers;
	};
	const removeTools = () => {
		for (const d of toolDisposers ?? []) try { d?.(); } catch { /* ignore */ }
		toolDisposers = null;
	};

	/** Phones that announced they can answer (lib/phone-announce.js). Hosts without `when`: tools come and go with them. */
	const capable = createCapableTracker({
		graceMs, setTimer, clearTimer,
		onActive: () => { if (supported && !native && toolDisposers === null) toolDisposers = addTools(hostTools(), undefined); },
		onIdle: () => { if (!native) removeTools(); },
	});

	/**
	 * Starts phone actions if the host can take the tools (idempotent; returns whether it can), which is also what
	 * `/bootstrap` reports as the `phone-actions` feature: the app must know it may announce itself.
	 * The tools themselves exist only for the agent while a phone that announced is connected (plus a grace):
	 * - a host whose `ToolsService.register` has the step-time `when` option (DSH 0.2.2-rc.5: it has `resolve`
	 *   beside it): registered once, `when` answers "is a capable phone connected" at every step;
	 * - any other host: registered when the first capable phone connects, unregistered `graceMs` after the last leaves.
	 */
	const register = () => {
		if (supported) return true;
		const tools = hostTools();
		if (!tools) return false;
		native = typeof tools.resolve === "function";
		if (native) {
			toolDisposers = addTools(tools, { when: () => capable.active() });
			if (toolDisposers === null) return false;
		} else if (capable.active()) toolDisposers = addTools(tools, undefined);
		supported = true;
		// The turn an action belongs to: "Allow this turn" on the phone is keyed on it.
		let offTurns;
		try {
			offTurns = ctx.on?.("session/event", (session, event) => noteTurn(session?.id, event?.type));
		} catch { /* a host without session events: every action is "allow once" */ }
		ctx.effect?.(() => () => {
			try { offTurns?.(); } catch { /* ignore */ }
			turns.clear();
			capable.dispose();
			removeTools();
			supported = false;
			for (const id of [...pending.keys()]) settle(id, { status: "cancelled", detail: "plugin stopped" });
		});
		return true;
	};

	const noteTurn = (sessionId, type) => {
		if (typeof sessionId !== "string" || sessionId === "") return;
		if (type === "turn/start") turns.set(sessionId, `t${++turnSeq}-${now().toString(36)}`);
		else if (type === "turn/end") turns.delete(sessionId);
	};

	/** `POST /api/phone-action-result`. Always answers the request; returns true. */
	const handle = async (req, res, method) => {
		if (method !== "POST") return sendError(res, 405, "method-not-allowed"), true;
		let body;
		try { body = JSON.parse(await readBody(req, 8 * 1024)) ?? {}; } catch (err) {
			return sendError(res, err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "bad-request"), true;
		}
		const id = typeof body.id === "string" ? body.id : "";
		if (id === "" || id.length > 80 || !STATUSES.includes(body.status) || (body.detail !== undefined && typeof body.detail !== "string")) {
			return sendError(res, 400, "bad-request", "id and a known status are required"), true;
		}
		// Drop answered ids that aged out, so the map can't grow and "unknown" stays honest.
		for (const [k, at] of settled) if (now() - at > TOMBSTONE_MS) settled.delete(k);
		if (settled.has(id)) return sendError(res, 409, "already-answered"), true;
		const detail = cleanDetail(body.detail);
		if (!settle(id, detail === "" ? { status: body.status } : { status: body.status, detail }, { byPhone: true })) {
			return sendError(res, 404, "unknown-or-expired"), true;
		}
		sendJson(res, 200, { ok: true });
		return true;
	};

	return {
		register,
		handle,
		/** An open events stream of a phone that announced `x-dsh-phone-actions: 1` (index.js `connect`). */
		attach: (res, req) => capable.attach(res, req),
		/** Whether the agent is offered the tools right now (a capable phone is connected, or the grace runs). */
		toolsOffered: () => capable.active(),
		/** Feature names to add to `/bootstrap` and `hello`: whenever the host takes tools, whether or not a phone is connected. */
		features: () => (supported ? [FEATURE] : []),
		pendingCount: () => pending.size,
		/** Requests still waiting, for a phone that connects now (T-35: Allow on the lock screen opened the app). */
		pendingFrames: () => [...pending.values()].map((e) => e.frame).filter((f) => f && f.expiresAt > now()),
		/**
		 * T-365: the same tools for the Agent Hub's sessions (Codex, Antigravity…), through its dsh-team MCP server
		 * (lib/acp/phone-tools.js): offered under the same condition as to DSH's own agent, asked on the phone the same way.
		 */
		agentTools: {
			names: () => ACTIONS.map((a) => TOOL_NAMES[a]),
			specs: () => (supported && capable.active() ? ACTIONS.map((a) => ({ name: TOOL_NAMES[a], description: TOOL_SPECS[a].description, inputSchema: TOOL_SPECS[a].parameters })) : []),
			call: (name, args, exec) => {
				const action = ACTIONS.find((a) => TOOL_NAMES[a] === name);
				if (!action || !supported) throw new Error(`unknown tool: ${String(name).slice(0, 60)}`);
				return toolFor(action).execute(args, exec);
			},
			turn: noteTurn,
		},
		/** T-35: Cancel on the lock screen. False when the request is no longer pending. */
		cancelFromPush: (id) => settle(id, { status: "cancelled", detail: "cancelled on the phone's lock screen" }, { byPhone: true }),
	};
};
