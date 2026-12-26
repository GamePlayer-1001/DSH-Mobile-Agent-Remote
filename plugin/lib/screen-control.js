/**
 * Screen control on the sideloaded Android build (plan §5.15, D28, T-99).
 *
 *   agent → tool `phone_screen_*` → SSE `screen-action-request` to ONE phone (the latest that announced it) →
 *   the phone asks (each step, or the user allowed the whole task) → acts through its Accessibility service →
 *   `POST /api/screen-action-result` → the tool call resolves.
 *
 * - Only a phone that announced `x-dsh-screen-control: 1` on its events stream gets the tools offered or a request
 *   sent: the website APK built with screen control. The Play build and iOS never announce it (they have no such
 *   code), so with no such phone connected nothing differs from a plugin without this file: no tools, no frames.
 * - Unlike phone actions (lib/phone-actions.js) a task stays on one phone: two phones must not both act on one tap,
 *   and a phone without screen control never gets a request. The app announces a random per-install id
 *   (`x-dsh-screen-control: <id>`) and sends it back with each result; the first phone that answers a task (turn)
 *   owns it, and later requests go to every open stream of that phone only. Every stream, not just the latest: on
 *   mobile networks a dead stream stays half-open for a while and a write to it still succeeds (found on the
 *   emulator after an app reinstall). Before a phone owns the task, every announcing stream gets the request and
 *   the first answer wins; the others' cards close on `screen-action-resolved`. There is no lock-screen push either: a locked
 *   phone cannot be controlled, so the call fails at once and the agent tells the user.
 * - Every pending request ends: by the phone's result, by the agent's abort, or by the server timer (35 s; longer for a
 *   newer phone, which may ask and then scroll in one request, and for a plan, which the user reads first).
 * - T-364: with a newer phone (id `v2-…`) a task starts with `phone_screen_plan`: the phone shows the steps and the user
 *   starts them. Until the phone took up a plan in this turn, acting tools are refused here, not only discouraged.
 * - T-341: a turn that used the phone ends with `screen-turn-ended`, so the phone forgets its note of a task in
 *   progress; a turn whose owner has no stream left (the app restarted: a new id) is open to the phones again.
 * - The observed screen, typed text and every other argument are user data: never logged above debug and never in
 *   telemetry. Logs carry ids and action kinds only.
 */
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { SCREEN_ACTIONS, SCREEN_ACTIONS_V2, SCREEN_TOOL_NAMES, SCREEN_TOOL_SPECS, planStepOf, validateScreenAction } from "./screen-control-args.js";
import { GRACE_MS, isAnnounced } from "./phone-announce.js";
import { SCREEN_CONTROL_FEATURE } from "./protocol.js";
import { readBody, sendError, sendJson } from "./http-util.js";

/** Answers that say this phone cannot take part (service off, locked, broken), not what its user decided. */
const cannotAct = (r) => r.status === "denied-permission" || r.status === "error" || (r.status === "paused" && r.detail === "phone-locked");

export { SCREEN_CONTROL_FEATURE };
export const SCREEN_CONTROL_HEADER = "x-dsh-screen-control";
/** The phone's step card waits this long for the user. */
export const SCREEN_ASK_MS = 30_000;
export const SCREEN_PENDING_MS = 35_000;
export const SCREEN_STATUSES = Object.freeze(["done", "cancelled", "timeout", "denied-permission", "unsupported", "error", "paused"]);
/** A phone that can ask about one step and then wait or scroll needs longer; a plan is read before it is started. */
export const SCREEN_PENDING_V2_MS = 75_000;
export const SCREEN_PLAN_ASK_MS = 120_000;
/** An observation is at most this many characters (the phone trims its own list to fit). */
export const MAX_SCREEN_TEXT = 24_000;
const DETAIL_MAX = 200;
/** The phone's announced id: random, per install, nothing personal. "1" (no id) is accepted too. */
const DEVICE_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** The raw `x-dsh-screen-control` value (header, or the same name in the query), or undefined. */
const announcedValue = (req) => {
	const raw = req?.headers?.[SCREEN_CONTROL_HEADER];
	const v = Array.isArray(raw) ? raw[0] : raw;
	if (v !== undefined) return v;
	try { return new URL(String(req?.url ?? ""), "http://x").searchParams.get(SCREEN_CONTROL_HEADER) ?? undefined; } catch { return undefined; }
};
/** `x-dsh-screen-control: 1` or `: <id>`. */
const announcesScreen = (req) => {
	if (isAnnounced(req, SCREEN_CONTROL_HEADER)) return true;
	const v = announcedValue(req);
	return typeof v === "string" && DEVICE_RE.test(v);
};
const MAX_PENDING = 4;
const TOMBSTONE_MS = 10 * 60_000;
const MAX_TOMBSTONES = 256;

