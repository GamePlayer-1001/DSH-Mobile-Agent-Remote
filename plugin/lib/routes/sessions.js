/**
 * HTTP routes: creating, listing, rotating, archiving, forking and stopping sessions; feedback.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { sideQuestionForks } from "../side-question.js";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { normalizeServerPath, requestAbort } from "../api-helpers.js";
import { requireGet, requirePost, sendJson } from "../http-util.js";
import { rpcError } from "../rpc-adapter.js";
import { defaultModelForNewSession } from "../default-model.js";
import { compareSessionsForList, sessionListSortKey } from "../session-list.js";
import { answerList, listDeltaOf } from "../list-delta.js"; // T-234 (1)
import { buildRotation } from "../session-rotation.js";
import { NOT_HANDLED } from "./route-groups.js";
import { replyVersionsOf } from "./reply-versions.js"; // T-195
import { markPhoneSession } from "../card-note.js"; // T-342
import { workspaceDirectory, workspaceForNewSession } from "../workspace-dirs.js";

/**
 * The session POST /sessions makes: folder, workspace, preset, model. T-337 (lib/routes/session-import.js) passes
 * `seed`, the history the new session starts with. Answers `{ sessionId, agentId, preset }`; on a failure it has
 * answered `res` itself and returns undefined.
 */
