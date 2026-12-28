/**
 * 备份、恢复与「预演恢复」（P1-16）。
 *
 * 为什么需要预演：恢复是一次**不可撤销的写入**，而用户手里的备份文件可能来自
 * 另一台电脑、另一个版本、甚至是手改过的。让他在真写之前先看清「会写进去多少条、
 * 跳过多少条、为什么跳过」，比事后提供一个「撤销」便宜得多。
 *
 * 为什么预演和真恢复必须是同一份计划：如果预演走一套判断、真恢复走另一套，
 * 预演就变成了一句安慰话——它会说「将恢复 42 条」，而实际写进去 40 条。
 * 所以两者都调 `planRestore()`，真恢复只是把计划执行一遍。
 *
 * **备份里没有凭据，这是刻意的**：
 *   - `auth-token`（连接口令）与 `relay/`（中继身份私钥）能让别人冒充这台电脑
 *     或这个账号。备份文件通常被放进网盘、聊天记录、U 盘，一旦带上它们，
 *     泄露面就从"一台机器"变成"所有存过备份的地方"。
 *   - `held-queue`（暂存待发消息）与 `send-receipts`（幂等回执）具有强时效性，
 *     恢复到另一台设备只会产生重复投递与陈旧状态。
 * 所以恢复之后需要在**新设备上重新扫码配对**——这是设计，不是缺陷，要说出来。
 *
 * 恢复是**只增不删**的：已有条目按 (scope, text) 判重后跳过，绝不因为备份里
 * 没有某条就删掉本机现有的。这样即使用户拿错了备份文件，也不会丢东西。
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { SCOPES } from "./memory/store.js";
import { companionScope, isCompanionScope } from "./memory/companion-scope.js";
import { parseHm } from "./notify-copy.js";
import { RING_MINUTES } from "./assistant-prefs.js";
import { MAX_IMPORTED_CARDS, validatePersonaCard } from "./persona-cards.js";

/** 文件里的格式标记。读到别的值说明这不是我们的备份，不要试着"尽力解析"。 */
export const BACKUP_FORMAT = "dsh-mobile-backup";

/** 版本号。将来改结构时递增，旧版本仍需可读。 */
export const BACKUP_VERSION = 1;

/** 单条记忆的长度上限，与 `/api/memory` 的写入校验保持一致。 */
const MAX_TEXT = 4000;

/** 一次恢复的条数上限：防止一个巨型/畸形文件把库灌满。 */
export const MAX_RESTORE_ITEMS = 5000;

/**
 * Largest restore request body, in bytes (T-55, finding E5). The generic 64 KiB body limit made
 * every real backup fail as "not valid JSON". 32 MiB holds MAX_RESTORE_ITEMS full-length items of
 * ASCII text with room to spare; anything larger is refused with a 413 that says so.
 */
export const MAX_RESTORE_BODY_BYTES = 32 * 1024 * 1024;

/**
 * 备份内容里**明确不包含**的东西。写进文件本身，让拿到备份的人一眼看到
 * "这里面没有口令"，而不是去猜。
 */
export const BACKUP_EXCLUDES = [
  "auth-token（连接口令）",
  "relay/（中继身份私钥与设备名单）",
  "held-queue（暂存待发消息）",
  "send-receipts（幂等回执）",
  "session-titles / session-activity / session-message-time（与本机会话 id 绑定）",
];

/** T-103: hand-off templates the user wrote on the phone. The phone owns them; a backup only carries them. */
export const MAX_HANDOFF_CLAUSES = 20;
export const MAX_HANDOFF_TITLE = 20;
export const MAX_HANDOFF_TEXT = 500;

/**
 * Keeps the entries that are `{ title, text }` within the limits (counted in code points; a clause is
 * one line). Anything else is dropped: the list comes from the phone or from a file.
 */
