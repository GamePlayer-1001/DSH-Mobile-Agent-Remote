/**
 * Scheduled tasks from the phone (plan appendix D, #12): the DSH host's own Schedule service.
 *
 * What the host exposes (checked 2026-11-25 on 0.2.2-rc.5 and 0.2.3-alpha.2, same API on both):
 * `@deepseek-ai/dsh-schedule` registers `ctx.schedule` (ScheduleService) in the standard bundle. Its
 * human-caller methods are the ones the desktop "Automation tasks" page uses:
 *   catalog()                         every task, active first
 *   view({ id })                      one task, or { code: 'schedule_not_found' }
 *   history({ id, limit ≤ 100 })      saved delivery receipts, newest first
 *   edit({ id, action: 'update', patch: { title, prompt, timing, target, active }, expectedUpdatedAt })
 *   edit({ id, action: 'delete', expectedUpdatedAt })
 *   run({ id })                       deliver once now
 * Invalid input throws ScheduleInputError (`.code`: invalid_rule, invalid_prompt, …). A stale
 * `expectedUpdatedAt` returns { code: 'schedule_conflict' } and changes nothing.
 *
 * The phone edits title, prompt, paused/active, the timing (after / at / every / daily / weekly / cron) and the
 * delivery target (an existing conversation, a new one on the first run, or a new one every run), deletes and
 * runs now. The phone sends camelCase selectors; `scheduleTimingOf` / `scheduleTargetOf` translate them to the
 * host's snake_case shapes and the host validates the values (invalid ones come back as 400 schedule-invalid).
 * Time zones default to the computer's own, because the task runs there. `rrule` timing is read-only.
 *
 * Routes (under /api):
 *   GET    /schedules                    { ok, items: [task], total }
 *   GET    /schedules/<id>               { ok, item: task, history: [receipt] }
 *   PATCH  /schedules/<id>               body { title?, prompt?, active?, timing?, target?, expectedUpdatedAt? } → { ok, item }
 *   DELETE /schedules/<id>?confirm=1&expectedUpdatedAt=…   → { ok, deleted: true }
 *   POST   /schedules/<id>/run           → { ok, item } or 409 schedule-execution-pending
 * A host without the service answers 503 `schedule-unavailable` (the app says "this computer's DSH has no
 * scheduled tasks", not "update the plugin").
 */
import { readBody, sendError, sendJson } from "./http-util.js";
import { byDirectory, hasHostCoordinate } from "./workspace-compat.js";

/** Feature name in /bootstrap `features` (shared with the app's PluginFeature.schedules). */

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TITLE_MAX = 120; // the host's own limit
const PROMPT_MAX = 32 * 1024;
const HISTORY_LIMIT = 20;
const PROMPT_VIEW_MAX = 16 * 1024;

const str = (v) => (typeof v === "string" ? v : undefined);
const clamp = (s, max) => (typeof s === "string" && s.length > max ? `${s.slice(0, max)}…` : s);

/** The fields of one host catalog entry the phone shows (no involvedSessionIds, no delivery internals). */
export function scheduleView(entry) {
	if (!entry || typeof entry !== "object" || typeof entry.id !== "string") return null;
	const target = entry.target && typeof entry.target === "object"
		? { kind: str(entry.target.kind) ?? "unknown", ...(str(entry.target.sessionId) ? { sessionId: entry.target.sessionId } : {}) }
		: null;
	if (target && str(entry.target.create?.workspaceId)) target.workspaceId = entry.target.create.workspaceId;
	const last = entry.lastDelivery && typeof entry.lastDelivery === "object"
		? { deliveredAt: str(entry.lastDelivery.deliveredAt) ?? null, targetSessionId: str(entry.lastDelivery.targetSessionId) ?? null }
		: null;
	const timing = { kind: str(entry.kind) ?? "unknown" };
	for (const key of ["afterSeconds", "everySeconds"]) if (Number.isFinite(entry[key])) timing[key] = entry[key];
	for (const key of ["time", "timeZone", "expression", "rrule"]) if (str(entry[key])) timing[key] = entry[key];
	if (Array.isArray(entry.weekdays)) timing.weekdays = entry.weekdays.filter((d) => Number.isInteger(d));
	return {
		id: entry.id,
		title: str(entry.title) ?? "",
		prompt: clamp(str(entry.prompt) ?? "", PROMPT_VIEW_MAX),
		status: ["active", "paused", "ended"].includes(entry.status) ? entry.status : "unknown",
		timing,
		// For active tasks this is the next occurrence; for ended one-shot tasks, the one that ran.
		nextAt: str(entry.scheduledAt) ?? null,
		createdAt: str(entry.createdAt) ?? null,
		updatedAt: str(entry.updatedAt) ?? null,
		running: entry.executionActive === true,
		target,
		lastDelivery: last,
	};
}

