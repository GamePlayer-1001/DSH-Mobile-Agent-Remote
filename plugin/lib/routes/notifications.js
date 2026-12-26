/**
 * HTTP routes: notification list/read/delete, push test, approval/question answers, actions list.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { validateQuestionAnswers } from "../api-helpers.js";
import { requireGet, requirePost, sendJson } from "../http-util.js";
import { NOT_HANDLED } from "./route-groups.js";
import { answerList, listDeltaOf } from "../list-delta.js"; // T-225

export async function handleNotificationsRoutes(deps, req, res, url, rest, method, miss) {
	const {
		NOTIF_MAX, broadcast, config, ctx, error, finishApproval, finishQuestion, mobileActions, notifStore,
		pendingApprovals, pendingQuestions, pushTracked, questionCancelledError, readIds, readJson,
		scheduleReadPersist,
	} = deps;
	if (rest === "/notifications") {
		if (requireGet(method, res)) return;
		const items = [...notifStore.values()]
			.sort((a, b) => b.time - a.time)
			.map((n) => ({ ...n, unread: !readIds.has(n.id) }));
		// T-225: `since` = only the notifications added, changed (read, retitled) or removed after the phone's version.
		const out = answerList(listDeltaOf(deps, "notifications"), items.slice(0, NOTIF_MAX), { since: url.searchParams.get("since"), keyOf: (n) => n.time });
		sendJson(res, 200, { ok: true, unread: items.filter((n) => n.unread).length, items: out.items, list: out.list, ...(out.delta ? { delta: true, removed: out.removed } : {}) });
		return;
	}

	if (rest === "/notifications/read") {
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		const readBefore = readIds.size;
		if (body?.all === true) {
			for (const id of notifStore.keys()) readIds.add(id);
		} else if (Array.isArray(body?.ids)) {
			// v2.7.2 review：只接受存在于 notifStore 的 id 并限数量，
			// 防任意 id 注入导致 readIds 无界膨胀 + 每次同步写盘阻塞事件循环
			for (const id of body.ids.slice(0, 500)) {
				const s = String(id);
				if (notifStore.has(s)) readIds.add(s);
			}
		} else {
			return error(res, 400, "bad-request", "expected { ids } or { all: true }");
		}
		scheduleReadPersist();
		// Read on one device = read everywhere: the other phones refresh their list (inbox, bell).
		if (readIds.size !== readBefore) broadcast({ type: "notifications/changed" });
		sendJson(res, 200, { ok: true });
		return;
	}

	if (rest === "/notifications/delete") {
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		// 删除通知记录（移动端通知镜像；不影响 PC 端自己的通知中心）。
		// 仅移除记录本身：后续新事件仍会正常生成新通知（不设墓碑、不静音会话）。
		if (body?.all === true) {
			for (const id of notifStore.keys()) readIds.delete(id);
			notifStore.clear();
		} else if (Array.isArray(body?.ids)) {
			// v2.9.0 review(M#10)：与 /read 对齐的 500 上限，防超大批量请求
			for (const id of body.ids.slice(0, 500)) {
				notifStore.delete(String(id));
				readIds.delete(String(id));
			}
		} else {
			return error(res, 400, "bad-request", "expected { ids } or { all: true }");
		}
		scheduleReadPersist();
		broadcast({ type: "notifications/changed" });
		sendJson(res, 200, { ok: true });
		return;
	}

	if (rest === "/push-test") {
		// v3.1.2：推送通道自检——逐个通道发测试通知（绕过节流），配置后一键验证
		// v3.1.4：改走 pushTracked → 自检结果同时落到诊断的 checks.push:<通道>（issue #14 建议 6）
		if (requirePost(method, res)) return;
		const results = [];
		for (const target of config.pushUrls) {
			const outcome = await pushTracked(target, "test", "测试通知", "配置验证", "收到即说明该通道配置正确（来自 DSH Remote）", "");
			results.push({ name: target.name, format: target.format, ok: outcome.ok, ...(outcome.ok ? {} : { error: outcome.error }) });
		}
		sendJson(res, 200, { ok: true, channels: results.length, results });
		return;
	}

	if (rest === "/respond") {
		// 移动端回答内核问询/审批。
		// v3.1.2：结算本地 answerer 瀑布（0.1.2 机制）。
		// v3.1.6(issue #19)：旧代 apiProxy.respond 降级通道已删除（该服务自 0.1.2-rc.1 起
		// 不存在）；未命中本地清单时返回 404 说明真实原因，不再归咎于"内核过旧"。
		// v3.1.3（issue #9）：①结算统一走 finishApproval/finishQuestion——结算即广播
		// resolved 帧，超时/取消/对端先答时其它手机端卡片同步收起（v3.1.2 不广播，
		// 超时后手机卡片残留）；②question/approval 条目支持按 rpcId 兜底匹配——
		// 修复 v3.1.2 的 question 应答（App 端只回传 rpcId 不回传 questionId，
		// 原查找必 miss，问询只能在桌面端答）；
		// ③kind=cancel 结算本地条目（v3.1.2 只能等 120s 超时）。
		// v3.1.5（PR #11 P1）：④归属与结构校验——sessionId/questionId/rpcId 三方一致性 +
		// answers 结构矩阵（validateQuestionAnswers），非法一律 400 且 pending 保留可重试；
		// ⑤取消/超时的问询改走 rejection（见 postEventsRejection：value:null 会让内核抛
		// TypeError）；⑥未知 approval outcome 显式 400，不再静默折叠成 unavailable。
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		const rpcId = typeof body?.rpcId === "string" ? body.rpcId : "";
		// 归属校验的**兼容策略**：App 3.1.3+21 起才随帧回传 sessionId，旧版回空串。
		// 非空且不匹配 → 400（防止把 A 会话的答案结算到 B 会话）；缺失/空串 → 放行并记日志，
		// 否则升级服务端就会让旧 App 的问询/审批直接不可用。
		const claimedSessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
		const sessionOwns = (entry) => {
			if (claimedSessionId === "") {
				ctx.logger.warn?.(`mobile-remote: /respond 缺少 sessionId（宽容接受，请升级 App）：kind=${body?.kind} rpcId=${rpcId}`);
				return true;
			}
			return claimedSessionId === entry.sessionId;
		};
		if (body?.kind === "question") {
			const qPhoneId = typeof body?.questionId === "string" ? body.questionId : "";
			const qById = qPhoneId === "" ? undefined : pendingQuestions.get(qPhoneId);
			const qByRpc = rpcId === "" ? undefined : [...pendingQuestions.values()].find((e) => e.rpcId === rpcId);
			// questionId 与 rpcId 指向不同条目 = 客户端状态错乱，拒绝而不是任挑一个结算
			if (qById && qByRpc && qById !== qByRpc) return error(res, 400, "interaction-mismatch", "questionId 与 rpcId 指向不同问询");
			const qEntry = qById ?? qByRpc;
			if (qEntry) {
				if (!sessionOwns(qEntry)) return error(res, 400, "session-mismatch", "问询不属于该会话");
				if (!Array.isArray(body?.answers)) return error(res, 400, "bad-request", "question respond expects answers[]");
				if (!Array.isArray(qEntry.questions) || qEntry.questions.length === 0) {
					// 理论不可达：两个建条目入口都从内核请求取 questions。
					// 真发生说明帧形态变了——记日志，否则用户只看到"待办永远无法应答"
					ctx.logger.warn?.(`mobile-remote: /respond 待办条目缺少 questions（${qEntry.phoneId}），answer 无法校验`);
				}
				const validation = validateQuestionAnswers(qEntry.questions, body.answers);
				if (!validation.ok) return error(res, 400, validation.code, validation.detail);
				finishQuestion(qEntry, { answers: body.answers });
				sendJson(res, 200, { ok: true, accepted: true });
				return;
			}
			if (!Array.isArray(body?.answers)) return error(res, 400, "bad-request", "question respond expects answers[]");
		} else if (body?.kind === "approval") {
			const outcome = typeof body?.outcome === "string" ? body.outcome : "";
			const aPhoneId = typeof body?.approvalId === "string" ? body.approvalId : "";
			const aById = aPhoneId === "" ? undefined : pendingApprovals.get(aPhoneId);
			const aByRpc = rpcId === "" ? undefined : [...pendingApprovals.values()].find((e) => e.rpcId === rpcId);
			if (aById && aByRpc && aById !== aByRpc) return error(res, 400, "interaction-mismatch", "approvalId 与 rpcId 指向不同审批");
			const aEntry = aById ?? aByRpc;
			if (aEntry) {
				if (!sessionOwns(aEntry)) return error(res, 400, "session-mismatch", "审批不属于该会话");
				// outcome 只接受内核 OUTCOMES 里的交互取值（cancelled/unavailable 由插件内部
				// 超时/取消路径产生，手机端要"取消"应发 kind=cancel）：
				// 未知取值 → 400，而不是悄悄按 unavailable 结算掉。
				if (outcome !== "allowed-once" && outcome !== "rejected") {
					return error(res, 400, "approval-outcome-invalid", "outcome 必须是 allowed-once | rejected");
				}
				finishApproval(aEntry, outcome);
				sendJson(res, 200, { ok: true, accepted: true });
				return;
			}
		} else if (body?.kind === "cancel") {
			// v3.1.3：取消 = 结算本地条目——审批 → cancelled、
			// 问询 → 取消（UserQuestionError/ASK_CANCELLED，v3.1.5 前是 null，内核会 TypeError）。
			// 未命中（对端已先答）落到下方的 respond-not-pending。
			const cancelEntry = [...pendingApprovals.values()].find((e) => e.rpcId === rpcId)
				?? [...pendingQuestions.values()].find((e) => e.rpcId === rpcId);
			if (cancelEntry) {
				if (!sessionOwns(cancelEntry)) return error(res, 400, "session-mismatch", "待办不属于该会话");
				if (pendingApprovals.has(cancelEntry.phoneId)) finishApproval(cancelEntry, "cancelled");
				else finishQuestion(cancelEntry, questionCancelledError(), { reject: true });
				sendJson(res, 200, { ok: true, accepted: true });
				return;
			}
		}
		// v3.1.6(issue #19)：旧代的 apiProxy 帧桥自 0.1.2-rc.1 起已从内核移除，故此降级通道整块删除。
		// 此前它恒为 null，只会给出"内核 apiProxy 不可用（请升级 dsh）"这种**误导性**原因——
		// 真正的情况往往是"对端已先答"或"该 rpc 已超时"，与内核版本无关。
		return error(res, 404, "respond-not-pending", "该待办不在本地清单中（可能已由另一端先答，或已超时）");
	}

	if (rest === "/actions") {
		if (requireGet(method, res)) return;
		sendJson(res, 200, { ok: true, actions: mobileActions.list() });
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
