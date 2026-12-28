/**
 * 通知与汇报的措辞（T10）。
 *
 * 为什么单独一层：通道协议（`push.js`）不该知道「怎么说人话」，而措辞又必须能
 * 脱离网络单测。这里只做输入 → 字符串，**不发请求、不读配置、不碰时间**（时间由调用方给）。
 *
 * 两条规矩：
 *   1. 系统通道（苹果/安卓通知中心）保留原来的机器口吻作兜底——它是可检索的索引，
 *      不该因为角色化就丢掉「任务完成」这类关键词；
 *   2. 角色口吻只用于**推送正文的标题行**，不改通道协议、不改 payload 结构。
 *
 * T-31 fix：措辞是中性的一套，不再跟着旧的「同事 / 角色」开关变（人格只在人格卡里，
 * 进对话不进推送）。`persona` 参数保留以兼容旧调用方，但不再改变任何文字。
 */

/** 事件类型 → 一行摘要。`detail` 是内核给的原文，可能为空。 */
export const NOTIFY_KINDS = /** @type {const} */ ([
  "completed",
  "needs-answer",
  "failed",
  "balance",
  "reminder",
  "break",
  "stalled",
]);

/**
 * 旧版标签，保留给系统通知的兜底与既有测试。
 * 新增事件类型时**必须**同时补这里与 [notifyHeadline]，否则会退化成裸 kind。
 */
export function kindLabelOf(kind) {
  return (
    {
      completed: "任务完成",
      "needs-answer": "需要你回答",
      failed: "任务失败",
      balance: "余额提醒",
      // 主动提醒（v3.4.0，P0-5/P0-6）：它自己想起来要说的事——有东西卡着没回、
      // 有约定到期。与「任务完成」的区别是：完成是事件的回声，提醒是它主动开口。
      reminder: "有个事要你知道",
      // T-15 休息提醒（§5.7, D10）：只讲工作时长，不讲感情，不讲连续打卡。
      break: "休息提醒",
      // T-130：运行中的会话很久没有新输出。
      stalled: "可能卡住了",
    }[kind] ?? String(kind)
  );
}

/**
 * 三段式汇报：做了什么 / 有什么要你知道 / 下一步建议。
 *
 * 为什么是这三段：用户看汇报时只问三个问题——它干了啥、有没有坑、我还要不要动手。
 * 只给「任务已完成」等于把这三个问题都留给用户自己去翻对话。
 *
 * @param {object} e
 * @param {"completed"|"needs-answer"|"failed"|"balance"} e.kind
 * @param {string} [e.title] 会话标题（可为空）
 * @param {string} [e.detail] 内核原文（失败原因 / 问题内容）
 * @param {string} [e.persona] 已不再使用（T-31 fix），保留以兼容
 * @param {string} [e.answer] 需要用户回答时的候选/提示
 */
export function reportLines({ kind, title, detail, persona = "colleague", answer }) {
  const t = clean(title);
  const d = clean(detail);
  const a = clean(answer);
  const who = t === "" ? "" : `（${t}）`;

  if (kind === "completed") {
    return {
      did: `已完成${who}。`,
      know: d === "" ? "没有需要你处理的。" : `要你知道：${d}`,
      next: "没有下一步，等你派新活。",
    };
  }
  if (kind === "needs-answer") {
    return {
      did: `需要你确认${who}。`,
      know: d === "" ? "它停在这里等你。" : d,
      next: a === "" ? "在手机上回一下就能继续。" : `可以选：${a}`,
    };
  }
  if (kind === "failed") {
    return {
      did: `执行失败${who}。`,
      know: d === "" ? "没有更多信息。" : d,
      next: "可以让我重试，或者先看看日志。",
    };
  }
  if (kind === "balance") {
    return {
      did: "余额低于你设的线。",
      know: d === "" ? "继续跑下去可能中断。" : d,
      next: "要补额度的话，去 DeepSeek 控制台充值。",
    };
  }
  if (kind === "reminder") {
    // 主动提醒不假装自己干了活：它没干活，只是有事要你知道。
    // 所以三段里第一段改成「有个事没结」，而不是编一个「已完成」。
    return {
      did: `有个事没结${who}。`,
      know: d === "" ? "细节在 App 里，点开就能看到。" : d,
      next: a === "" ? "方便的时候看一眼就行，不急。" : a,
    };
  }
  if (kind === "break") {
    // T-15：工作口吻，两种人格同一句话；不催、不夸、不提"想你"。
    return {
      did: "已经连续工作超过 2 小时。",
      know: "可以起来活动几分钟再继续。",
      next: "不需要这个提醒的话，可以在设置里关掉。",
    };
  }
  if (kind === "stalled") {
    // T-130：只说观察到的事实，不猜原因；T-374 起分四种（lib/stall-watch.js stallDetail），App 里给两个动作。
    return {
      did: `好像卡住了${who}。`,
      know: d === "" ? "一段时间没有新输出。" : d,
      next: "打开 App，可以提醒它，或者换一个 agent 只读看一眼。",
    };
  }
  // 未知类型：不编造三段，老实给标签 + 原文
  return {
    did: kindLabelOf(kind),
    know: d,
    next: "",
  };
}

