/**
 * T-332: the task timeline of one conversation on the phone (D119), from DSH 0.3's optional Timeline plugin
 * (`@deepseek-ai/dsh-timeline`, an experimental bundle, off by default). The phone keeps no copy: every read is the
 * host's session projection `timeline`, every change goes through the host's own Timeline service.
 *
 * What the host exposes (checked 2026-12-14 on 0.3.0-rc.1, test/real-host/timeline.test.mjs):
 *   - the session projection `timeline`; its wire view is { trees[], annotations[], activeTreeId, reports[], error }.
 *     A task: id, parent, title, description, status (pending|active|paused|blocked|done|retired), done [n, m],
 *     timeShare, remaining, mode, note, details, priority (P0..P3|null), history[]. A report: level 0..4, start, end,
 *     workMs, toolCount, source (model|no-activity), children, summary { progress, uncertainties, userActions }.
 *   - `ctx.timeline` (TimelineStorage), whose `edit(request)` is what the owner-only RPC channel `/timeline` method
 *     `edit` calls after its owner check. This plugin runs in the host process with the paired phone as its user, so
 *     it calls `edit` directly (proved on 0.3.0-rc.1: control, annotate and priority are saved).
 *   - Pause and resume are requests, not Stop: like the desktop (dsh-timeline src/client/actions.ts), the request is
 *     saved first, then posted to the agent as a user message (steer while it runs, else queued), then its delivery
 *     is recorded (`accepted`, or `unknown` when posting failed). A note on a task or report is posted the same way
 *     until the agent has replied to it with `timeline_reply`.
 *   - Its records are session events `plugin:timeline/*`, which already reach the app on the event stream as
 *     `{ seq, type }` (lib/timeline.js keeps unknown event types); the app reloads this view when one arrives.
 *   - Switching Timeline on: `pluginManager.setBundleEnabled('@deepseek-ai/dsh-timeline', true)`, only when the phone
 *     asks with `confirm: true` (reports are extra model calls on the user's quota), never automatically.
 * Hosts before 0.3 have neither the bundle nor the service: the answer is `installed: false, timeline: null` and the
 * app builds its flat list from to-dos, the goal and team tasks it already reads.
 *
 * Routes (under /api):
 *   GET  /timeline?sessionId=  → { ok, sessionId, installed, enabled, canEnable, canEdit, timeline: view | null }
 *   POST /timeline/edit { sessionId, action: control|annotate|priority, ... }  → { ok, action, delivery?, notified? }
 *     control: { target: { kind: tree|task, tree, task? }, intent: pause|resume }
 *     annotate: { target: { kind: tree|task|report, ... }, text }
 *     priority: { tree, task, priority: P0..P3|null }
 *     503 timeline-unavailable (not on), 409 timeline-edit-failed (the host refused: message says why).
 *   POST /timeline/enable { enabled, confirm: true } → { ok, result: { changed, application } }
 *     403 confirm-required / write-not-allowed / not-installed, 404 timeline-not-installed, 503 plugin-manager-unavailable.
 */
import { randomUUID } from "node:crypto";
import { sendError, sendJson } from "./http-util.js";

export const TIMELINE_BUNDLE = "@deepseek-ai/dsh-timeline";
const OBSERVE_TIMEOUT_MS = 8000;
const MAX_TREES = 16;
const MAX_TASKS = 256;
const MAX_HISTORY = 40;
const MAX_REPORTS = 300;
const MAX_ANNOTATIONS = 300;
const STATUSES = new Set(["pending", "active", "paused", "blocked", "done", "retired"]);
const PRIORITIES = new Set(["P0", "P1", "P2", "P3"]);
const ID_RE = /^[^\s].{0,79}$/u;

// The desktop's English request texts (dsh-timeline src/client/locales.ts, MIT): the agent reads them.
const T = {
	title: "Timeline",
	taskControls: "Work controls",
	annotations: "Discussion",
	rollup: "Report",
	progress: "Progress",
	uncertainties: "Open questions",
	userActions: "Things you can do",
	taskTarget: "Task",
	planTarget: "Plan",
	latestUpdate: "Latest update",
	details: "Details",
	discussionRef: "Reply reference",
	discussionMessage: "User message",
	annotationRequest: "At a safe checkpoint, address the user’s message. Save the outcome with timeline_reply using the reply reference, then continue ongoing work.",
	controlReplyRequest: "Record any task state changes. Use the reply reference with timeline_reply to report the outcome or blocker.",
	resume: "Continue the selected work, preserving progress. Check blocked dependencies and activate an eligible leaf before working.",
	pause: "At a safe checkpoint, pause active and pending tasks in this scope and record why. Keep saved progress and existing blockers. Continue other requested work if any, or finish the turn.",
};

