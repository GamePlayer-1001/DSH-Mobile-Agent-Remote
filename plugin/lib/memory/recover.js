/**
 * T-344 (D118): memory that survives damage.
 *
 * - A corrupt `memory.db` (integrity check at open, or SQLite saying "malformed" / "not a database" on a later read)
 *   is moved aside, never deleted: `memory.db.corrupt-<stamp>` (and its -wal / -shm) stays next to it for a human to
 *   look at. A fresh database is then rebuilt from `memory-archive.jsonl`.
 * - The archive is written through `createArchiveWriter`: a write that fails half way (a full disk) is cut back to
 *   the last whole line, kept in memory and written again, in order, before the next line. A line is never half
 *   written, and nothing is reordered.
 * - Every archive line carries `seq`, a counter that only goes up. The rebuild orders by it, not by `at` (wall time),
 *   so a clock set back cannot reorder what was said.
 *
 * Kept apart from store.js so the store stays readable; store.js is the only caller.
 */
import { appendFileSync, existsSync, ftruncateSync, closeSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isCompanionScope } from "./companion-scope.js";

/** SQLite result codes for a damaged file: SQLITE_CORRUPT (11), SQLITE_NOTADB (26). */
const CORRUPT_CODES = new Set([11, 26]);

/** Is this error SQLite telling us the file itself is damaged (not a busy lock, not a full disk)? */
export function isCorruptionError(err) {
  if (!err) return false;
  if (err.memoryCorrupt === true) return true;
  if (CORRUPT_CODES.has(Number(err.errcode))) return true;
  return /database disk image is malformed|file is not a database/i.test(String(err.message ?? ""));
}

/** Prefix of a moved-aside damaged database. "Delete all memory" removes these too (T-63: delete means delete). */
export const CORRUPT_PREFIX = "memory.db.corrupt-";

/** The damaged copies in `dir` (database, -wal, -shm). */
export function corruptCopiesIn(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => name.startsWith(CORRUPT_PREFIX))
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * Move a damaged `memory.db` (with its -wal and -shm) aside. Returns the new path of the database, or null when there
 * was nothing to move. The name carries a stamp and, if that is taken, a counter: an older damaged copy is never
 * overwritten.
 */
export function quarantineMemoryDb(dir, { stamp = Date.now(), rename = renameSync } = {}) {
  const db = join(dir, "memory.db");
  if (!existsSync(db)) return null;
  let base = join(dir, `${CORRUPT_PREFIX}${stamp}`);
  for (let i = 1; existsSync(base); i++) base = join(dir, `${CORRUPT_PREFIX}${stamp}-${i}`);
  rename(db, base);
  for (const suffix of ["-wal", "-shm"]) {
    const side = `${db}${suffix}`;
    if (!existsSync(side)) continue;
    try {
      rename(side, `${base}${suffix}`);
    } catch {
      /* the database itself is out of the way; a stale side file is recreated by SQLite */
    }
  }
  return base;
}

/**
 * Read the archive: whole lines only. A half line (a write cut off by a crash) and anything that is not an object
 * with an id is skipped and counted. Muted terms ("stop mentioning X") are lines of their own, `{ action: "mute", term }`,
 * without an id, so nothing that goes by a memory's id touches them; archives from before have none.
 * @returns {{ entries: object[], mutes: { term: string, at: number|null }[], skipped: number }}
 */
