/**
 * Read a dormant (not mounted) session by page, never whole (T-234 item 3).
 *
 * `query.readSession(id)` returns every event of the log at once: for a session with hundreds of thousands of events
 * that is hundreds of MB on the heap for one history page or one search. The host also offers a light index,
 * `listEvents(id)` (one `{type, seq}` row per event, no payload), and `readEvent({sessionId, seq, before: 0, after: 0})`
 * (one event, as `.target`). This module reads through those: the index is filtered by type first (a record's type is
 * all `isTimelineRecord` looks at), then only the events a caller needs are read, a page at a time.
 *
 * Without the index/readEvent pair (an older host) `hasPagedRead` is false and callers keep the whole-log read.
 */
import { isTimelineRecord } from "./timeline.js";

export const PAGE_EVENTS = 200;
const CONCURRENCY = 8;

export const hasPagedRead = (query) => typeof query?.listEvents === "function" && typeof query?.readEvent === "function";

/** The index rows of a session, oldest first: `[{ type, seq }]`. */
export async function indexOfSession(query, sessionId) {
	const rows = await query.listEvents(sessionId);
	return (Array.isArray(rows) ? rows : [])
		.filter((r) => r && typeof r.type === "string" && Number.isSafeInteger(r.seq))
		.sort((a, b) => a.seq - b.seq);
}

/** The events for these index rows (all of them are read; keep `rows` to one page). Rows the host lost are skipped. */
export async function readRows(query, sessionId, rows, concurrency = CONCURRENCY) {
	const out = new Array(rows.length);
	let next = 0;
	const worker = async () => {
		while (next < rows.length) {
			const i = next++;
			const read = await query.readEvent({ sessionId, seq: rows[i].seq, before: 0, after: 0 });
			const event = read?.target;
			const header = read?.session ?? read?.header;
			if (event?.seq === rows[i].seq && event.type === rows[i].type &&
				(event.sessionId === undefined || event.sessionId === sessionId) &&
				(read.sessionId === undefined || read.sessionId === sessionId) &&
				(!header || (header.id ?? header.sessionId) === sessionId)) out[i] = event;
		}
	};
	const workers = Array.from({ length: Math.min(concurrency, rows.length) }, () => worker().catch((err) => {
		next = rows.length; // stop handing out rows, then drain the reads already in flight
		throw err;
	}));
	const failed = (await Promise.allSettled(workers)).find((r) => r.status === "rejected");
	if (failed) throw failed.reason;
	return out.filter(Boolean);
}

/** Pages of events, oldest first, one page on the heap at a time. `rows` defaults to the whole index. */
export async function* eventPages(query, sessionId, { pageSize = PAGE_EVENTS, rows } = {}) {
	const index = rows ?? await indexOfSession(query, sessionId);
	for (let at = 0; at < index.length; at += pageSize) {
		const events = await readRows(query, sessionId, index.slice(at, at + pageSize));
		if (events.length) yield events;
	}
}

/**
 * The `/history` window of a dormant session without reading the rest: same cursors as the route (`after`: the next
 * `limit` events with seq above it; `before`: the latest `limit` below it; neither: the tail).
 * @returns {Promise<{ events: object[], hasMore: boolean }|null>}
 */
export async function readHistoryWindow(query, sessionId, { after = null, before = null, limit }) {
	const index = await indexOfSession(query, sessionId);
	if (!index.length) return null; // unknown or empty: the caller classifies the session
	const surface = index.filter(isTimelineRecord);
	let rows;
	let hasMore;
	if (after !== null) {
		const c = surface.filter((r) => r.seq > after);
		hasMore = c.length > limit;
		rows = c.slice(0, limit);
	} else if (before !== null) {
		const c = surface.filter((r) => r.seq < before);
		hasMore = c.length > limit;
		rows = c.slice(-limit);
	} else {
		hasMore = surface.length > limit;
		rows = surface.slice(-limit);
	}
	return { events: await readRows(query, sessionId, rows), hasMore };
}
