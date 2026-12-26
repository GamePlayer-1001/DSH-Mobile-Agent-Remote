/**
 * 长期记忆库（T7）。
 *
 * 一个库 + `scope` 字段，不是两个库——理由是物理分库会立刻遇到「这条偏好算工作还是生活」
 * 的归类地狱，而实际需要区分的只有一件事：**生活模式不许看到工作记忆**。
 * 那是一个 WHERE 条件，不是一个部署决定。
 *
 * 三条必须守住的约束（最初写在已退役的伴侣方案里，现在以这里为准，改动前先读）：
 *   1. `scope` 过滤是**硬过滤**：在 SQL 里做，不靠提示词自觉。生活模式拿不到 work 条目，
 *      连「被提及过」这件事都不该泄漏。
 *   2. 跨模式的偏好标 `shared`，两种模式都能用。
 *   3. 入库前脱敏：手机号、证件号、密钥、长数字串在写库那一刻就换成占位符，
 *      不是展示时才遮——展示前的遮拦会漏在导出、检索、日志三条路径上。
 *
 * 存储：Node 内置 `node:sqlite`（22.13+ 无需开关；无第三方依赖、无 native 编译），库文件放在
 * `~/.dsh/mobile-remote/memory.db`（与口令、中继身份同一个状态目录）。
 * `node:sqlite` 只在真正打开记忆库时才加载：宿主的 Node 不带它时（更老的 Node，或
 * `--no-experimental-sqlite`），插件照样加载，只有记忆功能报「不可用」并说明原因。
 *
 * 检索：没有 embedding 接口（DeepSeek 侧不提供），所以先用 BM25 关键词检索。
 * 语义检索等有了 embedding 再加一层，接口不变（`search()` 的返回形状)。
 */
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { SCOPE_CHECK, allowCompanionScopes, isCompanionScope } from "./companion-scope.js";
import {
  DEFAULT_DIFFICULTY,
  DEFAULT_STABILITY_DAYS,
  FORGET_THRESHOLD,
  evidenceStatusOf,
  evidenceWeightOf,
  nextDifficulty,
  nextStability,
  partitionInjectable,
  retentionOfRow,
} from "./decay.js";
import { createPurges, defaultPurgeFs, PURGE_ALL, hasMarkers, purgeIds, purgeTerms, purgesOfDamaged, readWithoutDeleted } from "./purge.js";
import {
  RECOVERY_NOTE,
  corruptCopiesIn,
  createArchiveWriter,
  defaultArchiveFs,
  isCorruptionError,
  quarantineMemoryDb,
  readArchive,
  rebuildFromArchive,
  rebuildMutes,
  rowsFromArchive,
  sameTerm,
  withCorruptionRecovery,
} from "./recover.js";

/**
 * 取 `node:sqlite` 的 DatabaseSync。不在模块顶层 import：静态导入在 Node 没有 sqlite 时会让整个插件
 * 在加载阶段就失败（ERR_UNKNOWN_BUILTIN_MODULE），而记忆默认是关闭的。
 */
function loadDatabaseSync() {
  let mod;
  try {
    mod =
      typeof process.getBuiltinModule === "function"
        ? process.getBuiltinModule("node:sqlite")
        : createRequire(import.meta.url)("node:sqlite");
  } catch {
    mod = undefined;
  }
  if (!mod?.DatabaseSync) {
    throw new Error(
      `这个 Node（${process.version}）没有 node:sqlite，记忆库需要 Node 22.13 及以上（DSH 0.2.1 起要求的 Node 24.9+ 都带）`,
    );
  }
  return mod.DatabaseSync;
}

/** 记忆所属的上下文。`shared` = 两种模式都能用。 */
export const SCOPES = /** @type {const} */ (["work", "life", "shared"]);

/** 一条记忆的来源：谁把它写进来的（用于「这条是哪来的」这一问）。 */
export const SOURCES = /** @type {const} */ (["conversation", "manual", "import"]);

/**
 * T-50: what a row is. `fact` = something about the user's work; `promise` = a follow-up the agent said it would
 * do (with an optional due time), shown on the phone and marked done there.
 */
export const KINDS = /** @type {const} */ (["fact", "promise"]);

/** Longest "stop mentioning X" term, and how many the list holds. */
export const MAX_MUTE_TERM = 80;
export const MAX_MUTES = 200;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  scope        TEXT NOT NULL ${SCOPE_CHECK},
  text         TEXT NOT NULL,
  source       TEXT NOT NULL DEFAULT 'conversation',
  session_id   TEXT,
  -- 来源会话的标题/片段，让用户看得懂这条是从哪次对话来的
  origin       TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  -- 被召回次数：第一版只统计，不参与排序（衰减曲线是第二版的事）
  recall_count INTEGER NOT NULL DEFAULT 0,
  pinned       INTEGER NOT NULL DEFAULT 0,
  -- 衰减卡参数（P1-12/P1-13）。stability 单位是天，difficulty 是 1–10。
  -- last_recalled_at 是「上次被想起」（写入也算一次想起），遗忘曲线从它开始算。
  stability        REAL NOT NULL DEFAULT 7,
  difficulty       REAL NOT NULL DEFAULT 5,
  last_recalled_at INTEGER,
  deleted_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memory_scope ON memory(scope, deleted_at);
