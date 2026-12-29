/**
 * HTTP routes: event detail, history, turn outline, the event stream.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { redactPathText, requestAbort } from "../api-helpers.js";
import { requireGet, sendJson } from "../http-util.js";
import { hasPagedRead, readHistoryWindow } from "../session-pages.js";
import { detailEventFor, isDetailVisibleType, isTimelineRecord, phoneTimelineEvent } from "../timeline.js";
import { EVENT_DETAIL_MAX_BYTES, TURN_OUTLINE_TIMEOUT_MS, classifyEventDetailReadError, classifyTurnOutlineReadError, raceWithDeadline, turnOutlineStateOf } from "../turn-outline.js";
import { NOT_HANDLED } from "./route-groups.js";

export async function handleHistoryRoutes(deps, req, res, url, rest, method, miss) {
	const {
		config, connect, ctx, error, eventBySeq, eventsOf, failureDetail, loadDormantSession, relayPeerOf,
		turnOutlineQueue,
	} = deps;
	if (rest === "/event-detail") {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId");
		const seq = url.searchParams.get("seq");
		const seqNumber = Number(seq);
		if (!sessionId || seq === null || seq.trim() === "") return error(res, 400, "bad-request", "missing sessionId or seq");
		if (!Number.isSafeInteger(seqNumber) || seqNumber < 0 || Object.is(seqNumber, -0)) return error(res, 400, "bad-request", "seq must be a non-negative integer");
		const sessions = ctx.get("sessions");
		if (!sessions) return error(res, 503, "sessions-unavailable");
		let session = sessions.get(sessionId);
		const query = ctx.get("sessionQuery");
		let event = null;
		let degraded = false;
		// 新版 session-query 提供按 seq 的有界读取；优先使用，避免为一个详情把整份日志载入内存。
		if (query?.readEvent) {
			try {
				const read = await query.readEvent({ sessionId, seq: seqNumber });
				const candidate = read?.target ?? read?.event ?? read?.value ?? read;
				const candidateSession = read?.session ?? read?.header;
				const candidateSessionId = candidate?.sessionId ?? read?.sessionId ?? candidateSession?.id ?? candidateSession?.sessionId;
				const candidateIdentityMatches = candidate?.sessionId === undefined || candidate.sessionId === sessionId;
				const sourceIdentityMatches = candidateSession === undefined || candidateSessionId === sessionId;
				if (candidate?.type) {
					if (Number(candidate.seq) === seqNumber && candidateIdentityMatches && sourceIdentityMatches && isTimelineRecord(candidate) && isDetailVisibleType(candidate.type)) event = candidate;
					else return error(res, 404, "event-not-found");
				}
			} catch (err) {
				// 仅当活动快照确实含有目标 Visible event 时允许回退；其它异常必须保留为读取失败。
				ctx.logger.warn(`mobile-remote: event-detail readEvent failed (${sessionId}/${seqNumber}): ${err?.message ?? err}`);
				const classified = classifyEventDetailReadError(err);
				const snapshotEvent = session ? eventBySeq(session, seqNumber) : null;
				if (snapshotEvent) {
					event = snapshotEvent;
				} else if (!session && classified.seeded && typeof query.readSurface === "function") {
					try {
						const surface = await query.readSurface(sessionId);
						session = { events: surface?.events ?? [] };
						degraded = true;
					} catch (surfaceErr) {
						ctx.logger.warn(`mobile-remote: event-detail readSurface failed (${sessionId}/${seqNumber}): ${surfaceErr?.message ?? surfaceErr}`);
						return error(res, 500, "event-read-failed", "事件详情读取失败");
					}
				} else {
					return error(res, classified.status ?? 500, classified.code ?? "event-read-failed", classified.detail ?? "事件详情读取失败");
				}
			}
		}
		if (!session && !event && query?.readSession) {
			try {
				const snapshot = await query.readSession(sessionId);
				session = { events: snapshot?.events ?? [] };
			} catch (err) {
				ctx.logger.warn(`mobile-remote: event-detail readSession failed (${sessionId}/${seqNumber}): ${err?.message ?? err}`);
				const classified = classifyEventDetailReadError(err);
				if (classified.seeded && typeof query.readSurface === "function") {
					try {
						const surface = await query.readSurface(sessionId);
						session = { events: surface?.events ?? [] };
						degraded = true;
					} catch (surfaceErr) {
						ctx.logger.warn(`mobile-remote: event-detail readSurface failed (${sessionId}/${seqNumber}): ${surfaceErr?.message ?? surfaceErr}`);
						return error(res, 500, "event-read-failed", "事件详情读取失败");
					}
				} else {
					return error(res, classified.status ?? 500, classified.code ?? "event-read-failed", classified.detail ?? "事件详情读取失败");
				}
			}
		}
		if (!session && !event) return error(res, 404, "session-not-found");
		event ??= eventBySeq(session, seqNumber);
		// fail-closed：黑名单之外还要在 DETAIL_VISIBLE_TYPES 之内，否则不返回原始 data
		// （含未知/未命名类型——它们只有 type/seq 摘要，App 不消费其 payload）。
		if (event && (!isTimelineRecord(event) || !isDetailVisibleType(event.type))) event = null;
		if (!event) return error(res, 404, "event-not-found");
		// 详情端点只返回单个可见事件，避免把其它历史/敏感事件意外暴露给调用方；
		// 保留所有未来的顶层 lineage 元数据，但限制单次响应，避免 raw JSON 拖垮移动端。
		// detailEventFor：原始事件 + assistant/message 的规范化正文（issue #1 需求变更）。
		const detailEvent = detailEventFor(event);
		if (Buffer.byteLength(JSON.stringify(detailEvent), "utf8") > EVENT_DETAIL_MAX_BYTES) {
			return error(res, 413, "event-detail-too-large", "event detail exceeds 8 MiB");
		}
		sendJson(res, 200, {
			ok: true,
			sessionId,
			event: detailEvent,
			...(degraded ? { degraded: true, detailMode: "current-surface" } : {}),
		});
		return;
	}

	if (rest === "/history") {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId");
		if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
		const sessions = ctx.get("sessions");
		if (!sessions) return error(res, 503, "sessions-unavailable");
		let session = sessions.get(sessionId);
		let degraded = false;
		const afterParam = url.searchParams.get("after");
		const beforeParam = url.searchParams.get("before");
		const parseCursor = (raw, label) => {
			if (raw === null) return null;
			const value = Number(raw);
			if (raw.trim() === "" || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
				throw Object.assign(new Error(`${label} must be a non-negative integer`), { status: 400, code: "bad-request" });
			}
			return value;
		};
		let after;
		let before;
		try {
			after = parseCursor(afterParam, "after");
			before = parseCursor(beforeParam, "before");
		} catch (e) {
			return error(res, e.status ?? 400, e.code ?? "bad-request", e.message);
		}
		const limitRaw = url.searchParams.get("limit");
		const limitValue = limitRaw === null ? 500 : Number(limitRaw);
		if (!Number.isSafeInteger(limitValue) || limitValue < 1) return error(res, 400, "bad-request", "limit must be a positive integer");
		const limit = Math.min(limitValue, 1000);
		// 休眠会话（持久化但未激活）：用 sessionQuery.readSession 读完整日志，不激活。
		// 读取错误按 loadDormantSession 分类：不存在才 404；损坏/读取失败返回
		// 明确 500；已知核心缺陷（seeded 前缀校验）降级 readSurface 打开并标记。
		let windowed = null;
		if (!session) {
			const query = ctx.get("sessionQuery");
			if (hasPagedRead(query)) {
				// T-234 (3): read this page only (the host's light index, then the events of the window), never the whole log.
				try {
					windowed = await readHistoryWindow(query, sessionId, { after, before, limit });
				} catch (err) {
					ctx.logger.warn?.(`mobile-remote: paged history read failed (${sessionId}): ${failureDetail(err)}; reading the whole log`);
				}
			}
			if (!windowed && query?.readSession) {
				const loaded = await loadDormantSession(query, sessionId);
				if (loaded.notFound) return error(res, 404, "session-not-found");
				if (loaded.corrupt) {
					ctx.logger.warn?.(`mobile-remote: 休眠会话损坏（${sessionId}）：${failureDetail(loaded.error)}`);
					return error(res, 500, "session-corrupt", "存储的会话存在但回放校验失败");
				}
				if (loaded.failed) {
					ctx.logger.warn?.(`mobile-remote: 休眠会话读取失败（${sessionId}）：${failureDetail(loaded.error)}（${loaded.error?.code ?? "unknown"}）`);
					return error(res, 500, "session-read-failed", "会话存在但历史读取失败");
				}
				if (loaded.ok) {
					session = { events: loaded.snapshot.events };
					degraded = loaded.degraded === true;
				}
			}
		}
		if (!session && !windowed) return error(res, 404, "session-not-found");
		// 表面事件过滤统一走 isTimelineRecord（黑名单）：token 级 assistant/chunk、
		// request/header|context、compaction/重建元数据等内部记录不下发；其余未知可见
		// 事件必须保留，不能因为 App 尚未认识就静默丢弃（timeline 契约要求，
		// todo/write、turn/start|end 等同样照常随历史下发）。
		// 降级（degraded）会话的分页语义：session.events 为 current surface 投影，
		// seq 不连续（非完整日志），before/after 分页只在 surface 范围内有效——
		// 上翻到被 surface 替换的 log-only 历史区域时可能返回空页，属预期；
		// 客户端应结合 historyMode="current-surface" 提示"部分历史不可上翻"。
		const surface = windowed ? [] : eventsOf(session).filter(isTimelineRecord);
		let events;
		let hasMore = false;
		if (windowed) {
			events = windowed.events;
			hasMore = windowed.hasMore;
		} else if (afterParam !== null) {
			// 增量补漏：seq > after（SSE 重连后使用）
			const candidates = surface.filter((event) => event.seq > after);
			hasMore = candidates.length > limit;
			events = candidates.slice(0, limit);
		} else if (beforeParam !== null) {
			// 上翻分页：seq < before 的最近 limit 条（对话内往上翻加载更早）
			// v2.9.0 review(LOW #18)：before=0 语义为"更早的 0 条"（空），
			// 不能再用 || 兜底成 MAX_SAFE_INTEGER（会把分页上翻误判为初始加载）
			const candidates = surface.filter((event) => event.seq < before);
			hasMore = candidates.length > limit;
			events = candidates.slice(-limit);
		} else {
			// 初始加载：取最近 limit 条（尾部），避免从 seq 0 只拿到对话开头
			hasMore = surface.length > limit;
			events = surface.slice(-limit);
		}
		sendJson(res, 200, {
			ok: true,
			sessionId,
			// 已知核心缺陷降级（seeded 会话前缀校验失败 → readSurface）：会话可打开，
			// 但时间线可能只含 current surface、缺 log-only 历史，客户端应据此展示
			...(degraded ? { degraded: true, historyMode: "current-surface" } : {}),
			after: events.length ? events[events.length - 1].seq : 0,
			hasMore,
			events: events.map(event => phoneTimelineEvent(event, { compactTools: url.searchParams.get("compact") === "tools-v1" })),
		});
		return;
	}

	// issue #25 二期：宿主轮次大纲（`turnOutline` 投影）透出为移动端只读契约。
	// 只读、不改既有路由语义；折叠语义**只有一个来源**（宿主的投影单元），插件不自己折日志。
	if (rest === "/turn-outline") {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId");
		if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
		// 请求级取消 = 有界截止 ∪ **客户端断开**（第二轮评审 P2）：
		// 正常 GET 完成时 res 'close' 也会触发，所以只有"还没 end 就 close"才算断开；
		// 不使用 req 'close'（正常请求完成时它也会发）。断开后**一律不再写响应**
		// （第三轮评审 P2：此前三种断开场景仍各写一次 writeHead/end）。
		const requestAbort = new AbortController();
		const onClientGone = () => {
			if (!requestAbort.signal.aborted) {
				requestAbort.abort(Object.assign(new Error("client disconnected"), { name: "AbortError" }));
			}
		};
		const onResClose = () => {
			if (res.writableEnded !== true) onClientGone();
		};
		res.on?.("close", onResClose);
		req.on?.("aborted", onClientGone);
		/** 客户端是否已经走了（断开信号、旧 req.aborted、响应已销毁三者任一）。 */
		const clientGone = () =>
			requestAbort.signal.aborted === true || req.aborted === true || res.destroyed === true;
		/** 只向**仍然活着**的连接写响应；真正的工作不受影响。 */
		const respondJson = (body) => {
			if (clientGone()) return;
			sendJson(res, 200, body);
		};
		const respondError = (status, code, detail) => {
			if (clientGone()) return;
			error(res, status, code, detail);
		};
		const query = ctx.get("sessionQuery");
		if (!query || typeof query.observeSession !== "function") {
			// 旧宿主没有投影感知观察面：显式说"能力缺失"，不能伪装成"这个会话没有轮次"。
			return respondJson({ ok: true, sessionId, state: "capability-missing", turns: [] });
		}
		const envelope = { ok: true, sessionId, state: "capability-missing", turns: [] };
		let failure = null;
		try {
			const timeoutMs = config.turnOutlineTimeoutMs ?? TURN_OUTLINE_TIMEOUT_MS;
			const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), requestAbort.signal]);
			const disposeQuietly = (lease) => {
				try {
					lease?.[Symbol.dispose]?.();
				} catch {
					/* 释放失败不影响已读到的快照 */
				}
			};
			// 响应与真正工作分离：截止/断开时立即回降级结果，但**不取消**底层观察——
			// 它继续占住执行槽直到真正 settle，迟到 lease 由 onLate 释放，绝不回写成功。
			const outcome = await raceWithDeadline(
				turnOutlineQueue.run(
					() => query.observeSession(sessionId, { projectionMode: "all", signal }),
					{ signal },
				),
				{ deadlineMs: timeoutMs, signal, onLate: disposeQuietly },
			);
			if (outcome.status === "timedOut") {
				// 超时是明确的**结果**而不是静默：App 用已加载轮次降级并说明原因。
				// 但若断开的是客户端，`respondJson` 会跳过写入（不向已销毁的响应写）。
				return respondJson({ ok: true, sessionId, state: "read-failed", code: "turn-outline-timeout", degraded: true, turns: [] });
			}
			if (outcome.status === "failed") {
				failure = outcome.error;
			} else {
				const lease = outcome.value;
				try {
					const mapped = turnOutlineStateOf(lease?.projections);
					Object.assign(envelope, mapped);
				} finally {
					disposeQuietly(lease);
				}
			}
		} catch (err) {
			failure = err;
		}
		if (failure !== null) {
			ctx.logger.warn?.(`mobile-remote: turn-outline 读取失败（${sessionId}）：${redactPathText(failure?.message ?? failure)}`);
			if (failure?.code === "TURN_OUTLINE_BUSY") {
				// 队列已满：立刻给出明确降级，不把请求无限追加在队列里。
				return respondJson({ ok: true, sessionId, state: "read-failed", code: "turn-outline-busy", degraded: true, turns: [] });
			}
			const classified = classifyTurnOutlineReadError(failure);
			if (classified.timeout === true) {
				// 超时是明确的**结果**而不是静默：App 用已加载轮次降级并说明原因。
				return respondJson({ ok: true, sessionId, state: "read-failed", code: "turn-outline-timeout", degraded: true, turns: [] });
			}
			if (classified.seeded) {
				// seeded 前缀校验缺陷（宿主 0.1.5-rc.x 已知核心缺陷）：观察面无法回放完整日志，
				// 与 /history 同款降级——App 退回一期"只用已加载轮次"。真实宿主会把它包进
				// SESSION_QUERY_CORRUPT_SESSION，所以这里用专用分类器（先判 cause 链里的 seeded）。
				return respondJson({ ok: true, sessionId, state: "read-failed", code: "turn-outline-unavailable", degraded: true, turns: [] });
			}
			return respondError(classified.status ?? 500, classified.code ?? "turn-outline-read-failed", classified.detail ?? "轮次大纲读取失败");
		}
		respondJson(envelope);
		return;
	}

	if (rest === "/events") {
		// review：HEAD 会悬挂 SSE 连接（Node 对 HEAD 丢弃 body 但连接保持打开）——
		// 必须严格 GET-only，不能走 requireGet（其放行 HEAD）
		if (method !== "GET") return error(res, 405, "method-not-allowed");
		connect(res, relayPeerOf(req) !== null ? "relay" : "token", req);
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
