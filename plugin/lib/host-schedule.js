/**
 * Scheduled tasks from the phone (plan appendix D, #12): the DSH host's own Schedule service.
 *
 * What the host exposes. `@deepseek-ai/dsh-schedule` registers `ctx.schedule` (ScheduleService) in the standard
 * bundle; there are two shapes, told apart by the service's methods (never by the version string):
 *
 * Task API (0.2.2-rc.5, 0.2.3-alpha, 0.3, 0.4; checked 2026-11-25 and 2026-12-28): the methods the desktop
 * "Automation tasks" page uses:
 *   catalog()                         every task, active first
 *   view({ id })                      one task, or { code: 'schedule_not_found' }
 *   history({ id, limit ≤ 100 })      saved delivery receipts, newest first
 *   edit({ id, action: 'update', patch: { title, prompt, timing, target, active }, expectedUpdatedAt })
 *   edit({ id, action: 'delete', expectedUpdatedAt })
 *   run({ id })                       deliver once now
 * A stale `expectedUpdatedAt` returns { code: 'schedule_conflict' } and changes nothing.
 *
 * Session API (0.2.1-rc.2, checked 2026-12-28): every task is bound to the conversation it was made in, and the
 * methods take that binding:
 *   catalog()                                  every task with its `sessionId`, status active | inactive
 *   history({ sessionId, id, limit ≤ 100 })     saved delivery receipts
 *   update({ sessionId, id, expected, change?, title?, prompt? })
 *                                              `expected` is the complete stored record (compare-and-update);
 *                                              `change` is at | every | daily | weekly | cron (no `after`);
 *                                              { code: schedule_conflict | schedule_ended | schedule_not_found }
 *   delete({ sessionId, id })                  → { deleted }
 * There is no pause / resume (an inactive task is one that ended), no "run now" and no other destination. The
 * phone therefore gets, per task, `supports: { pause, run, target, edit }` and hides what the computer cannot do;
 * "once, after N minutes" is sent as the absolute instant (`at`). That host has no revision stamp, so each task
 * carries `revision` (a hash of the stored record) and the phone sends it back as `expectedRevision`: a task that
 * changed on the computer since the phone read it is refused with 409 schedule-conflict, as on the newer hosts.
 *
 * Invalid input throws ScheduleInputError (`.code`: invalid_rule, invalid_prompt, …) or, on the session API, comes
 * back as { code, message }; both answer 400 schedule-invalid.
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
 *   PATCH  /schedules/<id>               body { title?, prompt?, active?, timing?, target?, expectedUpdatedAt?,
 *                                        expectedRevision? } → { ok, item }
 *   DELETE /schedules/<id>?confirm=1&expectedUpdatedAt=…&expectedRevision=…   → { ok, deleted: true }
 *   POST   /schedules/<id>/run           → { ok, item } or 409 schedule-execution-pending
 * A host without the service answers 503 `schedule-unavailable` (the app says "this computer's DSH has no
 * scheduled tasks", not "update the plugin"). An action that host cannot do answers 501 `schedule-unsupported`
 * (only an app from before `supports` asks for one).
 */
import { createHash } from "node:crypto";
import { readBody, sendError, sendJson } from "./http-util.js";

/** Feature name in /bootstrap `features` (shared with the app's PluginFeature.schedules). */

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TITLE_MAX = 120; // the host's own limit
const PROMPT_MAX = 32 * 1024;
const HISTORY_LIMIT = 20;
const PROMPT_VIEW_MAX = 16 * 1024;
const REVISION_RE = /^[a-f0-9]{16}$/;

const str = (v) => (typeof v === "string" ? v : undefined);
const clamp = (s, max) => (typeof s === "string" && s.length > max ? `${s.slice(0, max)}…` : s);

/** What the phone may do with a task on a host with the task API (0.2.2-rc.5 and later): everything. */
export const TASK_API_SUPPORTS = Object.freeze({ pause: true, run: true, target: true, edit: true });

/**
 * The fields of one host catalog entry the phone shows (no involvedSessionIds, no delivery internals).
 * `supports` (what the computer can do with it) defaults to everything; the session API passes its own.
 */