CREATE INDEX IF NOT EXISTS idx_memory_created ON memory(created_at DESC);
-- T-50: "stop mentioning X". Matching facts are not injected, new ones are not recorded from chat, and the agent
-- is told not to bring the term up. Deleting a term leaves no text behind (secure_delete + WAL truncate).
CREATE TABLE IF NOT EXISTS memory_mute (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  term       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

/** 旧库升级：老版本没有衰减字段，ALTER 一次补齐（SQLite 不支持 IF NOT EXISTS 加列）。 */
const MIGRATIONS = [
  { column: "stability", ddl: "ALTER TABLE memory ADD COLUMN stability REAL NOT NULL DEFAULT 7" },
  { column: "difficulty", ddl: "ALTER TABLE memory ADD COLUMN difficulty REAL NOT NULL DEFAULT 5" },
  { column: "last_recalled_at", ddl: "ALTER TABLE memory ADD COLUMN last_recalled_at INTEGER" },
  // T-50
  { column: "kind", ddl: "ALTER TABLE memory ADD COLUMN kind TEXT NOT NULL DEFAULT 'fact'" },
  { column: "expires_at", ddl: "ALTER TABLE memory ADD COLUMN expires_at INTEGER" },
  { column: "due_at", ddl: "ALTER TABLE memory ADD COLUMN due_at INTEGER" },
  { column: "done_at", ddl: "ALTER TABLE memory ADD COLUMN done_at INTEGER" },
  // Last time the user gave evidence for this fact (said it again, edited, confirmed). Injection does not move it.
  { column: "evidence_at", ddl: "ALTER TABLE memory ADD COLUMN evidence_at INTEGER" },
  // 1 = the user stands behind it (added by hand, edited or confirmed): it does not fade.
  { column: "confirmed", ddl: "ALTER TABLE memory ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0" },
  // T-344: a counter that only goes up, bumped on every write. Lists and the archive order by it (and by id), never by
  // wall time: a clock set back must not reorder what the user said.
  { column: "seq", ddl: "ALTER TABLE memory ADD COLUMN seq INTEGER" },
];

/** Case-insensitive "does this text mention one of the muted terms". */
export function mutedBy(text, terms) {
  const lower = String(text ?? "").toLowerCase();
  for (const t of terms) {
    const term = String(t?.term ?? t ?? "").trim().toLowerCase();
    if (term !== "" && lower.includes(term)) return t?.term ?? t;
  }
  return null;
}

// ── 脱敏 ──────────────────────────────────────────────────────────────────

/**
 * 入库前脱敏。返回替换后的文本。
 *
 * 顺序有意义：先打掉"键: 值"形式（否则手机号规则会把 token 里的数字打花），
 * 再打号码类，最后打邮箱。宁可多遮也不能漏。
 */
export function scrubMemoryText(text) {
  if (typeof text !== "string") return "";
  let out = text;
  // 1. 显式键值：token / password / apiKey / secret / Authorization
  out = out.replace(
    /\b(token|secret|password|passwd|api[-_]?key|authorization|ticket)\b\s*[:=]\s*["']?([^\s,;"']{4,})/gi,
    "$1=***",
  );
  // 2. Bearer / sk- 前缀的密钥
  out = out.replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer ***");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "sk-***");
  // 3. 邮箱（保留域名，便于理解"是工作邮箱还是私人邮箱"）
  out = out.replace(
    /\b[\w.+-]+@([\w-]+\.[\w.-]+)\b/g,
    (_m, domain) => `***@${domain}`,
  );
  // 4. 中国大陆手机号
  out = out.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, "[手机号]");
  // 5. 身份证（18 位，末位可为 X）
  out = out.replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, "[身份证号]");
  // 6. 银行卡 / 长数字串（≥16 位）——宁可遮掉一个订单号，也不漏一张卡
  out = out.replace(/(?<!\d)\d{16,19}(?!\d)/g, "[长数字]");
  return out.trim();
}

// ── 分数与长度 ────────────────────────────────────────────────────────────

/** scope 参数校验：未知值直接拒绝，不要"猜一个最近的"。 */
export function normalizeScope(scope) {
  return SCOPES.includes(scope) ? scope : null;
}

/**
 * 查询允许看到的 scope 集合。生活模式看不到 work，这是隐私边界不是偏好。
 * T-357: a list names the scopes itself (a companion's session, at most three); no mode includes a companion's.
 */
export function scopesVisibleTo(mode) {
  if (Array.isArray(mode)) return mode;
  return mode === "life" ? ["life", "shared"] : ["work", "shared"];
}

/**
 * 极简 BM25（k1=1.2, b=0.75），只对当前候选集打分。
 *
 * 为什么自己写而不是引库：记忆条数是百到千量级，SQL 里 `LIKE` 粗筛 + 内存打分
 * 足够，多一个依赖不值得。真正需要倒排索引是十万条以上，那时候再换。
 *
 * @param {string[]} docs 候选文档文本
 * @param {string[]} terms 查询词（已归一化为小写）
 */
export function bm25Scores(docs, terms) {
  const N = docs.length || 1;
  const tokenized = docs.map((d) => tokenize(d));
  const avgLen =
    tokenized.reduce((sum, t) => sum + t.length, 0) / (tokenized.length || 1);
  // 文档频率
  const df = new Map();
  for (const t of tokenized) {
    for (const w of new Set(t)) df.set(w, (df.get(w) ?? 0) + 1);
  }
  const k1 = 1.2;
  const b = 0.75;
  return tokenized.map((toks) => {
    const tf = new Map();
    for (const w of toks) tf.set(w, (tf.get(w) ?? 0) + 1);
    let score = 0;
    for (const term of terms) {
      const f = tf.get(term);
      if (!f) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score +=
        idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (toks.length / avgLen))));
    }
    return score;
  });
}

/**
 * 分词：中文按字二元组（bigram），ASCII 按词。
 *
 * 中文没有空格，单字切分会让「登录」「登录页」互相干扰；二元组对两三个字的
 * 中文词效果明显更好，而且不需要词典。
 */
export function tokenize(text) {
  const out = [];
  const lower = String(text ?? "").toLowerCase();
  // ASCII 词
  for (const m of lower.matchAll(/[a-z0-9_]{2,}/g)) out.push(m[0]);
  // 中文片段的 bigram
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const s = m[0];
    if (s.length === 1) out.push(s);
    for (let i = 0; i + 1 < s.length; i++) out.push(s.slice(i, i + 2));
  }
  return out;
}

