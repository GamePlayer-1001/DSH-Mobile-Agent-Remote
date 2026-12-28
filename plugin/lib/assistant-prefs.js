/**
 * 助手偏好（模式 / 人格）的读写接口（T9）。
 *
 * 为什么要这个接口：模式与人格必须**同时**作用在两个地方——
 *   1. 推送与通知的措辞（服务端已有）；
 *   2. agent 对话时的上下文（人格决定语气、模式决定能看到哪些记忆）。
 * 之前 App 里切换只写进了手机本地，服务端一直是默认值，于是「切成生活模式」
 * 只改了手机上一句提示，电脑上的助手仍然拿着工作记忆在说话。这不是没做，
 * 是做了但没生效。
 *
 * 落盘策略：写进 `<状态目录>/assistant.json`，重启后保持。之所以不写回
 * `cordis.patch.yml`：那是用户手写的部署配置，插件不该去改它。
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseHm } from "./notify-copy.js";
import { normalizeQuietAgents } from "./approval-quiet.js";

const MODES = ["work", "life"];
/** T-314: the choices for "ring again after" (minutes; 0 = off). */
export const RING_MINUTES = [0, 1, 2, 3, 5, 10, 15, 30];
export const DEFAULT_RING_MINUTES = 5;
/** Persona card ids (T-31): same rule as lib/persona-cards.js validatePersonaCard. */
const PERSONA_CARD_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PERSONAS = ["colleague", "character"];
/** `personaCard: "none"` (or null) in a PATCH = back to no card. Same word as lib/persona-cards.js. */
const NO_PERSONA_ID = "none";
/** Ids an older plugin could store without the user picking them (see readExplicit). */
const UNPICKED_LEGACY_CARDS = ["workaholic", "life-assistant"];

/**
 * 安静时段的合法性判断。返回 `true` 表示两个时间点都能解析。
 *
 * 故意不接受「猜一个默认值」：配置写错时宁可多吵一次，
 * 也不要把用户的通知整段吞掉（见 config.js 里同一条注释）。
 */
function validWindow(start, end) {
  return parseHm(start) !== null && parseHm(end) !== null;
}

/**
 * @param {object} options
 * @param {string} options.dir 状态目录（与 auth-token、记忆库同层）
 * @param {() => {mode: string, persona: string, quietHours?: {start: string, end: string}}} options.defaults 配置里的默认值
 */
