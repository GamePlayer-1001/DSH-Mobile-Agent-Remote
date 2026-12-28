/**
 * 主动消息调度器（P0-5 / P0-6 的剩余部分）。
 *
 * 解决的问题只有三个，全部来自"用户被吵醒"与"提醒丢了"这两种真实抱怨：
 *
 *   1. **`nextFireAt` 落盘**。用 `setTimeout(N)` 排一次性提醒，进程重启、笔记本合盖、
 *      系统时间跳变之后那个定时器就永远不触发了——用户等不到本该到来的汇报。
 *      这里把"下一次该在什么时候发"写进磁盘，每次 tick 重新算"现在该不该发"。
 *      定时器只负责把我叫醒，不负责决定发什么。
 *   2. **每日上限**。没有上限的主动消息会很快变成骚扰，用户第一件事就是关掉它，
 *      于是这个功能永久失效。上限按电脑本地日历日算，跨零点归零。
 *   3. **主人在聊时不插嘴**。用户正在跟助手对话时插一条"我想到一件事"是最烦的；
 *      这条判据必须能观测到"最近有没有人在说话"，所以由调用方在装配时传入一个
 *      读当前活动的回调，而不是让调度器自己去猜。
 *
 * 刻意不做的事：
 *   - **不生成内容**。调度器只决定"什么时候可以开口"，说什么由调用方给的 `pick`
 *     决定；`pick` 返回 null 就这次不发，且不消耗每日配额。这样"没有值得说的"与
 *     "说漏了"是两件不同的事，前者不该记账。
 *   - **不用长定时器**。tick 间隔固定（默认 60s），每次重算，时钟跳变最多晚一个 tick。
 *   - **不重发同一条**。候选带 `key`，发过的 key 落盘，进程重启也不会重复。
 *
 * 状态文件 `<状态目录>/proactive.json`：与口令、记忆库同在状态目录下，只在本机。
 */
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** 默认 tick 间隔。60s 够用：主动消息的精度本来就是分钟级。 */
export const DEFAULT_TICK_MS = 60_000;

/** 默认每日上限。3 条是"它记得我"与"它在烦我"之间比较稳的一条线。 */
export const DEFAULT_DAILY_LIMIT = 3;

/** 默认最小间隔：两条主动消息之间至少隔这么久，避免一次 tick 连发。 */
export const DEFAULT_MIN_GAP_MS = 90 * 60_000;

/**
 * 沉默衰减（T-32，§5.7）：从「第一条没得到回应的主动消息」算起，
 * 3 天没回应就少说（每天至多 1 条，只说到期提醒与在等你的事），7 天没回应就停。
 * 用户任何一次操作都算回应，计时清零。这样它永远不会因为你不在而越说越多。
 */
export const SILENCE_SAY_LESS_MS = 3 * 24 * 60 * 60_000;
export const SILENCE_STOP_MS = 7 * 24 * 60 * 60_000;

/**
 * 沉默等级：`normal` 照常；`less` 少说；`stopped` 不说。
 * @param {{unansweredSince: number|null, now: Date}} e
 */
export function silenceLevel({ unansweredSince, now }) {
  if (unansweredSince == null) return "normal";
  const silent = now.getTime() - unansweredSince;
  if (silent >= SILENCE_STOP_MS) return "stopped";
  if (silent >= SILENCE_SAY_LESS_MS) return "less";
  return "normal";
}

/**
 * 本地日历日的键（`YYYY-MM-DD`）。
 *
 * 必须用本地时间：用户在 UTC+8 的晚上 11 点与 UTC-8 的早上 7 点是同一天的不同感受，
 * 用 UTC 会让"每日"在用户的夜里归零。
 */