export function queryTerms(query) {
  return [...new Set(tokenize(query))];
}

// ── 删除（T-63 / E12）──────────────────────────────────────────────────────
//
// 删除就是删除：行从库里真删（`secure_delete` 把释放的页清零），WAL 里旧页的副本
// 随 `wal_checkpoint(TRUNCATE)` 一起截掉，全量存档里这条的每一行都被重写剔除。
// 之前的软删除把原文留在库、存档、导出、备份四个地方，用户点了删除却删不掉。

/** 记忆相关的全部文件（库、WAL、共享内存索引、全量存档，和存档重写时的临时文件：A-42）。 */
export function memoryFilesIn(dir) {
  return [
    join(dir, "memory.db"),
    join(dir, "memory.db-wal"),
    join(dir, "memory.db-shm"),
    join(dir, "memory-archive.jsonl"),
    join(dir, "memory-archive.jsonl.tmp"),
    // T-344: damaged databases moved aside (kept for a human, but they hold the user's words: delete all removes them)
    ...corruptCopiesIn(dir),
    join(dir, RECOVERY_NOTE),
    join(dir, `${RECOVERY_NOTE}.tmp`),
  ];
}

/** A-42: memories are only for this OS user: files 0600, the folder 0700 (best effort; no-op on Windows). */
function restrictModes(dir) {
  if (process.platform === "win32") return;
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* not ours to change */
  }
  for (const file of memoryFilesIn(dir)) {
    try {
      chmodSync(file, 0o600);
    } catch {
      /* not there */
    }
  }
}

/**
 * 「删除全部记忆」在记忆功能关闭（库没打开）时的落点：直接删掉全部文件。
 * 记忆开着时请用 `store.removeAll()`，它在打开的连接上做同样的事。
 * @returns {number} 删掉了几个文件
 */
export function wipeMemoryFiles(dir) {
  let removed = 0;
  for (const file of memoryFilesIn(dir)) {
    if (!existsSync(file)) continue;
    rmSync(file, { force: true });
    removed += 1;
  }
  return removed;
}

/**
 * Windows: renaming over a file that antivirus or an indexer has open fails with EPERM/EBUSY/EACCES for a moment (T-83).
 * Try again a few times (about 0.5 s in all) before giving up; other errors and other platforms throw at once.
 */
