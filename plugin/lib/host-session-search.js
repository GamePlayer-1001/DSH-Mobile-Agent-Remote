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
 * T-218:
 *   - DSH's index tokenizes with FTS5 `unicode61` (checked in @deepseek-ai/dsh-session-query-sqlite 0.0.1-rc.1), which
 *     keeps a run of Chinese, Japanese, Korean or Thai letters as ONE token: "测试" is not found inside "我们来测试一下".
 *     A query with such letters therefore also runs the scan and merges its hits after the index's (mode "index+scan").
 *   - Every hit says where it matched: `role` "user" (the person's own question), "assistant" (a reply) or "other"
 *     (a tool call or result). `in=questions` searches the person's own messages only (DSH event type
 *     "user/message"), and the answer echoes `filter: "questions"` so the phone knows it was applied.
 *   - The Agent Hub's hits are paged too: the cursor carries where they stopped, so agent sessions are still found on
 *     the pages after the first (before, only the first page had them, at most `limit`).
 *
 * Route (under /api):
 *   GET /session-search?q=<text>&limit=<1..30>[&in=questions][&cursor=<next>]
 *     → { ok, query, filter: "all" | "questions", mode: "index" | "scan" | "index+scan" | "agents", partial,
 *         next: string | null, hits: [{ id, snippet, at, role: "user" | "assistant" | "other" }] }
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

/** Letters that FTS5 `unicode61` does not split into words (T-218): Han, kana, Hangul, Thai and the like. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** Whether DSH's word index can miss `query` inside a sentence, so the scan has to look too (T-218). */
export const indexMissesInWords = (query) => UNSPACED.test(String(query ?? ""));

/** Where a hit matched (T-218), from DSH's event type. */
export function roleOf(type) {
	if (type === "user/message") return "user";
	if (type === "assistant/message") return "assistant";
	return "other";
}

const QUESTIONS = [{ kind: "type", values: ["user/message"] }];

const isDisabled = (err) => err?.code === "SESSION_QUERY_SEARCH_DISABLED" || /SEARCH_DISABLED/.test(String(err?.message ?? ""));

/** A scan cursor: where the next page starts (`offset`), and the session found there (`id`, so a list that grew at the
 * top since still continues at the same session). Opaque to the phone. */
const SCAN_CURSOR = /^scan:(\d{1,6}):(.{1,300})$/su;
const scanCursor = (offset, id) => `scan:${offset}:${id}`;
/** T-218: the cursor of a page, `v2:<agent hits already sent, or "-" when none are left>:<scan cursor or "">`. An old
 * plain scan cursor still reads (no agent hits after it, as before). */
const PAGE_CURSOR = /^v2:(\d{1,6}|-):(.{0,320})$/su;
export function parseCursor(raw) {
	if (!raw) return null;
	const old = SCAN_CURSOR.exec(raw);
	if (old) return { agents: null, scan: { offset: Number(old[1]), id: old[2] } };
	const m = PAGE_CURSOR.exec(raw);
	if (!m) return undefined;
	let scan = null;
	if (m[2]) {
		const sm = SCAN_CURSOR.exec(m[2]);
		if (!sm) return undefined;
		scan = { offset: Number(sm[1]), id: sm[2] };
	}
	const agents = m[1] === "-" ? null : Number(m[1]);
	if (agents === null && !scan) return undefined;
	return { agents, scan };
}
const pageCursor = (agents, scan) => (agents === null && !scan ? null : `v2:${agents === null ? "-" : agents}:${scan ?? ""}`);

