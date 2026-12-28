/**
 * Drafts synced per computer (T-219, D86): the text a phone has typed but not sent in one session's composer, kept on
 * this computer so another phone paired with it opens that session with the same draft.
 *
 * What is kept: per session id `{ sessionId, text, updatedAt }`, plain text only. Attachments travel only as
 * references to files that are already on this computer (the path an upload put into the draft text, an `@path`
 * mention): a phone's own pictures or files that were never uploaded are never sent, and any field other than these
 * three is dropped here. `<state dir>/drafts.json`, 0600, written atomically (the D42 way), at most MAX_BYTES; a
 * larger, damaged or foreign file counts as empty.
 *
 * Merge: per session id the later `updatedAt` wins (a tie keeps what the computer has). An empty `text` is a clear:
 * it is kept as a mark with its time, so a draft that was sent (cleared on that phone) is cleared on the others too
 * and an older copy cannot bring it back. Times from the future are clamped to now, so a phone with a wrong clock
 * cannot win every later edit. Drafts and clear marks older than MAX_AGE_MS go; past the count limit the oldest go
 * first, clear marks before drafts.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DRAFTS_FILE = "drafts.json";
const MAX_BYTES = 2 * 1024 * 1024;
/** The app's limits (dsh-mobile-app/lib/drafts/draft_sync.dart). `text` counts characters. */
export const DRAFT_LIMITS = Object.freeze({ count: 200, text: 20_000, sessionId: 300, body: 512 * 1024 });
export const MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const isTime = (v) => Number.isSafeInteger(v) && v >= 0;
const cut = (s, max) => {
	const chars = [...s];
	return chars.length <= max ? s : chars.slice(0, max).join("");
};

/** A draft as a phone sends it, cleaned to the three fields; null when it is not one. */
export function draftOf(raw, now) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const { sessionId, text, updatedAt } = raw;
	if (typeof sessionId !== "string" || !sessionId || sessionId.length > DRAFT_LIMITS.sessionId || /[\u0000-\u001f]/.test(sessionId)) return null;
	if (typeof text !== "string" || !isTime(updatedAt)) return null;
	return { sessionId, text: text.trim() ? cut(text, DRAFT_LIMITS.text) : "", updatedAt: Math.min(updatedAt, now) };
}

/** Drops what is too old, then the oldest past the count limit (clear marks first). Returns true when any went. */
export function prune(drafts, now) {
	let changed = false;
	for (const [id, d] of drafts) {
		if (now - d.updatedAt > MAX_AGE_MS) {
			drafts.delete(id);
			changed = true;
		}
	}
	if (drafts.size <= DRAFT_LIMITS.count) return changed;
	const order = [...drafts.values()].sort((a, b) => a.updatedAt - b.updatedAt);
	const cleared = order.filter((d) => d.text === "");
	const kept = order.filter((d) => d.text !== "");
	for (const d of [...cleared, ...kept]) {
		if (drafts.size <= DRAFT_LIMITS.count) break;
		drafts.delete(d.sessionId);
	}
	return true;
}

/** Merges [incoming] (an array of drafts) into [drafts] (a Map by session id) in place. True when anything changed. */
export function mergeInto(drafts, incoming, now) {
	let changed = false;
	for (const raw of Array.isArray(incoming) ? incoming : []) {
		const d = draftOf(raw, now);
		if (!d || now - d.updatedAt > MAX_AGE_MS) continue;
		const old = drafts.get(d.sessionId);
		if (old ? d.updatedAt <= old.updatedAt : d.text === "") continue; // a clear of nothing keeps nothing
		drafts.set(d.sessionId, d);
		changed = true;
	}
	return prune(drafts, now) || changed;
}

function load(file, now) {
	const drafts = new Map();
	try {
		if (statSync(file).size > MAX_BYTES) return drafts;
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (raw?.v !== 1) return drafts;
		for (const d of Array.isArray(raw.drafts) ? raw.drafts : []) {
			const clean = draftOf(d, now);
			if (clean) drafts.set(clean.sessionId, clean);
		}
		prune(drafts, now);
	} catch {
		// none yet, or damaged: start empty (each phone still has its own and sends it on the next change)
	}
	return drafts;
}

export function createDraftsSync({ dir, now = Date.now, logger } = {}) {
	const file = join(dir, DRAFTS_FILE);
	let drafts = null;
	const current = () => (drafts ??= load(file, now()));
	const view = () => [...current().values()];

	function save(next) {
		const text = `${JSON.stringify({ v: 1, drafts: [...next.values()] })}\n`;
		if (Buffer.byteLength(text) > MAX_BYTES) throw Object.assign(new Error("drafts-too-large"), { status: 413, code: "payload-too-large" });
		const tmp = `${file}.${process.pid}.tmp`;
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			writeFileSync(tmp, text, { mode: 0o600 });
			renameSync(tmp, file);
			try {
				chmodSync(file, 0o600);
			} catch {
				/* Windows */
			}
		} catch (err) {
			try { rmSync(tmp, { force: true }); } catch {}
			throw err;
		}
	}

	return {
		file,
		/** All drafts and clear marks this computer holds (one session's with [sessionId]). */
		list(sessionId) {
			const all = view();
			return typeof sessionId === "string" && sessionId ? all.filter((d) => d.sessionId === sessionId) : all;
		},
		/** Merges what a phone sent, saves when anything changed, and returns the merged set. */
		merge(incoming) {
			const next = new Map(current());
			if (mergeInto(next, incoming, now())) {
				try {
					save(next);
				} catch (err) {
					logger?.warn?.(`mobile-remote: drafts not saved: ${err?.code ?? err?.message ?? err}`); // never the text
					throw err;
				}
				drafts = next;
			}
			return view();
		},
	};
}