export function renameWithRetry(from, to, { rename = renameSync, tries = 8, waitMs = 60, platform = process.platform, sleep = sleepSync } = {}) {
  for (let i = 1; ; i++) {
    try {
      return rename(from, to);
    } catch (err) {
      if (platform !== "win32" || i >= tries || !["EPERM", "EBUSY", "EACCES"].includes(err?.code)) throw err;
      sleep(waitMs * i);
    }
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ── 记忆库 ────────────────────────────────────────────────────────────────

/**
 * 打开（或创建）记忆库。
 *
 * @param {object} opts
 * @param {string} [opts.dir] 状态目录（默认 `DSH_HOME/mobile-remote`，由调用方传入）
 * @param {() => number} [opts.now] 时间源（测试注入）
 */
export function openMemoryStore(opts = {}) {
  if (!opts.dir) throw new Error("openMemoryStore: dir is required");
  loadDatabaseSync(); // 先确认有 sqlite，再动磁盘
  const now = opts.now ?? (() => Date.now());
  const live = { purges: null }; // T-356: deletions that still have to leave the archive outlive a damaged database
  return withCorruptionRecovery((movedTo) => openRawMemoryStore(opts, movedTo, live), opts.dir, { now });
}

/**
 * T-344: open the database and run SQLite's integrity check. A damaged file throws an error that
 * `isCorruptionError` recognises (the connection is closed first, so the file can be moved).
 */
function openChecked(DatabaseSync, file) {
  let db;
  try {
    db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL;");
    const rows = db.prepare("PRAGMA integrity_check").all();
    const verdict = rows.map((r) => Object.values(r)[0]).join("; ");
    if (verdict !== "ok") throw Object.assign(new Error(`memory.db failed its integrity check: ${verdict.slice(0, 200)}`), { memoryCorrupt: true });
    return db;
  } catch (err) {
    try {
      db?.close();
    } catch {
      /* damaged */
    }
    throw err;
  }
}

/** `quarantined`: where the caller just moved a damaged database (a read error after open); rebuild from the archive. */
function openRawMemoryStore({ dir, now = () => Date.now(), walRetryMs = 1000, walRetries = 60, archiveFs } = {}, quarantined = null, live = {}) {
  const DatabaseSync = loadDatabaseSync();
  const file = join(dir, "memory.db");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // 上次推进衰减时的错误（null = 正常）。不抛出（不能拖垮对话），但要看得到——
  // 「注入成功、衰减没动」这种半对状态正是没有这个字段时查不出来的。
  let recallError = null;
  // T-344: a damaged database is moved aside (never deleted) and the memories come back from the archive.
  // A database that is simply gone is not rebuilt: the user (or a test) may have removed it on purpose.
  let movedTo = quarantined;
  const hadDb = existsSync(file);
  let db;
  try {
    db = openChecked(DatabaseSync, file);
  } catch (err) {
    if (!isCorruptionError(err)) throw err;
    movedTo = quarantineMemoryDb(dir, { stamp: now() });
    db = openChecked(DatabaseSync, file);
  }
  // T-63：删除与覆盖时把释放的内容清零，否则「删掉的原文」还躺在空闲页里。
  db.exec("PRAGMA secure_delete = ON;");
  db.exec(SCHEMA);
  restrictModes(dir); // memory.db, -wal and -shm exist now (SQLite creates them with the umask's 0644)
  // 旧库升级：逐列探测后补，避免每次启动都对已存在的列执行 ALTER 报错。
  const existing = new Set(
    db.prepare(`PRAGMA table_info(memory)`).all().map((r) => r.name),
  );
  for (const m of MIGRATIONS) {
    if (!existing.has(m.column)) db.exec(m.ddl);
  }
  // 老行补 last_recalled_at：否则它们永远算「从未被想起」而被立刻冻结。
  db.exec(`UPDATE memory SET last_recalled_at = created_at WHERE last_recalled_at IS NULL`);
  // T-50: rows from before evidence tracking start from their last edit; the ones the user typed are confirmed.
  db.exec(`UPDATE memory SET evidence_at = updated_at WHERE evidence_at IS NULL`);
  if (!existing.has("confirmed")) db.exec(`UPDATE memory SET confirmed = 1 WHERE source = 'manual'`);
  // T-344: rows from before `seq` keep their insertion order.
  db.exec(`UPDATE memory SET seq = id WHERE seq IS NULL`);

  /**
   * 全量卡（P1-12）：append-only JSONL，永不遗忘、**不注入提示词**。
   *
   * 为什么不放 SQLite：全量卡是"审计与回溯"用的，只追加、不更新、不删；
   * JSONL 能被 grep、能直接给用户看、坏一行不影响其余行。放进同一个库反而
   * 会让"删掉这条记忆"与"永久存档"两件事互相矛盾。
   */
  const archiveFile = join(dir, "memory-archive.jsonl");
  const fs = { ...defaultArchiveFs, ...defaultPurgeFs, ...archiveFs };
  // T-356: deletions whose text is still in the archive (a full disk refused the rewrite), see purge.js.
  const purges = createPurges({
    db, archiveFile, fs, rename: renameWithRetry, now,
    carried: movedTo ? [...(live.purges?.pending() ?? []), ...purgesOfDamaged(DatabaseSync, movedTo)] : [],
  });
  live.purges = purges;
  const finishPurges = (opts) => {
    const had = purges.pending().length > 0;
    const done = purges.finish(opts);
    if (had && done) truncateWal(); // a lifted term was on that list
    return done;
  };
  // T-344: whole lines only; a line a full disk refused waits and is written first next time. T-356: nothing is
  // written before what was deleted is gone.
  const archive = createArchiveWriter(archiveFile, {
    fs: {
      ...fs,
      append(to, line) {
        if (!finishPurges()) throw Object.assign(new Error(purges.error()?.message), { code: purges.error()?.code });
        fs.append(to, line);
      },
    },
  });
  let recovery = null;
  if (movedTo) {
    const { entries, mutes, skipped } = readArchive(archiveFile, { read: readWithoutDeleted(purges.pending()) });
    const { rows } = rowsFromArchive(entries);
    const restored = rebuildFromArchive(db, rows, { now: now() });
    rebuildMutes(db, mutes, { now: now(), max: MAX_MUTES });
    recovery = { at: now(), movedTo, restored, skipped };
  }
  // The counter continues from the highest value the database holds.
  let seqCounter = Number(db.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM memory`).get()?.s ?? 0);
  const nextSeq = () => ++seqCounter;
  const bumpSeq = (id) => {
    const s = nextSeq();
    db.prepare(`UPDATE memory SET seq = ? WHERE id = ?`).run(s, id);
    return s;
  };
  /** T-344: the archive line of a row: its whole state, so a rebuild needs nothing else. */
  const archiveRow = (action, row) => {
    if (!row) return;
    appendArchive(action, {
      id: row.id, scope: row.scope, kind: row.kind, text: row.text, source: row.source, seq: row.seq,
      pinned: row.pinned, expiresAt: row.expiresAt, dueAt: row.dueAt, doneAt: row.doneAt, confirmed: row.confirmed,
    });
  };
  /**
   * 把 WAL 里的旧页写回并截断：被删行的旧副本不能留在 memory.db-wal 里。
   * A-42: while another connection holds a read transaction (a second plugin instance on the same
   * DSH_HOME, a DB browser left open) SQLite answers `busy` instead of truncating, and `db.exec` used
   * to drop that answer. Now a busy checkpoint is retried in the background until it succeeds.
   */
  let walTimer = null;
  let walAttempts = 0;
  let closed = false;
  const checkpointOnce = () => {
    try {
      const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      return Number(row?.busy ?? 0) === 0;
    } catch {
      return false;
    }
  };
  const truncateWal = () => {
    if (closed) return;
    if (checkpointOnce()) return;
    walAttempts = 0;
    if (walTimer) return;
    const retry = () => {
      walTimer = null;
      if (closed || checkpointOnce() || ++walAttempts >= walRetries) return;
      walTimer = setTimeout(retry, walRetryMs);
      walTimer.unref?.();
    };
    walTimer = setTimeout(retry, walRetryMs);
    walTimer.unref?.();
  };
  /** 真删一批行，并清掉它们在存档里的痕迹。T-356: what the archive still holds is remembered with the deletion itself. */
  const hardDelete = (ids) => {
    if (ids.length === 0) return 0;
    const del = db.prepare(`DELETE FROM memory WHERE id = ?`);
    const n = purges.run(purgeIds(ids), () => ids.reduce((sum, id) => sum + Number(del.run(id).changes ?? 0), 0));
    archive.forget(ids);
    finishPurges();
    truncateWal();
    return n;
  };
  const appendArchive = (action, payload) => {
    // 存档失败不影响主流程：库里的数据才是权威，存档是冗余。T-344: but it is never half written, a refused line is
    // retried before the next one, and the failure shows on the memory page (`writeErrorOf`).
    archive.append({ at: now(), action, ...payload });
  };

  // T-356: finish what an earlier run could not purge (or only mark). A row on that list that still exists was edited:
  // its new text waited in memory then, so it is archived again.
  {
    const left = purges.pending();
    const ids = left.some((p) => p.kind === "all")
      ? db.prepare(`SELECT id FROM memory ORDER BY id ASC`).all().map((r) => r.id)
      : left.filter((p) => p.kind === "id").map((p) => Number(p.value));
    finishPurges({ force: hasMarkers(archiveFile) });
    for (const id of ids) archiveRow("add", get(id));
  }

  // T-63：旧版本软删除留下的行（原文还在）在打开时真删一遍，并清掉存档里的痕迹。
  const legacyDeleted = db
    .prepare(`SELECT id FROM memory WHERE deleted_at IS NOT NULL`)
    .all()
    .map((r) => r.id);
  if (legacyDeleted.length > 0) hardDelete(legacyDeleted);
  // 旧库在开 secure_delete 之前做过的修改与软删除，会把原文的旧副本留在页内空闲区：
  // 删掉行也碰不到它们。第一次以新版本打开时整库重建一次（VACUUM），之后
  // secure_delete 保证不再产生这种残片。user_version 记下「已经清过」；
  // 又出现了软删除行（有人退回过旧版本插件）时也再清一次。
  const SECURE_SINCE = 1;
  const version = Number(db.prepare(`PRAGMA user_version`).get()?.user_version ?? 0);
  if (version < SECURE_SINCE || legacyDeleted.length > 0) {
    try {
      db.exec("VACUUM;");
      truncateWal();
      db.exec(`PRAGMA user_version = ${SECURE_SINCE};`);
    } catch {
      // 磁盘满等：下次打开再试，不挡住记忆功能。
    }
  }

  const insert = db.prepare(
    `INSERT INTO memory (scope, text, source, session_id, origin, created_at, updated_at, pinned, stability, difficulty, last_recalled_at,
       kind, expires_at, due_at, evidence_at, confirmed, seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const selectAll = db.prepare(
    `SELECT * FROM memory WHERE deleted_at IS NULL AND kind = ? AND scope IN (${SCOPES.map(
      () => "?",
    ).join(",")}) ORDER BY pinned DESC, id DESC`,
  );
  const selectMutes = db.prepare(`SELECT * FROM memory_mute ORDER BY id ASC`);
  const listMutes = () => selectMutes.all().map((r) => ({ id: r.id, term: r.term, createdAt: r.created_at }));
  /** The archive line of a muted term; it has no `id` (those are memories). */
  const archiveMute = (m) => appendArchive("mute", { term: m.term, at: m.createdAt });
  // Terms from before the archive held them are added; ones an older plugin took off the list go. A database that is
  // simply gone is not a list the user emptied: the archive is left alone then, as for memories.
  if (hadDb) {
    const listed = listMutes();
    const archived = readArchive(archiveFile, { read: readWithoutDeleted(purges.pending()) }).mutes;
    const gone = archived.filter((a) => !listed.some((m) => sameTerm(m.term, a.term))).map((a) => a.term);
    if (gone.length > 0) {
      purges.run(purgeTerms(gone), () => gone.length);
      finishPurges();
    }
    for (const m of listed) if (!archived.some((a) => sameTerm(a.term, m.term))) archiveMute(m);
  }
  const facts = (visible) => selectAll.all("fact", ...visible).map(toMemory);

  /**
   * 写入一条记忆。
   *
   * 写入者唯一（只有这个函数写），并且每次写都是单条自动提交——不接受"批量半成功"。
   * 空文本 / 脱敏后为空 / scope 非法都直接拒绝，避免库里出现无法解释的行。
   */
  function add({
    scope, text, source = "conversation", sessionId = null, origin = null, pinned = false,
    kind = "fact", expiresAt = null, dueAt = null, doneAt = null,
  }) {
    const hers = isCompanionScope(scope);
    const s = hers ? scope : normalizeScope(scope);
    if (!s) throw new Error(`invalid scope: ${scope}`);
    if (!SOURCES.includes(source)) throw new Error(`invalid source: ${source}`);
    if (!KINDS.includes(kind)) throw new Error(`invalid kind: ${kind}`);
    const clean = scrubMemoryText(text ?? "");
    if (clean === "") throw new Error("memory text is empty after scrubbing");
    // T-50: what the user muted is not recorded from chat again (they can still add it by hand).
    if (source === "conversation" && mutedBy(clean, listMutes())) throw new Error("memory text mentions a muted term");
    const t = now();
    // T-50: the user saying the same thing again is evidence, not a second row.
    if (source === "conversation") {
      const same = db
        .prepare(`SELECT id FROM memory WHERE kind = ? AND scope = ? AND text = ? AND done_at IS NULL LIMIT 1`)
        .get(kind, s, clean);
      if (same) {
        db.prepare(`UPDATE memory SET evidence_at = ?, seq = ? WHERE id = ?`).run(t, nextSeq(), same.id);
        if (kind === "fact") markRecalled([same.id]);
        return { ...get(same.id), restated: true };
      }
    }
    if (hers && allowCompanionScopes(db)) truncateWal();
    const info = insert.run(
      s,
      clean,
      source,
      sessionId,
      origin == null ? null : scrubMemoryText(String(origin)),
      t,
      t,
      pinned ? 1 : 0,
      DEFAULT_STABILITY_DAYS,
      DEFAULT_DIFFICULTY,
      // 写入也算一次「想起」：遗忘曲线从这一刻起算。
      t,
      kind,
      validTime(expiresAt),
      validTime(dueAt),
      t,
      source === "conversation" ? 0 : 1,
      nextSeq(),
    );
    const id = Number(info.lastInsertRowid);
    if (validTime(doneAt) !== null) db.prepare(`UPDATE memory SET done_at = ? WHERE id = ?`).run(validTime(doneAt), id);
    const created = get(id);
    // 全量卡：只追加，永不遗忘。库里的行会被编辑/删除，存档不会。
    archiveRow("add", created);
    return created;
  }

  function get(id) {
    const row = db.prepare(`SELECT * FROM memory WHERE id = ?`).get(id);
    return row ? toMemory(row) : null;
  }

  /** 某个模式能看到的全部记忆（硬过滤在这里，不在调用方）。T-50: facts only; promises have listPromises. */
  function listVisible(mode) {
    return withStatus(facts(scopesVisibleTo(mode)));
  }

  /** T-50: derived per-row flags for the memory page (status, muted). */
  function withStatus(rows) {
    const at = new Date(now());
    const mutes = listMutes();
    return rows.map((r) => ({
      ...r,
      status: r.kind === "promise" ? promiseStatus(r, at) : evidenceStatusOf(r, at),
      evidence: r.kind === "promise" ? 1 : Math.round(evidenceWeightOf(r, at) * 100) / 100,
      muted: mutedBy(r.text, mutes) !== null,
    }));
  }

  /** T-50: open promises first (soonest due first, undated last), then done ones (latest first). */
  function listPromises(mode, { includeDone = true } = {}) {
    const rows = selectAll.all("promise", ...scopesVisibleTo(mode)).map(toMemory);
    const open = rows.filter((r) => r.doneAt == null);
    const done = includeDone ? rows.filter((r) => r.doneAt != null) : [];
    open.sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || a.id - b.id);
    done.sort((a, b) => b.doneAt - a.doneAt);
    return withStatus([...open, ...done]);
  }

  /** T-344: after a change of state: bump the sequence and archive the row as it is now. */
  const afterChange = (id, n) => {
    if (Number(n ?? 0) === 0) return get(id);
    bumpSeq(id);
    const row = get(id);
    archiveRow("set", row);
    return row;
  };

  function setDone(id, done) {
    return afterChange(id, db.prepare(`UPDATE memory SET done_at = ?, updated_at = ? WHERE id = ? AND kind = 'promise'`).run(done ? now() : null, now(), id).changes);
  }

  function setDue(id, dueAt) {
    return afterChange(id, db.prepare(`UPDATE memory SET due_at = ?, updated_at = ? WHERE id = ? AND kind = 'promise'`).run(validTime(dueAt), now(), id).changes);
  }

  /** T-50: pin or unpin; `expiresAt` (ms or null) is when the pin stops counting. Unpinning clears the expiry. */
  function setPinned(id, pinned, expiresAt = null) {
    const n = db.prepare(`UPDATE memory SET pinned = ?, expires_at = ?, updated_at = ?, evidence_at = ? WHERE id = ?`).run(
      pinned ? 1 : 0,
      pinned ? validTime(expiresAt) : null,
      now(),
      now(),
      id,
    ).changes;
    return afterChange(id, n);
  }

  /** T-50: "still true": the user stands behind this fact, so it stops fading. */
  function confirm(id) {
    const t = now();
    const n = db.prepare(`UPDATE memory SET confirmed = 1, evidence_at = ?, updated_at = ? WHERE id = ?`).run(t, t, id).changes;
    markRecalled([Number(id)]);
    return afterChange(id, n);
  }

  function addMute(term) {
    const clean = scrubMemoryText(String(term ?? "").replace(/\s+/g, " ")).slice(0, MAX_MUTE_TERM).trim();
    if (clean === "") throw new Error("mute term is empty");
    const existing = listMutes();
    const same = existing.find((m) => m.term.toLowerCase() === clean.toLowerCase());
    if (same) return same;
    if (existing.length >= MAX_MUTES) throw new Error(`at most ${MAX_MUTES} muted terms`);
    const info = db.prepare(`INSERT INTO memory_mute (term, created_at) VALUES (?, ?)`).run(clean, now());
    const added = listMutes().find((m) => m.id === Number(info.lastInsertRowid));
    archiveMute(added); // T-344: a rebuild keeps it
    return added;
  }

  /** Deleting a muted term leaves no copy of it: secure_delete zeroes the page, the WAL is truncated, its archive line goes. */
  function removeMute(id) {
    const term = listMutes().find((m) => m.id === Number(id))?.term;
    if (term === undefined) return false;
    const n = purges.run(purgeTerms([term]), () => Number(db.prepare(`DELETE FROM memory_mute WHERE id = ?`).run(Number(id)).changes ?? 0));
    if (n > 0) {
      archive.forgetMute(term);
      finishPurges();
      truncateWal();
    }
    return n > 0;
  }

  /**
   * 检索。生活模式下即使命中 work 条目也不会返回——过滤发生在打分之前。
   *
   * 检索**不过衰减阈值**：这是全量卡的入口，旧记忆也查得到。「查到一次即解冻」
   * （surfcore 的做法）在这里落地——返回结果时顺手推进保留度，于是同一条记忆
   * 下次就有机会重新进入衰减卡。反过来做（检索也过滤掉冻结项）会让用户
   * 永远找不回自己说过的话，那比忘记更糟。
   */
  function search(query, { mode = "work", limit = 10, thaw = true } = {}) {
    const terms = queryTerms(query);
    if (terms.length === 0) return [];
    const rows = listVisible(mode);
    if (rows.length === 0) return [];
    const scores = bm25Scores(
      rows.map((r) => `${r.text} ${r.origin ?? ""}`),
      terms,
    );
    const hits = rows
      .map((r, i) => ({ ...r, score: scores[i] }))
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    if (thaw && hits.length > 0) {
      try {
        // 只在「本来会被忘记」的条目上推进，避免每次搜索都把全部记忆刷成高保留度。
        const at = new Date(now());
        const cold = hits.filter((r) => retentionOfRow(r, at) < FORGET_THRESHOLD);
        if (cold.length > 0) markRecalled(cold.map((r) => r.id));
      } catch {
        // 解冻失败不影响检索结果。
      }
    }
    return hits;
  }

  /**
   * 编辑一条记忆。被改掉的旧文字与删除同等对待（T-63 fix）：库里 secure_delete 清零、
   * WAL 截断、存档里这条的旧行剔除，再追加一行新文字——存档始终只有现在的版本。
   */
  function edit(id, text) {
    const clean = scrubMemoryText(text ?? "");
    if (clean === "") throw new Error("memory text is empty after scrubbing");
    const changed = purges.run(purgeIds([id]), () => {
      // T-50: an edit is the user standing behind the new text: confirmed, fresh evidence.
      const n = Number(db.prepare(`UPDATE memory SET text = ?, updated_at = ?, evidence_at = ?, confirmed = 1 WHERE id = ? AND deleted_at IS NULL`).run(clean, now(), now(), id).changes ?? 0);
      if (n > 0) bumpSeq(id);
      return n;
    });
    const row = get(id);
    if (changed > 0 && row) {
      archive.forget([Number(id)]);
      finishPurges();
      archiveRow("add", row); // waits while the old text could not be purged
      truncateWal();
    }
    return row;
  }

  function setScope(id, scope) {
    const s = normalizeScope(scope);
    if (!s) throw new Error(`invalid scope: ${scope}`);
    const n = db.prepare(`UPDATE memory SET scope = ?, updated_at = ? WHERE id = ?`).run(
      s,
      now(),
      id,
    ).changes;
    return afterChange(id, n);
  }

  /**
   * 删除一条（T-63：硬删除）。库里的行、WAL 里的旧页、全量存档里的行一起没了；
   * 导出与备份读的是库，自然也不再有它。
   * @returns {boolean} 是否真的删掉了一条
   */
  function remove(id) {
    return hardDelete([Number(id)]) > 0;
  }

  /** T-357: every memory of one scope (a companion the user lets go of). Returns how many. */
  function removeScope(scope) {
    return hardDelete(db.prepare(`SELECT id FROM memory WHERE scope = ?`).all(scope).map((r) => r.id));
  }

  /** T-357: how many memories each companion has here, by her key. */
  function companionCounts() {
    const rows = db.prepare(`SELECT scope, COUNT(*) AS n FROM memory WHERE scope LIKE 'companion:%' GROUP BY scope`).all();
    return Object.fromEntries(rows.map((r) => [r.scope.slice("companion:".length), Number(r.n)]));
  }

  /**
   * 删除全部记忆（T-63）：清空表、清空存档、截断 WAL。库文件留着（连接还开着），
   * 但里面已没有任何一条原文。
   * @returns {number} 删掉了几条
   */
  function removeAll() {
    const n = purges.run(PURGE_ALL, () => {
    db.prepare(`DELETE FROM memory_mute`).run(); // T-50: muted terms are the user's words too
      return Number(db.prepare(`DELETE FROM memory`).run().changes ?? 0);
    });
    archive.clear();
    for (const copy of corruptCopiesIn(dir)) rmSync(copy, { force: true }); // T-344: moved-aside damaged databases
    finishPurges(); // 存档写不了：记着，下次写之前先清
    // A-42: a rewrite interrupted between write and rename leaves this copy of the archive behind.
    rmSync(`${archiveFile}.tmp`, { force: true });
    truncateWal();
    return n;
  }

  /**
   * 记录一批召回，并按（受 FSRS 启发的）衰减参数推进（P1-13 的「提及后回升」）。
   *
   * 为什么这里就改 stability / difficulty 而不只是 count：全量卡里的旧记忆一旦
   * 被检索到，就该「解冻」——它刚刚被证明还有用。只加计数而不推进保留度，
   * 会让一条很旧但确实被反复用到的记忆永远处在要被遗忘的边缘。
   *
   * 这是推进衰减的**唯一写者**：`contextFor`（注入即想起）与 `search`（查到即解冻）
   * 都走这里。两处各写一遍曾经导致「注入成功、衰减没动」这种半对状态查不出来。
   *
   * @param {number[]} ids
   * @returns {number} 实际推进了几条（id 不存在/已删的不计）
   */
  function markRecalled(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return 0;
    try {
      const readOne = db.prepare(
        `SELECT stability, difficulty FROM memory WHERE id = ?`,
      );
      const bump = db.prepare(
        `UPDATE memory SET recall_count = recall_count + 1, stability = ?, difficulty = ?, last_recalled_at = ? WHERE id = ?`,
      );
      const t = now();
      let recalled = 0;
      for (const id of ids) {
        const row = readOne.get(id);
        if (!row) continue;
        bump.run(
          nextStability(row.stability, row.difficulty),
          nextDifficulty(row.difficulty),
          t,
          id,
        );
        recalled += 1;
      }
      // 成功一次就清掉上次的错误：否则诊断页会一直显示一个已经恢复的旧故障。
      if (recalled > 0) recallError = null;
      return recalled;
    } catch (err) {
      // 不抛出（记账失败不能拖垮对话），但留下来给人看——静默失败正是上一版的坑。
      recallError = err?.message ?? String(err);
      return 0;
    }
  }

  /**
   * 导出：给用户一个能带走的 JSON。只有现存的记忆——删掉的不该出现在任何导出或备份里
   * （T-63）。`deleted_at` 条件只为防御：硬删除之后不会再有这种行。
   */
  function exportAll() {
    return db
      .prepare(`SELECT * FROM memory WHERE deleted_at IS NULL ORDER BY id ASC`)
      .all()
      .map(toMemory);
  }

  function countVisible(mode) {
    return listVisible(mode).length;
  }

  /**
   * 把可见记忆拼成一段可以塞进模型上下文的文字（T7 的「能召回」）。
   *
   * 为什么不直接拼全部：记忆会越攒越多，全量注入既贵又会淹掉当前任务。
   * 所以先按相关度取（[query] 非空时走 BM25），否则按「置顶优先 + 最近更新」
   * 取一个固定的少量条目；总数有上限，超出的部分留在库里，靠 search 按需查。
   *
   * 隐私边界与检索同源：生活模式下 `work` 条目在 SQL 层就被过滤掉，
   * 这里拿不到，也就不可能被拼进上下文。
   */
  function contextFor(mode, { query = "", limit = 20, maxChars = 1500 } = {}) {
    // 衰减卡（P1-12）：进提示词的只有「还没忘掉」的那些。
    // 冻结的记忆仍在库里、`search()` 依然查得到——那是全量卡；进提示词的
    // 只有衰减卡。两者不是同一个集合，这是双卡设计的关键。
    const at = new Date(now());
    // T-50: muted facts never reach the prompt; expired pins and faded facts are dropped by partitionInjectable.
    const { injectable } = partitionInjectable(listVisible(mode).filter((r) => !r.muted), {
      now: at,
      limit,
      threshold: FORGET_THRESHOLD,
    });
    const base = injectable.map((x) => x.row);
    if (base.length === 0) return "";
    const rows = query.trim()
      ? (() => {
          const terms = queryTerms(query);
          if (terms.length === 0) return base.slice(0, limit);
          const scores = bm25Scores(
            base.map((r) => `${r.text} ${r.origin ?? ""}`),
            terms,
          );
          return base
            .map((r, i) => ({ ...r, score: scores[i] }))
            .filter((r) => r.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);
        })()
      : base
          .sort((a, b) => {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
            return (b.seq ?? 0) - (a.seq ?? 0) || b.id - a.id; // T-344: latest change first, by sequence not clock
          })
          .slice(0, limit);
    if (rows.length === 0) return "";
    const lines = [];
    let used = 0;
    for (const r of rows) {
      const line = `- ${r.text}`;
      // 单条超长记忆不该把整段上下文挤爆：截断而不是整条丢掉。
      const clipped =
        line.length > 300 ? `${line.slice(0, 299)}…` : line;
      if (used + clipped.length + 1 > maxChars) break;
      lines.push(clipped);
      used += clipped.length + 1;
    }
    if (lines.length === 0) return "";
    // 注入过一次 = 被想起一次，推进衰减参数（P1-13 的「提及后回升」）。
    //
    // 这里**不过滤冷热**：决定"要不要记账"的是"它有没有被注入进这次对话"，
    // 而不是"它当时冷不冷"。只推进冷记忆会让新记忆的 stability 永远停在初值。
    markRecalled(rows.slice(0, lines.length).map((r) => r.id));
    return lines.join("\n");
  }

  /**
   * T-50: the open follow-ups the agent committed to, for the prompt. Muted ones are left out; at most `limit`,
   * soonest due first. Times are this PC's local time.
   */
  function promisesContextFor(mode, { limit = 5 } = {}) {
    const at = now();
    const mutes = listMutes();
    const open = listPromises(mode, { includeDone: false }).filter((p) => !mutedBy(p.text, mutes)).slice(0, limit);
    return open
      .map((p) => {
        const due = p.dueAt == null ? "" : `（${p.dueAt <= at ? "已过期限 / overdue, " : ""}期限 / due ${localStamp(p.dueAt)}）`;
        const line = `- ${p.text}${due}`;
        return line.length > 300 ? `${line.slice(0, 299)}…` : line;
      })
      .join("\n");
  }

  /** T-50: the muted terms, for the prompt ("do not bring these up"). */
  function mutedTermsFor() {
    return listMutes().map((m) => m.term);
  }

  function close() {
    checkpointOnce();
    closed = true;
    if (walTimer) clearTimeout(walTimer);
    walTimer = null;
    try {
      db.close();
    } catch {
      // 已经关闭
    }
  }

  return {
    file,
    add,
    get,
    listVisible,
    search,
    edit,
    setScope,
    remove,
    removeScope,
    companionCounts,
    removeAll,
    markRecalled,
    exportAll,
    countVisible,
    contextFor,
    // T-50
    listPromises,
    setDone,
    setDue,
    setPinned,
    confirm,
    listMutes,
    addMute,
    removeMute,
    promisesContextFor,
    mutedTermsFor,
    /** 最近一次推进衰减的错误（null = 正常）。诊断与测试用。 */
    recallErrorOf: () => recallError,
    /** T-344: the last recovery from a damaged or missing database ({at, movedTo, restored, skipped}), or null. */
    recoveryOf: () => recovery,
    /** T-344: why the archive could not be written ({code, message}) while lines wait for the disk, or null. */
    writeErrorOf: () => archive.error() ?? purges.error(),
    /** T-344: purge and write what waits for the disk; true when nothing waits any more. */
    flushArchive: () => finishPurges() && archive.flush(),
    close,
  };
}

/** 行 → 对外对象。字段名用 camelCase，App 侧不用知道 SQL 列名。 */
function toMemory(row) {
  return {
    id: row.id,
    scope: row.scope,
    text: row.text,
    source: row.source,
    sessionId: row.session_id ?? null,
    origin: row.origin ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    recallCount: row.recall_count,
    pinned: row.pinned === 1,
    // 衰减卡参数：`retention` 是派生量（由 retentionOfRow 现算），
    // 存的是它依赖的三个原始值，方便测试与诊断直接看到。
    stability: row.stability ?? DEFAULT_STABILITY_DAYS,
    difficulty: row.difficulty ?? DEFAULT_DIFFICULTY,
    lastRecalledAt: row.last_recalled_at ?? row.created_at ?? null,
    deletedAt: row.deleted_at ?? null,
    // T-50
    kind: row.kind ?? "fact",
    expiresAt: row.expires_at ?? null,
    dueAt: row.due_at ?? null,
    doneAt: row.done_at ?? null,
    evidenceAt: row.evidence_at ?? row.updated_at ?? null,
    confirmed: row.confirmed === 1,
    seq: row.seq ?? row.id, // T-344
  };
}

/** A time in ms, or null: anything else (strings, NaN, negatives) is not a time. */
function validTime(v) {
  const n = typeof v === "number" ? v : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function promiseStatus(row, at) {
  if (row.doneAt != null) return "done";
  if (row.dueAt != null && row.dueAt <= at.getTime()) return "overdue";
  return "open";
}

/** `2026-11-26 15:00` in this PC's local time (what the agent and the user both read). */
function localStamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
