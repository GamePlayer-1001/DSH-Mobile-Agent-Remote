/**
 * Search session history from the phone (plan appendix D #8). Read-only, on demand, nothing stored.
 *
 * The host owns the history and its search (`ctx.sessionQuery`, @deepseek-ai/dsh-session-query, checked on
 * DSH 0.2.2-rc.5): the phone sends a query, the PC asks DSH and answers with session ids and one short snippet
 * per session. The plugin keeps no copy and no index of conversation text.
 *
 * Two ways to search, in this order:
 *   1. `searchSessions({query, limit})` — ranked full-text search (the SQLite FTS5 backend). DSH may ship it
 *      switched off (`openAt: never` → SESSION_QUERY_SEARCH_DISABLED), and it matches tokens, not substrings.
 *   2. Fallback: `listSessions()` newest first, then `filterEvents(id, [{kind:'text', text}])` per session —
 *      DSH's literal, case-insensitive scan of each event's semantic text. Bounded: at most SCAN_SESSIONS
 *      sessions, SCAN_CONCURRENCY at a time, SCAN_BUDGET_MS in all; `partial: true` when it stopped early, and
 *      (T-137) `next`, a cursor the phone sends back as `cursor=` to go on from the first session not searched.
 *
 * T-137: the Agent Hub's sessions (`acp:<agent>:<id>`) are not DSH's, so neither way sees them. `agentSearch` adds the
 * message text the Hub already holds (open sessions and its few recent history reads, lib/acp/hub.js
 * `searchHistory`); it starts no agent. Only on a first page (no cursor).
 *
 * Route (under /api):
 *   GET /session-search?q=<text>&limit=<1..30>[&cursor=<next>]
 *     → { ok, query, mode: "index" | "scan" | "agents", partial, next: string | null, hits: [{ id, snippet, at }] }
 *   400 bad-request (empty or > 200 characters, or a cursor that is not one), 503 session-search-unavailable (no
 *   sessionQuery service and no Agent Hub).
 */
import { sendError, sendJson } from "./http-util.js";

/** Feature name in /bootstrap `features` (the app's PluginFeature.sessionSearch). */

export const MAX_QUERY = 200;
export const MAX_LIMIT = 30;
export const SNIPPET_MAX = 160;
export const SCAN_SESSIONS = 80;
export const SCAN_CONCURRENCY = 4;
export const SCAN_BUDGET_MS = 4000;
const INDEX_TIMEOUT_MS = 5000;

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/**
 * A window of `text` around the first case-insensitive occurrence of `query` (or of its first word), at most
 * `max` characters, with "…" where it was cut. Falls back to the start of the text when nothing matches literally
 * (full-text hits can match a stemmed token).
 */
