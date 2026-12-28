/**
 * Search inside one conversation from the phone. Read-only, on demand, nothing stored.
 *
 * Why on the computer: the phone holds only the newest page of a long conversation. Paging the whole history to the
 * phone just to search it would move megabytes over the relay; the computer already reads the whole log to answer
 * every `/history` page, so it can match the text there and send back sequence numbers only.
 *
 * What is searched: the text of the person's own messages and of the agent's replies, exactly as `/history` sends it
 * (summarizeEvent), so a hit is always text the phone can show. Tool arguments, tool output and reasoning are not
 * searched. Matching is literal and case-insensitive.
 *
 * Route (under /api):
 *   GET /session-find?sessionId=<id>&q=<text>
 *     → { ok, sessionId, query, total, truncated, degraded?, hits: [{ seq, role: "user"|"assistant" }] }
 *       hits are oldest first; with more than MAX_HITS matches the newest ones are kept (truncated: true).
 *   400 bad-request, 404 session-not-found, 500 session-read-failed.
 */
import { MAX_QUERY } from "./host-session-search.js";
import { eventPages, hasPagedRead, indexOfSession } from "./session-pages.js";
import { sendError, sendJson } from "./http-util.js";
import { isTimelineRecord, summarizeEvent } from "./timeline.js";

export const MAX_HITS = 200;

const ROLES = { "user/message": "user", "assistant/message": "assistant" };

/** An incremental matcher: feed it pages of events (oldest first), then ask for the result. Keeps hits only. */
export function createFinder(query, max = MAX_HITS) {
	const needle = query.toLowerCase();
	const hits = [];
	let total = 0;
	return {
		add(events) {
			for (const event of events) {
				const role = ROLES[event?.type];
				if (!role || !Number.isSafeInteger(event.seq) || !isTimelineRecord(event)) continue;
				let data;
				try { data = summarizeEvent(event).data; } catch { continue; }
				// Injected context (plugins, instructions, tools) is shown folded, not as something the person said.
				if (role === "user" && data?.sourceKind !== undefined && data.sourceKind !== "user") continue;
				const text = typeof data?.text === "string" ? data.text : "";
				if (!text.toLowerCase().includes(needle)) continue;
				total += 1;
				hits.push({ seq: event.seq, role });
				if (hits.length > max) hits.shift();
			}
		},
		result: () => ({ total, truncated: total > hits.length, hits }),
	};
}

/** Hits in `events` (oldest first) for `query`; `total` counts every match, `hits` keeps the newest MAX_HITS. */
export function findInEvents(events, query, max = MAX_HITS) {
	const finder = createFinder(query, max);
	finder.add(events);
	return finder.result();
}

/** Search a dormant session page by page: only message rows are read, one page on the heap at a time. */
export async function findInDormantSession(svc, sessionId, query) {
	const all = await indexOfSession(svc, sessionId);
	if (!all.length) throw Object.assign(new Error("empty index"), { code: "empty-index" }); // unknown session: whole-log path classifies
	const index = all.filter((r) => ROLES[r.type]);
	const finder = createFinder(query);
	for await (const page of eventPages(svc, sessionId, { rows: index })) finder.add(page);
	return finder.result();
}

export function createSessionFindRoute({ sessions, query, eventsOf, loadDormantSession, logger }) {
	return async function handleSessionFind(req, res, rest, method, url) {
		if (rest !== "/session-find") return false;
		if (method !== "GET" && method !== "HEAD") { sendError(res, 405, "method-not-allowed"); return true; }
		const sessionId = url?.searchParams?.get("sessionId") ?? "";
		const q = String(url?.searchParams?.get("q") ?? "").trim();
		if (!sessionId) { sendError(res, 400, "bad-request", "missing sessionId"); return true; }
		if (!q || q.length > MAX_QUERY) { sendError(res, 400, "bad-request", `q must be 1..${MAX_QUERY} characters`); return true; }
		const registry = sessions();
		if (!registry) { sendError(res, 503, "sessions-unavailable"); return true; }
		const live = registry.get(sessionId);
		let events = live ? eventsOf(live) : null;
		let degraded = false;
		if (!events) {
			const svc = query();
			if (hasPagedRead(svc)) {
				try {
					const found = await findInDormantSession(svc, sessionId, q);
					sendJson(res, 200, { ok: true, sessionId, query: q, ...found });
					return true;
				} catch (err) {
					logger?.warn?.(`mobile-remote: paged session find ${sessionId}: ${err?.code ?? "unreadable"}; reading the whole log`);
				}
			}
			if (svc?.readSession) {
				const loaded = await loadDormantSession(svc, sessionId);
				if (loaded.ok) {
					events = loaded.snapshot.events ?? [];
					degraded = loaded.degraded === true;
				} else if (!loaded.notFound) {
					logger?.warn?.(`mobile-remote: session find read ${sessionId}: ${loaded.error?.code ?? "unreadable"}`);
					sendError(res, 500, "session-read-failed", "the conversation could not be read on this computer");
					return true;
				}
			}
		}
		if (!events) { sendError(res, 404, "session-not-found"); return true; }
		sendJson(res, 200, { ok: true, sessionId, query: q, ...(degraded ? { degraded: true } : {}), ...findInEvents(events, q) });
		return true;
	};
}