const OUTPUT_SCHEMA = {
	type: "object",
	properties: { status: { type: "string", enum: [...SCREEN_STATUSES] }, detail: { type: "string" }, screen: { type: "string" } },
	required: ["status"],
	additionalProperties: false,
};
// eslint-disable-next-line no-control-regex
const cleanDetail = (v) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, DETAIL_MAX) : "");
// The observation keeps its line breaks; other control characters become spaces.
// eslint-disable-next-line no-control-regex
const cleanScreen = (v) => (typeof v === "string" ? v.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").slice(0, MAX_SCREEN_TEXT) : "");
const sessionIdOf = (agent) => agent?.session?.id ?? String(agent?.id ?? "").replace(/^session:/, "");

/** What the agent is told for each status, so it does the right thing next. */
const HINTS = {
	paused: "Paused: a password field is on the phone screen, DSH Mobile itself, a consent card, system Settings, a permission or install dialog or System UI (the notification shade) is in front (the agent never acts there), the phone is locked or its screen is off, or the user paused. The user acts there themselves; ask them to tell you when to continue.",
	"denied-permission": "Screen control is not switched on in the phone's Accessibility settings. Ask the user to open DSH Mobile and follow its guide.",
	planChange: "The user wants to change the plan. Ask them in one sentence what should be different, then call phone_screen_plan again.",
	// T-395 (B): the user tapped "Do it on the computer" on the plan card.
	onComputer: "The user wants this done on the computer, not on the phone's screen: do it here with what you have (a web page, a desktop app, a tool), then tell the user the result. If it cannot be done here, say so in one sentence.",
	cancelled: "The user did not allow this, or pressed Stop. Do not retry the same step unless the user asks you to.",
	timeout: "The user did not answer on the phone in time.",
};

/**
 * @param {object} o
 * @param {object} o.ctx the plugin context (`ctx.get("tools")` / `ctx.tools`, `ctx.on`, `ctx.effect`, `ctx.logger`)
 * @param {string} [o.pcName]
 * @param {(req: object) => "phone"|"computer"|"nobody"} [o.deviceKind] who sent [req] (lib/index.js: the pairing
 *   record of a relayed device; this computer's own token is a phone). Only a phone hears or answers (audit F6:
 *   a paired computer could otherwise read typed text and fake an observation).
 */
export const createScreenControl = ({ ctx, pcName, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, graceMs = GRACE_MS, deviceKind = () => "phone" }) => {
	const isPhone = (req) => {
		try { return deviceKind(req) === "phone"; } catch { return false; }
	};
	const streams = []; // open events streams of phones that announced screen control, oldest first
	const deviceOf = new Map(); // stream -> the phone's announced id ("" when it sent "1")
	const owners = new Map(); // turn id -> the phone id that first took it up
	const pending = new Map(); // id -> { resolve, timer, action, offAbort, res }
	const settled = new Map();
	const turns = new Map(); // sessionId -> turn id
	const used = new Set(); // turn ids that asked a phone for something
	const progress = new Map(); // T-198: sessionId -> { done, goal }: the phone steps that ran in its current turn (for the lock-screen card)
	const name = pcName || hostname();
	let graceTimer = null;
	let lastWasV2 = false; // the phone that left last, for the grace
	let supported = false;
	let native = false;
	let toolDisposers = null;
	let toolDisposersV2 = null; // hosts without `when`: the newer tools, registered while a newer phone is here
	const planned = new Set(); // turn ids whose plan the user started
	let turnSeq = 0;
	let disposed = false;

	const active = () => streams.length > 0 || graceTimer !== null;
	const write = (res, frame) => {
		try { res.write(`data: ${JSON.stringify(frame)}\n\n`); return true; } catch { return false; }
	};

	const settle = (id, result, { byPhone = false, device = "" } = {}) => {
		const entry = pending.get(id);
		if (!entry) return false;
		pending.delete(id);
		// Only a phone that acted, or whose user decided, owns the task: one that cannot act must not take it.
		if (byPhone && device && entry.turnId && !owners.has(entry.turnId) && !cannotAct(result)) {
			owners.set(entry.turnId, device);
			if (owners.size > 64) owners.delete(owners.keys().next().value);
		}
		clearTimer(entry.timer);
		entry.offAbort?.();
		if (result.status === "done" && entry.action === "plan" && entry.turnId) planned.add(entry.turnId);
		if (result.status === "done" && entry.action !== "observe" && entry.action !== "plan" && entry.sessionId) {
			const p = progress.get(entry.sessionId) ?? { done: 0, goal: "" };
			p.done = Math.min(p.done + 1, 99);
			if (typeof entry.goal === "string" && entry.goal) p.goal = entry.goal;
			progress.set(entry.sessionId, p);
			if (progress.size > 64) progress.delete(progress.keys().next().value);
		}
		if (byPhone) {
			settled.set(id, now());
			if (settled.size > MAX_TOMBSTONES) settled.delete(settled.keys().next().value);
		}
		// Closes the step card when the request ended without the phone (timeout, the agent stopped).
		for (const res of streams) write(res, { type: "screen-action-resolved", id, status: result.status });
		ctx.logger?.debug?.(`mobile-remote: screen-action ${entry.action} ${id} → ${result.status}`);
		entry.resolve(result);
		return true;
	};

	const request = (action, args, exec, step) => {
		if (streams.length === 0) throw new Error("phone not connected: no phone with screen control is connected to this computer right now. Tell the user.");
		if (pending.size >= MAX_PENDING) throw new Error("too many screen actions are waiting for the user");
		const id = randomUUID();
		const sessionId = sessionIdOf(exec?.agent);
		const turnId = turns.get(sessionId);
		const owner = turnId ? owners.get(turnId) : undefined;
		const mine = owner ? streams.filter((r) => deviceOf.get(r) === owner) : [];
		if (owner && mine.length === 0) owners.delete(turnId);
		if (turnId) used.add(turnId);
		const reach = mine.length > 0 ? mine : [...streams];
		const newer = reach.filter(isV2);
		const targets = SCREEN_ACTIONS_V2.includes(action) ? newer : reach;
		if (targets.length === 0) throw new Error("this phone's app is too old for this tool: use the other phone_screen tools");
		const allNew = newer.length === targets.length;
		if (allNew && turnId && action !== "plan" && action !== "observe" && !planned.has(turnId)) {
			throw new Error("no plan yet: call phone_screen_plan first with the steps you will take, then act once the user has started them");
		}
		const askMs = action === "plan" ? SCREEN_PLAN_ASK_MS : SCREEN_ASK_MS;
		const pendingMs = action === "plan" ? SCREEN_PLAN_ASK_MS + 5_000 : allNew ? SCREEN_PENDING_V2_MS : SCREEN_PENDING_MS;
		const { goal, ways, ...rest } = args; // T-395: `ways` goes beside the args, so a phone from before it still reads the plan
		return new Promise((resolve) => {
			const entry = { resolve, action, goal, sessionId, timer: null, offAbort: null, turnId, asked: new Set(targets.map((r) => deviceOf.get(r)).filter(Boolean)) };
			entry.timer = setTimer(() => settle(id, { status: "timeout", detail: "the phone did not answer in time" }), pendingMs);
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
			pending.set(id, entry);
			const frame = {
				type: "screen-action-request", id, pcName: name, action, args: rest,
				expiresAt: now() + askMs,
				...(step ? { step } : {}),
				...(goal ? { goal } : {}),
				...(ways ? { ways } : {}),
				...(sessionId ? { sessionId } : {}),
				...(turnId ? { turnId } : {}),
			};
			if (!targets.map((r) => write(r, frame)).some(Boolean)) settle(id, { status: "error", detail: "the phone's connection broke" });
		});
	};

	const isV2 = (res) => (deviceOf.get(res) ?? "").startsWith("v2-");
	const activeV2 = () => streams.some(isV2);
	const toolFor = (action) => ({
		name: SCREEN_TOOL_NAMES[action],
		description: SCREEN_TOOL_SPECS[action].description,
		parameters: SCREEN_TOOL_SPECS[action].parameters,
		output: {
			schema: OUTPUT_SCHEMA,
			// The screen itself is for the model; the transcript line says only what happened.
			render: (_args, value) => [{ type: "text", text: `${SCREEN_TOOL_NAMES[action]}: ${value.status}${value.detail ? ` (${value.detail})` : ""}` }],
		},
		async execute(given, exec) {
			const { args, step } = planStepOf(given);
			const v = validateScreenAction(action, args);
			if (!v.ok) throw new Error(`invalid arguments: ${v.error}`);
			const r = await request(action, v.value, exec, step);
			const hint = r.detail === "change-the-plan" ? HINTS.planChange : r.detail === "do-it-on-the-computer" ? HINTS.onComputer : HINTS[r.status];
			const detail = [r.detail, hint].filter(Boolean).join(" — ");
			return { status: r.status, ...(detail ? { detail } : {}), ...(r.screen ? { screen: r.screen } : {}) };
		},
	});

	const hostTools = () => {
		let tools;
		try { tools = ctx.get?.("tools"); } catch { tools = undefined; }
		if (typeof tools?.register !== "function") { try { tools = ctx.tools; } catch { tools = undefined; } }
		return typeof tools?.register === "function" ? tools : undefined;
	};
	const addTools = (tools, options, actions = SCREEN_ACTIONS) => {
		const disposers = [];
		try {
			for (const action of actions) disposers.push(tools.register(toolFor(action), options));
		} catch (err) {
			for (const d of disposers) try { d?.(); } catch { /* ignore */ }
			ctx.logger?.warn?.(`mobile-remote: screen tools not registered (${err?.message ?? err})`);
			return null;
		}
		return disposers;
	};
	const removeTools = () => {
		for (const d of toolDisposers ?? []) try { d?.(); } catch { /* ignore */ }
		toolDisposers = null;
		removeToolsV2();
	};
	const removeToolsV2 = () => {
		for (const d of toolDisposersV2 ?? []) try { d?.(); } catch { /* ignore */ }
		toolDisposersV2 = null;
	};

	const detach = (res) => {
		const i = streams.indexOf(res);
		if (i < 0) return;
		const wasV2 = isV2(res);
		streams.splice(i, 1);
		deviceOf.delete(res);
		if (!native && streams.length > 0 && !activeV2()) removeToolsV2();
		// A request sent to this phone cannot be answered over a closed stream; it may still answer over another
		// connection (the result endpoint takes any), so only the server timer ends it.
		if (streams.length > 0 || disposed) return;
		lastWasV2 = wasV2;
		graceTimer = setTimer(() => { graceTimer = null; if (!disposed && !native) removeTools(); }, graceMs);
		graceTimer.unref?.();
	};

	/** Registers the tools if the host takes tools (idempotent). The agent sees them only while `active()`. */
	const register = () => {
		if (supported) return true;
		const tools = hostTools();
		if (!tools) return false;
		native = typeof tools.resolve === "function";
		if (native) {
			toolDisposers = addTools(tools, { when: () => active() });
			if (toolDisposers === null) return false;
			toolDisposersV2 = addTools(tools, { when: () => activeV2() || (graceTimer !== null && lastWasV2) }, SCREEN_ACTIONS_V2);
		} else if (active()) {
			toolDisposers = addTools(tools, undefined);
			if (activeV2()) toolDisposersV2 = addTools(tools, undefined, SCREEN_ACTIONS_V2);
		}
		supported = true;
		let offTurns;
		try {
			offTurns = ctx.on?.("session/event", (session, event) => noteTurn(session?.id, event?.type));
		} catch { /* a host without session events: the phone treats every request as its own task */ }
		ctx.effect?.(() => () => {
			disposed = true;
			try { offTurns?.(); } catch { /* ignore */ }
			turns.clear();
			used.clear();
			planned.clear();
			progress.clear();
			if (graceTimer !== null) clearTimer(graceTimer);
			graceTimer = null;
			removeTools();
			supported = false;
			for (const id of [...pending.keys()]) settle(id, { status: "cancelled", detail: "plugin stopped" });
			streams.length = 0;
		});
		return true;
	};

	const noteTurn = (sessionId, type) => {
		if (typeof sessionId !== "string" || sessionId === "") return;
		if (type === "turn/start") { turns.set(sessionId, `t${++turnSeq}-${now().toString(36)}`); progress.delete(sessionId); }
		else if (type === "turn/end") {
			const turnId = turns.get(sessionId);
			turns.delete(sessionId);
			progress.delete(sessionId);
			planned.delete(turnId);
			if (used.delete(turnId)) for (const res of streams) write(res, { type: "screen-turn-ended", turnId });
		}
	};
	/** The tool names offered right now: the newer ones only while a newer phone is here (or just left). */
	const offeredActions = () => (!supported || !active() ? [] : activeV2() || (graceTimer !== null && lastWasV2) ? [...SCREEN_ACTIONS, ...SCREEN_ACTIONS_V2] : [...SCREEN_ACTIONS]);

	/** `POST /api/screen-action-result`. */
	const handle = async (req, res, method) => {
		if (method !== "POST") return sendError(res, 405, "method-not-allowed"), true;
		if (!isPhone(req)) return sendError(res, 403, "device-not-allowed", "only a paired phone answers screen control"), true;
		let body;
		try { body = JSON.parse(await readBody(req, 64 * 1024)) ?? {}; } catch (err) {
			return sendError(res, err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "bad-request"), true;
		}
		const id = typeof body.id === "string" ? body.id : "";
		if (id === "" || id.length > 80 || !SCREEN_STATUSES.includes(body.status)
			|| (body.detail !== undefined && typeof body.detail !== "string") || (body.screen !== undefined && typeof body.screen !== "string")) {
			return sendError(res, 400, "bad-request", "id and a known status are required"), true;
		}
		for (const [k, at] of settled) if (now() - at > TOMBSTONE_MS) settled.delete(k);
		if (settled.has(id)) return sendError(res, 409, "already-answered"), true;
		const detail = cleanDetail(body.detail);
		const screen = body.status === "done" ? cleanScreen(body.screen) : "";
		const result = { status: body.status, ...(detail ? { detail } : {}), ...(screen ? { screen } : {}) };
		const device = typeof body.device === "string" && DEVICE_RE.test(body.device) ? body.device : "";
		// A phone that cannot act answers before the user has read the card on another: wait for the others.
		const asked = pending.get(id)?.asked;
		if (cannotAct(result) && asked?.delete(device) && asked.size > 0) return sendJson(res, 200, { ok: true }), true;
		if (!settle(id, result, { byPhone: true, device })) return sendError(res, 404, "unknown-or-expired"), true;
		sendJson(res, 200, { ok: true });
		return true;
	};

	return {
		register,
		handle,
		/** An open events stream (index.js `connect`). Returns whether it announced screen control. */
		attach(res, req) {
			if (disposed || streams.includes(res) || !announcesScreen(req) || !isPhone(req)) return false;
			const wasActive = active();
			if (graceTimer !== null) { clearTimer(graceTimer); graceTimer = null; }
			streams.push(res);
			const announced = announcedValue(req);
			deviceOf.set(res, typeof announced === "string" && DEVICE_RE.test(announced) && announced !== "1" ? announced : "");
			res.on?.("close", () => detach(res));
			res.on?.("error", () => detach(res));
			if (!wasActive && supported && !native && toolDisposers === null) toolDisposers = addTools(hostTools(), undefined);
			if (supported && !native && isV2(res) && toolDisposersV2 === null) toolDisposersV2 = addTools(hostTools(), undefined, SCREEN_ACTIONS_V2);
			return true;
		},
		toolsOffered: () => active(),
		/**
		 * T-365: the same tools for the Agent Hub's sessions (lib/acp/phone-tools.js): offered while they would be to DSH's
		 * own agent, sent to the same phone, with the same plan rule per turn (`turn` gets the Hub's turn events).
		 */
		agentTools: {
			names: () => [...SCREEN_ACTIONS, ...SCREEN_ACTIONS_V2].map((a) => SCREEN_TOOL_NAMES[a]),
			specs: () => offeredActions().map((a) => ({ name: SCREEN_TOOL_NAMES[a], description: SCREEN_TOOL_SPECS[a].description, inputSchema: SCREEN_TOOL_SPECS[a].parameters })),
			call: (name, args, exec) => {
				const action = [...SCREEN_ACTIONS, ...SCREEN_ACTIONS_V2].find((a) => SCREEN_TOOL_NAMES[a] === name);
				if (!action || !supported) throw new Error(`unknown tool: ${String(name).slice(0, 60)}`);
				return toolFor(action).execute(args, exec);
			},
			turn: noteTurn,
		},
		/** `screen-control` once the host took the tools; the phone shows the feature only for such a computer. */
		features: () => (supported ? [SCREEN_CONTROL_FEATURE] : []),
		pendingCount: () => pending.size,
		/** T-198: the phone steps (not observations) that ran in [sessionId]'s current turn and the latest goal the agent gave, or undefined. */
		progressOf: (sessionId) => {
			const p = progress.get(sessionId);
			return p && p.done > 0 ? { done: p.done, goal: p.goal } : undefined;
		},
	};
};
