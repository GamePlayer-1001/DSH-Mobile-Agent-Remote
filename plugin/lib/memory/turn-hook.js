/**
 * The memory write path, per session event (T7 + T-50). Moved out of lib/index.js so the plugin's main file does
 * not grow (test/file-size-budget.test.mjs).
 *
 * At `turn/end`:
 *   - the user's last message of the turn → facts (extract.js; rules only, no model call);
 *   - the agent's last non-empty reply of the turn → promises with a due time (promises.js), T-50.
 * Waiting for turn/end matters: a half-sent sentence is not a statement yet. Nothing here may break the
 * conversation: every failure is logged and swallowed.
 *
 * T-344: a turn stopped mid-way (`turn/end` with reason aborted / error / interrupted, or the session disposed
 * before its turn ended) still records what the user said; the half reply is not mined for promises. A write the
 * disk refused (full disk, I/O error, a busy database) is kept, in order, and tried again before the next turn's
 * writes, so nothing is lost or reordered; `pendingWrites()` says how many wait.
 */
import { extractMemories } from "./extract.js";
import { extractPromises } from "./promises.js";

/**
 * @param {object} deps
 * @param {() => boolean} deps.enabled memory switched on in the config
 * @param {() => object|null} deps.getStore the store (throws when it cannot be opened)
 * @param {() => string} deps.getMode work | life
 * @param {(blocks: unknown) => string} deps.blocksToText message content → text
 * @param {(msg: object) => void} deps.broadcast tell the apps
 * @param {{info?: Function, warn: Function}} deps.logger
 * @param {(id: string) => string} [deps.shortId]
 * @param {() => Date} [deps.now]
 */
/** A turn/end that did not finish normally: the reply is cut off, the user's words still count. */
export function isCutTurn(event) {
  const kind = event?.data?.reason?.kind;
  return kind === "aborted" || kind === "error" || kind === "interrupted";
}

/** SQLite codes for "could not write now": BUSY, LOCKED, IOERR, FULL, CANTOPEN. */
const RETRY_SQLITE = new Set([5, 6, 10, 13, 14]);
const RETRY_FS = new Set(["ENOSPC", "EDQUOT", "EIO", "EBUSY", "EAGAIN", "EROFS", "EMFILE"]);

/** Is this a write the disk refused (worth trying again), not a rejected row (empty after scrubbing, muted)? */
export function isRetryableWriteError(err) {
  if (!err) return false;
  if (RETRY_FS.has(err.code)) return true;
  if (RETRY_SQLITE.has(Number(err.errcode) & 0xff)) return true;
  return /database or disk is full|disk I\/O error|database is locked/i.test(String(err.message ?? ""));
}

/** How many refused turns wait; the oldest is dropped (and logged) past this. */
export const MAX_PENDING_TURNS = 50;

/**
 * @param {object} deps
 * @param {() => boolean} deps.enabled memory switched on in the config
 * @param {(hers: boolean) => object|null} deps.getStore the store (throws when it cannot be opened); `hers`: a
 *   companion's memories are written, which does not need the config's switch
 * @param {(session: object) => string|null|undefined} [deps.scopeOf] T-357: a companion's scope, null = keep nothing
 * @param {() => string} deps.getMode work | life
 * @param {(blocks: unknown) => string} deps.blocksToText message content → text
 * @param {(msg: object) => void} deps.broadcast tell the apps
 * @param {{info?: Function, warn: Function}} deps.logger
 * @param {(id: string) => string} [deps.shortId]
 * @param {() => Date} [deps.now]
 */
