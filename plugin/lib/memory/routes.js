/**
 * 记忆管理接口（T7/T8 的服务端半）。
 *
 * 与 store.js 的分工：那边是库与检索，这边只做 HTTP 形状转换与参数校验。
 * 状态码刻意不用 200 一把梭：App 要能区分「非法 scope」（400）、「找不到」（404）
 * 与「服务端没开记忆」（503），否则界面上只能显示一整段错误文本。
 *
 * 端点：
 *   GET    /api/memory?mode=work|life&q=...   列出（q 非空则按 BM25 相关性）
 *   POST   /api/memory                        新增 {scope,text,origin?}
 *   PATCH  /api/memory/:id                    编辑 {text?} / 改 scope {scope?}
 *   DELETE /api/memory/:id                    删除（T-63：硬删除，库、WAL、存档里都不留原文）
 *   DELETE /api/memory?all=1                  删除全部记忆（记忆关着也能删：直接删文件）
 *   GET    /api/memory/export                 导出全部现存记忆（删掉的不在里面）
 *
 * T-50 (work-memory upgrades):
 *   GET    /api/memory?mode=…&kind=promise    follow-ups the agent committed to (open first, then done)
 *   POST   /api/memory {kind:"promise", text, dueAt?}  add one by hand; {pinned:true, expiresAt?} pins a fact
 *   PATCH  /api/memory/:id {pinned, expiresAt}  pin / unpin; the pin stops counting at expiresAt (ms or null)
 *   PATCH  /api/memory/:id {confirm:true}      "still true": the fact stops fading
 *   PATCH  /api/memory/:id {done, dueAt}       promise done / not done, change the due time
 *   GET    /api/memory/mutes                   the "stop mentioning X" list
 *   POST   /api/memory/mutes {term}            add a term
 *   DELETE /api/memory/mutes/:id               remove a term (no copy of it is left behind)
 *
 * T-344:
 *   DELETE /api/memory/recovered/:at           the "memory was rebuilt" notice of that time was read and put away
 */
import { readBody, sendError, sendJson } from "../http-util.js";
import { isCompanionScope } from "./companion-scope.js";
import { MAX_MUTE_TERM, normalizeScope } from "./store.js";

const MAX_TEXT = 4000;

/** Due times and pin expiries further out than this are typos, not plans. */
const MAX_AHEAD_MS = 5 * 366 * 86_400_000;

/**
 * A time field from a request body: `undefined` = not given, `null` = clear it, a number = ms since the epoch.
 * Returns `{ ok: false }` for anything else.
 */
function timeField(v) {
  if (v === undefined) return { ok: true, value: undefined };
  if (v === null) return { ok: true, value: null };
  if (typeof v === "number" && Number.isFinite(v) && v > 0 && v < Date.now() + MAX_AHEAD_MS) return { ok: true, value: Math.round(v) };
  return { ok: false };
}

/** 只接受这两个模式值：未知值不猜，按 work 处理会泄漏生活模式的边界假设。 */
function normalizeMode(value) {
  return value === "life" ? "life" : "work";
}

function badRequest(res, detail) {
  sendError(res, 400, "bad-request", detail);
}

/**
 * @param {object} deps
 * @param {() => object | null} deps.store 返回当前记忆库（null = 用户关掉了记忆）
 * @param {() => number} [deps.wipe] 记忆库没打开时删除全部记忆文件（T-63），返回删掉的文件数
 * @param {() => void} [deps.onDeleteAll] 删除全部之后清掉还没写进库的东西（等待提取的本轮原话等）
 */