export function localDayKey(at) {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, "0");
  const d = String(at.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * 判断现在能不能发一条主动消息。纯函数，所有输入显式传入——这样每条规则都能单测。
 *
 * 返回 `{ ok, reason }`：`reason` 只用于日志与诊断，不参与业务。
 *
 * @param {object} e
 * @param {Date} e.now 当前时刻（本地时间）
 * @param {number} [e.dailyLimit] 每日上限；0 表示关闭主动消息
 * @param {{day: string, count: number}|null} [e.todaySent] 今天已发计数
 * @param {number|null} [e.lastSentAt] 上一条主动消息的时间戳（毫秒）
 * @param {number} [e.minGapMs] 两条之间最小间隔
 * @param {boolean} [e.quiet] 是否处于安静时段（由 shouldSuppressForQuietHours 算出）
 * @param {boolean} [e.userActive] 用户最近是否在对话（"主人在聊时不插嘴"）
 * @param {boolean} [e.busy] 有会话正在干活（T-32：不打断正在跑的任务）
 * @param {"normal"|"less"|"stopped"} [e.silence] 沉默等级（silenceLevel）
 * @param {boolean} [e.paused] 用户手动暂停
 */
export function canFire({
  now,
  dailyLimit = DEFAULT_DAILY_LIMIT,
  todaySent = null,
  lastSentAt = null,
  minGapMs = DEFAULT_MIN_GAP_MS,
  quiet = false,
  userActive = false,
  busy = false,
  silence = "normal",
  paused = false,
}) {
  if (paused) return { ok: false, reason: "paused" };
  if (!Number.isFinite(dailyLimit) || dailyLimit <= 0) {
    return { ok: false, reason: "disabled" };
  }
  if (silence === "stopped") return { ok: false, reason: "silence-stopped" };
  if (quiet) return { ok: false, reason: "quiet-hours" };
  if (userActive) return { ok: false, reason: "user-active" };
  if (busy) return { ok: false, reason: "session-busy" };
  const day = localDayKey(now);
  const used = todaySent && todaySent.day === day ? todaySent.count : 0;
  // 少说：每天至多 1 条。
  const limit = silence === "less" ? Math.min(dailyLimit, 1) : dailyLimit;
  if (used >= limit) return { ok: false, reason: silence === "less" ? "silence-less" : "daily-limit" };
  if (lastSentAt != null) {
    const gap = now.getTime() - lastSentAt;
    // 时钟往回跳会得到负值——此时不阻塞（否则用户改了系统时间就永久收不到消息了），
    // 但把上一条的时间更新掉，见 markSent。
    if (gap >= 0 && gap < minGapMs) return { ok: false, reason: "min-gap" };
  }
  return { ok: true, reason: "ok" };
}

/**
 * 读状态文件。任何损坏都回落到空状态，绝不因为 JSON 坏了而不启动。
 *
 * @param {string} file
 */
export function readState(file) {
  try {
    const raw = readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return emptyState();
    return {
      todaySent:
        parsed.todaySent && typeof parsed.todaySent.day === "string"
          ? { day: parsed.todaySent.day, count: Number(parsed.todaySent.count) || 0 }
          : null,
      lastSentAt: Number.isFinite(parsed.lastSentAt) ? parsed.lastSentAt : null,
      nextFireAt: Number.isFinite(parsed.nextFireAt) ? parsed.nextFireAt : null,
      sentKeys: Array.isArray(parsed.sentKeys)
        ? parsed.sentKeys.filter((k) => typeof k === "string").slice(-200)
        : [],
      unansweredSince: Number.isFinite(parsed.unansweredSince) ? parsed.unansweredSince : null,
      lastReactionAt: Number.isFinite(parsed.lastReactionAt) ? parsed.lastReactionAt : null,
      ...(parsed.paused === true ? { paused: true } : {}),
    };
  } catch {
    return emptyState();
  }
}

export function emptyState() {
  return { todaySent: null, lastSentAt: null, nextFireAt: null, sentKeys: [], unansweredSince: null, lastReactionAt: null };
}

/**
 * 原子写状态文件：先写 `.tmp` 再 rename。
 *
 * 直接覆盖写会在断电/进程被杀时留下半截 JSON，下次启动就丢掉"今天已经发了 3 条"
 * 这个事实，于是用户当天被多发几条。rename 在同一文件系统上是原子的。
 */
export function writeState(file, state, indent = 2) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(state, null, indent)); }
    finally { closeSync(fd); }
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* The original error is the one to report. */ }
    throw err;
  }
}