export async function createSession(deps, res, body, { seed } = {}) {
	const { apiRpc, applyPermissionPreset, ctx, error, failureDetail } = deps;
	const agents = ctx.get("agents");
	if (!agents) return error(res, 503, "agents-unavailable");
	// 工作目录：对齐 PC 端 session.create 优先级
	// 请求参数 cwd → 当前 workspace 根 → 活跃会话工作目录 → 进程目录
	let cwd;
	let workspaceId = body.workspaceId; // DSH 0.4: names one of several workspaces in a folder
	try {
		// v3.1.1(issue #5)：cwd 同样归一化——旧版 App 在 WSL 上把工作区路径拼成 `\home\user`，
		// 直接进 agents.create 会在 Linux 上取到不存在的目录（建会话失败或 cwd 变脏）。
		if (typeof body.cwd === "string" && body.cwd !== "") cwd = normalizeServerPath(body.cwd);
		if (!cwd && workspaceId === undefined) {
			const registry = ctx.get("workspaceRegistry");
			const workspaces = registry?.list?.();
			if (workspaces && workspaces.length > 0) {
				cwd = workspaceDirectory(registry, workspaces[0]);
				// The first workspace itself, not whichever workspace comes first in its folder.
				if (cwd && workspaces[0].defaultEnvironmentId !== undefined && typeof workspaces[0].id === "string") workspaceId = workspaces[0].id;
			}
		}
		if (!cwd) {
			for (const agent of agents.list()) {
				if (agent.session?.header?.cwd) { cwd = agent.session.header.cwd; break; }
			}
		}
		if (!cwd) cwd = process.cwd();
	} catch {
		cwd = process.cwd();
	}
	const agentPresets = ctx.get("agentPresets");
	let preset = typeof body.preset === "string" && body.preset !== "" ? body.preset : undefined;
	if (preset === undefined && agentPresets) preset = agentPresets.defaultId;
	if (preset === undefined) return error(res, 400, "invalid-preset", "no preset available");
	// v3.1.0 修复：对齐 PC 端 session.create 契约（dsh-host-apiproxy composeAgent）——
	// 预设组装必须经 setup 挂载（presets.mount 装配工具视图/系统提示等），
	// 否则插件建出的会话缺 skill 工具 → dsh-tool-skill 技能目录永不发布。
	// P1-3：resolve 失败是硬错误（服务存在但解析异常 = 环境异常），直接拒绝创建；
	// 仅当服务整体缺失或 mount 不可用（旧版 DSH）时才保留无 setup 的兼容降级。
	let setup;
	if (agentPresets) {
		let composed;
		try {
			composed = await agentPresets.resolve(preset);
		} catch (err) {
			return error(res, 500, "preset-resolve-failed", err?.message ?? String(err));
		}
		if (typeof composed?.id === "string" && composed.id !== "") preset = composed.id;
		if (typeof agentPresets.mount === "function") {
			setup = async (agentCtx) => { await agentPresets.mount(agentCtx, composed.id); };
		} else {
			ctx.logger.warn("mobile-remote: agentPresets.mount 不可用（旧版 DSH），会话将以无预设组装方式创建");
		}
	}
	// 未指定模型时使用内核部署默认；显式选择必须携带完整模型身份。
	const explicitModel = body.model !== undefined || body.provider !== undefined;
	if (explicitModel && (typeof body.provider !== "string" || !body.provider || typeof body.model !== "string" || !body.model)) {
		return error(res, 400, "bad-request", "provider and model required together");
	}
	if (body.reasoningEffort !== undefined && (typeof body.reasoningEffort !== "string" || !body.reasoningEffort)) {
		return error(res, 400, "bad-request", "invalid reasoningEffort");
	}
	let selected = explicitModel ? { provider: body.provider, model: body.model } : undefined;
	if (!selected) {
		// 2026-12-13: an absent catalog endpoint no longer fails every new chat (lib/default-model.js).
		const found = await defaultModelForNewSession({ apiRpc, agents });
		if (found.unavailable) return error(res, 503, "model-catalog-unavailable", "DSH 暂时给不出模型列表，请在新建时选一个模型或稍后再试");
		if (found.error) return error(res, ...rpcError(found.error, "model-catalog-unavailable"));
		if (found.fallback) ctx.logger.warn?.("mobile-remote: 模型目录不可用，新会话沿用已打开会话的模型");
		selected = found.selected;
	}
	if (!selected?.provider || !selected?.model) return error(res, 400, "no-model-available", "当前部署未配置默认模型，无法创建会话");
	// v3.2.3（issue #50）：建会话前先确认 cwd 有归属工作区。
	// 内核工作区实体（WorkspaceEntity.attachSession）要求会话 header.cwd 与工作区根**完全相等**，
	// 而 App 的目录选择器可以选到任意目录（含新建文件夹）。cwd 不属于任何已注册工作区时，
	// 该会话就成了"孤儿"：本次 attach 静默失败，下次 dsh 启动 bootstrap 再 attach 会抛错
	// → 整个进程 fatal load failure（实测可让 web/SSH/IM 全部入口一起下线，反代侧 502）。
	// 因此：已注册则复用，未注册则注册成新工作区，并把 cwd 归一为工作区规范路径。
	// DSH 0.4 (PR #17 port): several workspaces may share a folder; then the phone names one by `workspaceId`
	// (lib/workspace-dirs.js), and the session starts in that workspace's own folder.
	let sessionWorkspace = null;
	const workspaceRegistry = ctx.get("workspaceRegistry");
	if (workspaceRegistry && (cwd || workspaceId !== undefined)) {
		let found;
		try {
			// With an id, a folder is checked against it only when the phone sent one.
			found = await workspaceForNewSession(workspaceRegistry, { workspaceId, cwd: workspaceId === undefined || (typeof body.cwd === "string" && body.cwd !== "") ? cwd : undefined, canChoose: body.workspaceChoice === true });
		} catch (err) {
			if (!err?.status) return error(res, 400, "cwd-not-a-directory", `工作目录不可用：${cwd}`);
			if (err.code === "workspace-ambiguous") {
				return sendJson(res, 409, { error: err.code, detail: "several workspaces start in this folder; name one by workspaceId", workspaces: err.workspaces });
			}
			return error(res, err.status, err.code, err.code === "cwd-not-a-directory" ? `工作目录不可用：${cwd}` : undefined);
		}
		if (found.workspace) {
			// realpath 归一后的工作区路径才是 attach 能匹配的 cwd（符号链接/大小写差异会再次失配）
			sessionWorkspace = found.workspace;
			cwd = found.cwd;
		} else if (typeof workspaceRegistry.create !== "function") {
			// 旧宿主未暴露 create：保留原「逐级向上找最近已注册工作区」的尽力而为路径
			// （不改写 cwd，attach 仍可能被内核拒绝，但至少不阻断建会话）
			const sepChar = cwd.includes("\\") ? "\\" : "/";
			let p = cwd;
			while (p.includes(sepChar)) {
				p = p.slice(0, p.lastIndexOf(sepChar));
				if (!p || p.length <= 2) break; // 到盘符根为止
				try {
					sessionWorkspace = (await workspaceRegistry.resolveByPath?.(p)) ?? null;
					if (sessionWorkspace) break;
				} catch {
					break;
				}
			}
		}
	}
	const sessionId = randomUUID();
	// v2.7.2 review：danger-full-access 确认校验必须在建会话之前（否则失败留下孤儿会话）
	if (typeof body.permissionPreset === "string" && body.permissionPreset === "danger-full-access" && body.confirmDanger !== true) {
		return error(res, 400, "risk-confirmation-required", "选择完全访问需显式确认风险");
	}
	try {
		const start = {
			agentOptions: { provider: selected.provider, model: selected.model },
			...(setup !== undefined ? { setup } : {}),
		};
		const meta = { cwd, agentPreset: preset };
		let handle;
		try {
			handle = await agents.create({ sessionId, meta, ...start, ...(seed !== undefined ? { seed } : {}) });
		} catch (err) {
			// DSH 0.4: `agents.create` starts an empty session only and refuses a seed (AGENT_INVALID_OPTIONS, before
			// anything is stored). History goes in as the host's own chat import does it: writable data from
			// `sessionData.create`, handed to `agents.createFromData`, which owns it from then on.
			const sessionData = ctx.get("sessionData");
			if (seed === undefined || err?.code !== "AGENT_INVALID_OPTIONS" || typeof agents.createFromData !== "function" || typeof sessionData?.create !== "function") throw err;
			handle = await agents.createFromData(await sessionData.create(sessionId, meta, { seed }), start);
		}
		try {
			const effort = body.reasoningEffort ?? (explicitModel ? undefined : selected.reasoningEffort);
			await apiRpc("session.selectModel", {
				sessionId, provider: selected.provider, model: selected.model,
				...(effort === undefined ? {} : { reasoningEffort: effort }),
			});
			if (typeof body.permissionPreset === "string") applyPermissionPreset(handle.agent.session, body.permissionPreset);
		} catch (err) {
			try { await handle?.dispose?.(); } catch { /* 保留原始配置错误 */ }
			return error(res, ...rpcError(err, "session-configuration-failed"));
		}
		// 归属工作区：建会话前已解析/注册（见上方 v3.2.3 说明），这里只做 attach。
		// v3.2.3（issue #50）：原实现是 `workspace?.attachSession(sessionId)` 且未 await——
		// 未注册 cwd 走到"向上找祖先工作区"分支时必然抛错，既逃过 try/catch 又留下孤儿会话。
		if (sessionWorkspace) {
			try {
				await sessionWorkspace.attachSession(sessionId);
			} catch (err) {
				ctx.logger.warn?.(`mobile-remote: 会话 ${sessionId} 未能附着到工作区 ${sessionWorkspace.id ?? sessionWorkspace.path}：${err?.message ?? err}`);
			}
		}
		markPhoneSession(sessionId); // T-342: its turns get the card-format note (lib/card-note.js)
		return { sessionId, agentId: handle.agent.id, preset };
	} catch (err) {
		return error(res, 500, "session-create-failed", failureDetail(err)); // v3.1.5 S7：详情脱敏
	}
}