export function scheduleView(entry, { supports = TASK_API_SUPPORTS, revision } = {}) {
	if (!entry || typeof entry !== "object" || typeof entry.id !== "string") return null;
	// The session API (0.2.1) has no target object: the task is bound to the conversation it was made in.
	const target = entry.target && typeof entry.target === "object"
		? { kind: str(entry.target.kind) ?? "unknown", ...(str(entry.target.sessionId) ? { sessionId: entry.target.sessionId } : {}) }
		: str(entry.sessionId) ? { kind: "session", sessionId: entry.sessionId } : null;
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
		// The session API's "inactive" is a task that will not run again: there is no pause on that host.
		status: ["active", "paused", "ended"].includes(entry.status) ? entry.status : entry.status === "inactive" ? "ended" : "unknown",
		timing,
		// For active tasks this is the next occurrence; for ended one-shot tasks, the one that ran.
		nextAt: str(entry.scheduledAt) ?? null,
		createdAt: str(entry.createdAt) ?? null,
		updatedAt: str(entry.updatedAt) ?? null,
		running: entry.executionActive === true,
		target,
		lastDelivery: last,
		supports: { ...supports },
		...(revision ? { revision } : {}),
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
	if (t.kind === "session") {
		if (typeof t.sessionId !== "string" || !ID_RE.test(t.sessionId)) return { error: "target.sessionId is not valid" };
		return { target: { kind: "session", sessionId: t.sessionId } };
	}
	if (t.kind === "new_once" || t.kind === "new") {
		const create = {};
		if (typeof t.cwd === "string" && t.cwd && t.cwd.length <= 1024) create.cwd = t.cwd;
		return { target: { kind: t.kind, ...(Object.keys(create).length ? { create } : {}) } };
	}
	return { error: "target.kind is not one the phone can set" };
}

/** Validate the phone's PATCH body into a host patch. Returns { patch } or { error }. */
export function schedulePatchOf(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "body must be an object" };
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
	const revision = body.expectedRevision;
	if (revision !== undefined && revision !== null && (typeof revision !== "string" || !REVISION_RE.test(revision))) return { error: "expectedRevision is not valid" };
	return { patch, expectedUpdatedAt: expected, ...(revision ? { expectedRevision: revision } : {}) };
}

/** Map a host result code / thrown input error to an HTTP answer. Returns true when it answered. */
function answerMiss(res, result) {
	if (result?.code === "schedule_not_found") { sendError(res, 404, "schedule-not-found"); return true; }
	if (result?.code === "schedule_conflict") { sendError(res, 409, "schedule-conflict", "the task changed on the computer; reload it"); return true; }
	if (result?.code === "schedule_execution_pending") { sendError(res, 409, "schedule-execution-pending", "this task is already being delivered"); return true; }
	if (result?.code === "schedule_ended") { sendError(res, 409, "schedule-ended", "this task has ended; it can only be deleted"); return true; }
	// The session API returns its input refusals (invalid_rule, subagent_session, …) instead of throwing them.
	if (typeof result?.code === "string" && /^[a-z_]+$/.test(result.code) && typeof result.message === "string") {
		sendError(res, 400, "schedule-invalid", `${result.code}: ${result.message}`.slice(0, 300));
		return true;
	}
	return false;
}
class Unsupported extends Error {}
const unsupported = (what) => { throw new Unsupported(`this computer's DSH cannot ${what} a scheduled task; it can change the title, instruction and time, or delete it`); };
function answerThrown(res, err) {
	if (err instanceof Unsupported) return sendError(res, 501, "schedule-unsupported", err.message);
	const code = typeof err?.code === "string" ? err.code : undefined;
	// ScheduleInputError (in-process) or RemoteError schedule/input-invalid (details.code).
	const inputCode = code && code !== "schedule/input-invalid" ? code : err?.details?.code;
	if (inputCode && /^[a-z_]+$/.test(inputCode)) return sendError(res, 400, "schedule-invalid", `${inputCode}: ${String(err?.message ?? "")}`.slice(0, 300));
	return sendError(res, 500, "schedule-failed", String(err?.message ?? err).slice(0, 300));
}

/** The keys of a stored record on the session API: its catalog entry minus the binding and delivery fields. */
const CATALOG_ONLY = new Set(["sessionId", "status", "lastDelivery"]);
const storedRecord = (entry) => Object.fromEntries(Object.entries(entry).filter(([k]) => !CATALOG_ONLY.has(k)));
/** A stable fingerprint of one task as the session API stores it (that host has no revision stamp of its own). */
export function scheduleRevision(entry) {
	const record = storedRecord(entry);
	const canonical = JSON.stringify(Object.keys(record).sort().map((k) => [k, record[k]]));
	return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/** The task API (0.2.2-rc.5 and later): the host's own human-caller methods, as before. */
function taskApi(s) {
	const supports = { ...TASK_API_SUPPORTS, run: typeof s.run === "function" };
	const view = (entry) => scheduleView(entry, { supports });
	return {
		view,
		catalog: () => s.catalog(),
		read: (id) => s.view({ id }),
		history: (id, limit) => s.history({ id, limit }),
		update: (id, patch, { expectedUpdatedAt }) => s.edit({ id, action: "update", patch, ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}) }),
		remove: (id, { expectedUpdatedAt }) => s.edit({ id, action: "delete", ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}) }),
		run: (id) => (supports.run ? s.run({ id }) : unsupported("run")),
	};
}