const str = (v, max) => (typeof v === "string" ? (v.length > max ? `${v.slice(0, max)}…` : v) : "");
const num = (v) => (Number.isFinite(v) ? v : null);
const strings = (v, n, max) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, n).map((x) => str(x, max)) : []);

/**
 * Progress and rolled-up status of every task and of the tree (key null), as the host measures them
 * (dsh-timeline src/tasks.ts `measureAll`): a leaf is done[0]/done[1] (1 when done); a group is the timeShare-weighted
 * mean of its children, below 1 until all are done; its status is done, else active, blocked, paused, pending in that
 * order. Retired tasks do not count.
 */
export function measureTasks(tasks) {
	const children = new Map();
	for (const t of tasks) {
		if (t.status === "retired") continue;
		const list = children.get(t.parent ?? null);
		if (list) list.push(t); else children.set(t.parent ?? null, [t]);
	}
	const out = new Map();
	const seen = new Set();
	const visit = (id) => {
		const rows = children.get(id);
		if (!rows || seen.has(id)) return undefined;
		seen.add(id);
		const values = rows.map((t) => {
			const v = visit(t.id) ?? { progress: t.status === "done" ? 1 : t.done[0] / t.done[1], status: t.status };
			out.set(t.id, v);
			return { t, v };
		});
		const largest = Math.max(...rows.map((t) => t.timeShare));
		const total = values.reduce((s, { t }) => s + t.timeShare / largest, 0);
		const states = values.map(({ v }) => v.status);
		const status = states.every((s) => s === "done") ? "done"
			: states.includes("active") ? "active"
			: states.includes("blocked") ? "blocked"
			: states.includes("paused") ? "paused" : "pending";
		const progress = status === "done" ? 1 : Math.min(0.9999, values.reduce((s, { t, v }) => s + (t.timeShare / largest) * v.progress, 0) / total);
		return { progress, status };
	};
	out.set(null, visit(null) ?? { progress: 0, status: "pending" });
	return out;
}

function taskView(t) {
	if (!t || typeof t !== "object" || typeof t.id !== "string") return null;
	const done = Array.isArray(t.done) && Number.isFinite(t.done[0]) && Number.isFinite(t.done[1]) && t.done[1] > 0 ? [t.done[0], t.done[1]] : [0, 1];
	return {
		id: t.id,
		parent: typeof t.parent === "string" ? t.parent : null,
		title: str(t.title, 120),
		description: str(t.description, 320),
		status: STATUSES.has(t.status) ? t.status : "pending",
		done,
		timeShare: Number.isFinite(t.timeShare) && t.timeShare > 0 ? t.timeShare : 1,
		remaining: num(t.remaining),
		mode: t.mode === "parallel" ? "parallel" : "serial",
		note: str(t.note, 400),
		details: str(t.details, 4000),
		priority: PRIORITIES.has(t.priority) ? t.priority : null,
		updatedAt: num(t.updatedAt),
		history: (Array.isArray(t.history) ? t.history : []).slice(-MAX_HISTORY).map((h) => ({
			at: num(h?.at),
			progress: num(h?.progress),
			previousProgress: num(h?.previousProgress),
			status: STATUSES.has(h?.status) ? h.status : null,
			note: str(h?.note, 400),
		})),
	};
}

function treeView(tree) {
	if (!tree || typeof tree.id !== "string" || !Array.isArray(tree.tasks)) return null;
	const tasks = tree.tasks.slice(0, MAX_TASKS).map(taskView).filter(Boolean);
	const measure = measureTasks(tasks);
	for (const t of tasks) {
		const m = measure.get(t.id);
		t.progress = m ? m.progress : 0;
		t.rolled = m ? m.status : t.status;
	}
	const root = measure.get(null);
	return {
		id: tree.id,
		title: str(tree.title, 120),
		description: str(tree.description, 320),
		createdAt: num(tree.createdAt),
		progress: root.progress,
		status: root.status,
		tasks,
	};
}

