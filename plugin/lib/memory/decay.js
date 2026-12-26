/**
 * 记忆的「会忘」那一半（P1-12 / P1-13）。
 *
 * 为什么需要衰减：记忆会越攒越多，全量注入既贵又会淹掉当前任务；而"永不遗忘"
 * 的记忆库在工作助手场景里反而失真——它会把三年前随口一句当成今天的偏好。
 *
 * 分成两张卡，分工必须分清（否则就是两套逻辑互相打架）：
 *
 *   - **衰减卡**：进提示词。会模糊、会遗忘。由本文件的 `retentionOf()` 算保留度。
 *   - **全量卡**：append-only，永不遗忘，**不注入提示词**，只按需检索。
 *     某条被"想起来"一次（检索命中/被重新提到），衰减卡上的 retention 回升——
 *     这就是 surfcore 的「查到即解冻」。
 *
 * 借用 FSRS（间隔重复算法）里 S/D/R 三个量的骨架，只是「受 FSRS 启发」，**不是 FSRS-5 的实现**；也只实现需要的部分，理由写在下面：
 * （memory-brain 实现的才是真正的 FSRS-5：`R = (1 + 19/81·t/S)^-0.5`；我们的曲线见 `retentionOf`。）
 * FSRS 是为「卡片复习调度」设计的（要算下一次复习间隔），而这里只需要回答
 * 「这条记忆现在还该不该被注入」。所以保留 S（稳定度，天）、D（难度，1–10）、
 * R（可提取性，0–1）三个量，丢弃复习调度与评分映射——少一大块没有用处的复杂度。
 *
 * 遗忘曲线用双曲（幂律型）形式 `R = 1/(1 + t/S)`，其中 t 是距上次回忆的天数，S 是衰减常数（见 `retentionOf`，
 * 最初照搬的 `(1 + t/(9·S))^-1` 因为 S 的含义不同被改掉了）。
 * 选它而不是指数衰减，是因为幂律在长尾上更接近人的遗忘（很久前提过的事不会
 * 瞬间归零），这也是 memory-brain 选 FSRS 的原因。
 */

/** 稳定度初值（天）：一条刚记住、没被复习过的事，默认按「大概能记住一周」算。 */
export const DEFAULT_STABILITY_DAYS = 7;

/** 难度初值：中位难度。写死会在被反复想起时偏低，所以由 recall 提升。 */
export const DEFAULT_DIFFICULTY = 5;

/**
 * 低于这个保留度就不再注入提示词（但全量卡仍可检索到）。
 *
 * 0.5 的含义：一条记忆如果"想起来"的概率已经低于一半，把它塞进上下文
 * 就是在用陈旧信息污染当前判断。这个值不调更低，是因为工作助手场景里
 * 「说错话」比「少说一句」贵得多。
 */
export const FORGET_THRESHOLD = 0.5;

/**
 * 遗忘曲线（FSRS 启发的双曲形式）。t 与 S 都以「天」为单位。
 *
 * 形状取自 FSRS：`R = (1 + t / (9·S))^-1`。但式中的 `S` 在 FSRS 里是**「记忆
 * 稳定到 R 降到 0.9 所需的天数」**，不是"半衰期"。这一点极容易搞错：
 * 若把 S=7 当成"7 天后还记着九成"，曲线会慢得离谱（7 天 R=0.9、60 天仍 0.58），
 * 于是衰减形同虚设——测试就是这么抓到的。
 *
 * 这里把"稳定度"定义为**衰减常数**（单位：天），即 R ≈ 0.5 的时间量级，
 * 于是 R = 1/(1 + t/S)：S=7 时 7 天约 0.5、30 天约 0.19、60 天约 0.10。
 * 这更贴近工作助手场景要的行为——一周不提就该开始变淡，两个月后不再主动引用。
 *
 * @param {number} daysSinceRecall 距上次被想起/写入的天数
 * @param {number} stability 衰减常数（天，越大忘得越慢）
 * @returns {number} 0–1
 */