export function createMemoryTurnHook({ enabled, getStore, scopeOf = () => undefined, getMode, blocksToText, broadcast, logger, shortId = (s) => s, now = () => new Date() }) {
  // 本轮用户说的话 / the agent's latest reply, until turn/end. Only the latest of each: the last message of a
  // turn is its conclusion.
  const pendingUser = new Map(); // sessionId -> { text, origin }
  const pendingReply = new Map(); // sessionId -> text
  // T-344: writes the disk refused, oldest first: { sid, mode, meta, rows: [{ scope, kind, text, dueAt }] }.
  const refused = [];

  /** The rows a turn writes, in the order they were said. */
  const rowsOf = ({ said, reply, mode, scope }) => {
    const rows = [];
    // T-357: a companion's session keeps what the user told her, in her own scope; no follow-ups.
    if (scope) return extractMemories({ text: said, mode: "life" }).map((c) => ({ scope, kind: "fact", text: c.text }));
    if (said) for (const c of extractMemories({ text: said, mode })) rows.push({ scope: c.scope, kind: "fact", text: c.text });
    if (reply) {
      for (const p of extractPromises(reply, { now: now() })) {
        rows.push({ scope: mode === "life" ? "life" : "work", kind: "promise", text: p.text, dueAt: p.dueAt });
      }
    }
    return rows;
  };

  /**
   * Write one job's rows in order. Returns how many were new. A refused write stops the job: it and the rows after it
   * stay in `job.rows` for the next try. A rejected row (empty after scrubbing, muted) is skipped.
   */
  const writeJob = (store, job) => {
    let written = 0;
    while (job.rows.length > 0) {
      const r = job.rows[0];
      try {
        const row = store.add({
          scope: r.scope,
          kind: r.kind,
          text: r.text,
          ...(r.kind === "promise" ? { dueAt: r.dueAt } : {}),
          source: "conversation",
          sessionId: job.meta.sessionId,
          origin: job.meta.origin,
        });
        if (!row?.restated) written += 1;
      } catch (err) {
        if (isRetryableWriteError(err)) throw err;
        // muted, empty after scrubbing, invalid: skip this one.
      }
      job.rows.shift();
    }
    return written;
  };

  const keep = (job) => {
    refused.push(job);
    while (refused.length > MAX_PENDING_TURNS) {
      const lost = refused.shift();
      logger.warn(`mobile-remote: 记忆写入一直失败，丢弃最早的一轮（会话 ${shortId(lost.sid)}，${lost.rows.length} 条）`);
    }
  };

  /** Write what waits, then this turn. Nothing here throws. */
  const record = (job) => {
    if (job && job.rows.length === 0) job = null;
    if (!job && refused.length === 0) return;
    let written = 0;
    let store;
    try {
      store = getStore([...refused, job].some((j) => j?.hers));
      if (!store) return;
    } catch (err) {
      if (job) keep(job);
      logger.warn(`mobile-remote: 记忆写入失败：${err?.message ?? err}`);
      return;
    }
    const queue = job ? [...refused.splice(0), job] : refused.splice(0);
    for (let i = 0; i < queue.length; i++) {
      try {
        written += writeJob(store, queue[i]);
      } catch (err) {
        // 记忆写不进去绝不能影响对话本身——它是附加能力，不是主链路。T-344: kept, in order, for the next turn.
        refused.push(...queue.slice(i));
        logger.warn(`mobile-remote: 记忆写入失败，稍后重试（${refused.length} 轮在等）：${err?.message ?? err}`);
        break;
      }
    }
    while (refused.length > MAX_PENDING_TURNS) refused.shift();
    if (written > 0) {
      logger.info?.(`mobile-remote: 记住了 ${written} 条（会话 ${shortId(job?.sid ?? "")}）`);
      broadcast({ type: "memory/changed" });
    }
  };

  /** Build the job of a turn; `said`/`reply` may be empty. Null when memory is off or nothing to write. */
  const jobOf = (sid, origin, said, reply, scope) => {
    // 记忆默认关闭：没开时这里一次都不该碰库（T-357：除非用户给这个伙伴开了她自己的记忆）。
    if ((!said && !reply) || scope === null || (!scope && !enabled())) return null;
    try {
      const mode = getMode();
      return { sid, hers: Boolean(scope), mode, meta: { sessionId: sid, origin: origin ?? null }, rows: rowsOf({ said, reply, mode, scope }) };
    } catch (err) {
      logger.warn(`mobile-remote: 记忆写入失败：${err?.message ?? err}`);
      return null;
    }
  };

  /** Where this session's memories go: undefined the shared ones, a string a companion's, null nowhere. */
  const safeScope = (session) => {
    try {
      return scopeOf(session);
    } catch {
      return null;
    }
  };

  const onEvent = (session, event) => {
    const sid = session?.id;
    if (!sid || !event) return;
    if (event.type === "user/message") {
      try {
        pendingUser.set(sid, { text: blocksToText(event.data?.message?.content), origin: session.header?.title ?? null, header: session.header });
      } catch {
        // 取不到正文就算了，不影响别的功能。
      }
      return;
    }
    if (event.type === "assistant/message") {
      try {
        const text = blocksToText(event.data?.message?.content);
        if (text && text.trim() !== "") pendingReply.set(sid, text);
      } catch {
        /* same */
      }
      return;
    }
    if (event.type !== "turn/end") return;
    const said = pendingUser.get(sid)?.text;
    // T-344: a stopped turn's reply is cut off: no promises from half a sentence. What the user said still counts.
    const reply = isCutTurn(event) ? undefined : pendingReply.get(sid);
    pendingUser.delete(sid);
    pendingReply.delete(sid);
    const scope = safeScope(session);
    if (!scope && !enabled()) return;
    record(jobOf(sid, session.header?.title ?? null, said, reply, scope));
  };

  return {
    onEvent,
    /**
     * A session went away. T-344: a turn it never ended still records what the user said (a generation stopped by
     * closing the session); the half reply is dropped.
     */
    forget(sid) {
      const said = pendingUser.get(sid);
      pendingUser.delete(sid);
      pendingReply.delete(sid);
      if (!said?.text) return;
      const scope = safeScope({ id: sid, header: said.header });
      if (scope || enabled()) record(jobOf(sid, said.origin, said.text, undefined, scope));
    },
    /** T-357: a session stopped being a companion's: what was said to her this turn is not kept in the shared memories. */
    drop(sid) {
      pendingUser.delete(sid);
      pendingReply.delete(sid);
    },
    /** T-357: a companion's memories are deleted: none of hers may be written back. */
    dropScope(scope) {
      for (let i = refused.length - 1; i >= 0; i--) if (refused[i].rows[0]?.scope === scope) refused.splice(i, 1);
    },
    /** "Delete all memory" (T-63): nothing pending may be written back after the wipe. */
    clear() {
      pendingUser.clear();
      pendingReply.clear();
      refused.length = 0;
    },
    /** T-344: turns whose writes the disk refused and that wait for the next try. */
    pendingWrites: () => refused.length,
    /** T-344: try the refused writes again now (also happens at every turn/end). */
    retry: () => record(null),
  };
}