function targetView(t) {
	if (!t || typeof t !== "object") return null;
	if (t.kind === "report" && typeof t.report === "string") return { kind: "report", report: t.report };
	if (t.kind === "tree" && typeof t.tree === "string") return { kind: "tree", tree: t.tree };
	if (t.kind === "task" && typeof t.tree === "string" && typeof t.task === "string") return { kind: "task", tree: t.tree, task: t.task };
	return null;
}

function annotationView(a) {
	const target = targetView(a?.target);
	if (!target || typeof a.id !== "string") return null;
	const c = a.control;
	return {
		id: a.id,
		target,
		text: str(a.text, 4000),
		createdAt: num(a.createdAt),
		reply: a.reply && typeof a.reply.text === "string" ? { text: str(a.reply.text, 4000), createdAt: num(a.reply.createdAt) } : null,
		...(c && (c.action === "pause" || c.action === "resume")
			? { control: { action: c.action, delivery: typeof c.delivery === "string" ? c.delivery : "unknown", outcome: typeof c.outcome?.status === "string" ? c.outcome.status : null } }
			: {}),
	};
}

function reportView(r) {
	if (!r || typeof r.id !== "string" || !Number.isFinite(r.start) || !Number.isFinite(r.end)) return null;
	const s = r.summary ?? {};
	return {
		id: r.id,
		level: Number.isInteger(r.level) ? r.level : 0,
		start: r.start,
		end: r.end,
		workMs: num(r.workMs),
		toolCount: Number.isInteger(r.toolCount) ? r.toolCount : 0,
		source: r.source === "no-activity" ? "no-activity" : "model",
		children: strings(r.children, 64, 80),
		summary: { progress: strings(s.progress, 4, 600), uncertainties: strings(s.uncertainties, 5, 600), userActions: strings(s.userActions, 5, 600) },
	};
}

/**
 * T-332: the receipt of one task update (a `plugin:timeline/tree` record's `receipt`): the plan's progress before and
 * after and at most six changed tasks. The chat shows it as a small card. Null: none, or not that shape.
 */
export function receiptView(r) {
	if (!r || typeof r !== "object" || !Number.isFinite(r.before) || !Number.isFinite(r.after) || !Array.isArray(r.tasks)) return null;
	const part = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
	const tasks = r.tasks.slice(0, 6).filter((t) => t && typeof t.title === "string" && t.title !== "").map((t) => ({
		title: str(t.title, 120),
		status: STATUSES.has(t.status) ? t.status : "pending",
		before: part(t.before),
		after: part(t.after),
	}));
	if (!tasks.length) return null;
	return { title: str(r.title, 120), before: part(r.before), after: part(r.after), total: Math.max(tasks.length, num(r.total) ?? 0), tasks };
}

/** The phone's copy of the projection's view, bounded, with each task's measured progress. Null: not that shape. */
export function timelineView(view) {
	if (!view || typeof view !== "object" || !Array.isArray(view.trees)) return null;
	return {
		activeTreeId: typeof view.activeTreeId === "string" ? view.activeTreeId : null,
		trees: view.trees.slice(0, MAX_TREES).map(treeView).filter(Boolean),
		reports: (Array.isArray(view.reports) ? view.reports : []).slice(-MAX_REPORTS).map(reportView).filter(Boolean),
		annotations: (Array.isArray(view.annotations) ? view.annotations : []).slice(-MAX_ANNOTATIONS).map(annotationView).filter(Boolean),
		error: typeof view.error === "string" ? str(view.error, 400) : null,
	};
}