const receiptView = (r) => ({
	scheduledAt: str(r?.scheduledAt) ?? null,
	deliveredAt: str(r?.deliveredAt) ?? null,
	targetSessionId: str(r?.targetSessionId) ?? null,
});

const hostZone = () => {
	try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
};
const TIME_RE = /^\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const zoneOf = (v) => (typeof v === "string" && v.length > 0 && v.length <= 64 ? v : hostZone());
const secondsOf = (v) => (Number.isInteger(v) && v >= 1 && v <= 366 * 86400 ? v : undefined);

/** Phone timing selector → the host's ScheduleTiming. Returns { timing } or { error }. */
export function scheduleTimingOf(t) {
	if (!t || typeof t !== "object" || Array.isArray(t)) return { error: "timing must be an object" };
	switch (t.kind) {
		case "after": {
			const n = secondsOf(t.afterSeconds);
			return n ? { timing: { kind: "after", after_seconds: n } } : { error: "afterSeconds must be a whole number of seconds" };
		}
		case "every": {
			const n = secondsOf(t.everySeconds);
			return n ? { timing: { kind: "every", every_seconds: n } } : { error: "everySeconds must be a whole number of seconds" };
		}
		case "at":
			if (!DATE_RE.test(t.date ?? "") || !TIME_RE.test(t.time ?? "")) return { error: "at needs date (YYYY-MM-DD) and time (HH:mm)" };
			return { timing: { kind: "at", at: { date: t.date, time: t.time.length === 5 ? `${t.time}:00` : t.time, time_zone: zoneOf(t.timeZone) } } };
		case "daily":
			if (!TIME_RE.test(t.time ?? "")) return { error: "daily needs time (HH:mm)" };
			return { timing: { kind: "daily", daily: { time: t.time.length === 5 ? `${t.time}:00` : t.time, time_zone: zoneOf(t.timeZone) } } };
		case "weekly": {
			const days = Array.isArray(t.weekdays) ? [...new Set(t.weekdays)] : [];
			if (!TIME_RE.test(t.time ?? "")) return { error: "weekly needs time (HH:mm)" };
			if (days.length === 0 || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) return { error: "weekdays must be 1 (Mon) to 7 (Sun)" };
			return { timing: { kind: "weekly", weekly: { time: t.time.length === 5 ? `${t.time}:00` : t.time, time_zone: zoneOf(t.timeZone), weekdays: days.sort((a, b) => a - b) } } };
		}
		case "cron":
			if (typeof t.expression !== "string" || !t.expression.trim() || t.expression.length > 200) return { error: "cron needs an expression" };
			return { timing: { kind: "cron", cron: { expression: t.expression.trim(), time_zone: zoneOf(t.timeZone) } } };
		default:
			return { error: "timing.kind is not one the phone can set" };
	}
}

