/**
 * T-357 (D127): the phone's camp companions on this computer (lib/companion-sessions.js, companion-scope.js). Paired
 * phones only. Under /api:
 *
 *   GET    /companions                     { items: [{ key, name, on, memories }] }: also ones a phone no longer knows
 *   POST   /companions/:key                { name?, callMe?, persona?, card?, others?, sessionId? }: switch her on,
 *                                          change her text, make that session hers
 *   DELETE /companions/:key[?memory=1]     switch her off; with memory=1 her memories go too → { removed }
 *   GET    /companions/:key/memory[?q=]    hers only, newest first
 *   POST   /companions/:key/memory         { text }: one the user added or copied over
 *   PATCH  /companions/:key/memory/:id     { text }
 *   DELETE /companions/:key/memory/:id
 *
 * Nothing here opens or creates the memory database before there is something to keep.
 */
import { readBody, sendError, sendJson } from "../http-util.js";
import { readCompanion } from "../companion-sessions.js";
import { companionScope } from "./companion-scope.js";

const MAX_TEXT = 1000;
const MAX_LISTED = 500;

export function createCompanionRoutes({ companions, getStore, turns, broadcast, logger }) {
	const item = (m) => ({ id: m.id, text: m.text, source: m.source, createdAt: m.createdAt, updatedAt: m.updatedAt });
	const json = async (req, res) => {
		try {
			const body = JSON.parse(await readBody(req));
			if (body && typeof body === "object" && !Array.isArray(body)) return body;
		} catch (err) {
			if (err?.status === 413) return void sendError(res, 413, "payload-too-large");
		}
		sendError(res, 400, "bad-request", "the body must be a JSON object");
	};
	const letGo = (sessions) => {
		for (const id of sessions) turns.drop(id); // what was said to her this turn must not land in the shared memories
	};

	async function route(req, res, url, rest, method) {
		if (rest === "/companions") {
			if (method !== "GET" && method !== "HEAD") return sendError(res, 405, "method-not-allowed");
			const counts = getStore({ create: false })?.companionCounts() ?? {};
			const on = companions.list();
			const keys = new Set([...on.map((c) => c.key), ...Object.keys(counts)]);
			return sendJson(res, 200, {
				items: [...keys].map((key) => ({ key, name: on.find((c) => c.key === key)?.name ?? "", on: on.some((c) => c.key === key), memories: counts[key] ?? 0 })),
			});
		}
		const m = /^\/companions\/([a-z0-9][a-z0-9-]{2,63})(?:\/(memory)(?:\/(\d{1,15}))?)?$/.exec(rest);
		if (!m) return sendError(res, 404, "not-found");
		const [, key, memory, id] = m;
		const scope = companionScope(key);

		if (!memory) {
			if (method === "POST") {
				const body = await json(req, res);
				if (!body) return;
				letGo(companions.set(key, readCompanion(body), body.sessionId));
				return sendJson(res, 200, { ok: true });
			}
			if (method !== "DELETE") return sendError(res, 405, "method-not-allowed");
			letGo(companions.remove(key));
			let removed = 0;
			if (url.searchParams.get("memory") === "1") {
				turns.dropScope(scope);
				removed = getStore({ create: false })?.removeScope(scope) ?? 0;
			}
			return sendJson(res, 200, { ok: true, removed });
		}

		if (id === undefined) {
			if (method === "GET" || method === "HEAD") {
				const store = getStore({ create: false });
				const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
				const all = store?.listVisible([scope]) ?? [];
				const items = q === "" ? all : all.filter((x) => x.text.toLowerCase().includes(q));
				// T-344: the same two words about the files as GET /api/memory says.
				if (store?.writeErrorOf()) store.flushArchive();
				const recovered = store?.recoveryOf() ?? undefined;
				const writeError = store?.writeErrorOf() ?? undefined;
				return sendJson(res, 200, { items: items.slice(0, MAX_LISTED).map(item), total: all.length, ...(recovered ? { recovered } : {}), ...(writeError ? { writeError } : {}) });
			}
			if (method !== "POST") return sendError(res, 405, "method-not-allowed");
		}
		// Nothing is written for a companion that is off, and no database is made for a refused request.
		if (method === "POST" && !companions.get(key)) return sendError(res, 409, "companion-off");
		const store = getStore({ create: method === "POST" });
		const row = id === undefined ? null : store?.get(Number(id));
		if (id !== undefined && row?.scope !== scope) return sendError(res, 404, "memory-not-found");
		if (method === "DELETE") {
			store.remove(row.id);
			broadcast({ type: "memory/changed" });
			return sendJson(res, 200, { ok: true });
		}
		if (method !== "POST" && method !== "PATCH") return sendError(res, 405, "method-not-allowed");
		const body = await json(req, res);
		if (!body) return;
		const text = typeof body.text === "string" ? body.text.trim() : "";
		if (text === "" || text.length > MAX_TEXT) return sendError(res, 400, "bad-request", `text must be 1–${MAX_TEXT} characters`);
		const saved = row ? store.edit(row.id, text) : store.add({ scope, text, source: "manual" });
		broadcast({ type: "memory/changed" });
		return sendJson(res, 200, { item: item(saved) });
	}

	return async (req, res, url, rest, method) => {
		try {
			await route(req, res, url, rest, method);
		} catch (err) {
			if (err?.status === 400) return sendError(res, 400, err.code, err.message);
			logger.warn(`mobile-remote: companion: ${err?.message ?? err}`);
			sendError(res, 503, "memory-unavailable", err?.message ?? String(err));
		}
	};
}
