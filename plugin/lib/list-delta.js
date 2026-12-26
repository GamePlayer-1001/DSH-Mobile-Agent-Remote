/**
 * Incremental lists (T-234 step 1, T-225): "what changed since version N" for a list the plugin rebuilds whole.
 *
 * The plugin still builds the whole list on every request (the session corpus and the notification store are
 * cheap to walk next to sending them); what it no longer has to do is send all of it. Each time a list is built
 * it is handed to `observe`, which compares every row with the last one it saw (a JSON fingerprint per id) and,
 * when anything differs, moves the list to a new version and records which rows changed in it and which went away.
 * A phone that holds version N then gets only the rows changed after N and the ids removed after N, and merges them
 * into its own copy (sorting is the phone's, with the same rule).
 *
 * Versions live in memory and belong to this plugin process: `epoch` is new on every start, so a phone that comes
 * back after a restart (or to another computer) is answered with the whole list. Removed ids are kept for a while
 * (`maxTombstones`); when the oldest one is dropped, versions before it can no longer be answered (`floor`), and the
 * phone gets the whole list again. Nothing is ever lost: an unanswerable version is always a full reload.
 */
import { randomBytes } from "node:crypto";

const fingerprint = (row) => {
	try {
		return JSON.stringify(row);
	} catch {
		return String(Math.random()); // an unserialisable row is always "changed"
	}
};

export function createListDelta({ maxTombstones = 5000, epoch = randomBytes(6).toString("hex") } = {}) {
	let version = 0;
	let floor = 0; // the oldest version `since` can still answer
	const rows = new Map(); // id -> { fp, v }: v = the version in which this row last changed
	const removed = new Map(); // id -> v: the version in which it went away (insertion order = oldest first)

	/** Record the list as it is now; returns the (possibly new) version. Rows without a string id are ignored. */
	function observe(list) {
		const next = version + 1;
		let changed = false;
		const seen = new Set();
		for (const row of list ?? []) {
			const id = row?.id;
			if (typeof id !== "string" || id === "" || seen.has(id)) continue;
			seen.add(id);
			const fp = fingerprint(row);
			const prev = rows.get(id);
			if (prev && prev.fp === fp) continue;
			rows.set(id, { fp, v: next });
			removed.delete(id); // came back
			changed = true;
		}
		for (const id of rows.keys()) {
			if (seen.has(id)) continue;
			rows.delete(id);
			removed.delete(id); // re-insert at the end: removal order stays version order
			removed.set(id, next);
			changed = true;
		}
		while (removed.size > maxTombstones) {
			const [oldest, v] = removed.entries().next().value;
			removed.delete(oldest);
			floor = Math.max(floor, v);
		}
		if (changed) version = next;
		return version;
	}

	/**
	 * The changes after `since` (a number this tracker gave out), or null when it cannot say: another epoch, a
	 * version older than `floor` or newer than the current one. `changed` is a Set of ids; `removed` an array.
	 */
	function since(sinceEpoch, sinceVersion) {
		if (sinceEpoch !== epoch) return null;
		if (!Number.isInteger(sinceVersion) || sinceVersion < floor || sinceVersion > version) return null;
		const changed = new Set();
		for (const [id, r] of rows) if (r.v > sinceVersion) changed.add(id);
		const gone = [];
		for (const [id, v] of removed) if (v > sinceVersion) gone.push(id);
		return { changed, removed: gone };
	}

	return {
		observe,
		since,
		get epoch() { return epoch; },
		get version() { return version; },
		get floor() { return floor; },
	};
}

/** `"<epoch>:<version>"`, the form phones send back; null when malformed. */
export function parseListCursor(value) {
	if (typeof value !== "string" || value.length > 64) return null;
	const at = value.lastIndexOf(":");
	if (at <= 0) return null;
	const v = Number(value.slice(at + 1));
	if (!Number.isInteger(v) || v < 0) return null;
	return { epoch: value.slice(0, at), version: v };
}

export const listCursorOf = (tracker) => `${tracker.epoch}:${tracker.version}`;

const trackers = new WeakMap();
/** One tracker per plugin instance (`owner`, the route deps) and list name. */
export function listDeltaOf(owner, name) {
	let byName = trackers.get(owner);
	if (!byName) trackers.set(owner, (byName = new Map()));
	let t = byName.get(name);
	if (!t) byName.set(name, (t = createListDelta()));
	return t;
}

/**
 * Answer a list request: the whole list (optionally one page of it), or only the changes since the phone's cursor.
 *
 * `rows` is the list already sorted; `compare` its sort function (keyset paging: `after` names the last row of the
 * previous page, and the next page starts strictly after it in that order, so an unchanged row never slips between
 * pages when rows above it come or go: those changes are in the delta the phone asks for after the last page).
 * `params`: `since` ("epoch:version"), `limit`, `after` ("<sortKey>~<id>"). Returns the response fields to merge.
 */
export function answerList(tracker, rows, { since, limit, after, keyOf }) {
	tracker.observe(rows);
	const list = { epoch: tracker.epoch, version: tracker.version };
	const cursor = parseListCursor(since);
	if (cursor) {
		const delta = tracker.since(cursor.epoch, cursor.version);
		if (delta) {
			return { delta: true, list, items: rows.filter((r) => delta.changed.has(r?.id)), removed: delta.removed };
		}
		list.reset = true; // asked for changes, got the whole list
	}
	let items = rows;
	let start = 0;
	const afterKey = parseAfter(after);
	if (afterKey) {
		start = rows.findIndex((r) => compareToKey(keyOf(r), String(r?.id ?? ""), afterKey) > 0);
		if (start < 0) start = rows.length;
	}
	const n = Number(limit);
	if (Number.isInteger(n) && n > 0) {
		items = rows.slice(start, start + n);
		const last = items[items.length - 1];
		list.total = rows.length;
		list.next = start + n < rows.length && last ? `${keyOf(last)}~${last.id}` : null;
	} else if (start > 0) {
		items = rows.slice(start);
	}
	return { delta: false, list, items, removed: [] };
}

function parseAfter(value) {
	if (typeof value !== "string" || value === "") return null;
	const at = value.indexOf("~");
	if (at <= 0) return null;
	const key = Number(value.slice(0, at));
	if (!Number.isFinite(key)) return null;
	return { key, id: value.slice(at + 1) };
}

/** Position of (key, id) relative to the cursor in "newest first, then id" order: > 0 means after it. */
function compareToKey(key, id, cursor) {
	if (key !== cursor.key) return cursor.key - key;
	return id.localeCompare(cursor.id);
}