/** Phone target selector → the host's ScheduleTargetRequest. Returns { target } or { error }. */
export function scheduleTargetOf(t) {
	if (!t || typeof t !== "object" || Array.isArray(t)) return { error: "target must be an object" };
	if (hasHostCoordinate(t) || t.create != null || t.folder != null) return { error: "unsupported target location" };
	if (t.kind === "session") {
		if (t.cwd != null || t.workspaceId != null) return { error: "unsupported target location" };
		if (typeof t.sessionId !== "string" || !ID_RE.test(t.sessionId)) return { error: "target.sessionId is not valid" };
		return { target: { kind: "session", sessionId: t.sessionId } };
	}
	if (t.kind === "new_once" || t.kind === "new") {
		if (t.sessionId != null) return { error: "unsupported target location" };
		const create = {};
		if (t.workspaceId !== undefined) {
			if (typeof t.workspaceId !== "string" || !ID_RE.test(t.workspaceId) || t.cwd !== undefined) return { error: "invalid target.workspaceId" };
			create.workspaceId = t.workspaceId;
		} else if (t.cwd !== undefined) {
			if (typeof t.cwd !== "string" || !t.cwd || t.cwd.length > 1024) return { error: "invalid target.cwd" };
			create.cwd = t.cwd;
		}
		return { target: { kind: t.kind, ...(Object.keys(create).length ? { create } : {}) } };
	}
	return { error: "target.kind is not one the phone can set" };
}

/** Validate the phone's PATCH body into a host patch. Returns { patch } or { error }. */
export function schedulePatchOf(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "body must be an object" };
	if (hasHostCoordinate(body)) return { error: "unsupported target location" };
	const patch = {};
	if (body.title !== undefined) {
		if (typeof body.title !== "string" || !body.title.trim()) return { error: "title must be a non-empty string" };
		if (body.title.trim().length > TITLE_MAX) return { error: `title is at most ${TITLE_MAX} characters` };
		patch.title = body.title.trim();
	}
	if (body.prompt !== undefined) {
		if (typeof body.prompt !== "string" || !body.prompt.trim()) return { error: "prompt must be a non-empty string" };
		if (body.prompt.length > PROMPT_MAX) return { error: "prompt is too long" };
		patch.prompt = body.prompt;
	}
	if (body.active !== undefined) {
		if (typeof body.active !== "boolean") return { error: "active must be true or false" };
		patch.active = body.active;
	}
	if (body.timing !== undefined) {
		const r = scheduleTimingOf(body.timing);
		if (r.error) return { error: r.error };
		patch.timing = r.timing;
	}
	if (body.target !== undefined) {
		const r = scheduleTargetOf(body.target);
		if (r.error) return { error: r.error };
		patch.target = r.target;
	}
	if (Object.keys(patch).length === 0) return { error: "nothing to change" };
	const expected = body.expectedUpdatedAt;
	if (expected !== undefined && expected !== null && typeof expected !== "string") return { error: "expectedUpdatedAt must be a string or null" };
	return { patch, expectedUpdatedAt: expected };
}

/** Map a host result code / thrown input error to an HTTP answer. Returns true when it answered. */
function answerMiss(res, result) {
	if (result?.code === "schedule_not_found") { sendError(res, 404, "schedule-not-found"); return true; }
	if (result?.code === "schedule_conflict") { sendError(res, 409, "schedule-conflict", "the task changed on the computer; reload it"); return true; }
	if (result?.code === "schedule_execution_pending") { sendError(res, 409, "schedule-execution-pending", "this task is already being delivered"); return true; }
	return false;
}
function answerThrown(res, err) {
	const code = typeof err?.code === "string" ? err.code : undefined;
	// ScheduleInputError (in-process) or RemoteError schedule/input-invalid (details.code).
	const inputCode = code && code !== "schedule/input-invalid" ? code : err?.details?.code;
	if (inputCode && /^[a-z_]+$/.test(inputCode)) return sendError(res, 400, "schedule-invalid", `${inputCode}: ${String(err?.message ?? "")}`.slice(0, 300));
	return sendError(res, 500, "schedule-failed", String(err?.message ?? err).slice(0, 300));
}

/**
 * @param {{ service: () => any, registry?: () => any, logger?: any }} deps `service()` returns the host's ctx.schedule or undefined.
 */