export function retentionOf(daysSinceRecall, stability) {
  const t = Math.max(0, Number(daysSinceRecall) || 0);
  const s = Math.max(0.1, Number(stability) || DEFAULT_STABILITY_DAYS);
  return Math.max(0, Math.min(1, 1 / (1 + t / s)));
}

/**
 * 被想起一次之后的稳定度。FSRS 的核心：难度越低、当下记得越牢，稳定度涨得越多。
 *
 * 这里用的是简化形式而不是完整 FSRS 的 19 参数版本：完整版需要模型输出
 * 每次复习的评分（Again/Hard/Good/Easy），而我们没有评分来源——用户说一句
 * 「对，就是这个」不会带等级。硬套完整公式会引入一堆恒为默认值的参数，
 * 看起来严谨，实际等于自欺。
 *
 * @param {number} stability 当前稳定度（天）
 * @param {number} difficulty 当前难度（1–10）
 * @returns {number} 新的稳定度
 */
export function nextStability(stability, difficulty) {
  const s = Math.max(0.1, Number(stability) || DEFAULT_STABILITY_DAYS);
  const d = Math.max(1, Math.min(10, Number(difficulty) || DEFAULT_DIFFICULTY));
  // 难度 1 → ×2.2；难度 10 → ×1.2。越难记住的事，复习带来的增益越小。
  const gain = 2.2 - (d - 1) * (1 / 9) * 1.0;
  return Math.min(3650, s * gain);
}

/**
 * 被想起一次之后的难度。反复想起说明它其实不难记。
 *
 * @param {number} difficulty 当前难度（1–10）
 */
export function nextDifficulty(difficulty) {
  const d = Math.max(1, Math.min(10, Number(difficulty) || DEFAULT_DIFFICULTY));
  return Math.max(1, d - 0.3);
}

/**
 * 一条记忆当前的保留度。
 *
 * `lastRecalledAt` 是上次「被想起」的时刻（写入也算一次想起）。
 * 置顶的记忆不参与衰减——置顶是用户明确的"这条重要，别忘"。
 *
 * @param {object} row 记忆行（camelCase 或 snake_case 都接受）
 * @param {Date} now
 */
export function retentionOfRow(row, now = new Date()) {
  // T-50: an expired pin decays like any other fact (and is kept out of injection by partitionInjectable).
  if (row?.pinned && !isExpired(row, now)) return 1;
  const last = Number(row?.lastRecalledAt ?? row?.last_recalled_at ?? row?.createdAt ?? row?.created_at ?? 0);
  if (!Number.isFinite(last) || last <= 0) return 1;
  const days = (now.getTime() - last) / 86_400_000;
  const stability = Number(row?.stability ?? row?.stability_days ?? DEFAULT_STABILITY_DAYS);
  return retentionOf(days, stability);
}

/**
 * 把一批记忆分成「该注入的」与「该留在全量卡里的」。
 *
 * 排序：置顶优先，其次保留度高，再次最近更新。冻结的（保留度低于阈值）
 * 不注入，但不丢——它们仍在库里，`search()` 还能查到。
 *
 * @param {object[]} rows
 * @param {object} opts
 * @param {Date} [opts.now]
 * @param {number} [opts.limit] 最多注入多少条
 * @param {number} [opts.threshold] 覆盖默认阈值
 */
