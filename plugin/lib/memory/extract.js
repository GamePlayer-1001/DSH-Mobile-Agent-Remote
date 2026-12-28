/**
 * 从对话里自动挑出「值得长期记住」的用户陈述（T7 的写入侧）。
 *
 * 为什么必须有这一层：`lib/memory/store.js` 只会存，`/api/memory` 只能手工 POST。
 * 少了这一步，「它记得我」只在测试里成立——用户得自己去记忆页手打每一条。
 * 这是 §3.7 已经踩过一次的同一类错：函数对、没人调用。
 *
 * 为什么用规则而不是让模型提取：
 *   1. 每条对话都调一次模型是持续成本，而且记忆功能默认关闭，打开的人不该突然
 *      开始为每轮对话多付一次调用；
 *   2. 规则可单测、可解释、可预测。用户能看懂「为什么这条被记住了」，
 *      这对一个会写进磁盘、跨会话复用的功能是硬要求；
 *   3. 误记的代价高于漏记：记错了要靠用户手动删，漏了下一轮还会被说出来。
 *      所以这里的判据故意保守——只收**用户自己明确陈述**的偏好与事实。
 *
 * 不做的事：不推断、不总结、不从助手的话里取信息、不把工单式指令当记忆
 * （"帮我改一下登录页" 是任务，不是关于这个人的事实）。
 */

import { matchLanguages } from "./extract-languages.js";

/** 一条候选记忆。`text` 已去掉触发词，只留事实本身。 */
/**
 * @typedef {object} MemoryCandidate
 * @property {string} text 去掉触发词后的事实陈述
 * @property {"work"|"life"|"shared"} scope 归属
 * @property {number} confidence 0–1，规则越明确越高
 */

/**
 * 触发词表。每条是「用户用自己的话陈述了一件持久事实」的句式。
 *
 * 刻意不收录：
 *   - 「我要 / 帮我 / 请」——那是任务指令，不是关于用户的持久事实；
 *   - 「现在 / 这次 / 今天」开头的临时状态——除非同时命中下面的偏好词。
 */
const PATTERNS = [
  // 明确的偏好陈述
  { re: /^(?:我)?(?:比较)?(?:喜欢|偏好|更愿意|习惯用|习惯)(.+)$/, scope: "shared", confidence: 0.9 },
  { re: /^(?:我)?(?:不喜欢|讨厌|受不了|不想用)(.+)$/, scope: "shared", confidence: 0.9 },
  // 明确的自述事实
  { re: /^(?:我)?(?:是|在做|从事)(.{2,40}?)(?:工程师|开发|设计|产品|学生|老师)?$/, scope: "shared", confidence: 0.6 },
  { re: /^(?:我)?(?:在|住)(.{2,20}?)(?:工作|生活|上班)$/, scope: "life", confidence: 0.7 },
  // 长期约束 / 边界（这类最该记住：忘了就会反复踩）
  { re: /^(?:请)?(?:以后|今后|之后)(?:都|一直|一律)?(.+)$/, scope: "shared", confidence: 0.85 },
  { re: /^(?:我)?(?:不(?:要|想|希望))(?:你)?(.+)$/, scope: "shared", confidence: 0.7 },
  // 工作范围的持久事实
  { re: /^(?:我们)?(?:项目|团队|公司)(?:用|是|在)(.+)$/, scope: "work", confidence: 0.75 },
];

/** 太短的不算事实（"我喜欢" 本身没内容），太长的多半是叙述而不是陈述。 */
const MIN_TEXT = 3;
const MAX_TEXT = 120;

/** 一条记忆最多这么长——与 store 的单条截断口径一致（300）。 */
const MAX_STORED = 200;

/**
 * 这些词一出现就说明是**当次任务**而不是持久事实。
 * 例：「我喜欢这样改」是在说这次改动，不是在说他的偏好。
 */
const TRANSIENT = /(?:这样|这次|这个版本|这一版|刚才|现在先|暂时|先这么)/;

/**
 * 判断一句话值不值得记，返回候选或 null。
 *
 * @param {string} raw 用户原话（单行、已 trim）
 * @returns {MemoryCandidate|null}
 */
export function extractMemory(raw) {
  const text = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (text.length < MIN_TEXT) return null;
  // 问句不是陈述：用户在问「我喜欢什么」，我们并不因此知道答案。
  if (/[?？]\s*$/.test(text)) return null;
  // 代码 / 命令 / 路径：是操作内容，不是关于人的事实。
  if (/^[\s`$>#/]/.test(text) || /```/.test(text)) return null;
  if (TRANSIENT.test(text)) return null;
  // 一条里塞了好几句的，多半是叙述，不拆也不记——拆错比漏记更糟。
  if (text.split(/[。！!；;]/).filter((s) => s.trim() !== "").length > 1) return null;

  for (const { re, scope, confidence } of PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    // 用整句作记忆正文：去掉主语会丢掉「谁的偏好」这层信息，而捕获组
    // 在不同句式下不稳定（"以后都……" 的组里常常只有一个副词）。
    const body = text.slice(0, MAX_STORED);
    if (body.replace(/[^\p{L}\p{N}]/gu, "").length < MIN_TEXT) return null;
    return { text: body, scope, confidence };
  }
  // T-357：App 的其他语言（含繁体中文），规则在 extract-languages.js，取舍同上。
  const other = matchLanguages(text);
  return other ? { text: text.slice(0, MAX_STORED), scope: other.scope, confidence: other.confidence } : null;
}

/**
 * 从一段用户发言里挑出候选（一句话最多一条）。
 *
 * 只处理**用户**说的话：助手的话不是关于用户的证据。
 *
 * @param {{text: string, mode?: "work"|"life"}} input
 * @returns {MemoryCandidate[]}
 */
export function extractMemories({ text, mode = "work" }) {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const out = [];
  for (const line of lines) {
    const hit = extractMemory(line);
    if (!hit) continue;
    // 生活模式下不产生工作记忆：用户在生活模式里说「我们项目用 pnpm」，
    // 那条属于 work，写进去之后生活模式自己也读不到，只会污染库。
    if (mode === "life" && hit.scope === "work") continue;
    // 同一条里重复的句式只留一条。
    if (out.some((o) => o.text === hit.text)) continue;
    out.push(hit);
  }
  // 一次发言最多记 3 条：再多说明这段话不是「陈述事实」而是长文。
  return out.slice(0, 3);
}

/**
 * 把候选写进记忆库。写入失败绝不能影响对话——这是本函数的唯一契约。
 *
 * @param {object} e
 * @param {{add: Function}} e.store 记忆库
 * @param {MemoryCandidate[]} e.candidates
 * @param {{sessionId?: string|null, origin?: string|null}} [e.meta] 来源信息
 * @returns {number} 实际写入条数
 */
export function recordMemories({ store, candidates, meta = {} }) {
  if (!store || !Array.isArray(candidates) || candidates.length === 0) return 0;
  let written = 0;
  for (const c of candidates) {
    try {
      store.add({
        scope: c.scope,
        text: c.text,
        source: "conversation",
        sessionId: meta.sessionId ?? null,
        origin: meta.origin ?? null,
      });
      written++;
    } catch {
      // 单条失败（脱敏后为空、scope 非法）不影响其余几条，也不影响对话。
    }
  }
  return written;
}
