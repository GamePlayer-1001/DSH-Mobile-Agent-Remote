/**
 * Reminders the user sets (T-32): the "promises and reminders coming due" material of the
 * proactive scheduler (plan §5.7), which also delivers them with proactive messages off (T-179).
 * A small JSON file on this PC, `<state dir>/reminders.json`.
 *
 * Routes (under /m/api):
 *   GET    /reminders               list, soonest first (done ones last)
 *   POST   /reminders               add { text, dueAt (ms), sessionId? }
 *   PATCH  /reminders/:id           { done: true | false }
 *   DELETE /reminders/:id           delete (for real: the file is rewritten without it)
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBody, sendError, sendJson } from "./http-util.js";

export const MAX_REMINDER_TEXT = 500;
export const MAX_REMINDERS = 500;
const YEAR_MS = 366 * 24 * 60 * 60_000;

/**
 * @param {{dir: string, now?: () => number}} e
 */
export function createReminderStore({ dir, now = () => Date.now() }) {
	const file = join(dir, "reminders.json");
	let cache = null;

	const load = () => {
		if (cache) return cache;
		try {
			const raw = JSON.parse(readFileSync(file, "utf8"));
			cache = Array.isArray(raw?.items)
				? raw.items.filter((r) => r && typeof r.id === "string" && typeof r.text === "string" && Number.isFinite(r.dueAt))
				: [];
		} catch {
			cache = [];
		}
		return cache;
	};
	const save = (items) => {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = `${file}.tmp`;
		writeFileSync(tmp, JSON.stringify({ items }, null, 2), { mode: 0o600 });
		renameSync(tmp, file);
		cache = items;
	};
	const sorted = (items) =>
		[...items].sort((a, b) => (a.doneAt ? 1 : 0) - (b.doneAt ? 1 : 0) || a.dueAt - b.dueAt);

	return {
		file,
		list: () => sorted(load()).map((r) => ({ ...r })),
		get: (id) => load().find((r) => r.id === id) ?? null,
		/** Throws with `code: "bad-reminder"` on invalid input. */
		add({ text, dueAt, sessionId }) {
			const clean = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
			const bad = (detail) => Object.assign(new Error(detail), { code: "bad-reminder" });
			if (clean === "") throw bad("text 不能为空 / text is required");
			if (clean.length > MAX_REMINDER_TEXT) throw bad(`text 超过 ${MAX_REMINDER_TEXT} 字符 / text is too long`);
			if (!Number.isFinite(dueAt) || Math.abs(dueAt - now()) > YEAR_MS) throw bad("dueAt 必须是一年以内的毫秒时间戳 / dueAt must be a timestamp within a year");
			if (sessionId !== undefined && sessionId !== null && typeof sessionId !== "string") throw bad("sessionId 必须是字符串 / sessionId must be a string");
			const items = load();
			if (items.length >= MAX_REMINDERS) throw bad(`最多 ${MAX_REMINDERS} 条提醒 / at most ${MAX_REMINDERS} reminders`);
			const item = { id: randomUUID(), text: clean, dueAt, ...(sessionId ? { sessionId } : {}), createdAt: now() };
			save([...items, item]);
			return { ...item };
		},
		setDone(id, done) {
			const items = load();
			const at = items.findIndex((r) => r.id === id);
			if (at === -1) return null;
			const next = { ...items[at] };
			if (done) next.doneAt = now();
			else delete next.doneAt;
			save(items.map((r, i) => (i === at ? next : r)));
			return { ...next };
		},
		remove(id) {
			const items = load();
			if (!items.some((r) => r.id === id)) return false;
			save(items.filter((r) => r.id !== id));
			return true;
		},
	};
}

/** HTTP routes for a reminder store. Returns true when it answered the request. */
export function createReminderRoutes({ store }) {
	return async function handleReminders(req, res, rest, method) {
		if (rest === "/reminders") {
			if (method === "GET" || method === "HEAD") {
				sendJson(res, 200, { ok: true, items: store().list() });
				return true;
			}
			if (method === "POST") {
				let body;
				try {
					body = JSON.parse(await readBody(req));
				} catch {
					sendError(res, 400, "bad-request", "请求体不是合法 JSON");
					return true;
				}
				try {
					sendJson(res, 200, { ok: true, item: store().add(body ?? {}) });
				} catch (err) {
					sendError(res, 400, err?.code ?? "bad-reminder", err?.message ?? "invalid reminder");
				}
				return true;
			}
			sendError(res, 405, "method-not-allowed");
			return true;
		}
		const m = /^\/reminders\/([A-Za-z0-9-]{1,64})$/.exec(rest);
		if (!m) return false;
		const id = m[1];
		if (method === "DELETE") {
			if (!store().remove(id)) sendError(res, 404, "reminder-not-found");
			else sendJson(res, 200, { ok: true });
			return true;
		}
		if (method === "PATCH") {
			let body;
			try {
				body = JSON.parse(await readBody(req));
			} catch {
				sendError(res, 400, "bad-request", "请求体不是合法 JSON");
				return true;
			}
			if (typeof body?.done !== "boolean") {
				sendError(res, 400, "bad-request", "done 必须是 true / false");
				return true;
			}
			const item = store().setDone(id, body.done);
			if (!item) sendError(res, 404, "reminder-not-found");
			else sendJson(res, 200, { ok: true, item });
			return true;
		}
		sendError(res, 405, "method-not-allowed");
		return true;
	};
}