export function partitionInjectable(rows, { now = new Date(), limit = 20, threshold = FORGET_THRESHOLD } = {}) {
  const scored = rows.map((r) => ({ row: r, retention: retentionOfRow(r, now) }));
  // 边界取「不低于阈值」而不是「大于」：`retention === threshold` 是一条记忆
  // 正好卡在"想起来的机会还有一半"的那一瞬。判成冻结会让它在那一刻被提前
  // 丢掉一次注入机会，而这次注入本来正是把它救回来的手段。
  // T-50: an expired pin is never injected; an unpinned fact also needs evidence (evidenceWeightOf).
  const pinned = (x) => isPinActive(x.row, now);
  const isLive = (x) => {
    if (isExpired(x.row, now)) return false;
    if (pinned(x)) return true;
    return x.retention >= threshold && x.weight >= EVIDENCE_THRESHOLD;
  };
  for (const x of scored) x.weight = evidenceWeightOf(x.row, now);
  const live = scored.filter(isLive);
  const frozen = scored.filter((x) => !isLive(x));
  live.sort((a, b) => {
    if (pinned(a) !== pinned(b)) return pinned(a) ? -1 : 1;
    const as = a.retention * a.weight;
    const bs = b.retention * b.weight;
    if (bs !== as) return bs - as;
    // T-344: the latest change first by sequence, not by wall time (a clock set back must not reorder).
    if (a.row.seq != null && b.row.seq != null) return b.row.seq - a.row.seq;
    const au = Number(a.row.updatedAt ?? a.row.updated_at ?? 0);
    const bu = Number(b.row.updatedAt ?? b.row.updated_at ?? 0);
    return bu - au;
  });
  return { injectable: live.slice(0, limit), frozen };
}

// ── T-50: pins that expire, fading evidence ────────────────────────────────
//
// Retention (above) measures "was this recalled lately", and injecting a memory counts as a recall, so a fact
// that got into the prompt once kept itself there: every injection raised its stability. Evidence is the other
// half and only the user moves it: they said it again, edited it, added it by hand or tapped "still true" in the
// app. A fact the user never confirmed fades out of injection once its evidence is old, however often it was
// injected. It is not deleted: it stays in the list (marked "fading") and search still finds it.

/** Days an unconfirmed fact counts at full weight after its last evidence. */
export const EVIDENCE_GRACE_DAYS = 14;

/** After the grace period the weight halves every this many days: 1 / (1 + (t - grace) / half). */
export const EVIDENCE_HALF_DAYS = 14;

/** Below this evidence weight a fact is not injected (with the defaults: 28 days without evidence). */
export const EVIDENCE_THRESHOLD = 0.5;

/** A pin with an expiry stops counting at that moment (the fact is then not injected at all). */
export function isExpired(row, now = new Date()) {
  const at = Number(row?.expiresAt ?? row?.expires_at ?? 0);
  return Number.isFinite(at) && at > 0 && at <= now.getTime();
}

/** Pinned and not expired. */
export function isPinActive(row, now = new Date()) {
  return Boolean(row?.pinned) && !isExpired(row, now);
}

/**
 * How much the evidence for a fact still counts, 0–1. Confirmed facts (added by hand, edited, or confirmed by
 * the user) and active pins always count 1.
 */
export function evidenceWeightOf(row, now = new Date()) {
  if (isPinActive(row, now)) return 1;
  if (row?.confirmed === true || row?.confirmed === 1) return 1;
  const last = Number(row?.evidenceAt ?? row?.evidence_at ?? row?.updatedAt ?? row?.updated_at ?? row?.createdAt ?? 0);
  if (!Number.isFinite(last) || last <= 0) return 1;
  const days = (now.getTime() - last) / 86_400_000;
  if (days <= EVIDENCE_GRACE_DAYS) return 1;
  return 1 / (1 + (days - EVIDENCE_GRACE_DAYS) / EVIDENCE_HALF_DAYS);
}

/**
 * What the memory page shows for a fact: `expired` (pin date passed), `fading` (unconfirmed and losing weight,
 * still injected), `faded` (not injected for lack of evidence), `active`. Muting is a separate flag.
 */
export function evidenceStatusOf(row, now = new Date()) {
  if (isExpired(row, now)) return "expired";
  const w = evidenceWeightOf(row, now);
  if (w < EVIDENCE_THRESHOLD) return "faded";
  if (w < 1) return "fading";
  return "active";
}