/** The text posted to the agent with a saved request, as the desktop writes it (actions.ts `messageContext`). */
export function requestMessage(kind, annotation, context) {
	const c = context && typeof context === "object" ? context : {};
	const target = annotation.target;
	const lines = [];
	if (target.kind === "report") {
		lines.push(`${T.rollup}: ${c.start && c.end ? `${c.start} – ${c.end} (${target.report})` : target.report}`);
		const s = c.summary;
		if (s && Array.isArray(s.progress)) {
			lines.push(`${T.progress}: ${s.progress.join(" ")}`);
			if (s.uncertainties?.length) lines.push(`${T.uncertainties}: ${s.uncertainties.join(" ")}`);
			if (s.userActions?.length) lines.push(`${T.userActions}: ${s.userActions.join(" ")}`);
		}
	} else {
		if (target.kind === "task") lines.push(`${T.taskTarget}: ${c.taskTitle ? `${c.taskTitle} (${target.task})` : target.task}${c.status ? ` · ${c.status}` : ""}`);
		lines.push(`${T.planTarget}: ${c.treeTitle ? `${c.treeTitle} (${target.tree})` : target.tree}`);
		const note = c.note || c.description;
		if (note) lines.push(`${c.note ? T.latestUpdate : T.details}: ${note.length > 200 ? `${note.slice(0, 200)}…` : note}`);
	}
	lines.push(`${T.discussionRef}: ${annotation.id}`);
	const head = `${T.title} · ${kind === "control" ? T.taskControls : T.annotations}`;
	const tail = kind === "control"
		? `${annotation.text}\n${T.controlReplyRequest}`
		: `${T.annotationRequest}\n\n${T.discussionMessage}:\n${annotation.text}`;
	return [head, lines.join("\n"), tail].join("\n\n");
}

function checkTarget(t, report) {
	const v = targetView(t);
	if (!v || (v.kind === "report" && !report)) return null;
	for (const id of [v.tree, v.task, v.report]) if (id !== undefined && !ID_RE.test(id)) return null;
	return v;
}

/**
 * @param {{ timeline: () => any, sessions: () => any, projections: () => any, query: () => any, agents: () => any,
 *   manager: () => any, apiRpc: Function, readJson: Function, queue?: () => any, writeAllowed: () => boolean, logger?: any }} deps
 */