export async function handleSessionsRoutes(deps, req, res, url, rest, method, miss) {
	const {
		activityMap, apiRpc, applyPermissionPreset, coreArchivedIds, corpusIds, ctx, enumerateSessionsShared, error,
		failureDetail, loadDormantSession, messageTimeMap, readJson, remainingTitleBudgetMs, resolveSessionTitles,
		scheduleMessageBackfill, sessionTitleOf, shortSessionId, touchActivity, unarchiveCore,
		// T-386: an older or test host-deps object without these falls back to the short id.
		untitledSessionTitle = (id) => shortSessionId(id), wantsFirstLine = () => false,
	} = deps;
	if (rest === "/sessions" && method === "POST") {
		// 新建会话（移动端 v2）
		const body = await readJson(req, res);
		if (body === undefined) return;
		const made = await createSession(deps, res, body);
		if (made) sendJson(res, 200, { ok: true, ...made });
		return;
	}

	// 会话按天轮换的建议 + 恢复指引（v3.4.0，P1-17）。
	//
	// **只给建议，不自动切。** 自动新建会话会在用户正要说「接着刚才那个 bug」时
	// 把上下文断掉，那比长会话糟糕得多。App 拿到 `shouldRotate` 后自己决定是否
	// 弹出提示，切换动作由用户按下。
	if (rest === "/sessions/rotation") {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId") ?? "";
		if (!sessionId) return error(res, 400, "bad-request", "sessionId is required");
		const sessions = ctx.get("sessions");
		if (!sessions) return error(res, 503, "sessions-unavailable");

		const lastMessageAt = messageTimeMap.get(sessionId) ?? 0;
		const handle = sessions.get?.(sessionId) ?? null;
		// 「正在跑」有两种来源：活动的 agent 句柄，或事件里最后一条是未完成的轮次。
		// 用 `handle.agent?.busy` 优先——它是内核自己的判断，比我们从事件猜准。
		const busy = handle?.agent?.busy === true;

		let events = handle?.events ?? [];
		let sessionTitle = "";
		try {
			const header = handle?.header ?? sessions.get?.(sessionId)?.header ?? null;
			sessionTitle = typeof header?.title === "string" ? header.title : "";
		} catch {
			// 标题只是锦上添花，读不到就不带。
		}

		// 活动会话拿不到事件时，退一步读持久层（休眠会话也能给出摘要）。
		if (!Array.isArray(events) || events.length === 0) {
			const query = ctx.get("sessionQuery");
			if (query?.readSession) {
				try {
					const loaded = await loadDormantSession(query, sessionId);
					if (loaded.ok) events = loaded.snapshot.events ?? [];
				} catch {
					// 读不到就当作没有片段：仍然可以回答「该不该换」。
				}
			}
		}

		sendJson(res, 200, {
			ok: true,
			sessionId,
			...buildRotation({ events, lastMessageAt, busy, sessionTitle }),
		});
		return;
	}

	if (rest === "/sessions") {
		if (requireGet(method, res)) return;
		const sessions = ctx.get("sessions");
		if (!sessions) return error(res, 503, "sessions-unavailable");
		// v3.1.6(issue #20)：客户端断开即停止**本请求**的扫描（宿主支持取消，此前一处没传）。
		// 只覆盖本请求自己的枚举与标题折叠；消息时间回填不在其列——它是给后续请求复用的
		// 后台工作，发起者离开并不会让它白做。
		const signal = requestAbort(res);
		// 同一个 startedAt 服务两个预算：枚举用枚举预算、标题折叠用标题预算（issue #27）。
		const budgetStartedAt = performance.now();
		// 优先用 sessionQuery 列完整语料（含 PC 端新建但未激活 agent 的休眠会话）；
		// 回退 sessions.list()（仅活动会话）。
		const query = ctx.get("sessionQuery");
		let records = null;
		if (query?.listSessions) {
			const enumeration = await enumerateSessionsShared(query, signal);
			if (!enumeration.ok) {
				// 取消不是失败；服务器预算耗尽则明确失败，不能悄悄退化成活动会话子集。
				if (signal.aborted) return;
				if (enumeration.timedOut) return error(res, 504, "sessions-timeout");
			} else records = enumeration.records;
		}
		const list = [];
		const archived = coreArchivedIds();
		if (records) {
			// v3.1.6（issue #14 复核）：这是**完整语料**观测——记下来供剪枝按会话存在性
			// 清理（而不是按消息时间新旧）。仅在此分支记录：回退分支只有活动会话，
			// 拿它当"全量"会误删休眠会话的排序键。二次确认（corpusMisses）由剪枝定时器维护。
			corpusIds.clear();
			for (const r of records) if (r?.header?.id) corpusIds.add(r.header.id);
			deps.corpusObservedAt = Date.now();
			// 标题折叠只在预算内等待；未完成者用短码先返回，并在后台有界预热。
			const dormant = records.filter((r) => !sessions.get(r.header.id));
			const titleMap = await resolveSessionTitles(
				dormant.map((r) => r?.header?.id).filter((id) => typeof id === "string" && id !== ""),
				signal,
				remainingTitleBudgetMs(budgetStartedAt),
			);
			if (signal.aborted) return;
			for (const r of records) {
				const live = sessions.get(r.header.id);
				// Phase 0(S8)：标题统一收敛——live 用会话标题、归档用快照标题，均兜底短码
				// T-386: untitled → the first message, then the short id.
				const title = (live ? sessionTitleOf(live) : titleMap.get(r.header.id)) ?? untitledSessionTitle(r.header.id, live);
				// v3.1.6（issue #14 / ADR 0013）：子代理来源与派生父会话由内核会话头透出。
				// 只认 origin === "subagent" 判子代理；parentSession 仅为将来折叠预留
				// （用户主动 fork 的会话只有 parentSession 而没有 origin，拿它判定会误伤）。
				const header = live?.header ?? r.header;
				list.push({
					id: r.header.id,
					createdAt: r.header.createdAt,
					cwd: r.header.cwd,
					live: r.live,
					title,
					archived: archived.has(r.header.id),
					lastActivity: activityMap.get(r.header.id) ?? null,
					lastMessageAt: messageTimeMap.get(r.header.id) ?? null,
					...(header?.origin === "subagent" ? { origin: "subagent" } : {}),
					...(typeof header?.parentSession === "string" && header.parentSession !== ""
						? { parentSession: header.parentSession }
						: {}),
				});
			}
		} else {
			for (const session of sessions.list()) {
				// review：header 契约保证存在,但异常记录时不因缺字段打崩整个列表
				const h = session?.header;
				list.push({
					id: session?.id ?? "",
					createdAt: h?.createdAt,
					cwd: h?.cwd,
					live: true,
					// Phase 0(S8)：与 records 分支同款兜底短码，标题永不裸 null
					title: sessionTitleOf(session) ?? untitledSessionTitle(session?.id ?? "", session), // T-386
					archived: archived.has(session?.id),
					lastActivity: activityMap.get(session?.id) ?? null,
					lastMessageAt: messageTimeMap.get(session?.id) ?? null,
					...(h?.origin === "subagent" ? { origin: "subagent" } : {}),
					...(typeof h?.parentSession === "string" && h.parentSession !== ""
						? { parentSession: h.parentSession }
						: {}),
				});
			}
		}
		// v3.1.6（issue #14 / ADR 0013）：按最新消息时间倒序（缺失回退 lastActivity，
		// 再回退 createdAt），等值以 id 为次级键。旧版 App 仍读 lastActivity，语义未变。
		// T-195: with the whole corpus in hand, versions whose sessions are gone are forgotten; an app that asks with
		// `versions=1` gets one row per chat (forks folded into it). Older apps see every fork, as before.
		let rows = list;
		try {
			const versions = replyVersionsOf(deps);
			if (records) versions.prune(corpusIds);
			if (url.searchParams.get("versions") === "1") rows = versions.foldList(list);
		} catch (err) {
			ctx.logger?.warn?.(`mobile-remote: reply versions skipped in the list: ${err?.message ?? err}`);
		}
		rows.sort(compareSessionsForList);
		// 客户端在扫描期间已经走了：不再回填（回填是给后续请求用的后台工作，但此刻
		// 连响应都写不出去，没必要再排）也不再写响应。
		if (signal.aborted) return;
		// 缺少 lastMessageAt 的会话排入异步回填（并发 ≤4，不阻塞本次响应）
		// T-386: and dormant sessions still listed under their id, for their first message.
		scheduleMessageBackfill(list.filter((row) => row.lastMessageAt === null || wantsFirstLine(row.id)).map((row) => row.id));
		// T-212: temporary side-question forks are not listed (lib/side-question.js).
		const forks = sideQuestionForks();
		const shown = forks.size ? rows.filter((row) => !forks.has(row.id)) : rows;
		// T-234 (1) / T-225: `since` = only what changed after the phone's version; `limit` / `after` = one page of
		// the whole list (lib/list-delta.js). Without them the whole list, as before, plus the version (`list`).
		const p = url.searchParams;
		const view = p.get("versions") === "1" ? "sessions:folded" : "sessions";
		const out = answerList(listDeltaOf(deps, view), shown, { since: p.get("since"), limit: p.get("limit"), after: p.get("after"), keyOf: sessionListSortKey });
		sendJson(res, 200, { ok: true, sessions: out.items, list: out.list, ...(out.delta ? { delta: true, removed: out.removed } : {}) });
		return;
	}

	if (rest === "/sessions/touch") {
		// 标记会话被打开（移动端记录"最近打开"，与 SSE 事件活跃共同决定排序）
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		if (typeof body?.sessionId !== "string" || body.sessionId === "") return error(res, 400, "missing-sessionId");
		// v2.9.0 review(M#8)：touchActivity 已含 10s 去抖落盘，此处不再同步强写（原来每请求一次全量写盘）
		touchActivity(body.sessionId);
		sendJson(res, 200, { ok: true, lastActivity: activityMap.get(body.sessionId) });
		return;
	}

	if (rest === "/sessions/archive" || rest === "/sessions/unarchive") {
		// 归档/恢复会话：直接读写内核 workspaceRegistry 的归档状态（与 PC 端同一份）。
		// 归档后仍在列表返回中（archived: true），由客户端过滤展示。
		if (requirePost(method, res)) return;
		const archive = rest === "/sessions/archive";
		const body = await readJson(req, res);
		if (body === undefined) return;
		if (typeof body?.sessionId !== "string" || body.sessionId === "") return error(res, 400, "missing-sessionId");
		// T-195: a chat's versions are archived and restored together, whichever of them is named (no session is
		// ever deleted, D51). The named one goes first, so an error there leaves everything as it was.
		let members = [body.sessionId];
		try {
			members = replyVersionsOf(deps).chatMembers(body.sessionId);
		} catch { /* no versions store: just the one session */ }
		const ordered = [body.sessionId, ...members.filter((m) => m !== body.sessionId)];
		try {
			for (const [i, sessionId] of ordered.entries()) {
				try {
					if (archive) await apiRpc("workspace.archiveSession", { sessionId });
					else await unarchiveCore(sessionId);
				} catch (err) {
					if (i === 0) throw err;
					ctx.logger?.warn?.(`mobile-remote: version ${shortSessionId(sessionId)} not ${archive ? "archived" : "restored"}: ${err?.message ?? err}`);
				}
			}
		} catch (err) {
			return error(res, ...rpcError(err, "archive-failed"));
		}
		sendJson(res, 200, { ok: true, archived: archive });
		return;
	}

	if (rest === "/sessions/fork") {
		// 在新对话中分支：映射内核 session.fork（atSeq 锚定已完成轮次的切点）
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		if (typeof body?.sessionId !== "string" || body.sessionId === "") return error(res, 400, "missing-sessionId");
		try {
			const child = await apiRpc("session.fork", {
				sessionId: body.sessionId,
				...(typeof body.atSeq === "number" && Number.isFinite(body.atSeq) ? { atSeq: body.atSeq } : {}),
			});
			sendJson(res, 200, { ok: true, sessionId: child.sessionId });
		} catch (err) {
			return error(res, ...rpcError(err, "fork-failed"));
		}
		return;
	}

	if (rest === "/feedback") {
		// 消息反馈（👍/👎）：直接调用内核 messageFeedback 服务（与 PC 端同一份数据）
		if (method === "GET" || method === "HEAD") {
			const sessionId = url.searchParams.get("sessionId");
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
			const service = ctx.get("messageFeedback");
			if (!service?.list) return error(res, 503, "feedback-unavailable");
			try {
				const result = await service.list({ sessionId });
				if (!result?.ok) return error(res, 404, "session-not-found", result?.error?.message);
				sendJson(res, 200, { ok: true, items: result.value.items });
			} catch (err) {
				return error(res, 500, "feedback-failed", err?.message ?? "feedback failed");
			}
			return;
		}
		if (method === "POST") {
			const body = await readJson(req, res);
			if (body === undefined) return;
			if (typeof body?.sessionId !== "string" || body.sessionId === "") return error(res, 400, "missing-sessionId");
			if (typeof body?.messageId !== "string" || body.messageId === "") return error(res, 400, "missing-messageId");
			if (body?.rating !== "positive" && body?.rating !== "negative" && body?.rating !== "none") {
				return error(res, 400, "invalid-rating");
			}
			const service = ctx.get("messageFeedback");
			if (!service?.put) return error(res, 503, "feedback-unavailable");
			try {
				// v2.7.2 review(M1)：内核 put 要求 ifVersion 与现有版本精确匹配（undefined 恒 version-conflict，
				// 此前 👍/👎 100% 失败）——客户端不传时先 list 读取该消息当前版本再写
				let ifVersion = typeof body.ifVersion === "string" ? body.ifVersion : undefined;
				if (ifVersion === undefined && typeof service.list === "function") {
					try {
						const listed = await service.list({ sessionId: body.sessionId });
						if (listed?.ok) {
							const existing = (listed.value?.items ?? []).find((i) => i.messageId === body.messageId);
							ifVersion = existing?.version ?? null;
						}
					} catch {
						ifVersion = null; // list 失败按新建处理
					}
				}
				// v2.8.0：rating=none = 取消反馈（toggle），删除该消息的反馈记录（与 PC 端取消一致）
				if (body.rating === "none") {
					if (typeof service.delete !== "function") return error(res, 503, "feedback-unavailable");
					const del = await service.delete({
						sessionId: body.sessionId,
						messageId: body.messageId,
						ifVersion,
					});
					if (!del?.ok) {
						const code = del?.error?.code;
						// v2.8.0 review：session-not-found 与 GET/put 分支一致映射 404
						const status = code === "version-conflict" ? 409 : code === "session-not-found" ? 404 : 400;
						return error(res, status, code ?? "feedback-failed", del?.error?.message ?? "feedback remove failed");
					}
					// v2.8.0 review：absent=true 表示本就不存在（toggle 幂等），removed 精确反映是否真正删除
					sendJson(res, 200, { ok: true, removed: del?.value?.absent !== true });
					return;
				}
				const result = await service.put({
					sessionId: body.sessionId,
					messageId: body.messageId,
					rating: body.rating,
					ifVersion,
				});
				if (!result?.ok) {
					const code = result?.error?.code;
					return error(res, code === "target-not-found" ? 404 : 409, code ?? "feedback-failed", result?.error?.message ?? "feedback failed");
				}
				sendJson(res, 200, { ok: true, item: result.value });
			} catch (err) {
				return error(res, 500, "feedback-failed", err?.message ?? "feedback failed");
			}
			return;
		}
		return error(res, 405, "method-not-allowed");
	}

	if (rest === "/sessions/stop") {
		// 停止（取消）会话当前运行：对齐 PC 端"停止"按钮，映射 session.cancel
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		if (typeof body?.sessionId !== "string" || body.sessionId === "") return error(res, 400, "missing-sessionId");
		try {
			await apiRpc("session.cancel", { sessionId: body.sessionId });
		} catch (err) {
			return error(res, ...rpcError(err, "cancel-failed"));
		}
		sendJson(res, 200, { ok: true, accepted: true });
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