export function createAssistantPrefs({ dir, defaults }) {
  const file = join(dir, "assistant.json");
  /**
   * Only what the app (or the user) explicitly set (A-21): the effective value of anything else is
   * worked out on every read from the config and the defaults, so a later config change still
   * applies. Files written before 3.3.1 (no `v: 2`) stored the merged object, so in them a
   * `breakReminder: true` may be a default that was copied in, not the app's switch (A-13): it is not
   * taken as explicit. Everything else in an old file is kept as explicit, as before.
   *
   * Persona cards (owner decision 2026-11-24, no card by default): files written before `v: 3` may
   * hold `personaCard: "workaholic"` or `"life-assistant"` that no one picked. Up to then the
   * plugin reported a card even when none was chosen (Workaholic, or Life Assistant for the old
   * `persona: "character"`), and the app sent that answer back with its next sync, which stored it.
   * Those two ids in such a file are dropped (no card); any other id could only come from a real
   * pick and is kept. A user who really picked one of the two picks it again (the app re-sends a
   * card the user picked on the phone by itself).
   */
  let explicit = null;

  function readExplicit() {
    if (explicit) return explicit;
    let raw;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      raw = null;
    }
    const legacy = raw && !(raw.v >= 2);
    const preNoCardDefault = raw && !(raw.v >= 3);
    const e = {};
    if (raw && typeof raw === "object") {
      if (MODES.includes(raw.mode)) e.mode = raw.mode;
      if (PERSONAS.includes(raw.persona)) e.persona = raw.persona;
      // 安静时段单独校验：文件里可能是旧版本写的、也可能是手改坏的。
      // 只有两个端点都合法才采用，否则整体回落到配置值——半个窗口比没有更糟。
      const quiet = raw.quietHours;
      if (quiet && validWindow(quiet.start, quiet.end)) e.quietHours = { start: quiet.start, end: quiet.end };
      // T-277: agents the phone has "ask only about the risky ones" on for (their routine approvals make no push from here).
      const qa = normalizeQuietAgents(raw.quietApprovalAgents);
      if (qa.length > 0) e.quietApprovalAgents = qa;
      if (typeof raw.cardNote === "boolean") e.cardNote = raw.cardNote; // T-342: the card-format note's switch
      if (RING_MINUTES.includes(raw.ringAgainMinutes)) e.ringAgainMinutes = raw.ringAgainMinutes; // T-314
      if (typeof raw.phoneNotify === "boolean") e.phoneNotify = raw.phoneNotify; // T-315
      if (typeof raw.resumeAfterLimit === "boolean") e.resumeAfterLimit = raw.resumeAfterLimit; // T-374
      if (typeof raw.breakReminder === "boolean" && !(legacy && raw.breakReminder === true)) e.breakReminder = raw.breakReminder;
      // T-31: the persona card the user picked (an id). Absent = no card.
      if (
        PERSONA_CARD_ID.test(raw.personaCard ?? "") &&
        raw.personaCard !== NO_PERSONA_ID &&
        !(preNoCardDefault && UNPICKED_LEGACY_CARDS.includes(raw.personaCard))
      ) {
        e.personaCard = raw.personaCard;
      }
    }
    explicit = e;
    return explicit;
  }

  /** Explicit values over the config's defaults over the built-in defaults. */
  function effective() {
    const e = readExplicit();
    const fallback = defaults();
    return {
      mode: e.mode ?? fallback.mode,
      persona: e.persona ?? fallback.persona,
      quietHours: { ...(e.quietHours ?? fallback.quietHours ?? { start: "23:30", end: "08:30" }) },
      // T-15: the user's own off switch for the break reminder (on unless they turned it off).
      breakReminder: e.breakReminder ?? true,
      // T-342 (D119): the card-format note in sessions started from the phone (lib/card-note.js); on by default.
      cardNote: e.cardNote ?? fallback.cardNote ?? true,
      // T-314: an approval or question still waiting after this many minutes rings once more (0 = off).
      ringAgainMinutes: e.ringAgainMinutes ?? DEFAULT_RING_MINUTES,
      // T-315: pushes from scripts and agents through this computer's local address (lib/notify-phone.js).
      phoneNotify: e.phoneNotify ?? true,
      // T-374 (D130): a turn stopped by a used-up usage limit is continued once after the reset (lib/stall-watch.js).
      // Off unless the user turns it on: it spends their quota.
      resumeAfterLimit: e.resumeAfterLimit ?? false,
      ...(e.personaCard ? { personaCard: e.personaCard } : {}),
      ...(e.quietApprovalAgents ? { quietApprovalAgents: [...e.quietApprovalAgents] } : {}),
    };
  }

  function save(next) {
    mkdirSync(dir, { recursive: true });
    // 原子写：先写临时文件再 rename，避免断电/崩溃留下半个 JSON。
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ v: 3, ...next }, null, 2), "utf8");
    renameSync(tmp, file);
    explicit = next;
  }

  return {
    file,
    /** 当前有效的模式与人格。 */
    get: () => effective(),
    /**
     * Has the app ever sent its break-reminder switch (A-13)? Store apps up to 3.2.7 have no such
     * switch, so for them the reminder stays off unless the PC config turns it on.
     */
    breakReminderSetByApp: () => typeof readExplicit().breakReminder === "boolean",

    /**
     * 改一项或两项。非法值直接拒绝，不「猜一个最近的」：
     * 猜错会让用户以为切换成功，实际还在原来的模式里。
     * Returns the effective prefs and `changed`: whether any effective value differs (A-20: the
     * app's automatic re-sync on every reconnect changes nothing and is not someone's activity).
     */
    set(patch) {
      const before = JSON.stringify(effective());
      const next = { ...readExplicit() };
      if (patch?.mode !== undefined) {
        if (!MODES.includes(patch.mode)) {
          throw new Error(`mode 必须是 ${MODES.join(" / ")}`);
        }
        next.mode = patch.mode;
      }
      if (patch?.persona !== undefined) {
        if (!PERSONAS.includes(patch.persona)) {
          throw new Error(`persona 必须是 ${PERSONAS.join(" / ")}`);
        }
        next.persona = patch.persona;
      }
      if (patch?.quietHours !== undefined) {
        const start = patch.quietHours?.start;
        const end = patch.quietHours?.end;
        if (!validWindow(start, end)) {
          // 不静默保留旧值：用户会以为自己改成功了，夜里照样被吵醒。
          throw new Error("quietHours 必须是 {start: \"HH:MM\", end: \"HH:MM\"}");
        }
        next.quietHours = { start, end };
      }
      if (patch?.personaCard !== undefined) {
        if (patch.personaCard === null || patch.personaCard === NO_PERSONA_ID) {
          // Back to no card: nothing stored, nothing added to the prompt.
          delete next.personaCard;
        } else if (typeof patch.personaCard !== "string" || !PERSONA_CARD_ID.test(patch.personaCard)) {
          throw new Error('personaCard 必须是人格卡的 id 或 "none" / personaCard must be a persona card id or "none"');
        } else {
          next.personaCard = patch.personaCard;
        }
      }
      if (patch?.breakReminder !== undefined) {
        if (typeof patch.breakReminder !== "boolean") throw new Error("breakReminder 必须是 true / false");
        next.breakReminder = patch.breakReminder;
      }
      if (patch?.cardNote !== undefined) {
        if (typeof patch.cardNote !== "boolean") throw new Error("cardNote 必须是 true / false / cardNote must be true or false");
        next.cardNote = patch.cardNote;
      }
      if (patch?.ringAgainMinutes !== undefined) {
        if (!RING_MINUTES.includes(patch.ringAgainMinutes)) throw new Error(`ringAgainMinutes must be one of ${RING_MINUTES.join(", ")}`);
        next.ringAgainMinutes = patch.ringAgainMinutes;
      }
      if (patch?.phoneNotify !== undefined) {
        if (typeof patch.phoneNotify !== "boolean") throw new Error("phoneNotify must be true or false");
        next.phoneNotify = patch.phoneNotify;
      }
      if (patch?.resumeAfterLimit !== undefined) {
        if (typeof patch.resumeAfterLimit !== "boolean") throw new Error("resumeAfterLimit must be true or false");
        next.resumeAfterLimit = patch.resumeAfterLimit;
      }
      if (patch?.quietApprovalAgents !== undefined) {
        if (!Array.isArray(patch.quietApprovalAgents)) throw new Error("quietApprovalAgents 必须是数组 / quietApprovalAgents must be an array");
        const list = normalizeQuietAgents(patch.quietApprovalAgents);
        if (list.length > 0) next.quietApprovalAgents = list;
        else delete next.quietApprovalAgents;
      }
      const explicitChanged = JSON.stringify(next) !== JSON.stringify(readExplicit());
      if (explicitChanged) save(next);
      const after = effective();
      return { ...after, changed: JSON.stringify(after) !== before };
    },
  };
}

// personaBrief was removed with T-31 (D8): the active persona card's own text is the only
// persona text the model sees (lib/persona-cards.js, personaPromptText).

/**
 * 模式 → 给模型看的说明（只在记忆打开时加，见 lib/assistant-context.js）。模式只决定读哪些记忆：
 * 工作模式什么都不用说（记忆块自己会说明）；生活模式只说一句工作记忆这一轮看不到。
 *
 * 2026-12-13：旧的生活模式说明（「不主动提项目、客户、报错」）让被子代理唤醒的会话连自己子代理的结果
 * 都不汇报，只回一句「我在这儿」。现在只管记忆范围，不再限制对话本身。
 */
export function modeBrief(mode) {
  if (mode === "life") return "当前是生活模式：工作范围的记忆这一轮看不到，不要凭印象补出来。";
  return "";
}