export function createTimelineRoutes({ timeline, sessions, projections, query, agents, manager, apiRpc, readJson, queue, writeAllowed, logger }) {
	const get = (fn) => {
		try { return fn(); } catch { return undefined; }
	};

	async function bundle() {
		const m = get(manager);
		if (typeof m?.listBundles !== "function") return undefined;
		try { return (await m.listBundles()).find((b) => b?.name === TIMELINE_BUNDLE) ?? null; } catch { return undefined; }
	}

	async function dormantView(sessionId) {
		const svc = get(query);
		if (typeof svc?.observeSession !== "function") return null;
		const signal = AbortSignal.timeout(OBSERVE_TIMEOUT_MS);
		const observe = () => svc.observeSession(sessionId, { projectionMode: "all", signal });
		const q = get(queue);
		let lease;
		try {
			lease = await (q ? q.run(observe, { signal }) : observe());
			return lease?.projections?.values?.timeline ?? null;
		} catch (err) {
			logger?.debug?.(`mobile-remote: timeline ${sessionId}: ${err?.code ?? err?.name ?? "failed"}`);
			return null;
		} finally {
			get(() => lease?.[Symbol.dispose]?.());
		}
	}

	async function read(res, sessionId) {
		const service = get(timeline);
		const enabled = typeof service?.edit === "function";
		const b = await bundle();
		const installed = enabled || Boolean(b);
		const canEnable = !enabled && Boolean(b) && b.availability !== "missing" && !b.readOnlyReason && writeAllowed() === true;
		const live = get(() => sessions()?.get(sessionId));
		let raw = null;
		if (enabled) {
			raw = live
				? get(() => projections().snapshot(live, ["timeline"]).values.timeline) ?? get(() => projections().stateOf(live, "timeline")?.view) ?? null
				: await dormantView(sessionId);
		}
		sendJson(res, 200, { ok: true, sessionId, installed, enabled, canEnable, canEdit: enabled, timeline: timelineView(raw) });
	}

	/** Post a saved request to the agent: steer while it runs, else queue. False when the host refused it. */
	async function post(sessionId, text) {
		const agent = get(() => agents()?.get(sessionId));
		const running = agent && agent.status !== "idle" && typeof agent.steer === "function";
		try {
			await apiRpc("session.prompt", { sessionId, mode: running ? "steer" : "queue", content: [{ type: "text", text }] });
			return true;
		} catch (err) {
			logger?.warn?.(`mobile-remote: timeline request not posted to ${sessionId}: ${err?.code ?? err?.message ?? err}`);
			return false;
		}
	}

	async function edit(req, res) {
		const body = await readJson(req, res);
		if (body === undefined) return;
		const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
		if (!sessionId || sessionId.length > 256) return sendError(res, 400, "bad-request", "missing sessionId");
		const service = get(timeline);
		if (typeof service?.edit !== "function") return sendError(res, 503, "timeline-unavailable", "Timeline is not on in this computer's DSH");
		const action = body.action;
		let request;
		if (action === "control") {
			const target = checkTarget(body.target, false);
			if (!target || (body.intent !== "pause" && body.intent !== "resume")) return sendError(res, 400, "bad-request", "control needs a tree or task target and intent pause|resume");
			request = { action, sessionId, target, id: randomUUID(), intent: body.intent, text: T[body.intent] };
		} else if (action === "annotate") {
			const target = checkTarget(body.target, true);
			const text = typeof body.text === "string" ? body.text.trim() : "";
			if (!target || !text || text.length > 4000) return sendError(res, 400, "bad-request", "annotate needs a target and 1..4000 characters of text");
			request = { action, sessionId, target, id: randomUUID(), text };
		} else if (action === "priority") {
			const priority = body.priority === null ? null : PRIORITIES.has(body.priority) ? body.priority : undefined;
			if (typeof body.tree !== "string" || !ID_RE.test(body.tree) || typeof body.task !== "string" || !ID_RE.test(body.task) || priority === undefined) {
				return sendError(res, 400, "bad-request", "priority needs tree, task and P0..P3 or null");
			}
			request = { action, sessionId, tree: body.tree, task: body.task, priority };
		} else {
			return sendError(res, 400, "bad-request", "action must be control, annotate or priority");
		}
		let result;
		try {
			result = await service.edit(request);
		} catch (err) {
			return sendError(res, 409, "timeline-edit-failed", str(err?.message ?? "Timeline refused the change", 300));
		}
		if (action === "priority") return sendJson(res, 200, { ok: true, action });
		const annotation = result?.annotation;
		if (action === "control") {
			if (result?.dispatch !== true || !annotation) return sendJson(res, 200, { ok: true, action, delivery: annotation?.control?.delivery ?? "accepted" });
			const delivery = (await post(sessionId, requestMessage("control", annotation, result.context))) ? "accepted" : "unknown";
			try {
				await service.edit({ action: "delivery", sessionId, id: annotation.id, delivery });
			} catch (err) {
				logger?.warn?.(`mobile-remote: timeline delivery not saved: ${err?.message ?? err}`);
			}
			return sendJson(res, 200, { ok: true, action, delivery });
		}
		const notified = annotation?.reply != null ? true : await post(sessionId, requestMessage("annotate", annotation, result?.context));
		sendJson(res, 200, { ok: true, action, notified });
	}

	async function enable(req, res) {
		const body = await readJson(req, res);
		if (body === undefined) return;
		if (typeof body?.enabled !== "boolean") return sendError(res, 400, "bad-request", "enabled is required");
		if (body.confirm !== true) return sendError(res, 403, "confirm-required", "the phone asks the user first");
		if (writeAllowed() !== true) return sendError(res, 403, "write-not-allowed", "needs a paired phone");
		const m = get(manager);
		if (typeof m?.setBundleEnabled !== "function") return sendError(res, 503, "plugin-manager-unavailable");
		const b = await bundle();
		if (!b) return sendError(res, 404, "timeline-not-installed", "this computer's DSH has no Timeline");
		if (b.readOnlyReason) return sendError(res, 403, b.readOnlyReason);
		if (body.enabled && b.availability === "missing") return sendError(res, 403, "not-installed", "installing is done on the computer");
		try {
			const r = await m.setBundleEnabled(TIMELINE_BUNDLE, body.enabled);
			sendJson(res, 200, { ok: true, result: { changed: r?.changed === true, application: typeof r?.application === "string" ? r.application : "applied" } });
		} catch (err) {
			sendError(res, 409, "timeline-switch-failed", str(err?.message ?? "failed", 300));
		}
	}

	return async function handleTimeline(req, res, rest, method, url) {
		if (rest === "/timeline") {
			if (method !== "GET" && method !== "HEAD") { sendError(res, 405, "method-not-allowed"); return true; }
			const sessionId = url?.searchParams?.get("sessionId") ?? "";
			if (!sessionId) { sendError(res, 400, "bad-request", "missing sessionId"); return true; }
			await read(res, sessionId);
			return true;
		}
		if (rest === "/timeline/edit" || rest === "/timeline/enable") {
			if (method !== "POST") { sendError(res, 405, "method-not-allowed"); return true; }
			await (rest === "/timeline/edit" ? edit(req, res) : enable(req, res));
			return true;
		}
		return false;
	};
}
