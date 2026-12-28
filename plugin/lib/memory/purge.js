/**
 * T-356 (T-344): a deletion that holds, also on a full disk.
 *
 * The archive (`memory-archive.jsonl`) is what a damaged database is rebuilt from, so a deleted memory or a lifted
 * "stop mentioning X" term has to leave it too. Rewriting the file needs room for a second copy; when that fails:
 *   1. the lines are blanked where they are (spaces over the text: no new room needed, and readers skip blank lines);
 *   2. if even that fails, a marker line (`delete` / `unmute` / `clear`) is appended: everything before it is void;
 *   3. and what is still to purge stays in the database (`memory_purge`, written in the same transaction as the
 *      deletion), is tried again before anything else is written and at the next open, and no rebuild brings it back.
 *
 * store.js is the only caller.
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { isCorruptionError, isMuteLine, sameTerm } from "./recover.js";

export const PURGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_purge (
  kind  TEXT NOT NULL CHECK (kind IN ('id','term','all')),
  value TEXT NOT NULL,
  PRIMARY KEY (kind, value)
);
`;

/** A line appended when nothing else works: what came before it for this id / term (or at all) is deleted. */
const MARKERS = { id: "delete", term: "unmute", all: "clear" };
function markerOf(entry) {
	if (entry?.action === "delete" && Number(entry.id) > 0) return { kind: "id", value: String(Number(entry.id)) };
	if (entry?.action === "unmute" && typeof entry.term === "string") return { kind: "term", value: entry.term };
	if (entry?.action === "clear") return { kind: "all", value: "" };
	return null;
}

function covers(purge, entry) {
	if (purge.kind === "all") return true;
	if (purge.kind === "id") return Number(entry?.id) === Number(purge.value);
	return isMuteLine(entry) && sameTerm(purge.value, entry.term);
}

/**
 * The archive without what `purges` (and the markers in it) delete. A line that cannot be parsed goes too: it may be
 * half of a deleted one.
 * @param {Buffer} data
 * @returns {{ kept: string[], broken: string[], drop: { start: number, length: number }[], marked: boolean }} `drop`:
 *   byte ranges, the `broken` lines' among them
 */
export function splitArchive(data, purges = []) {
	let kept = [];
	const broken = [];
	const drop = [];
	let marked = false;
	for (let start = 0; start < data.length; ) {
		let end = data.indexOf(0x0a, start);
		if (end < 0) end = data.length;
		const range = { start, length: end - start };
		const line = data.toString("utf8", start, end);
		start = end + 1;
		if (line.trim() === "") continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			broken.push(line);
			drop.push(range);
			continue;
		}
		const marker = markerOf(entry);
		if (marker) {
			marked = true;
			const voided = kept.filter((k) => covers(marker, k.entry));
			drop.push(...voided.map((k) => k.range));
			kept = kept.filter((k) => !voided.includes(k));
		}
		if (marker || purges.some((p) => covers(p, entry))) drop.push(range);
		else kept.push({ line, entry, range });
	}
	// In file order: a marker is blanked after the lines it voids.
	drop.sort((a, b) => a.start - b.start);
	return { kept: kept.map((k) => k.line), broken, drop, marked };
}

/** The archive has a marker line: a purge it stands for was never done. */
export function hasMarkers(file) {
	try {
		return splitArchive(readFileSync(file)).marked;
	} catch {
		return false;
	}
}

/** For `readArchive(file, { read })`: the archive's text without anything deleted (broken lines stay: it counts them). */
export const readWithoutDeleted = (purges) => (file) => {
	const { kept, broken } = splitArchive(readFileSync(file), purges);
	return [...kept, ...broken].join("\n");
};