export function createScheduleRoutes({ service, registry, logger }) {
	const svc = () => {
		try {
			const s = service();
			return s && typeof s.catalog === "function" && typeof s.edit === "function" ? s : undefined;
		} catch {
			return undefined;
		}
	};
	const readJsonBody = async (req, res) => {
		try {
			return JSON.parse(await readBody(req)) ?? {};
		} catch (err) {
			sendError(res, err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "bad-request");
			return undefined;
		}
	};

	return async function handleSchedules(req, res, rest, method, url) {
		if (rest !== "/schedules" && !rest.startsWith("/schedules/")) return false;
		const s = svc();
		if (!s) {
			sendError(res, 503, "schedule-unavailable", "this computer's DSH does not offer scheduled tasks");
			return true;
		}
		try {
			if (rest === "/schedules") {
				if (method !== "GET" && method !== "HEAD") { sendError(res, 405, "method-not-allowed"); return true; }
				const entries = await s.catalog();
				const items = (Array.isArray(entries) ? entries : []).map(scheduleView).filter(Boolean);
				sendJson(res, 200, { ok: true, items, total: items.length });
				return true;
			}
			const m = /^\/schedules\/([^/]+)(\/run)?$/.exec(rest);
			if (!m) { sendError(res, 404, "not-found"); return true; }
			let id;
			try { id = decodeURIComponent(m[1]); } catch { id = ""; }
			if (!ID_RE.test(id)) { sendError(res, 400, "bad-schedule-id"); return true; }
			if (m[2]) {
				if (method !== "POST") { sendError(res, 405, "method-not-allowed"); return true; }
				const result = await s.run({ id });
				if (answerMiss(res, result)) return true;
				sendJson(res, 200, { ok: true, item: scheduleView(result) });
				return true;
			}
			if (method === "GET" || method === "HEAD") {
				const result = await s.view({ id });
				if (answerMiss(res, result)) return true;
				let history = [];
				if (typeof s.history === "function") {
					try {
						const page = await s.history({ id, limit: HISTORY_LIMIT });
						if (Array.isArray(page?.records)) history = page.records.map(receiptView);
					} catch (err) {
						logger?.debug?.(`mobile-remote: schedule history ${id}: ${err?.message ?? err}`);
					}
				}
				sendJson(res, 200, { ok: true, item: scheduleView(result), history });
				return true;
			}
			if (method === "PATCH") {
				if (hasHostCoordinate(url?.searchParams)) { sendError(res, 400, "unsupported-host"); return true; }
				const body = await readJsonBody(req, res);
				if (body === undefined) return true;
				const parsed = schedulePatchOf(body);
				if (parsed.error) { sendError(res, 400, "bad-request", parsed.error); return true; }
				const create = parsed.patch.target?.create;
				if (create) {
					try {
						const workspaces = registry?.();
						if (create.workspaceId) {
							if (!workspaces?.environments || !workspaces.get(create.workspaceId)) throw Error();
						} else if (workspaces?.environments) {
							const workspace = await byDirectory(workspaces, create.cwd);
							if (workspace) parsed.patch.target.create = { workspaceId: workspace.id };
						}
					} catch { sendError(res, 409, "schedule-workspace-unavailable"); return true; }
				}
				const result = await s.edit({ id, action: "update", patch: parsed.patch, ...(parsed.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: parsed.expectedUpdatedAt } : {}) });
				if (answerMiss(res, result)) return true;
				sendJson(res, 200, { ok: true, item: scheduleView(result) });
				return true;
			}
			if (method === "DELETE") {
				// The phone asks the user first; the flag keeps a stray request from deleting anything.
				if (url?.searchParams?.get("confirm") !== "1") { sendError(res, 400, "confirmation-required", "deleting a task needs confirm=1"); return true; }
				const expected = url.searchParams.get("expectedUpdatedAt");
				const result = await s.edit({ id, action: "delete", ...(expected ? { expectedUpdatedAt: expected } : {}) });
				if (answerMiss(res, result)) return true;
				sendJson(res, 200, { ok: true, deleted: result?.deleted === true, id });
				return true;
			}
			sendError(res, 405, "method-not-allowed");
			return true;
		} catch (err) {
			answerThrown(res, err);
			return true;
		}
	};
}