/**
 * The session API (0.2.1-rc.2): every call names the task's conversation, which the phone never has to know; it is
 * read from the catalog. A missing task answers schedule_not_found as the task API does.
 */
function sessionApi(s) {
	const supportsOf = (entry) => ({ pause: false, run: false, target: false, edit: entry?.status === "active" });
	const view = (entry) => scheduleView(entry, { supports: supportsOf(entry), revision: scheduleRevision(entry) });
	const find = async (id) => (await s.catalog()).find((e) => e?.id === id);
	const notFound = (id) => ({ id, code: "schedule_not_found" });
	const stale = (entry, expectedRevision) => expectedRevision !== undefined && expectedRevision !== scheduleRevision(entry);
	return {
		view,
		catalog: () => s.catalog(),
		read: async (id) => (await find(id)) ?? notFound(id),
		history: async (id, limit) => {
			const entry = await find(id);
			return entry ? s.history({ sessionId: entry.sessionId, id, limit }) : notFound(id);
		},
		update: async (id, patch, { expectedRevision }) => {
			const entry = await find(id);
			if (!entry) return notFound(id);
			if (patch.target !== undefined) unsupported("change the destination of");
			if (patch.active === false || (patch.active === true && entry.status !== "active")) unsupported(patch.active ? "resume" : "pause");
			if (stale(entry, expectedRevision)) return { id, code: "schedule_conflict" };
			let change = patch.timing;
			// No "after" on this host: the same moment, as an absolute instant.
			if (change?.kind === "after") change = { kind: "at", at: new Date(Date.now() + change.after_seconds * 1000).toISOString() };
			if (change === undefined && patch.title === undefined && patch.prompt === undefined) return entry; // only `active: true` on an active task
			const result = await s.update({
				sessionId: entry.sessionId, id, expected: storedRecord(entry),
				...(change ? { change } : {}), ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
			});
			if (!result?.record) return result;
			return (await find(id)) ?? { ...entry, ...result.record };
		},
		remove: async (id, { expectedRevision }) => {
			const entry = await find(id);
			if (!entry) return notFound(id);
			if (stale(entry, expectedRevision)) return { id, code: "schedule_conflict" };
			return s.delete({ sessionId: entry.sessionId, id });
		},
		run: () => unsupported("run"),
	};
}

/** The host's Schedule service as one of the two APIs, or undefined when it has neither. */
export function scheduleApiOf(s) {
	if (!s || typeof s.catalog !== "function") return undefined;
	if (typeof s.view === "function" && typeof s.edit === "function") return taskApi(s);
	if (typeof s.update === "function" && typeof s.delete === "function" && typeof s.history === "function") return sessionApi(s);
	return undefined;
}

/**
 * @param {{ service: () => any, logger?: any }} deps `service()` returns the host's ctx.schedule or undefined.
 */
export function createScheduleRoutes({ service, logger }) {
	const svc = () => {
		try {
			return scheduleApiOf(service());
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
				const items = (Array.isArray(entries) ? entries : []).map((e) => s.view(e)).filter(Boolean);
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
				const result = await s.run(id);
				if (answerMiss(res, result)) return true;
				sendJson(res, 200, { ok: true, item: s.view(result) });
				return true;
			}
			if (method === "GET" || method === "HEAD") {
				const result = await s.read(id);
				if (answerMiss(res, result)) return true;
				let history = [];
				try {
					const page = await s.history(id, HISTORY_LIMIT);
					if (Array.isArray(page?.records)) history = page.records.map(receiptView);
				} catch (err) {
					logger?.debug?.(`mobile-remote: schedule history ${id}: ${err?.message ?? err}`);
				}
				sendJson(res, 200, { ok: true, item: s.view(result), history });
				return true;
			}
			if (method === "PATCH") {
				const body = await readJsonBody(req, res);
				if (body === undefined) return true;
				const parsed = schedulePatchOf(body);
				if (parsed.error) { sendError(res, 400, "bad-request", parsed.error); return true; }
				const result = await s.update(id, parsed.patch, parsed);
				if (answerMiss(res, result)) return true;
				sendJson(res, 200, { ok: true, item: s.view(result) });
				return true;
			}
			if (method === "DELETE") {
				// The phone asks the user first; the flag keeps a stray request from deleting anything.
				if (url?.searchParams?.get("confirm") !== "1") { sendError(res, 400, "confirmation-required", "deleting a task needs confirm=1"); return true; }
				const expectedUpdatedAt = url.searchParams.get("expectedUpdatedAt") || undefined;
				const rev = url.searchParams.get("expectedRevision");
				if (rev && !REVISION_RE.test(rev)) { sendError(res, 400, "bad-request", "expectedRevision is not valid"); return true; }
				const result = await s.remove(id, { expectedUpdatedAt, ...(rev ? { expectedRevision: rev } : {}) });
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