export function sanitizeHandoff(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (out.length >= MAX_HANDOFF_CLAUSES) break;
    if (typeof item?.title !== "string" || typeof item?.text !== "string") continue;
    const title = item.title.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
    const text = item.text.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
    if (!title || !text || [...title].length > MAX_HANDOFF_TITLE || [...text].length > MAX_HANDOFF_TEXT) continue;
    const key = `${title}\u0000${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ title, text });
  }
  return out;
}

/** T-31: the imported persona cards that pass the same check as an import; at most MAX_IMPORTED_CARDS, no repeated id. */
export function sanitizePersonaCards(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const card of raw) {
    if (out.length >= MAX_IMPORTED_CARDS) break;
    if (!validatePersonaCard(card).ok || seen.has(card.id)) continue;
    seen.add(card.id);
    out.push(structuredClone(card));
  }
  return out;
}

/**
 * 生成备份对象。
 *
 * @param {object} e
 * @param {object|null} e.store 记忆库（null = 记忆功能没开，仍可备份人格）
 * @param {{get: () => object}} e.prefs 助手偏好
 * @param {() => number} [e.now]
 * @param {unknown} [e.handoff] hand-off templates sent by the phone (T-103); absent or empty = not in the file
 * @param {unknown[]} [e.personaCards] the persona cards imported on this computer (T-31); none = not in the file
 */
export function buildBackup({ store, prefs, now = () => Date.now(), handoff, personaCards }) {
  const memories = store ? store.exportAll() : [];
  const clauses = sanitizeHandoff(handoff);
  const cards = sanitizePersonaCards(personaCards);
  return {
    ...(clauses.length > 0 ? { handoff: clauses } : {}),
    ...(cards.length > 0 ? { personaCards: cards } : {}),
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date(now()).toISOString(),
    // 只备份"关于这个人"的数据：记忆 + 模式/人格/安静时段。
    // 会话、任务、审批都是电脑上那一刻的状态，不属于可搬运的用户数据。
    excludes: BACKUP_EXCLUDES,
    assistant: prefs?.get?.() ?? null,
    memories: memories.map((m) => ({
      scope: m.scope,
      text: m.text,
      source: m.source === "manual" ? "manual" : "conversation",
      origin: m.origin ?? null,
      pinned: Boolean(m.pinned),
      // 衰减参数一并带走：否则恢复后所有旧记忆都会被当成"刚记住"，
      // 到第 60 天集体消失一次——那不是恢复，是重置。
      stability: typeof m.stability === "number" ? m.stability : undefined,
      difficulty: typeof m.difficulty === "number" ? m.difficulty : undefined,
      lastRecalledAt:
        typeof m.lastRecalledAt === "number" ? m.lastRecalledAt : undefined,
      // T-50: promises, pin expiry, due / done times (only when set, so a plain fact keeps its old shape).
      ...(m.kind === "promise" ? { kind: "promise" } : {}),
      ...(typeof m.expiresAt === "number" ? { expiresAt: m.expiresAt } : {}),
      ...(typeof m.dueAt === "number" ? { dueAt: m.dueAt } : {}),
      ...(typeof m.doneAt === "number" ? { doneAt: m.doneAt } : {}),
      // T-63：删掉的记忆不进备份（exportAll 只给现存的）。旧备份里带 `deleted: true`
      // 的条目在恢复时仍会被跳过（见 validateMemory）。
    })),
    // T-50: the "stop mentioning X" list.
    mutes: store?.listMutes ? store.listMutes().map((m) => m.term) : [],
  };
}

// ── 备份口令（T-63，可选）────────────────────────────────────────────────
//
// 不设口令时备份是明文 JSON（原样可读，便于用户自己检查）。设了口令时整份备份用
// scrypt 派生的密钥做 AES-256-GCM 加密，文件里只剩格式标记与密文：拿到文件但不知道
// 口令的人读不到任何一条记忆。口令只在请求里出现一次，插件不保存它。

/**
 * 口令最短长度，按字符（code point）数，不按 UTF-16 单元（A-16）。A backup file can be attacked
 * offline at full speed, so this follows NIST SP 800-63B-4 for single-factor passwords: at least
 * 15 characters, plus a check against obviously guessable ones (`passphraseProblem`).
 */
export const MIN_BACKUP_PASSPHRASE = 15;

/** A few long passphrases that are on every list; the shape checks below catch most of the rest. */
const COMMON_PASSPHRASES = new Set([
  "passwordpassword", "password1234567", "123456789012345", "1234567890123456", "qwertyuiopasdfg",
  "qwertyuiopasdfgh", "1q2w3e4r5t6y7u8i", "iloveyouiloveyou", "abcdefghijklmno", "abcdefghijklmnop",
]);

/** Why `passphrase` is too weak for an offline-attackable backup, or null if it is acceptable. */
export function passphraseProblem(passphrase) {
  if (typeof passphrase !== "string") return `口令至少 ${MIN_BACKUP_PASSPHRASE} 个字符 / the passphrase needs at least ${MIN_BACKUP_PASSPHRASE} characters`;
  const chars = [...passphrase.normalize("NFC")];
  if (chars.length < MIN_BACKUP_PASSPHRASE) return `口令至少 ${MIN_BACKUP_PASSPHRASE} 个字符 / the passphrase needs at least ${MIN_BACKUP_PASSPHRASE} characters`;
  const folded = chars.join("").toLowerCase();
  if (new Set(chars.filter((c) => c.trim() !== "")).size < 5 || /^(.+?)\1+$/su.test(folded) || COMMON_PASSPHRASES.has(folded.replace(/\s+/g, ""))) {
    return "这个口令太容易猜 / this passphrase is too easy to guess: use a few unrelated words";
  }
  return null;
}

/**
 * Written now: scrypt N=2^17, r=8, p=1 (OWASP's minimum for scrypt, A-16). 3.3.0 wrote N=2^15;
 * those backups still open. No other parameter set is accepted from a file (T-63: a file must not
 * be able to make the plugin spend unbounded time or memory).
 */
const KDF = { name: "scrypt", N: 1 << 17, r: 8, p: 1, keyLen: 32 };
const ACCEPTED_KDF = [KDF, { name: "scrypt", N: 1 << 15, r: 8, p: 1, keyLen: 32 }];

/** One scrypt at a time (each takes ~128 MiB and a few hundred ms), off the event loop. */
let kdfQueue = Promise.resolve();
const deriveKey = (passphrase, salt, kdf = KDF) => {
  const run = () =>
    new Promise((resolve, reject) =>
      scrypt(String(passphrase).normalize("NFC"), salt, kdf.keyLen ?? 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * kdf.N * kdf.r + 1024 * 1024 }, (err, key) =>
        err ? reject(err) : resolve(key),
      ),
    );
  const next = kdfQueue.then(run, run);
  kdfQueue = next.catch(() => {});
  return next;
};

/** 备份文件是不是加了口令的。 */
export function isEncryptedBackup(payload) {
  return Boolean(payload && typeof payload === "object" && payload.encrypted && typeof payload.encrypted === "object");
}

/**
 * 给备份加口令。返回 `{ format, version, encrypted: {...} }`，可直接存成文件。
 * @param {object} backup buildBackup 的结果
 * @param {string} passphrase 至少 MIN_BACKUP_PASSPHRASE 个字符，且不是 passphraseProblem 认为好猜的
 * @returns {Promise<object>}
 */
export async function encryptBackup(backup, passphrase) {
  const problem = passphraseProblem(passphrase);
  if (problem) throw Object.assign(new Error(problem), { code: "weak-passphrase" });
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveKey(passphrase, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  // 格式标记作为附加认证数据：密文被挪到别的格式里会解不开。
  cipher.setAAD(Buffer.from(`${BACKUP_FORMAT}/${BACKUP_VERSION}`));
  const data = Buffer.concat([cipher.update(JSON.stringify(backup), "utf8"), cipher.final()]);
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    // T-103: lets the phone tell whether this plugin put its hand-off templates inside.
    ...(backup?.handoff || backup?.personaCards ? { includes: [...(backup.handoff ? ["handoff"] : []), ...(backup.personaCards ? ["personaCards"] : [])] } : {}),
    encrypted: {
      kdf: { name: KDF.name, N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString("base64") },
      cipher: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    },
  };
}

/**
 * 解开加了口令的备份。口令不对、文件被改过、参数不认识都抛错（`code` 区分）。
 * @returns {object} 原始备份对象（再交给 planRestore / applyRestore）
 */
export async function decryptBackup(envelope, passphrase) {
  const e = envelope?.encrypted;
  if (!e || e.cipher !== "aes-256-gcm" || e.kdf?.name !== "scrypt") {
    throw Object.assign(new Error("不认识的加密格式 / unknown encryption format"), { code: "bad-backup" });
  }
  if (typeof passphrase !== "string" || passphrase === "") {
    throw Object.assign(new Error("这份备份设了口令 / this backup needs its passphrase"), { code: "passphrase-required" });
  }
  // 参数来自文件：只接受我们自己写的那一组。scryptSync 在事件循环上跑，放宽就等于让一个
  // 恶意文件把插件卡住或吃光内存（T-63 fix）。
  const N = Number(e.kdf.N);
  const r = Number(e.kdf.r);
  const p = Number(e.kdf.p);
  if (!ACCEPTED_KDF.some((k) => k.N === N && k.r === r && k.p === p)) {
    throw Object.assign(new Error("加密参数不是本插件写的 / encryption parameters not written by this plugin"), { code: "bad-backup" });
  }
  const tag = Buffer.from(String(e.tag), "base64");
  if (tag.length !== 16) {
    throw Object.assign(new Error("口令不对，或文件已损坏 / wrong passphrase, or the file is damaged"), { code: "bad-passphrase" });
  }
  try {
    const key = await deriveKey(passphrase, Buffer.from(String(e.kdf.salt), "base64"), { N, r, p, keyLen: 32 });
    // authTagLength: a truncated tag is refused instead of checked on fewer bits (DEP0182).
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(String(e.iv), "base64"), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(`${envelope.format}/${envelope.version}`));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(Buffer.from(String(e.data), "base64")), decipher.final()]);
    return JSON.parse(plain.toString("utf8"));
  } catch {
    throw Object.assign(new Error("口令不对，或文件已损坏 / wrong passphrase, or the file is damaged"), { code: "bad-passphrase" });
  }
}

/**
 * 校验一条待恢复的记忆。返回 `{ ok: true, item }` 或 `{ ok: false, reason }`。
 *
 * 备份文件是外部输入，一律当作不可信：不信任任何字段的类型，也不信任长度。
 */
function timeOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

function validateMemory(raw, index) {
  if (!raw || typeof raw !== "object") {
    return { ok: false, reason: "不是对象", index };
  }
  const scope = raw.scope;
  if (!SCOPES.includes(scope) && !isCompanionScope(scope)) {
    return { ok: false, reason: `scope 非法（${String(scope)}）`, index };
  }
  if (typeof raw.text !== "string") {
    return { ok: false, reason: "text 不是字符串", index };
  }
  const text = raw.text.trim();
  if (text === "") return { ok: false, reason: "text 为空", index };
  if (text.length > MAX_TEXT) {
    return { ok: false, reason: `text 超过 ${MAX_TEXT} 字符`, index };
  }
  if (raw.deleted === true) {
    // 旧版本的备份会带上软删除的条目：删掉的就是删掉了，不恢复。
    return { ok: false, reason: "备份里这条已删除", index };
  }
  return {
    ok: true,
    index,
    item: {
      scope,
      text,
      source: raw.source === "manual" ? "manual" : "conversation",
      origin: typeof raw.origin === "string" ? raw.origin : null,
      pinned: raw.pinned === true,
      kind: raw.kind === "promise" ? "promise" : "fact",
      expiresAt: timeOrNull(raw.expiresAt),
      dueAt: timeOrNull(raw.dueAt),
      doneAt: timeOrNull(raw.doneAt),
    },
  };
}

/**
 * 算出「这次恢复会做什么」。纯函数：不写库、不改任何状态。
 *
 * @param {unknown} payload 备份文件解析后的对象
 * @param {object} e
 * @param {object|null} e.store
 * @param {{get: () => object}} e.prefs
 * @returns {{ok: boolean, error?: string, counts: object, items: object[], skipped: object[], assistant: object|null}}
 */
export function planRestore(payload, { store, prefs, personaCards } = {}) {
  const empty = {
    ok: false,
    counts: { total: 0, willAdd: 0, willSkip: 0, invalid: 0 },
    items: [],
    skipped: [],
    assistant: null,
  };

  if (!payload || typeof payload !== "object") {
    return { ...empty, error: "备份内容不是对象" };
  }
  if (payload.format !== BACKUP_FORMAT) {
    return {
      ...empty,
      error: `不是 DSH Mobile 的备份（format=${String(payload.format)}）`,
    };
  }
  if (!Number.isInteger(payload.version) || payload.version < 1) {
    return { ...empty, error: "备份版本号缺失或非法" };
  }
  if (payload.version > BACKUP_VERSION) {
    // 新版本备份可能带旧代码看不懂的字段。与其"尽力恢复"出一个半截状态，
    // 不如明确拒绝并告诉用户升级插件。
    return {
      ...empty,
      error: `备份来自更新的版本（v${payload.version}），请先升级插件`,
    };
  }
  const rawList = payload.memories;
  if (rawList !== undefined && !Array.isArray(rawList)) {
    return { ...empty, error: "memories 不是数组" };
  }
  const list = Array.isArray(rawList) ? rawList : [];
  if (list.length > MAX_RESTORE_ITEMS) {
    return {
      ...empty,
      error: `一次最多恢复 ${MAX_RESTORE_ITEMS} 条，这份备份有 ${list.length} 条`,
    };
  }

  // 本机已有条目：按 (scope, text) 判重。用归一化后的文本比较——
  // 否则「末尾多一个空格」会让同一条记忆被恢复成两条。
  const existing = new Set();
  if (store) {
    const hers = Object.keys(store.companionCounts?.() ?? {}).map((key) => [companionScope(key)]); // T-357
    for (const mode of ["work", "life", ...hers]) {
      for (const m of store.listVisible(mode)) {
        existing.add(`${m.scope}\u0000${m.text.trim()}`);
      }
    }
  }

  const items = [];
  const skipped = [];
  let invalid = 0;
  const seenInFile = new Set();

  list.forEach((raw, index) => {
    const v = validateMemory(raw, index);
    if (!v.ok) {
      invalid += 1;
      skipped.push({ index, reason: v.reason });
      return;
    }
    const key = `${v.item.scope}\u0000${v.item.text}`;
    if (seenInFile.has(key)) {
      invalid += 1;
      skipped.push({ index, reason: "备份文件内重复" });
      return;
    }
    seenInFile.add(key);
    if (existing.has(key)) {
      skipped.push({ index, reason: "本机已有同一条" });
      return;
    }
    items.push(v.item);
  });

  // 人格/模式：只在字段合法时恢复。非法就整块跳过，不"猜一个最近的"——
  // 猜错会让用户以为恢复成功，实际还在原来的模式里。
  let assistant = null;
  const a = payload.assistant;
  if (a && typeof a === "object") {
    const next = {};
    if (a.mode === "work" || a.mode === "life") next.mode = a.mode;
    if (a.persona === "colleague" || a.persona === "character") {
      next.persona = a.persona;
    }
    const q = a.quietHours;
    // 用 `parseHm` 而不是手写正则：`/^\d{1,2}:\d{2}$/` 会放过 `25:00`，
    // 而一个非法窗口恢复进去之后，安静时段会整段失效（或整段生效）——
    // 用户会发现夜里突然被吵醒，却不知道是恢复带进来的。
    if (
      q &&
      typeof q === "object" &&
      parseHm(String(q.start)) !== null &&
      parseHm(String(q.end)) !== null
    ) {
      next.quietHours = { start: String(q.start), end: String(q.end) };
    }
    if (typeof a.breakReminder === "boolean") next.breakReminder = a.breakReminder;
    if (typeof a.cardNote === "boolean") next.cardNote = a.cardNote; // T-342: the card-format note switch
    if (RING_MINUTES.includes(a.ringAgainMinutes)) next.ringAgainMinutes = a.ringAgainMinutes; // T-314
    if (typeof a.phoneNotify === "boolean") next.phoneNotify = a.phoneNotify; // T-315
    if (typeof a.personaCard === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(a.personaCard)) next.personaCard = a.personaCard;
    if (Object.keys(next).length > 0) assistant = next;
  }

  const handoff = sanitizeHandoff(payload.handoff);
  // T-31: cards new to this computer only; an id already imported here is kept as it is (restore never overwrites).
  const have = new Set((personaCards?.imported?.() ?? []).map((c) => c.id));
  const cards = sanitizePersonaCards(payload.personaCards).filter((c) => !have.has(c.id)).slice(0, Math.max(0, MAX_IMPORTED_CARDS - have.size));

  return {
    ...(handoff.length > 0 ? { handoff } : {}),
    ...(cards.length > 0 ? { personaCards: cards } : {}),
    ok: true,
    backupVersion: payload.version,
    createdAt: payload.createdAt ?? null,
    counts: {
      total: list.length,
      willAdd: items.length,
      willSkip: skipped.length,
      invalid,
    },
    items,
    skipped,
    assistant,
  };
}

/**
 * 执行恢复：跑同一份计划，然后按计划写入。
 *
 * 只增不删——本机现有条目一条都不会因为这次恢复而消失。
 *
 * @returns {{ok: boolean, error?: string, added: number, skipped: number, invalid: number, assistant: boolean}}
 */
export function applyRestore(payload, { store, prefs, personaCards } = {}) {
  const plan = planRestore(payload, { store, prefs, personaCards });
  if (!plan.ok) {
    return {
      ok: false,
      error: plan.error,
      added: 0,
      skipped: 0,
      invalid: 0,
      assistant: false,
    };
  }
  let added = 0;
  if (store) {
    for (const item of plan.items) {
      try {
        store.add({
          scope: item.scope,
          text: item.text,
          source: item.source,
          origin: item.origin,
          pinned: item.pinned,
          kind: item.kind,
          expiresAt: item.expiresAt,
          dueAt: item.dueAt,
          doneAt: item.doneAt,
        });
        added += 1;
      } catch (err) {
        // 单条失败不该中断整次恢复：脱敏后为空、库写满都会走到这里。
        plan.skipped.push({ index: -1, reason: err?.message ?? "写入失败" });
      }
    }
  }
  // T-50: muted terms (addMute skips ones already on the list).
  if (store?.addMute && Array.isArray(payload?.mutes)) {
    for (const term of payload.mutes.slice(0, 200)) {
      if (typeof term !== "string") continue;
      try {
        store.addMute(term);
      } catch {
        /* empty or list full */
      }
    }
  }
  let assistant = false;
  if (plan.assistant && prefs?.set) {
    try {
      prefs.set(plan.assistant);
      assistant = true;
    } catch {
      // 人格恢复失败不影响记忆：两块分别报告，不混成一个"失败"。
    }
  }
  let cardsAdded = 0;
  for (const card of plan.personaCards ?? []) {
    try {
      personaCards.import(card);
      cardsAdded += 1;
    } catch {
      /* a card that no longer fits: the rest still go in */
    }
  }
  return {
    ok: true,
    ...(cardsAdded > 0 ? { personaCardsAdded: cardsAdded } : {}),
    // T-103: nothing to write on the computer; the phone adds these to its own list.
    ...(plan.handoff ? { handoff: plan.handoff } : {}),
    added,
    // 计划里的跳过 + 写入时失败的
    skipped: plan.skipped.length,
    invalid: plan.counts.invalid,
    assistant,
  };
}