/**
 * 通知标题（推送通道用）。
 *
 * 保持「一行说完、不换行」：ntfy / Bark 的标题在通知中心只显示一行，
 * 太长会被截断成半句，比短标题更糟。上限 60 字符。
 *
 * @param {object} e 与 [reportLines] 相同
 * @param {string} [e.shortId] 会话短码（`pushContent: minimal` 时用它代替标题）
 */
export function notifyHeadline({ kind, title, detail, persona = "colleague", shortId }) {
  const t = clean(title) === "" ? clean(shortId) : clean(title);
  const who = t === "" ? "" : ` · ${t}`;
  const line = (() => {
    switch (kind) {
      case "completed":
        return `已完成${who}`;
      case "needs-answer":
        return `需要你确认${who}`;
      case "failed":
        return `执行失败${who}`;
      case "balance":
        return `余额提醒${who}`;
      case "reminder":
        return `有个事没结${who}`;
      case "stalled":
        return `好像卡住了${who}`;
      case "break":
        // 不属于任何会话：不带会话短码。
        return "已连续工作超过 2 小时";
      default:
        return `${kindLabelOf(kind)}${who}`;
    }
  })();
  return truncate(line, 60);
}

/**
 * 推送正文：三段式压成两行（通道对多行支持不一致，两行是最稳的折中）。
 * 空段自动省略，不留「有标题没内容」的空洞。
 */
export function notifyBody({ kind, title, detail, persona = "colleague", answer }) {
  const { did, know, next } = reportLines({ kind, title, detail, persona, answer });
  const parts = [did];
  if (clean(know) !== "") parts.push(know);
  if (clean(next) !== "") parts.push(next);
  return parts.join("\n");
}

/**
 * 主动消息的静默判据（T12 的服务端半边）。
 *
 * 安静时段是**本地时间**的事：用住户所在时区的钟，不看 UTC。
 * 跨零点的区间（如 23:30–08:30）必须能正确判断——这是最容易写错的一处。
 *
 * @param {object} e
 * @param {Date} e.at 当前时刻
 * @param {string} [e.quietStart] `HH:MM`，默认 `23:30`
 * @param {string} [e.quietEnd] `HH:MM`，默认 `08:30`
 * @param {boolean} [e.urgent] 失败/等你回答这类必须送达的，绕过静默
 */
export function inQuietHours({ at, quietStart = "23:30", quietEnd = "08:30", urgent = false }) {
  if (urgent) return false;
  const start = parseHm(quietStart);
  const end = parseHm(quietEnd);
  if (start == null || end == null) return false;
  const minutes = at.getHours() * 60 + at.getMinutes();
  if (start === end) return false;
  // 跨零点：start > end，区间是 [start, 24h) ∪ [0, end)
  return start < end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end;
}

/**
 * 决定这一条推送要不要因为安静时段而闭嘴。
 *
 * 抽成纯函数是为了能直接钉住「App 里改的时间真的生效」——
 * 这段逻辑長在 `pushSend` 里时，端点观测不到（`/push-test` 故意绕过节流与静默），
 * 于是「改了半天没人用」这类错会一路滑到线上。
 *
 * 取值顺序：运行时偏好（App 同步的）→ 部署配置 → 硬默认。
 * 前两者都可能为空（老版本插件、配置没写），所以必须一路回落到底。
 *
 * @param {object} e
 * @param {string} e.kind 事件类型；只有 completed / balance 会被静默
 * @param {Date} e.at 当前时刻（本地时间）
 * @param {{start: string, end: string}|null|undefined} e.runtime 运行时偏好里的窗口
 * @param {{start: string, end: string}|null|undefined} e.fallback 部署配置里的窗口
 * @returns {boolean} true = 这条别发
 */
export function shouldSuppressForQuietHours({ kind, at, runtime, fallback }) {
  if (!quietHoursSuppress(kind)) return false;
  const quiet = runtime ?? fallback ?? {};
  return inQuietHours({
    at,
    quietStart: quiet.start ?? "23:30",
    quietEnd: quiet.end ?? "08:30",
  });
}

/** `HH:MM` → 当天分钟数；非法返回 null（不要猜一个默认值把用户的通知吞掉）。 */
export function parseHm(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/**
 * 安静时段内该不该真的闭嘴：urgent 类事件（失败、等你回答）不受影响。
 *
 * `reminder` 必须在这里：主动提醒是**它自己挑时候开口**，半夜说「有个事没结」
 * 恰恰是最不该发生的一类。不带这一条，安静时段对主动消息就等于没做。
 */
export function quietHoursSuppress(kind) {
  // `break`（T-15）：休息提醒在安静时段一律不发。
  // `stalled`（T-130）：不是在等人回答，安静时段里先憋着，时段结束后再说。
  return kind === "completed" || kind === "balance" || kind === "reminder" || kind === "break" || kind === "stalled";
}

function clean(v) {
  return String(v ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(s, n) {
  return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`;
}