export function createSessionSearchRoutes({ service, agentSearch, logger, now = () => Date.now() }) {
	const get = (fn) => {
		try { return fn(); } catch { return undefined; }
	};

	async function viaIndex(svc, query, limit, questions) {
		const request = questions ? { query, limit, eventFilters: QUESTIONS } : { query, limit };
		const page = await svc.searchSessions(request, { signal: AbortSignal.timeout(INDEX_TIMEOUT_MS) });
		const hits = [];
		for (const hit of Array.isArray(page?.items) ? page.items : []) {
			const id = hit?.header?.id;
			if (typeof id !== "string" || !id) continue;
			const role = roleOf(hit.bestMatch?.type);
			if (questions && role !== "user") continue;
			hits.push({
				id,
				snippet: snippetAround(hit.bestMatch?.snippet ?? "", query),
				at: Number.isFinite(hit.bestMatch?.time) ? hit.bestMatch.time : null,
				role,
			});
		}
		// The index's own cursor is not passed on: its request shape for one is not checked against DSH (T-137).
		return { mode: "index", partial: Boolean(page?.nextCursor), next: null, hits };
	}

	async function viaScan(svc, query, limit, cursor, questions) {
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
					const filters = [{ kind: "text", text: query }, ...(questions ? QUESTIONS : [])];
					const answer = await within(svc.filterEvents(id, filters), left);
					if (answer === TIMED_OUT) { partial = true; return; }
					const docs = (Array.isArray(answer) ? answer : []).filter((d) => !questions || roleOf(d?.type) === "user");
					if (docs.length > 0) {
						const last = docs[docs.length - 1];
						found.set(id, { id, snippet: snippetAround(last?.text ?? "", query), at: Number.isFinite(last?.time) ? last.time : null, role: roleOf(last?.type) });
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
		// `next` here is the scan's own cursor; the route wraps it in the page cursor.
		return { mode: "scan", partial: next !== null, next, hits };
	}

	/** The Agent Hub's hits (T-137) from `from` on, at most `limit`, and where the next page starts (null: none
	 * left). T-218: paged, so agent sessions are found past the first page. Never fails the request. */
	function viaAgents(req, query, limit, from, questions) {
		try {
			const found = agentSearch?.(req, query, from + limit + 1, { questions });
			const all = (Array.isArray(found) ? found : [])
				.filter((h) => typeof h?.id === "string" && h.id)
				.filter((h) => !questions || h.role === "user");
			const hits = all.slice(from, from + limit).map((h) => ({
				id: h.id,
				snippet: snippetAround(h.text ?? "", query),
				at: Number.isFinite(h.at) ? h.at : null,
				role: h.role === "user" || h.role === "assistant" ? h.role : "other",
			}));
			return { hits, next: all.length > from + limit ? from + limit : null };
		} catch (err) {
			logger?.debug?.(`mobile-remote: session search agents: ${err?.message ?? err}`);
			return { hits: [], next: null };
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
		const cursor = parseCursor(cursorRaw);
		if (cursor === undefined) { sendError(res, 400, "bad-request", "cursor is not one this computer gave"); return true; }
		const inRaw = url?.searchParams?.get("in") ?? "";
		if (inRaw && inRaw !== "all" && inRaw !== "questions") { sendError(res, 400, "bad-request", "in must be all or questions"); return true; }
		const questions = inRaw === "questions";
		const filter = questions ? "questions" : "all";
		const svc = get(service);
		const canIndex = typeof svc?.searchSessions === "function";
		const canScan = typeof svc?.listSessions === "function" && typeof svc?.filterEvents === "function";
		// T-137 / T-218: the Agent Hub's held histories, from where the last page left them.
		const agentFrom = cursor ? cursor.agents : 0;
		const agents = agentSearch && agentFrom !== null ? viaAgents(req, query, limit, agentFrom, questions) : { hits: [], next: null };
		const reply = (result) => {
			const next = pageCursor(agents.next, result.next);
			sendJson(res, 200, { ok: true, query, filter, mode: result.mode, partial: result.partial || agents.next !== null, next, hits: [...result.hits, ...agents.hits] });
		};
		if (!canIndex && !canScan) {
			if (agentSearch && agentFrom !== null) {
				reply({ mode: "agents", partial: false, next: null, hits: [] });
				return true;
			}
			sendError(res, 503, "session-search-unavailable", "this computer's DSH does not offer session search");
			return true;
		}
		const scanFailed = (err) => {
			logger?.warn?.(`mobile-remote: session search failed: ${err?.message ?? err}`);
			sendError(res, 503, "session-search-unavailable", "session search failed on this computer");
		};
		if (cursor) {
			// A continuation: DSH's scan where it stopped (only it gives a cursor), and the agents' next hits.
			if (!cursor.scan) { reply({ mode: "agents", partial: false, next: null, hits: [] }); return true; }
			if (!canScan) { sendError(res, 400, "bad-request", "nothing to continue"); return true; }
			try {
				reply(await viaScan(svc, query, limit, cursor.scan, questions));
			} catch (err) {
				scanFailed(err);
			}
			return true;
		}
		let result = null;
		if (canIndex) {
			try {
				result = await viaIndex(svc, query, limit, questions);
			} catch (err) {
				if (!isDisabled(err)) logger?.debug?.(`mobile-remote: session search index: ${err?.message ?? err}`);
			}
		}
		// T-218: the index cannot find a Chinese (Japanese, Korean, Thai…) word inside a sentence; the scan can.
		if (result && canScan && indexMissesInWords(query)) {
			try {
				const scan = await viaScan(svc, query, limit, null, questions);
				const seen = new Set(result.hits.map((h) => h.id));
				const more = scan.hits.filter((h) => !seen.has(h.id));
				result = { mode: "index+scan", partial: scan.partial, next: scan.next, hits: [...result.hits, ...more].slice(0, Math.max(limit, result.hits.length)) };
			} catch (err) {
				logger?.debug?.(`mobile-remote: session search scan after index: ${err?.message ?? err}`);
			}
		}
		if (!result && canScan) {
			try {
				result = await viaScan(svc, query, limit, null, questions);
			} catch (err) {
				scanFailed(err);
				return true;
			}
		}
		if (!result) {
			sendError(res, 503, "session-search-unavailable", "full-text search is switched off in this computer's DSH");
			return true;
		}
		reply(result);
		return true;
	};
}