export function snippetAround(text, query, max = SNIPPET_MAX) {
	const t = oneLine(text);
	if (!t) return "";
	if (t.length <= max) return t;
	// T-83: searched in `t` itself, not in `t.toLowerCase()`, whose length can differ ("İ" lower-cases to two code
	// units), which shifted the window off the match.
	const q = oneLine(query);
	const find = (needle) => t.search(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu"));
	let at = q ? find(q) : -1;
	if (at < 0 && q) {
		const first = q.split(" ").find(Boolean);
		if (first) at = find(first);
	}
	if (at < 0) return `${t.slice(0, max - 1)}…`;
	const lead = Math.floor((max - Math.min(q.length, max)) / 3);
	let start = Math.max(0, at - lead);
	let end = Math.min(t.length, start + max);
	start = Math.max(0, end - max);
	return `${start > 0 ? "…" : ""}${t.slice(start, end)}${end < t.length ? "…" : ""}`;
}

const isDisabled = (err) => err?.code === "SESSION_QUERY_SEARCH_DISABLED" || /SEARCH_DISABLED/.test(String(err?.message ?? ""));

/** A scan cursor: where the next page starts (`offset`), and the session found there (`id`, so a list that grew at the
 * top since still continues at the same session). Opaque to the phone. */
const SCAN_CURSOR = /^scan:(\d{1,6}):(.{1,300})$/su;
const scanCursor = (offset, id) => `scan:${offset}:${id}`;

export function createSessionSearchRoutes({ service, agentSearch, logger, now = () => Date.now() }) {
	const get = (fn) => {
		try { return fn(); } catch { return undefined; }
	};

	async function viaIndex(svc, query, limit) {
		const page = await svc.searchSessions({ query, limit }, { signal: AbortSignal.timeout(INDEX_TIMEOUT_MS) });
		const hits = [];
		for (const hit of Array.isArray(page?.items) ? page.items : []) {
			const id = hit?.header?.id;
			if (typeof id !== "string" || !id) continue;
			hits.push({
				id,
				snippet: snippetAround(hit.bestMatch?.snippet ?? "", query),
				at: Number.isFinite(hit.bestMatch?.time) ? hit.bestMatch.time : null,
			});
		}
		// The index's own cursor is not passed on: its request shape for one is not checked against DSH (T-137).
		return { mode: "index", partial: Boolean(page?.nextCursor), next: null, hits };
	}

	async function viaScan(svc, query, limit, cursor) {
		const started = now();
		const records = await svc.listSessions(AbortSignal.timeout(SCAN_BUDGET_MS));
		const ids = (Array.isArray(records) ? records : [])
			.map((r) => r?.header?.id)
			.filter((id) => typeof id === "string" && id);
		// T-137: go on from the cursor's session; where it is gone, from its position.
		let from = 0;
		if (cursor) {
			const at = ids.indexOf(cursor.id);
			from = at >= 0 ? at : Math.min(cursor.offset, ids.length);
		}
		const queue = ids.slice(from, from + SCAN_SESSIONS).map((id, i) => ({ id, i: from + i }));
		const done = new Set(); // positions searched to the end (a hit or none)
		let partial = ids.length > from + queue.length;
		const found = new Map(); // id -> hit, kept in corpus (newest-first) order below
		// T-83: the budget was checked only between calls, so one slow session held the request (9 s seen). Each call
		// now gets what is left of the budget; a call still running then is abandoned (its answer is ignored).
		const TIMED_OUT = Symbol("timed-out");
		const within = (promise, ms) => {
			let timer;
			return Promise.race([promise, new Promise((r) => { timer = setTimeout(() => r(TIMED_OUT), Math.max(0, ms)); })]).finally(() => clearTimeout(timer));
		};
		const worker = async () => {
			while (queue.length > 0 && found.size < limit) {
				const left = SCAN_BUDGET_MS - (now() - started);
				if (left <= 0) { partial = true; return; }
				const { id, i } = queue.shift();
				try {
					const docs = await within(svc.filterEvents(id, [{ kind: "text", text: query }]), left);
					if (docs === TIMED_OUT) { partial = true; return; }
					if (Array.isArray(docs) && docs.length > 0) {
						const last = docs[docs.length - 1];
						found.set(id, { id, snippet: snippetAround(last?.text ?? "", query), at: Number.isFinite(last?.time) ? last.time : null });
					}
				} catch (err) {
					logger?.debug?.(`mobile-remote: session search scan ${id}: ${err?.message ?? err}`);
				}
				done.add(i);
			}
			if (queue.length > 0) partial = true;
		};
		await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, worker));
		const hits = ids.filter((id) => found.has(id)).map((id) => found.get(id)).slice(0, limit);
		// The next page starts at the first session not searched to the end (one abandoned mid-call comes again; a hit
		// past it may come again too, the phone keeps one per session).
		let first = from;
		while (first < ids.length && done.has(first)) first++;
		const next = partial && first < ids.length ? scanCursor(first, ids[first]) : null;
		return { mode: "scan", partial: next !== null, next, hits };
	}

	/** The Agent Hub's hits (T-137); never fails the request. */
	function viaAgents(req, query, limit) {
		try {
			const found = agentSearch?.(req, query, limit);
			return (Array.isArray(found) ? found : [])
				.filter((h) => typeof h?.id === "string" && h.id)
				.map((h) => ({ id: h.id, snippet: snippetAround(h.text ?? "", query), at: Number.isFinite(h.at) ? h.at : null }));
		} catch (err) {
			logger?.debug?.(`mobile-remote: session search agents: ${err?.message ?? err}`);
			return [];
		}
	}

	return async function handleSessionSearch(req, res, rest, method, url) {
		if (rest !== "/session-search") return false;
		if (method !== "GET" && method !== "HEAD") { sendError(res, 405, "method-not-allowed"); return true; }
		const query = oneLine(url?.searchParams?.get("q") ?? "");
		if (!query || query.length > MAX_QUERY) { sendError(res, 400, "bad-request", `q must be 1..${MAX_QUERY} characters`); return true; }
		const limitRaw = Number.parseInt(url?.searchParams?.get("limit") ?? "", 10);
		const limit = Number.isFinite(limitRaw) ? Math.min(MAX_LIMIT, Math.max(1, limitRaw)) : 20;
		const cursorRaw = url?.searchParams?.get("cursor") ?? "";
		const m = cursorRaw ? SCAN_CURSOR.exec(cursorRaw) : null;
		if (cursorRaw && !m) { sendError(res, 400, "bad-request", "cursor is not one this computer gave"); return true; }
		const cursor = m ? { offset: Number(m[1]), id: m[2] } : null;
		const svc = get(service);
		const canIndex = typeof svc?.searchSessions === "function";
		const canScan = typeof svc?.listSessions === "function" && typeof svc?.filterEvents === "function";
		// T-137: the Agent Hub's held histories, on a first page only (a continuation is DSH's scan alone).
		const agentHits = cursor ? [] : viaAgents(req, query, limit);
		if (!canIndex && !canScan) {
			if (agentSearch && !cursor) {
				sendJson(res, 200, { ok: true, query, mode: "agents", partial: false, next: null, hits: agentHits });
				return true;
			}
			sendError(res, 503, "session-search-unavailable", "this computer's DSH does not offer session search");
			return true;
		}
		let result = null;
		if (cursor) {
			// A continuation is always the scan's (only it gives a cursor).
			if (!canScan) { sendError(res, 400, "bad-request", "nothing to continue"); return true; }
			try {
				result = await viaScan(svc, query, limit, cursor);
			} catch (err) {
				logger?.warn?.(`mobile-remote: session search failed: ${err?.message ?? err}`);
				sendError(res, 503, "session-search-unavailable", "session search failed on this computer");
				return true;
			}
		}
		if (!result && canIndex) {
			try {
				result = await viaIndex(svc, query, limit);
			} catch (err) {
				if (!isDisabled(err)) logger?.debug?.(`mobile-remote: session search index: ${err?.message ?? err}`);
			}
		}
		if (!result && canScan) {
			try {
				result = await viaScan(svc, query, limit);
			} catch (err) {
				logger?.warn?.(`mobile-remote: session search failed: ${err?.message ?? err}`);
				sendError(res, 503, "session-search-unavailable", "session search failed on this computer");
				return true;
			}
		}
		if (!result) {
			sendError(res, 503, "session-search-unavailable", "full-text search is switched off in this computer's DSH");
			return true;
		}
		sendJson(res, 200, { ok: true, query, ...result, hits: [...result.hits, ...agentHits] });
		return true;
	};
}