/**
 * 创建调度器。
 *
 * @param {object} e
 * @param {string} e.dir 状态目录（与口令、memory.db 同层）
 * @param {() => Date} [e.now] 时间源（测试注入）
 * @param {() => boolean} [e.isQuiet] 当前是否安静时段
 * @param {() => boolean} [e.isUserActive] 用户最近是否在对话
 * @param {() => boolean} [e.isBusy] 有会话正在干活（T-32）
 * @param {() => boolean} [e.isChatting] 用户此刻正在打字对话（T-32 fix：用户自己设的提醒只看这一条与安静时段）
 * @param {(ctx: {level: string, now: Date, sentKeys: string[]}) => Promise<{key: string, text: string}|null>} [e.pick]
 *        选一条要发的候选；返回 null 表示这次没有值得说的（不记账）。`level` 是沉默等级，
 *        `sentKeys` 是已经发过的 key，候选来源据此跳过发过的、换下一条。
 * @param {(item: {key: string, text: string}) => Promise<void>} [e.deliver]
 *        真正发出去的动作（推送/气泡/IM）。
 * @param {(e: {reason: string, at: string}) => void} [e.log]
 * @param {object} [e.config] `{enabled, dailyLimit, minGapMs, tickMs}`
 */
export function createProactiveScheduler({
  dir,
  now = () => new Date(),
  isQuiet = () => false,
  isUserActive = () => false,
  isBusy = () => false,
  isChatting = () => false,
  pick = async () => null,
  deliver = async () => {},
  log = () => {},
  config = {},
}) {
  if (!dir) throw new Error("createProactiveScheduler: dir is required");
  const file = join(dir, "proactive.json");
  // 配置层只保证是数字（项目用的是 schemastery，没有 `.int()`），
  // 所以在这里统一取整：`dailyLimit: 2.7` 的含义不该是"发 2.7 条"这种需要猜的东西。
  const dailyLimit = Number.isFinite(config.dailyLimit)
    ? Math.max(0, Math.floor(config.dailyLimit))
    : DEFAULT_DAILY_LIMIT;
  const minGapMs = Number.isFinite(config.minGapMs)
    ? Math.max(0, config.minGapMs)
    : DEFAULT_MIN_GAP_MS;
  const tickMs = Number.isFinite(config.tickMs) && config.tickMs > 0
    ? config.tickMs
    : DEFAULT_TICK_MS;
  const enabled = config.enabled !== false;
  // T-179: the switch (and a daily limit of 0) governs what the plugin brings up by itself. A
  // reminder the user created still goes out, so the "due only" path runs with the switch off.
  const off = !enabled || dailyLimit <= 0;

  let state = readState(file);
  let timer = null;
  let stopped = true;
  /** 上一次 tick 记下的判据，供诊断读（"它现在为什么不说"）。 */
  let lastReason = "idle";

  function save() {
    try {
      writeState(file, state);
    } catch (err) {
      // 落盘失败不能让调度器停摆：内存里的计数照旧生效，重启后最多多发一条。
      log({ reason: `save-failed:${err?.message ?? err}`, at: now().toISOString() });
    }
  }

  /**
   * 记一次已发：更新当日计数、最后发送时间、已发 key。
   * 用户自己设的提醒（kind "due"）不算主动开口，不进沉默计时。
   */
  function markSent(item, at) {
    const day = localDayKey(at);
    const used = state.todaySent && state.todaySent.day === day
      ? state.todaySent.count
      : 0;
    state = {
      ...state,
      todaySent: { day, count: used + 1 },
      lastSentAt: at.getTime(),
      sentKeys: [...state.sentKeys, item.key].slice(-200),
      // 沉默计时从「回应之后的第一条」开始；后面再发不重置起点。
      unansweredSince: item.kind === "due" ? state.unansweredSince : (state.unansweredSince ?? at.getTime()),
    };
    save();
  }

  /** 用户有任何操作 = 回应了：沉默计时清零（T-32）。 */
  function noteReaction(at = now()) {
    if (state.unansweredSince == null && state.lastReactionAt != null && at.getTime() - state.lastReactionAt < 60_000) return;
    state = { ...state, unansweredSince: null, lastReactionAt: at.getTime() };
    save();
  }

  /** Nothing goes out on this tick. */
  function skip(at, reason) {
    lastReason = reason;
    // 闸门没过也要把"下一次该检查的时间"落盘：诊断页据此显示"它什么时候会再想说话"。
    // With proactive messages off there is no such time, and nothing is written every minute.
    if (!off) {
      state = { ...state, nextFireAt: at.getTime() + tickMs };
      save();
    }
    return { fired: false, reason };
  }

  /**
   * 一次 tick：重算"现在该不该发"，该发就选一条并投递。
   *
   * 这个函数是**可重入安全**的：并发调用时后到的那个会看到 `inFlight`，直接返回。
   */
  let inFlight = false;
  async function tick() {
    if (inFlight) return { fired: false, reason: "in-flight" };
    inFlight = true;
    try {
      const at = now();
      const level = silenceLevel({ unansweredSince: state.unansweredSince, now: at });
      const gate = off ? { ok: false, reason: "disabled" } : canFire({
        now: at,
        dailyLimit,
        todaySent: state.todaySent,
        lastSentAt: state.lastSentAt,
        minGapMs,
        quiet: isQuiet(),
        userActive: isUserActive(),
        busy: isBusy(),
        silence: level,
        paused: Boolean(state.paused),
      });
      // T-32 fix: a reminder the user set is not proactive chatter. When the full gate says no
      // only because of idleness, a busy session, the daily allowance, the gap or silence decay,
      // it may still go out, as long as the user is not chatting right now (quiet hours and pause
      // always hold; T-179: proactive messages being off does not). pick() is asked for due
      // reminders only, and anything else it returns is ignored.
      let dueOnly = false;
      if (!gate.ok) {
        // A-35: decided from quiet hours and pause directly, not from the full gate's first
        // reason: after 7 silent days that reason is "silence-stopped" (checked before quiet hours),
        // and a due reminder went out at 03:00.
        const lighter = !state.paused && !isQuiet() && !isChatting();
        if (!lighter) return skip(at, gate.reason);
        dueOnly = true;
      }

      const picked = await pick({ level, now: at, sentKeys: [...state.sentKeys], ...(dueOnly ? { dueOnly: true } : {}) });
      const item = dueOnly && picked?.kind !== "due" ? null : picked;
      if (dueOnly && !item) return skip(at, gate.reason);
      if (!item || typeof item.key !== "string" || typeof item.text !== "string") {
        lastReason = "nothing-to-say";
        state = { ...state, nextFireAt: at.getTime() + tickMs };
        save();
        return { fired: false, reason: "nothing-to-say" };
      }
      if (state.sentKeys.includes(item.key)) {
        // 同一条候选发过：不要重复。"没有新的"不等于"可以重复"。
        lastReason = "already-sent";
        state = { ...state, nextFireAt: at.getTime() + tickMs };
        save();
        return { fired: false, reason: "already-sent" };
      }

      await deliver(item);
      markSent(item, at);
      lastReason = "sent";
      // 下一条最早也要等到最小间隔之后。
      state = { ...state, nextFireAt: at.getTime() + minGapMs };
      save();
      log({ reason: `sent:${item.key}`, at: at.toISOString() });
      return { fired: true, key: item.key };
    } catch (err) {
      lastReason = `error:${err?.message ?? err}`;
      log({ reason: lastReason, at: now().toISOString() });
      return { fired: false, reason: lastReason };
    } finally {
      inFlight = false;
    }
  }

  function arm() {
    stopped = false;
    timer = setInterval(() => {
      void tick();
    }, tickMs);
    // 不要让调度器把宿主进程的退出拖住。
    timer.unref?.();
  }

  function start() {
    if (!stopped) return;
    arm();
    // 启动时立刻跑一次：合盖一整晚之后不该再等一个完整 tick。
    void tick();
  }

  function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
  }

  // T-179: with proactive messages off the host does not call start(), and user reminders still
  // need the timer. No immediate tick: what pick/deliver read may not exist yet.
  if (!enabled) arm();

  return {
    file,
    start,
    stop,
    tick,
    /** 只读快照：诊断页/测试用。 */
    snapshot: () => ({ ...state, lastReason, enabled, silence: silenceLevel({ unansweredSince: state.unansweredSince, now: now() }) }),
    noteReaction,
    /** 手动暂停/继续（App 或设置页可调）。 */
    setPaused: (v) => {
      state = { ...state, paused: Boolean(v) };
      save();
    },
    isPaused: () => Boolean(state.paused),
  };
}
