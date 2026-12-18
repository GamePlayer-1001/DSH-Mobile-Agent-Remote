/**
 * HTTP routes: action invoke, jobs, todos, subagents, commands, goal, dev approval test.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { scopeTarget } from "@deepseek-ai/dsh-scope";
import { requestAbort } from "../api-helpers.js";
import { firstRootAgent, jobsCallerFor } from "../host-compat.js";
import { requireGet, requirePost, sendJson } from "../http-util.js";
import { isEndpointUnavailable, rpcError } from "../rpc-adapter.js";
import { listSessionSkills } from "../skill-catalog.js";
import { NOT_HANDLED } from "./route-groups.js";

export async function handleAgentsRoutes(deps, req, res, url, rest, method, miss) {
	const {
		actionEntries, apiRpc, bodyError, ctx, error, failureDetail, jobViews, listPersistedSubagents,
		localDesktopGate, readJson, resolveSessionTitles, resumeDormantAgent, sessionTitleOf, shortSessionId,
		todosView,
	} = deps;
	const actionMatch = /^\/actions\/([^/]+)\/invoke$/.exec(rest);		if (actionMatch && method === "POST") {
		let id;
		try {
			// review：非法百分号编码（%zz）会让 decodeURIComponent 抛 URIError → 应 400 而非 500
			id = decodeURIComponent(actionMatch[1]);
		} catch (err) {
			return bodyError(err, res);
		}
		const entry = actionEntries.get(id);
		if (!entry) return error(res, 404, "action-not-found");
		const body = await readJson(req, res);
		if (body === undefined) return;
		try {
			await entry.handler(body?.args ?? {});
		} catch (err) {
			ctx.logger.warn(`mobile-remote: /actions/${id} 执行失败：${err?.message ?? err}`);
			return error(res, 500, "action-failed", failureDetail(err)); // 审计 S4：同上
		}
		sendJson(res, 200, { ok: true, accepted: true });
		return;
	}

	// ── v2.7：任务（jobs）/ 子代理 / 目标 ──
	if (rest === "/jobs") {
		if (requireGet(method, res)) return;
		const jobs = ctx.get("jobs");
		if (!jobs) return error(res, 503, "jobs-unavailable");
		const sessionId = url.searchParams.get("sessionId");
		const agents = ctx.get("agents");
		const agent = sessionId && agents ? agents.get(sessionId) : undefined;
		if (sessionId && !agent) return error(res, 404, "session-not-found");
		const views = jobViews(jobs.list(jobsCallerFor(jobs, agent, sessionId ?? undefined)));
		sendJson(res, 200, { ok: true, sessionId: sessionId ?? null, jobs: views });
		return;
	}
	// ── v3.1.4：会话任务清单（App「任务」面板；内核 todo 投影同源，issue #12 姊妹需求）──
	if (rest === "/todos") {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId");
		if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
		const agents = ctx.get("agents");
		const session = agents?.get?.(sessionId)?.session;
		// 未激活会话（休眠/归档/无 agents 服务）→ todos: null，App 退回历史事件折叠，不报错
		const todos = session ? todosView(session) : null;
		sendJson(res, 200, { ok: true, sessionId, todos });
		return;
	}
	if (rest === "/jobs/kill") {
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		const jobs = ctx.get("jobs");
		if (!jobs) return error(res, 503, "jobs-unavailable");
		const jobId = typeof body.jobId === "string" ? body.jobId : "";
		const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
		if (!jobId) return error(res, 400, "jobId-required");
		const agents = ctx.get("agents");
		const agent = sessionId && agents ? agents.get(sessionId) : undefined;
		try {
			await jobs.kill(jobId, jobsCallerFor(jobs, agent, sessionId), "mobile-remote: user cancelled");
			sendJson(res, 200, { ok: true });
		} catch (err) {
			return error(res, 400, "job-kill-failed", err?.message ?? String(err));
		}
		return;
	}
	if (rest === "/subagents") {
		if (requireGet(method, res)) return;
		const parentSessionId = url.searchParams.get("parentSessionId");
		if (!parentSessionId) return error(res, 400, "parentSessionId-required");
		const agents = ctx.get("agents");
		const sessions = ctx.get("sessions");
		const subagentsSvc = ctx.get("subagents");
		const agent = agents?.get(parentSessionId);
		// v3.1.6(issue #20)：与 /sessions 同一条全量枚举路径，取消一并接上。
		const signal = requestAbort(res);
		const parent = sessions?.get?.(parentSessionId);
		const hasCatalog = typeof subagentsSvc?.listChildren === "function";
		// v3.1.6(issue #21)：原实现走 `subagents/list` Remote 端点，而宿主 0.2.0 **已删除该端点**
		// （0.1.5 有 4 处声明，0.2.0 为 0），于是报 "no active Remote method exports this endpoint"。
		//
		// 目录来源按优先级取——**两边能力都要保留**（上游 issue #14/#17 与本分支 #21 的合并语义）：
		//   ① 宿主持久子代理目录 `ctx.subagents.listChildren(parentSessionId)`：两代都提供
		//      （注册名即 `subagents`），**不要求父会话有活跃 Agent**，且**包含已释放的子代理**——
		//      `sessions.list()` 只有 live/驻留会话，continuable 子代理结束并释放 handle 后会从该
		//      注册表移除，只用它会在父会话还活着时"成功却显示暂无子代理"，丢掉查看已完成结果的入口
		//      （评审 BLOCKING 2）。条目形状 `{ id, createdAt, mode, label? }`。
		//   ② 持久化枚举 `listPersistedSubagents`：上游 issue #14 的既有能力，负责"父会话休眠/归档时
		//      入口不消失"，并保留 `parentAvailable: false` 的语义。
		//   ③ 会话注册表派生：**不完整**，由 catalogDegraded 显式标注，不冒充完整目录。
		// 状态另有一层：目录条目本身**不带状态**，故取活 agent 的 `status`
		// （内核 AgentStatus = 'idle' | 'running'）映射到移动端既有词汇。
		let catalogRows = null;
		let catalogDegraded = false;
		if (hasCatalog) {
			try {
				const rows = await subagentsSvc.listChildren(parentSessionId);
				if (Array.isArray(rows)) catalogRows = rows;
			} catch {
				catalogRows = null; // 目录读取失败 → 落到 ②
			}
		}
		if (catalogRows === null) {
			const persisted = await listPersistedSubagents(parentSessionId, signal);
			// 先判取消：此时 persisted 为 null 是"客户端走了"，不是"会话不存在"，
			// 报 404 会往一个已经关闭的 socket 写响应。
			if (signal.aborted) return;
			if (persisted?.timedOut) return error(res, 504, "subagents-timeout");
			if (persisted === null) {
				// 持久层不可读（宿主无 sessionQuery）→ 留给 ③ 兜底
			} else if (!persisted.parentExists) {
				return error(res, 404, "session-not-found"); // 会话确实不存在
			} else {
				// 刻意**不取**其 `status`：那条路径写死 "inactive"，会盖掉活注册表的真实状态；
				// 标题由 ② 带出（title），在下方映射里优先于继承来的父标题。
				catalogRows = persisted.entries.map((entry) => ({
					id: entry.id,
					title: entry.title,
					createdAt: entry.createdAt,
				}));
				catalogDegraded = true;
			}
		}
		if (catalogRows === null && (agent || parent)) {
			catalogRows = (sessions?.list?.() ?? [])
				.map((session) => ({ session, header: session?.header ?? {} }))
				.filter(({ header }) => header.origin === "subagent" && header.parentSession === parentSessionId)
				.map(({ session, header }) => ({ id: session?.id ?? header.id, createdAt: header.createdAt }));
			catalogDegraded = true;
		}
		if (catalogRows === null) return error(res, 404, "session-not-found");
		// 排序与 issue #17 对齐：createdAt 降序（最新派生在最上），等值按 id 升序。
		const rows = catalogRows.map((row) => {
			const id = typeof row?.id === "string" && row.id !== "" ? row.id : "";
			const live = agents?.get?.(id);
			const session = sessions?.get?.(id);
			const createdAt = typeof row?.createdAt === "number"
				? row.createdAt
				: (typeof session?.header?.createdAt === "number" ? session.header.createdAt : undefined);
			// 标题优先级（评审 WARNING 4）：**目录的 label 优先**。fork provider 会复制父会话
			// 已完成轮次的事件前缀（含父的 `session/title`），而 sessionTitleOf 从整个快照反查
			// 标题、不区分继承事件与子代理自身事件——直接用它会让多个不同委派标签的 fork
			// 全部显示父标题，丢掉任务辨识信息。
			const label = typeof row?.label === "string" && row.label !== "" ? row.label : undefined;
			const rowTitle = typeof row?.title === "string" && row.title !== "" ? row.title : undefined;
			const liveTitle = sessionTitleOf(session);
			return { id, live, createdAt, label, rowTitle, liveTitle, mode: row?.mode };
		}).filter((row) => row.id !== "");
		// issue #30 评审 WARNING 1：目录条目的 `label` 可省略，而**已释放**的子代理不在 live
		// 注册表里（拿不到会话快照标题）。三个来源都拿不到时必须按需**补读持久标题**，
		// 否则会退化成短 ID——而基线在父会话不活跃时一直走持久枚举、是能拿到标题的，属新回归。
		// 只对需要的条目批量读一次（复用 5 分钟缓存）。
		const needPersistedTitle = rows.filter((row) => !row.label && !row.rowTitle && !row.liveTitle).map((row) => row.id);
		const persistedTitleMap = needPersistedTitle.length > 0
			? await resolveSessionTitles(needPersistedTitle, signal)
			: new Map();
		if (signal.aborted) return;
		const entries = rows
			.map((row) => ({
				id: row.id,
				// issue #30 评审 WARNING 2：目录的 `mode: "unknown"` 是宿主明确判定的**不受支持
				// 的历史条目**（宿主 `listDescendants` 映射为 diagnostic/unsupported），不能伪装成
				// 普通闲置子代理——否则消费者无法区分"不受支持"与"正常闲置"，等于删掉 RPC 时
				// 顺带静默删掉既有诊断语义（docs/CONSOLIDATED-DOCUMENTATION.en.md Part 03 承诺 `status` 可为 diagnostic reason）。
				kind: row.mode === "unknown" ? "diagnostic" : "child",
				// 状态取自活 agent；已结束/已释放的子代理回落 inactive（与既有语义一致）
				status: row.mode === "unknown"
					? "unsupported"
					: (typeof row.live?.status === "string" && row.live.status !== ""
						? (row.live.status === "running" ? "running" : "inactive") // AgentStatus = 'idle' | 'running'
						: "inactive"),
				title: row.label ?? row.rowTitle ?? row.liveTitle ?? persistedTitleMap.get(row.id) ?? shortSessionId(row.id),
				...(row.createdAt === undefined ? {} : { createdAt: row.createdAt }),
			}))
			.sort((a, b) => {
				const ta = typeof a.createdAt === "number" ? a.createdAt : Number.NEGATIVE_INFINITY;
				const tb = typeof b.createdAt === "number" ? b.createdAt : Number.NEGATIVE_INFINITY;
				if (ta !== tb) return tb - ta;
				return String(a.id).localeCompare(String(b.id));
			});
		sendJson(res, 200, {
			ok: true,
			parentAvailable: !!agent,
			// 目录来源不可用时不谎称完整：客户端/诊断可据此区分"确实没有子代理"与"目录读不到"
			...(catalogDegraded ? { catalogDegraded: true } : {}),
			subagents: entries,
		});
		return;
	}
	if (rest === "/subagents/interrupt") {
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		const parentSessionId = typeof body.parentSessionId === "string" ? body.parentSessionId : "";
		const childSessionId = typeof body.childSessionId === "string" ? body.childSessionId : "";
		if (!parentSessionId || !childSessionId) return error(res, 400, "parentSessionId-and-childSessionId-required");
		try {
			// T-02: interruptByUser (DSH 0.2.1-rc.2+); older hosts only have interruptByParent.
			// The gateway adapter sends only childSessionId; the pre-gateway HTTP path keeps the full payload.
			try {
				await apiRpc("subagent.interrupt", { parentSessionId, childSessionId, mode: "continuable" });
			} catch (err) {
				if (!isEndpointUnavailable(err)) throw err;
				await apiRpc("subagent.interruptByParent", { parentSessionId, childSessionId, mode: "continuable" });
			}
			sendJson(res, 200, { ok: true });
		} catch (err) {
			return error(res, ...rpcError(err, "subagent-interrupt-failed"));
		}
		return;
	}
	if (rest === "/commands") {
		// v2.8.0：斜杠命令目录（对齐 PC 端 ctx.commands）——GET 列出、POST 执行
		// v2.8.2 适配：commands 服务可能未注册（desktop profile / 旧 DSH 无 dsh-commands host 服务）——
		// 优雅返回空列表 + unavailable 标记，不硬 503（App 端点击命令入口时弹"无可用命令"提示）
		const agents = ctx.get("agents");
		const commands = ctx.get("commands");
		if (method === "GET" || method === "HEAD") {
			const sessionId = url.searchParams.get("sessionId");
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
			let agent = agents ? agents.get(sessionId) : undefined;
			if (!commands) {
				// 兼容：commands 服务未注册（desktop profile / 旧 DSH 无 dsh-commands host 服务）——
				// 返回空列表 + unavailable 标记，不硬 503（App 端点击命令入口时弹"无可用命令"提示）
				// T-167: skills come from their own host catalog and are still listed.
				sendJson(res, 200, { ok: true, commands: [], unavailable: true, skills: await listSessionSkills(ctx, sessionId) });
				return;
			}
			// v3.2.0（真机验收）：休眠会话先按 /send 同一条路径恢复——此前未挂载会话直接 404，
			// 用户在旧会话里点命令只看到「命令列表加载失败：session not found」，表现为"命令不能用"。
			if (!agent) agent = (await resumeDormantAgent(sessionId))?.agent;
			// 服务在而会话确实不存在（如 DSH 升级后旧会话被迁移丢弃）：显式 404，不掩盖真实原因
			if (!agent) return error(res, 404, "session-not-found", `session not found: ${sessionId}`);
			try {
				const list = commands.list(agent);
				sendJson(res, 200, {
					ok: true,
					commands: (list ?? []).map((c) => ({
						name: c.name,
						description: c.description,
						...(c.input ? { input: c.input } : {}),
					})),
					skills: await listSessionSkills(ctx, sessionId), // T-167
				});
			} catch (err) {
				return error(res, 400, "commands-list-failed", err?.message ?? String(err));
			}
			return;
		}
		if (method === "POST") {
			const body = await readJson(req, res);
			if (body === undefined) return;
			const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
			const line = typeof body.line === "string" ? body.line : "";
			if (!sessionId) return error(res, 400, "missing-sessionId");
			if (!line || !line.startsWith("/")) return error(res, 400, "bad-request", "line must start with /");
			let agent = sessionId && agents ? agents.get(sessionId) : undefined;
			if (!commands) return error(res, 503, "commands-unavailable", "commands service not available in this DSH");
			// v3.2.0（真机验收）：与 GET 一致，休眠会话先恢复再执行（此前未挂载会话直接 404）
			if (!agent) agent = (await resumeDormantAgent(sessionId))?.agent;
			// 服务在而会话不存在：显式 404（与 GET 拆分语义一致，不再与 503 混报）
			if (!agent) return error(res, 404, "session-not-found", `session not found: ${sessionId}`);
			try {
				// v2.8.2 适配 0.1.1-rc.2：内核签名 (agent, line, images, signal)，images 为空数组（图片附件暂不支持）
				// issue #25：这个 signal 是**整条命令**的上限。原 15s 会把 `/compact` 掐死——它要等内核
				// 跑完一次完整的 LLM 摘要，大会话上远不止 15s，于是移动端唯一的上下文管理命令实际不可用。
				// 放宽到 180s（仍保留中止能力，避免内核卡死时请求永久悬挂）；客户端 runCommand 用
				// 200s 超时，保证先由服务端收敛、客户端不会抢跑成"本地失败"。
				const result = await commands.execute(agent, line, [], AbortSignal.timeout(180000));
				// v2.8.0 review：内核 execute 对未知/畸形命令返回 undefined 而非抛错——
				// 必须显式 404，否则客户端误判"执行成功"（对齐 PC 端 unknown command 提示）
				if (result === undefined) {
					return error(res, 404, "command-not-found", `unknown or malformed command: ${line}`);
				}
				sendJson(res, 200, { ok: true, result });
			} catch (err) {
				return error(res, ...rpcError(err, "commands-execute-failed"));
			}
			return;
		}
		return error(res, 405, "method-not-allowed");
	}
	if (rest === "/goal") {
		const agents = ctx.get("agents");
		if (method === "GET" || method === "HEAD") {
			const sessionId = url.searchParams.get("sessionId");
			// review：缺 sessionId 语义是 400（此前误报 503 goal-unavailable）
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
			const agent = agents ? agents.get(sessionId) : undefined;
			const goals = ctx.get("goals");
			if (!goals || !agent) return error(res, 503, "goal-unavailable");
			try {
				const current = await goals.get(agent);
				sendJson(res, 200, { ok: true, goal: current ?? null });
			} catch (err) {
				return error(res, 400, "goal-get-failed", err?.message ?? String(err));
			}
			return;
		}
		if (method === "POST") {
			const body = await readJson(req, res);
			if (body === undefined) return;
			const action = typeof body.action === "string" ? body.action : "";
			const goals = ctx.get("goals");
			const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
			const agent = sessionId && agents ? agents.get(sessionId) : undefined;
			if (!sessionId || !agent) return error(res, 400, "sessionId-required");
			if (!goals) return error(res, 503, "goal-unavailable");
			try {
				// 变更类操作需要当前目标 ref（与 PC 端 goal RPC 契约一致：sessionId + ref）
				const current = await goals.get(agent);
				switch (action) {
					case "create": {
						const objective = typeof body.objective === "string" ? body.objective : "";
						if (!objective) return error(res, 400, "objective-required");
						// v2.9.0 review(LOW #17)：maxGoalRounds 校验（1-10000 整数），非法值显式 400 而非转发内核
						const rounds = body.maxGoalRounds;
						if (rounds !== undefined && (!Number.isInteger(rounds) || rounds < 1 || rounds > 10000)) {
							return error(res, 400, "maxGoalRounds-invalid", "maxGoalRounds must be an integer 1-10000");
						}
						await apiRpc("goal.create", {
							sessionId,
							objective,
							...(rounds === undefined ? {} : { maxGoalRounds: rounds }),
						});
						break;
					}
					case "pause":
					case "resume":
					case "complete": {
						if (!current) return error(res, 400, "no-active-goal");
						await apiRpc(`goal.${action}`, {
							sessionId,
							ref: { id: current.id, revision: current.revision },
						});
						break;
					}
					default:
						return error(res, 400, "bad-action");
				}
				sendJson(res, 200, { ok: true });
			} catch (err) {
				return error(res, ...rpcError(err, "goal-failed"));
			}
			return;
		}
		return error(res, 405, "method-not-allowed");
	}

	// ── 合成审批测试端点（v3.1.2 调试）─────────────────────────
	// 与内核完全相同的 Agent 作用域审批瀑布（scopeTarget(agent, agent) + approval/request），
	// 绕过 turn-enclosed 校验（approval.request 要求开轮次），仅为验证
	// 「手机接卡 → 批准/拒绝 → /respond 结算 → 瀑布返回」整条链路，不依赖模型行为。
	if (rest === "/dev/approval-test") {
		if (requirePost(method, res)) return;
		// v3.1.5 S10：合成审批只服务本机验证脚本（保持可用，不加需要用户配置的开关）。
		// 它会把一条伪造的「write 需要审批」推进 live agent 的审批瀑布——对远端客户端
		// 没有任何只读用途，只剩钓鱼/骚扰面。判据用 clientIpOf 而不是裸 socket：
		// 经 LAN 桥进来的请求 socket 也是回环，只有有效来源 IP 才能区分"本机"与"桥后 LAN 设备"。
		// 该端点本身已要求口令，relayGuard 只针对「返回口令」的二维码端点，这里不套用。
		const gate = localDesktopGate(req, { relayGuard: false });
		if (!gate.ok) return error(res, 403, gate.code, gate.detail);
		const body = await readJson(req, res);
		if (body === undefined) return;
		const agents = ctx.get("agents");
		if (!agents) return error(res, 503, "agents-unavailable");
		const sessionId = typeof body?.sessionId === "string" && body.sessionId !== "" ? body.sessionId : undefined;
		const agent = (sessionId ? agents.get(sessionId) : undefined) ?? firstRootAgent(agents);
		if (!agent) return error(res, 404, "no-live-agent");
		const synthetic = {
			agent,
			toolName: "write",
			callId: `dev-${Date.now().toString(36)}`,
			reason: "合成测试：验证手机审批卡链路（等待手机批准/拒绝）",
		};
		const outcome = await ctx.waterfall(
			scopeTarget(agent, agent),
			"approval/request",
			synthetic,
			() => Promise.resolve("unavailable"),
		);
		sendJson(res, 200, { ok: true, synthetic: true, outcome });
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