export function createMemoryRoutes({ store, wipe = () => 0, onDeleteAll = () => {} }) {
  /**
   * 取记忆库。三种结果必须分开，否则「库打不开」会被渲染成「你还没有记忆」：
   *   { kind: "ok", store }  可用
   *   { kind: "off" }        用户关掉了（配置里没有这一项）
   *   { kind: "error", error }打不开（磁盘满、权限、库损坏）——要说得出原因
   */
  const current = () => {
    try {
      const s = store();
      return s ? { kind: "ok", store: s } : { kind: "off" };
    } catch (error) {
      return { kind: "error", error };
    }
  };

  return async function handleMemory(req, res, url, rest, method) {
    const lookup = current();
    // 「删除全部记忆」（T-63）：记忆关着或库打不开时也要能删——用户关掉记忆之后
    // 想把留下的数据清掉，正是最该成功的那一次。`all=1` 必须显式给出。
    if (rest === "/memory" && method === "DELETE") {
      if (url.searchParams.get("all") !== "1") {
        badRequest(res, "删除全部记忆需要 ?all=1 / deleting all memory needs ?all=1");
        return;
      }
      try {
        // 先清掉等待提取的内容（T-63 fix）：否则本轮结束时它又会被写回库里。
        onDeleteAll();
        if (lookup.kind === "ok") {
          sendJson(res, 200, { ok: true, removed: lookup.store.removeAll() });
        } else {
          sendJson(res, 200, { ok: true, removed: 0, filesRemoved: wipe() });
        }
      } catch (err) {
        sendError(res, 500, "memory-delete-failed", err?.message ?? String(err));
      }
      return;
    }
    if (lookup.kind !== "ok") {
      // 记忆是可选的：打不开时其它功能照常，这一块明确不可用并带上原因。
      // T-148: `error` is the stable code the app words in its own language; `detail` stays readable
      // for apps that only show it.
      if (lookup.kind === "off") sendError(res, 503, "memory-off", "记忆未启用 / Memory is off");
      else sendError(res, 503, "memory-unavailable", `记忆库打不开：${lookup.error?.message ?? lookup.error}`);
      return;
    }
    const s = lookup.store;

    // T-50: the "stop mentioning X" list.
    if (rest === "/memory/mutes") {
      if (method === "GET" || method === "HEAD") {
        sendJson(res, 200, { items: s.listMutes() });
        return;
      }
      if (method === "POST") {
        let body;
        try {
          body = JSON.parse(await readBody(req));
        } catch {
          badRequest(res, "请求体不是合法 JSON");
          return;
        }
        const term = typeof body?.term === "string" ? body.term.trim() : "";
        if (term === "" || term.length > MAX_MUTE_TERM) {
          badRequest(res, `term 必须是 1–${MAX_MUTE_TERM} 个字符 / term must be 1–${MAX_MUTE_TERM} characters`);
          return;
        }
        try {
          sendJson(res, 200, { item: s.addMute(term) });
        } catch (err) {
          badRequest(res, err?.message ?? "写入失败");
        }
        return;
      }
      sendError(res, 405, "method-not-allowed");
      return;
    }
    const muteMatch = /^\/memory\/mutes\/(\d+)$/.exec(rest);
    if (muteMatch) {
      if (method !== "DELETE") {
        sendError(res, 405, "method-not-allowed");
        return;
      }
      if (!s.removeMute(Number(muteMatch[1]))) {
        sendError(res, 404, "mute-not-found");
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // 导出必须在 /:id 之前判断，否则会被当成 id="export"
    if (rest === "/memory/export") {
      if (method !== "GET" && method !== "HEAD") {
        sendError(res, 405, "method-not-allowed");
        return;
      }
      sendJson(res, 200, { items: s.exportAll() });
      return;
    }

    const recoveredMatch = /^\/memory\/recovered\/(\d+)$/.exec(rest);
    if (recoveredMatch) {
      if (method !== "DELETE") {
        sendError(res, 405, "method-not-allowed");
        return;
      }
      // Already put away (another phone), or a newer rebuild since: nothing to do, and the next list says which.
      sendJson(res, 200, { ok: true, dismissed: s.dismissRecovery?.(Number(recoveredMatch[1])) === true });
      return;
    }

    if (rest === "/memory") {
      if (method === "GET" || method === "HEAD") {
        const mode = normalizeMode(url.searchParams.get("mode"));
        const q = (url.searchParams.get("q") ?? "").trim();
        if (url.searchParams.get("kind") === "promise") {
          const items = s.listPromises(mode);
          sendJson(res, 200, { mode, kind: "promise", items, total: items.length });
          return;
        }
        const items = q ? s.search(q, { mode, limit: 50 }) : s.listVisible(mode);
        if (q) s.markRecalled(items.map((m) => m.id));
        // T-344: `recovered` = the database was damaged and rebuilt from the archive (when, how many, where the damaged
        // file was kept); `writeError` = archive lines wait for a full disk. Both absent when all is well.
        // Looking at the page is also a try to write them: the notice ends once the disk has room again.
        if (s.writeErrorOf?.()) s.flushArchive?.();
        const recovered = s.recoveryOf?.() ?? undefined;
        const writeError = s.writeErrorOf?.() ?? undefined;
        sendJson(res, 200, { mode, items, total: s.countVisible(mode), ...(recovered ? { recovered } : {}), ...(writeError ? { writeError } : {}) });
        return;
      }
      if (method === "POST") {
        let body;
        try {
          body = JSON.parse(await readBody(req));
        } catch {
          badRequest(res, "请求体不是合法 JSON");
          return;
        }
        const text = typeof body?.text === "string" ? body.text : "";
        if (text.trim() === "") {
          badRequest(res, "text 不能为空");
          return;
        }
        if (text.length > MAX_TEXT) {
          badRequest(res, `text 超过 ${MAX_TEXT} 字符`);
          return;
        }
        const scope = normalizeScope(body?.scope);
        if (!scope) {
          badRequest(res, "scope 必须是 work / life / shared");
          return;
        }
        const source = body?.source === "manual" ? "manual" : "conversation";
        const kind = body?.kind === undefined ? "fact" : body.kind;
        if (kind !== "fact" && kind !== "promise") {
          badRequest(res, "kind 必须是 fact / promise");
          return;
        }
        const dueAt = timeField(body?.dueAt);
        const expiresAt = timeField(body?.expiresAt);
        if (!dueAt.ok || !expiresAt.ok) {
          badRequest(res, "dueAt / expiresAt 必须是毫秒时间戳或 null / must be a time in ms or null");
          return;
        }
        try {
          const item = s.add({
            scope,
            text,
            source,
            kind,
            pinned: kind === "fact" && body?.pinned === true,
            expiresAt: kind === "fact" && body?.pinned === true ? expiresAt.value ?? null : null,
            dueAt: kind === "promise" ? dueAt.value ?? null : null,
            sessionId: typeof body?.sessionId === "string" ? body.sessionId : null,
            origin: typeof body?.origin === "string" ? body.origin : null,
          });
          sendJson(res, 200, { item });
        } catch (err) {
          badRequest(res, err?.message ?? "写入失败");
        }
        return;
      }
      sendError(res, 405, "method-not-allowed");
      return;
    }

    const idMatch = /^\/memory\/(\d+)$/.exec(rest);
    if (!idMatch) {
      sendError(res, 404, "not-found");
      return;
    }
    const id = Number(idMatch[1]);
    if (!s.get(id) || isCompanionScope(s.get(id).scope)) { // T-357: hers go through /companions
      sendError(res, 404, "memory-not-found");
      return;
    }

    if (method === "DELETE") {
      s.remove(id);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === "PATCH") {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        badRequest(res, "请求体不是合法 JSON");
        return;
      }
      try {
        if (typeof body?.text === "string") {
          if (body.text.trim() === "") {
            badRequest(res, "text 不能为空");
            return;
          }
          if (body.text.length > MAX_TEXT) {
            badRequest(res, `text 超过 ${MAX_TEXT} 字符`);
            return;
          }
          s.edit(id, body.text);
        }
        if (body?.scope !== undefined) {
          const scope = normalizeScope(body.scope);
          if (!scope) {
            badRequest(res, "scope 必须是 work / life / shared");
            return;
          }
          s.setScope(id, scope);
        }
        // T-50
        const expiresAt = timeField(body?.expiresAt);
        const dueAt = timeField(body?.dueAt);
        if (!expiresAt.ok || !dueAt.ok) {
          badRequest(res, "dueAt / expiresAt 必须是毫秒时间戳或 null / must be a time in ms or null");
          return;
        }
        const row = s.get(id);
        if (body?.pinned !== undefined || expiresAt.value !== undefined) {
          if (row.kind !== "fact") {
            badRequest(res, "只有记忆条目能置顶 / only facts can be pinned");
            return;
          }
          const pinned = body?.pinned === undefined ? row.pinned : body.pinned === true;
          s.setPinned(id, pinned, expiresAt.value === undefined ? row.expiresAt : expiresAt.value);
        }
        if (body?.confirm === true) s.confirm(id);
        if (body?.done !== undefined || dueAt.value !== undefined) {
          if (row.kind !== "promise") {
            badRequest(res, "done / dueAt 只用于跟进事项 / done and dueAt are for promises");
            return;
          }
          if (body?.done !== undefined) s.setDone(id, body.done === true);
          if (dueAt.value !== undefined) s.setDue(id, dueAt.value);
        }
      } catch (err) {
        badRequest(res, err?.message ?? "更新失败");
        return;
      }
      sendJson(res, 200, { item: s.get(id) });
      return;
    }
    sendError(res, 405, "method-not-allowed");
  };
}