/** The file operations of a purge; tests inject ones that fail like a full disk. */
export const defaultPurgeFs = {
	/** The whole file again, atomically. */
	rewrite(file, text, rename = renameSync) {
		const tmp = `${file}.tmp`;
		try {
			writeFileSync(tmp, text, { mode: 0o600 });
			rename(tmp, file);
		} catch (err) {
			rmSync(tmp, { force: true }); // a cut-off copy holds the user's words, and the room we need
			throw err;
		}
	},
	/** Spaces over the ranges, in place. */
	blank(file, ranges) {
		const fd = openSync(file, "r+");
		try {
			for (const { start, length } of ranges) {
				const spaces = Buffer.alloc(length, 0x20);
				for (let done = 0; done < length; ) done += writeSync(fd, spaces, done, length - done, start + done);
			}
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	},
};

/** Deletions whose text a damaged database's `memory_purge` still lists (best effort: the file is damaged). */
export function purgesOfDamaged(DatabaseSync, file) {
	if (!file || !existsSync(file)) return [];
	let db;
	try {
		// Without a WAL beside it, "immutable": the kept copy gets no -wal / -shm of ours next to it.
		const url = pathToFileURL(file);
		if (!existsSync(`${file}-wal`)) url.search = "?immutable=1";
		db = new DatabaseSync(url, { readOnly: true });
		return db.prepare(`SELECT kind, value FROM memory_purge`).all().map(({ kind, value }) => ({ kind, value }));
	} catch {
		return [];
	} finally {
		try {
			db?.close();
		} catch {
			/* damaged */
		}
	}
}

/**
 * What is still to purge for one open database.
 *
 * @param {object} opts
 * @param {import("node:sqlite").DatabaseSync} opts.db
 * @param {string} opts.archiveFile
 * @param {object} opts.fs `rewrite`, `blank`, and the archive writer's `append`, `size`, `truncate`
 * @param {Function} opts.rename for `rewrite`
 * @param {{kind: string, value: string}[]} opts.carried deletions from the database this one replaces
 */
export function createPurges({ db, archiveFile, fs, rename, carried = [], now = () => Date.now() }) {
	db.exec(PURGE_SCHEMA);
	const note = db.prepare(`INSERT OR IGNORE INTO memory_purge (kind, value) VALUES (?, ?)`);
	for (const p of carried) note.run(p.kind, p.value);
	let pending = db.prepare(`SELECT kind, value FROM memory_purge`).all().map(({ kind, value }) => ({ kind, value }));
	const marked = new Set();
	let lastError = null;
	const keyOf = (p) => `${p.kind}:${p.value}`;

	/** Last resort: a line that voids what came before it. Cut back when it does not fit. */
	const mark = () => {
		for (const p of pending) {
			if (marked.has(keyOf(p))) continue;
			const before = fs.size(archiveFile);
			try {
				fs.append(archiveFile, `${JSON.stringify({ at: now(), action: MARKERS[p.kind], ...(p.kind === "id" ? { id: Number(p.value) } : p.kind === "term" ? { term: p.value } : {}) })}\n`);
				marked.add(keyOf(p));
			} catch {
				try {
					if (fs.size(archiveFile) !== before) fs.truncate(archiveFile, before);
				} catch {
					/* a half line is skipped by every reader */
				}
				return;
			}
		}
	};

	/** Do what is pending. True when nothing is left to purge. */
	const finish = ({ force = false } = {}) => {
		if (pending.length === 0 && !force) return true;
		if (existsSync(archiveFile)) {
			try {
				const { kept, drop } = splitArchive(readFileSync(archiveFile), pending);
				if (drop.length > 0) {
					try {
						fs.rewrite(archiveFile, kept.length > 0 ? `${kept.join("\n")}\n` : "", rename);
					} catch {
						fs.blank(archiveFile, drop);
					}
				}
			} catch (err) {
				lastError = { code: err?.code ?? null, message: String(err?.message ?? err) };
				mark();
				return false;
			}
		}
		pending = [];
		marked.clear();
		lastError = null;
		try {
			db.exec(`DELETE FROM memory_purge`);
		} catch (err) {
			if (isCorruptionError(err)) throw err;
			// Purged again at the next open, which then writes the rows that still exist (edits) anew.
		}
		return true;
	};

	return {
		/**
		 * Run `change` (the deletion) and remember what it deletes, in one transaction: either both are on disk or
		 * neither (the caller then calls `finish`). `change` returns how many rows went; none: nothing is remembered,
		 * except for PURGE_ALL: the archive may hold what the database does not.
		 */
		run(purges, change) {
			db.exec("BEGIN IMMEDIATE");
			let n;
			let remember = false;
			try {
				n = change();
				remember = n > 0 || purges === PURGE_ALL;
				if (remember) for (const p of purges) note.run(p.kind, p.value);
				db.exec("COMMIT");
			} catch (err) {
				try {
					db.exec("ROLLBACK");
				} catch {
					/* already rolled back */
				}
				throw err;
			}
			if (remember) {
				for (const p of purges) {
					if (!pending.some((q) => keyOf(q) === keyOf(p))) pending.push(p);
					marked.delete(keyOf(p));
				}
			}
			return n;
		},
		finish,
		pending: () => pending,
		error: () => lastError,
	};
}

export const purgeIds = (ids) => ids.map((id) => ({ kind: "id", value: String(Number(id)) }));
export const purgeTerms = (terms) => terms.map((term) => ({ kind: "term", value: term }));
export const PURGE_ALL = [{ kind: "all", value: "" }];