export function readArchive(file, { read = readFileSync } = {}) {
  let text;
  try {
    text = read(file, "utf8");
  } catch {
    return { entries: [], mutes: [], skipped: 0 };
  }
  const entries = [];
  const mutes = [];
  let skipped = 0;
  for (const line of String(text).split("\n")) {
    if (line.trim() === "") continue;
    try {
      const entry = JSON.parse(line);
      if (isMuteLine(entry)) {
        if (!mutes.some((m) => sameTerm(m.term, entry.term))) mutes.push({ term: entry.term, at: at(entry) });
      } else if (entry && typeof entry === "object" && Number.isInteger(Number(entry.id)) && Number(entry.id) > 0) entries.push(entry);
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }
  return { entries, mutes, skipped };
}

/** An archive line that holds a muted term. */
export function isMuteLine(entry) {
  return entry?.action === "mute" && typeof entry.term === "string" && entry.term.trim() !== "";
}

/** Two spellings of one muted term (the mute list ignores case). */
export function sameTerm(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

/** Put the archive's muted terms back, in their order; terms that are there already stay as they are. */
export function rebuildMutes(db, mutes, { now = Date.now(), max = Infinity } = {}) {
  const have = db.prepare(`SELECT term FROM memory_mute`).all().map((r) => r.term);
  const insert = db.prepare(`INSERT INTO memory_mute (term, created_at) VALUES (?, ?)`);
  for (const m of mutes) {
    if (have.length >= max) break;
    if (have.some((t) => sameTerm(t, m.term))) continue;
    insert.run(m.term, m.at ?? now);
    have.push(m.term);
  }
}

/**
 * The rows the archive describes, one per id, in the order things happened. Lines are applied by `seq`; lines from
 * before `seq` existed keep their place in the file (they were appended in order). `add` sets the row, `set` changes
 * fields of a row that exists.
 */
export function rowsFromArchive(entries) {
  const ordered = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => seqOf(a.entry, a.index) - seqOf(b.entry, b.index) || a.index - b.index);
  const rows = new Map();
  let lastSeq = 0;
  for (const { entry, index } of ordered) {
    const id = Number(entry.id);
    const seq = seqOf(entry, index);
    lastSeq = Math.max(lastSeq, seq);
    if (entry.action === "add") {
      if (typeof entry.text !== "string" || entry.text.trim() === "") continue;
      const prev = rows.get(id);
      rows.set(id, { ...prev, ...pick(entry), id, text: entry.text, createdAt: prev?.createdAt ?? at(entry), updatedAt: at(entry), seq });
    } else if (entry.action === "set") {
      const prev = rows.get(id);
      if (prev) rows.set(id, { ...prev, ...pick(entry), updatedAt: at(entry) ?? prev.updatedAt, seq });
    }
  }
  return { rows: [...rows.values()].sort((a, b) => a.id - b.id), lastSeq };
}

/** Lines without `seq` (older plugins) sort by file position, before every line that has one. */
function seqOf(entry, index) {
  const s = Number(entry?.seq);
  return Number.isFinite(s) && s > 0 ? s : index / 1e9;
}

function at(entry) {
  const n = Number(entry?.at);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const FIELDS = ["scope", "kind", "source", "pinned", "expiresAt", "dueAt", "doneAt", "confirmed"];
function pick(entry) {
  const out = {};
  for (const k of FIELDS) if (k in entry) out[k] = entry[k];
  return out;
}

/**
 * Put the archive's rows into an empty `memory` table, ids kept (later archive lines and deletions refer to them).
 * One transaction: a rebuild that fails half way leaves an empty table, not half of the memories.
 * @returns {number} rows restored
 */
export function rebuildFromArchive(db, rows, { now = Date.now() } = {}) {
  if (rows.length === 0) return 0;
  const insert = db.prepare(
    `INSERT OR REPLACE INTO memory (id, scope, text, source, created_at, updated_at, pinned, last_recalled_at, kind, expires_at, due_at,
       done_at, evidence_at, confirmed, seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const ok = (v, allowed, dflt) => (allowed.includes(v) ? v : dflt);
  const time = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : null);
  db.exec("BEGIN");
  try {
    let n = 0;
    for (const r of rows) {
      const created = time(r.createdAt) ?? now;
      const updated = time(r.updatedAt) ?? created;
      const source = ok(r.source, ["conversation", "manual", "import"], "conversation");
      insert.run(
        r.id,
        isCompanionScope(r.scope) ? r.scope : ok(r.scope, ["work", "life", "shared"], "work"),
        r.text,
        source,
        created,
        updated,
        r.pinned ? 1 : 0,
        updated,
        ok(r.kind, ["fact", "promise"], "fact"),
        time(r.expiresAt),
        time(r.dueAt),
        time(r.doneAt),
        updated,
        r.confirmed === true || r.confirmed === 1 || source !== "conversation" ? 1 : 0,
        Number.isFinite(Number(r.seq)) ? Math.max(1, Math.ceil(Number(r.seq))) : r.id,
      );
      n += 1;
    }
    db.exec("COMMIT");
    return n;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    throw err;
  }
}

/** The default file operations of the archive writer. Tests inject a writer that fails like a full disk. */
export const defaultArchiveFs = {
  size(file) {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  },
  append(file, text) {
    appendFileSync(file, text, { mode: 0o600 });
  },
  truncate(file, size) {
    const fd = openSync(file, "r+");
    try {
      ftruncateSync(fd, size);
    } finally {
      closeSync(fd);
    }
  },
};

/** At most this many lines wait in memory for a disk that has room again; older ones are reported dropped. */
export const MAX_PENDING_LINES = 500;

/**
 * Appends whole lines to the archive. A failed append (ENOSPC, EIO, ...) is cut back to the size the file had before
 * it, so no half line stays behind; the line waits in memory and is written first on the next append or `flush()`.
 * The last error is kept for the memory page (`error()`), cleared once everything waiting is written.
 */
export function createArchiveWriter(file, { fs = defaultArchiveFs, maxPending = MAX_PENDING_LINES } = {}) {
  const pending = [];
  let lastError = null;
  let dropped = 0;

  const writeOne = (line) => {
    const before = fs.size(file);
    try {
      fs.append(file, line);
      return true;
    } catch (err) {
      lastError = { code: err?.code ?? null, message: String(err?.message ?? err) };
      try {
        if (fs.size(file) !== before) fs.truncate(file, before);
      } catch {
        /* the next read skips a half line anyway (readArchive) */
      }
      return false;
    }
  };

  const flush = () => {
    while (pending.length > 0) {
      if (!writeOne(pending[0])) return false;
      pending.shift();
    }
    lastError = dropped > 0 ? { code: "DROPPED", message: `${dropped} archive lines were dropped while the disk was full` } : null;
    return true;
  };

  return {
    /** Append one entry (an object; one JSON line). Returns true when it is on disk now. */
    append(entry) {
      pending.push(`${JSON.stringify(entry)}\n`);
      if (pending.length > maxPending) {
        pending.shift();
        dropped += 1;
      }
      return flush();
    },
    flush,
    /** Lines waiting for the disk. */
    pending: () => pending.length,
    /** Drop what waits (delete all memory: nothing may be written back). */
    clear() {
      pending.length = 0;
      dropped = 0;
      lastError = null;
    },
    /** Remove waiting lines of these ids (a deleted memory must not come back from the queue). */
    forget(ids) {
      const drop = new Set(ids.map(Number));
      for (let i = pending.length - 1; i >= 0; i--) {
        try {
          if (drop.has(Number(JSON.parse(pending[i]).id))) pending.splice(i, 1);
        } catch {
          pending.splice(i, 1);
        }
      }
    },
    /** Remove waiting lines of a muted term (taken off the list again: no copy of it stays). */
    forgetMute(term) {
      for (let i = pending.length - 1; i >= 0; i--) {
        const entry = JSON.parse(pending[i]);
        if (isMuteLine(entry) && sameTerm(entry.term, term)) pending.splice(i, 1);
      }
    },
    error: () => lastError,
  };
}

/** The last rebuild, for the memory page; gone once a phone's user put the notice away. */
export const RECOVERY_NOTE = "memory-recovered.json";

/**
 * Keep the notice across a restart of DSH: nobody may have opened the memory page yet. Best effort (the disk may be
 * full): without the file the notice still lives as long as the process.
 */
export function saveRecoveryNote(dir, recovery, { rename = renameSync } = {}) {
  const file = join(dir, RECOVERY_NOTE);
  try {
    writeFileSync(`${file}.tmp`, `${JSON.stringify(recovery)}\n`, { mode: 0o600 });
    rename(`${file}.tmp`, file);
  } catch {
    removeQuietly(`${file}.tmp`);
  }
}

/** The kept notice, or null: none, unreadable or not what we wrote. A bad note never stands in the memory's way. */
export function readRecoveryNote(dir) {
  try {
    const n = JSON.parse(readFileSync(join(dir, RECOVERY_NOTE), "utf8"));
    if (!Number.isFinite(n?.at) || n.at <= 0) return null;
    const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
    return { at: n.at, movedTo: typeof n.movedTo === "string" ? n.movedTo : null, restored: count(n.restored), skipped: count(n.skipped) };
  } catch {
    return null;
  }
}

export function clearRecoveryNote(dir) {
  for (const suffix of ["", ".tmp"]) removeQuietly(join(dir, `${RECOVERY_NOTE}${suffix}`));
}

function removeQuietly(file) {
  try {
    rmSync(file, { force: true });
  } catch {
    /* best effort */
  }
}

/**
 * Wrap an opened store so a corruption found on a later call (a read error, not only the check at open) recovers
 * too: close, move the damaged file aside, open again (which rebuilds from the archive) and run the call once more.
 * Any other error goes to the caller unchanged.
 *
 * @param {(movedTo: string|null) => object} open opens the raw store; `movedTo` set = rebuild from the archive
 * @param {string} dir
 */
export function withCorruptionRecovery(open, dir, { now = () => Date.now() } = {}) {
  let inner = open(null);
  // A rebuild now, or one from before a restart that nobody has put away yet.
  let lastRecovery = inner.recoveryOf?.() ?? null;
  if (lastRecovery) saveRecoveryNote(dir, lastRecovery);
  else lastRecovery = readRecoveryNote(dir);
  const recover = () => {
    try {
      inner.close();
    } catch {
      /* damaged */
    }
    const movedTo = quarantineMemoryDb(dir, { stamp: now() });
    inner = open(movedTo ?? "(missing)");
    lastRecovery = inner.recoveryOf?.() ?? { at: now(), movedTo, restored: 0, skipped: 0 };
    saveRecoveryNote(dir, lastRecovery);
  };
  const wrapper = {};
  for (const [key, value] of Object.entries(inner)) {
    if (typeof value !== "function") continue;
    if (key === "close") {
      wrapper.close = () => inner.close();
      continue;
    }
    if (key === "recoveryOf") {
      wrapper.recoveryOf = () => lastRecovery;
      continue;
    }
    if (key === "removeAll") {
      // "Delete all memory" removes the damaged copies the notice points to: nothing is left to say.
      wrapper.removeAll = () => {
        const n = guarded(key)();
        dismiss();
        return n;
      };
      continue;
    }
    wrapper[key] = guarded(key);
  }
  /** Put the notice away. `at` names the rebuild it was about: a newer one stays. */
  wrapper.dismissRecovery = (at) => {
    if (!lastRecovery || lastRecovery.at !== at) return false;
    dismiss();
    return true;
  };
  function dismiss() {
    lastRecovery = null;
    clearRecoveryNote(dir);
  }
  function guarded(key) {
    return (...args) => {
      try {
        return inner[key](...args);
      } catch (err) {
        if (!isCorruptionError(err)) throw err;
        recover();
        return inner[key](...args);
      }
    };
  }
  Object.defineProperty(wrapper, "file", { get: () => inner.file, enumerable: true });
  return wrapper;
}
