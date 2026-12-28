/**
 * 长期记忆 → agent 的动态上下文（T7 的「能召回」那一半）。
 *
 * 记忆库自己只负责存取，不认识 agent；这里负责把「这个会话现在该看到哪些记忆」
 * 翻译成宿主（`@deepseek-ai/dsh-system-prompt`）的 `context` 贡献。
 *
 * 三条约束，缺一条这个功能就不该存在：
 *
 * 1. **必须按 scope 硬过滤**。过滤发生在库的 SQL 里（`scopesVisibleTo`），
 *    这里不重新判断「这条算不算工作记忆」——那是隐私边界，不能靠调用方自觉。
 * 2. **必须能关**。记忆会把用户原话写进磁盘，默认关闭时这里一次都不该碰库。
 * 3. **失败不能拖垮对话**。库坏了、脱敏后为空、上下文超长 —— 一律降级成
 *    「这一轮没有记忆」，绝不抛给宿主。
 *
 * 为什么用动态 context 而不是 system prompt section：记忆是**每次装配都变**的
 * 事实，塞进 section 会让同一份提示词缓存失效；动态 context 正是为此设计的。
 */

/** 记忆上下文的贡献名。同层重名会被宿主拒绝，所以取一个不会撞的。 */
export const MEMORY_CONTEXT_NAME = "mobile-remote:memory";

/** 上下文块的开头。模型要靠这句话知道下面是「记得的事」而不是用户这次说的话。 */
const HEADER = "关于这位用户的长期记忆（来自你自己之前的记录，可能过时；与当前对话冲突时以当前对话为准）：";

/** T-50: open follow-ups. The user marks them done on the phone; the agent cannot. */
const PROMISES_HEADER =
  "你之前答应过要做的跟进事项（还没完成；用户在手机上标记完成后就不会再出现在这里）：";

/** T-50: "stop mentioning X". Followed by the terms. */
const MUTED_HEADER = "用户要求你不要主动提起这些内容（用户自己提到时可以正常回答）：";

/** One block of remembered facts, "" for none. Also a companion's (./host.js). */
export const memoryBlock = (body) => (body ? `${HEADER}\n${body}` : "");
export const mutedBlock = (terms) => (terms.length > 0 ? `${MUTED_HEADER}${terms.map((t) => `「${t}」`).join("、")}` : "");

/**
 * 造一个 `ctx.systemPrompt.context(...)` 用的 provider。
 *
 * @param {object} options
 * @param {() => object|null} options.getStore 取记忆库；返回 null 表示功能没开。
 * @param {() => string} options.getMode 当前模式（`work` / `life`）。
 * @param {(context: object) => string} [options.queryFor] 从装配上下文里取检索词。
 * @param {number} [options.maxChars] 整段上下文的上限。
 * @returns {(context: object) => string}
 */
export function createMemoryContextProvider({
  getStore,
  getMode,
  queryFor = () => "",
  maxChars = 1500,
}) {
  return (context) => {
    try {
      const store = getStore();
      if (!store) return "";
      const mode = getMode();
      const body = store.contextFor(mode, {
        query: queryFor(context) ?? "",
        maxChars,
      });
      const parts = body ? [memoryBlock(body)] : [];
      // T-50: follow-ups the agent committed to, and what the user asked it to stop bringing up. Optional on the
      // store so a test double with only contextFor keeps working.
      const promises = store.promisesContextFor?.(mode) ?? "";
      if (promises) parts.push(`${PROMISES_HEADER}\n${promises}`);
      const muted = store.mutedTermsFor?.() ?? [];
      if (muted.length > 0) parts.push(mutedBlock(muted));
      return parts.join("\n\n");
    } catch {
      // 库坏了 / 磁盘满 / 脱敏后为空：这一轮没有记忆，对话照常。
      return "";
    }
  };
}

/**
 * 把 provider 挂到宿主的 `systemPrompt` 服务上。
 *
 * 宿主没有这个服务（老内核、或测试里的假 ctx）时**什么都不做**：
 * 记忆功能降级成「只能存、读不到」，而不是让整个插件加载失败。
 *
 * @returns {boolean} 是否挂上了
 */
export function installMemoryContext(ctx, provider) {
  const systemPrompt = ctx.get?.("systemPrompt");
  if (!systemPrompt || typeof systemPrompt.context !== "function") return false;
  systemPrompt.context({
    name: MEMORY_CONTEXT_NAME,
    // 放在常规运行时上下文之后、工具指引之前：它是背景，不该压过仓库与系统信息。
    order: 60,
    // A-01: memory text is the user's own words (e.g. GitHub Actions `${{ secrets.X }}`, Vue/Helm/Jinja
    // templates). DSH interpolates every context unless this is false, and any `{{…}}` that is not a
    // registered variable makes the host's prompt render throw before every turn: one such memory used to
    // stop every conversation. The provider's try/catch can't help; the throw happens later, in the host.
    interpolate: false,
    text: provider,
  });
  return true;
}
