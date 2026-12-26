/**
 * HTTP routes: sending messages, receipts, attachments, the held queue, message lists.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { receiptExpired } from "../api-helpers.js";
import { firstRootAgent } from "../host-compat.js";
import { logAttachmentFailure, sendAttachment } from "../attachment-serve.js";
import { guardRes, requireGet, requirePost, sendJson } from "../http-util.js";
import { rpcError } from "../rpc-adapter.js";
import { MAX_MESSAGE_CHARS } from "../phone-push.js";
import { MAX_IMAGES_HARD, MAX_MESSAGE_IMAGE_BYTES, totalImageBytes } from "../image-limits.js";
import { attachmentRefOf, markWristMessage, sniffImageType } from "../timeline.js";
import { claimWrist } from "../wrist-reply.js";
import { buildConversationReferences, parseConversationRefs, readConversationRef, withConversationReferences } from "../conversation-mentions.js";
import { NOT_HANDLED } from "./route-groups.js";
import { phoneBlocks, renderBrief } from "../acp/briefs.js";

export async function handleSendRoutes(deps, req, res, url, rest, method, miss) {
	const {
		DROP_RESPONSE_HOOK, RECEIPT_TTL, apiRpc, broadcastQueue, ctx, error, failureDetail, heldContentOf, heldOf,
		heldQueue, persistHeld, persistReceipts, promptImage, pruneReceipts, queueRowsOf, readJson, receiptKeyOf,
		resumeDormantAgent, sendReceipts, wristSeen, answerWristQuestion = () => false,
	} = deps;
	if (rest === "/send") {
		if (requirePost(method, res)) return;
		// v3.0.0（图像链路）：图片走 base64 wire（与 PC 端同款），请求体上限放宽到 64MB（默认 64KB）。
		// v3.0.0：声明式 content-length 预检——超限直接回 413 JSON（桥可透传），避免 readBody
		// 中途 destroy 导致客户端只看到 RST/502 而拿不到原因；无 content-length 时仍由 readBody 兜底。
		const declaredLength = Number(req.headers["content-length"]);
		if (Number.isFinite(declaredLength) && declaredLength > 64 * 1024 * 1024) {
			return error(res, 413, "payload-too-large", "request body exceeds 64MB limit");
		}
		const body = await readJson(req, res, 64 * 1024 * 1024);
		if (body === undefined) return;
		let text = typeof body?.text === "string" ? body.text : "";
		// v3.0.0：图片附件 [{ mediaType, data(base64), name? }]——PC 端 wire 同形状。
		// v3.0.0(热修 02)：按字节魔数核对声明类型——App 按扩展名判定（微信等保存的 WebP 常以
		// .jpg/.png 命名），与真实字节不符时内核报 "Declared image type does not match its bytes"；
		// 此处自动纠正为真实类型并以 warn 记录，未识别（含 HEIC）则原样交给内核裁决。
		const images = Array.isArray(body?.images)
			? body.images.slice(0, MAX_IMAGES_HARD)
				.filter((im) => im && typeof im?.data === "string" && im.data !== "" && typeof im?.mediaType === "string")
				.map((im) => {
					const real = sniffImageType(im.data);
					if (real && real !== im.mediaType) {
						ctx.logger.warn?.(`mobile-remote: /send 图片类型纠正 ${im.mediaType} → ${real}（声明与字节不符，按字节纠正）`);
						return { ...im, mediaType: real };
					}
					return im;
				})
			: [];
		if (totalImageBytes(images) > MAX_MESSAGE_IMAGE_BYTES) return error(res, 413, "images-too-large-total");
		if (text.trim() === "" && images.length === 0) return error(res, 400, "empty-text");
		// v3.0.0(热修 05)：requestId 幂等回执——查重/占位必须在**投递之前**，保证 at-most-once。
		const requestId = typeof body?.requestId === "string" && body.requestId !== "" ? body.requestId : undefined;
		if (requestId !== undefined && !/^[A-Za-z0-9-]{8,64}$/.test(requestId)) {
			return error(res, 400, "bad-request", "invalid requestId");
		}
		// v2.7.2：mode=steer 插队发送（插到 agent 下一步执行，team/子会话向主会话插队场景）；
		// 默认 followup 排队。agent 空闲时插队无意义 → 降级排队并在响应中标注。
		// v3.0.0（方案 A）：**运行中**的 followup 不再交给内核 next-turn（内核会在当前轮结束
		// 瞬间自动认领执行，移动端用户不想要）——改为插件侧持存：dock 行可删除/编辑/插队，
		// agent 真正空闲（整个任务结束）后按序自动释放。空闲/无 agent 时仍走内核 followup。
		const steer = body?.mode === "steer";
		// T-107: a reply typed or dictated on a watch / notification while the app is alive (live link, LAN too).
		// Text only, at most MAX_MESSAGE_CHARS, marked "from watch" in the timeline. Absent = unchanged.
		const wrist = body?.via === "wrist";
		// T-111: dictated on the watch. Only changes the mark in the timeline.
		const voice = wrist && body?.voice === true;
		if (wrist && (images.length > 0 || text.trim() === "" || [...text].length > MAX_MESSAGE_CHARS)) return error(res, 400, "bad-request", "wrist reply");
		const agents = ctx.get("agents");
		if (!agents) return error(res, 503, "agents-unavailable");
		const sessionId = typeof body?.sessionId === "string" && body.sessionId ? body.sessionId : undefined;
		let target = sessionId ? agents.get(sessionId) : firstRootAgent(agents);
		// v3.1.5：休眠配置折叠回退默认时置位，finalize 在所有响应上附带 configDegraded
		let configDegraded = false;
		if (!target && sessionId) {
			// v3.1.2：休眠会话（桌面重启后）→ 恢复成 live agent；失败落 404，与旧行为一致。
			// v3.2.0（真机验收）：恢复逻辑抽成 resumeDormantAgent，命令通路复用同一条路径。
			const resumed = await resumeDormantAgent(sessionId);
			if (resumed) {
				target = resumed.agent;
				configDegraded = configDegraded || resumed.configDegraded;
			}
		}
		if (!target) return error(res, sessionId ? 404 : 503, sessionId ? "session-not-found" : "no-live-agent");
		// T-212: `@` conversations. The computer reads each referenced conversation's last messages and adds them after the
		// person's text as marked reference blocks (lib/conversation-mentions.js); the timeline leaves the blocks out.
		const refs = wrist ? [] : parseConversationRefs(body?.refs, target.id);
		if (refs.length) text = withConversationReferences(text, await buildConversationReferences(refs, (ref) => readConversationRef({ ctx, eventsOf: deps.eventsOf, loadDormantSession: deps.loadDormantSession, hub: deps.agentHub }, req, ref)));
		// T-395 (B): a task the phone hands over ("Do it on the computer") gets the T-373 four-block brief, written here in
		// its fixed form; the phone sends only what goes in blocks 2 to 4. The chat bubble leaves it out (lib/timeline.js).
		if (!wrist && body?.brief && typeof body.brief === "object" && text.trim() !== "") text = `${text}\n\n${renderBrief({ wordsAbove: true, ...phoneBlocks(body.brief) })}`;
		const receiptKey = requestId ? receiptKeyOf(sessionId, target.id, requestId) : null;
		if (receiptKey) {
			// v3.0.0(热修 08)：读取路径全量清理——未访问的旧回执同样清除并持久化（TTL 语义一致化）
			if (pruneReceipts()) persistReceipts();
			let existing = sendReceipts.get(receiptKey);
			if (existing && receiptExpired(existing.at, Date.now(), RECEIPT_TTL)) {
				// v3.0.0(热修 07)：查重前清理过期回执并持久化——TTL 在读取时真正生效，
				// 否则服务闲置 15 分钟后旧回执仍会被命中（与文档不符，见 Codex review）。
				sendReceipts.delete(receiptKey);
				persistReceipts();
				existing = undefined;
			}
			if (existing) {
				if (existing.status === "done" || existing.status === "error") {
					// 幂等：重复请求直接回第一次的结果，绝不二次投递
					return sendJson(res, 200, existing.result ?? { ok: true });
				}
				return error(res, 409, "receipt-pending", "同一请求正在处理中");
			}
			sendReceipts.set(receiptKey, { status: "in-progress", result: null, at: Date.now() });
			persistReceipts();
		}
		// T-107 review: the same reply may already have come in as the sealed relay answer (the phone falls back to
		// it when this request is slow). One id set for both paths: the session gets the text once.
		const wristId = wrist && requestId && wristSeen ? requestId : null;
		const wristRepeat = wristId !== null && !(await claimWrist(wristSeen, wristId)); // waits while the relay copy is in flight
		// v3.0.0(热修 05)：统一收口——回执落盘后回包；DROP_RESPONSE_HOOK 时销毁连接（模拟回程断开，用于测试/真机验证）。
		// v3.1.5：休眠会话配置折叠回退默认时（seeded 缺陷且配置事件不可恢复），
		// 在所有成功/失败响应上显式附带 configDegraded，由 App 提示"配置已回退默认"。
		const finalize = (res, status, resultBody) => {
			if (wristId !== null && !wristRepeat) { if (status >= 400) wristSeen.release(wristId); else wristSeen.done?.(wristId); } // not delivered: the relay may
			if (receiptKey) {
				sendReceipts.delete(receiptKey);
				sendReceipts.set(receiptKey, { status: status >= 400 ? "error" : "done", result: resultBody, at: Date.now() });
				pruneReceipts();
				persistReceipts();
			}
			if (DROP_RESPONSE_HOOK) {
				guardRes(res);
				res.destroy();
				return;
			}
			sendJson(res, status, configDegraded ? { ...resultBody, configDegraded: true } : resultBody);
		};
		if (wristRepeat) return finalize(res, 200, { ok: true, agentId: target.id, mode: "duplicate", note: "wrist-already-delivered" });
		const asked = wrist && sessionId ? answerWristQuestion(sessionId, text) : false;
		// T-107 rest: several questions wait; one reply answers none, and queueing it would hide it until they time out.
		if (asked === "several") return finalize(res, 409, { ok: false, error: "several-questions", message: "This question has several parts; answer it in the app." });
		if (asked) return finalize(res, 200, { ok: true, accepted: true, agentId: target.id, mode: "answer" });
		// v3.0.0 图像链路：与 PC 端完全同 wire——{type:'image', mediaType, data, name?}
		// 送给内核 session.prompt（内核做限额/降采样/附件落盘）；纯文本仍走 followup（零回归）。
		const content = text.trim() !== ""
			? [{ type: "text", text }, ...images.map((im) => ({ type: "image", mediaType: im.mediaType, data: im.data, ...(typeof im.name === "string" && im.name !== "" ? { name: im.name } : {}) }))]
			: images.map((im) => ({ type: "image", mediaType: im.mediaType, data: im.data, ...(typeof im.name === "string" && im.name !== "" ? { name: im.name } : {}) }));
		const hasImages = images.length > 0;
		// v3.0.0 排障仪表：记录 /send 收到的实际载荷形态（文本长度/图片数/分支）
		ctx.logger.info?.(`mobile-remote: /send hit → ${target.id} text=${text.length}B imgs=${images.length} steer=${steer} status=${target.status}`);
		const prompt = (mode) => promptImage(target.id, mode, content);
		// 审计 S2：回执占位之后、受控 try 之前若抛错，外层 handleApi 只会回 500，
		// 回执却永久停在 in-progress —— 此后 15 分钟内同一 requestId 的重试全是 409。
		// 消息构造放进自己的 catch，用 finalize 把回执落成 error，重试才能拿到真实结果。
		let message;
		try {
			message = createUserMessage({ content: [{ type: "text", text }], source: wrist ? { kind: "user", via: "wrist" } : { kind: "user" } });
			if (wrist) markWristMessage(message.id, { voice });
		} catch (err) {
			ctx.logger.warn(`mobile-remote: /send 消息体构造失败：${failureDetail(err)}`);
			finalize(res, 500, { error: "send-failed", detail: failureDetail(err) });
			return;
		}
		// v2.9.0 review(LOW #13)：followup/steer 同步抛错不裸奔——显式捕获映射，避免落 500 internal
		try {
			if (steer && target.status !== "idle" && typeof target.steer === "function") {
				if (hasImages) {
					await prompt("steer");
					// v3.0.0(热修 02)：图片路径补 accepted:true——此前缺失，App 端 r['accepted']==null
					// → 误弹「发送未被接受」（实际图片已发出，误导用户重复发送）
					finalize(res, 200, { ok: true, accepted: true, agentId: target.id, mode: "steer", note: "image-prompt" });
				} else {
					target.steer(message);
					finalize(res, 200, { ok: true, agentId: target.id, messageId: message.id, mode: "steer" });
				}
			} else if (target.status === "running") {
				// 运行中 + 排队（或空闲降级前的插队）：持存，任务结束才释放
				const heldEntry = hasImages
					? { id: message.id, text, images, at: Date.now() }
					: { id: message.id, text, at: Date.now(), ...(wrist ? { via: "wrist", ...(voice ? { voice } : {}) } : {}) };
				heldQueue.set(target.id, [...heldOf(target.id), heldEntry]);
				persistHeld();
				broadcastQueue(target.id);
				finalize(res, 200, {
					ok: true,
					// 热修 02：图片排队也须 accepted:true（App 图片路径只认该字段）
					...(hasImages ? { accepted: true } : {}),
					agentId: target.id,
					messageId: message.id,
					mode: "queued",
					note: steer ? "steer-degraded-held" : "held-until-idle",
				});
			} else {
				if (steer && target.status === "idle") {
					// 空闲降级：返回 note 供客户端提示
					if (hasImages) {
						await prompt("queue");
						finalize(res, 200, { ok: true, accepted: true, agentId: target.id, mode: "followup", note: "image-prompt" });
					} else {
						target.followup(message);
						finalize(res, 200, { ok: true, agentId: target.id, messageId: message.id, mode: "followup", note: "agent-idle-followup" });
					}
					return;
				}
				if (hasImages) {
					await prompt("queue");
					finalize(res, 200, { ok: true, accepted: true, agentId: target.id, mode: "followup", note: "image-prompt" });
				} else {
					target.followup(message);
					finalize(res, 200, { ok: true, agentId: target.id, messageId: message.id, mode: "followup" });
				}
			}
		} catch (err) {
			ctx.logger.warn(`mobile-remote: send 失败：${err?.message ?? err}`);
			// v3.1.5 S7：HTTP 详情脱敏（原文已进日志）——宿主错误常带工作区绝对路径
			const failure = { error: "send-failed", detail: failureDetail(err) };
			return finalize(res, 500, failure);
		}
		return;
	}

	// v3.0.0(热修 05)：发送回执查询——客户端在网络层错误（reset/超时）后据此判断是否已送达。
	if (rest === "/send-receipt") {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId") ?? undefined;
		const requestId = url.searchParams.get("requestId");
		if (!requestId || !/^[A-Za-z0-9-]{8,64}$/.test(requestId)) return error(res, 400, "bad-request", "invalid requestId");
		if (sessionId?.startsWith("acp:") && !deps.agentHub?.maySend?.(req, sessionId)) return error(res, 404, "receipt-not-found");
		const rootId = firstRootAgent(ctx.get("agents"))?.id;
		const key = receiptKeyOf(sessionId, rootId, requestId);
		// v3.0.0(热修 08)：读取路径全量清理——未访问的旧回执同样清除并持久化（TTL 语义一致化）
		if (pruneReceipts()) persistReceipts();
		let entry = sendReceipts.get(key);
		if (entry && receiptExpired(entry.at, Date.now(), RECEIPT_TTL)) {
			// v3.0.0(热修 07)：查询前清理过期回执并持久化
			sendReceipts.delete(key);
			persistReceipts();
			entry = undefined;
		}
		if (!entry) return error(res, 404, "receipt-not-found", "该回执不存在或已过期");
		if (entry.status === "in-progress") return sendJson(res, 200, { ok: true, receipt: { status: "in-progress", result: null } });
		return sendJson(res, 200, { ok: true, receipt: { status: entry.status, result: entry.result ?? null } });
	}

	// v3.0.0 图像链路：读取已入会话的图片（渲染用）——透传内核 session.attachment
	if (rest === "/attachment") {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId");
		const attachmentId = url.searchParams.get("attachmentId");
		if (!sessionId || !attachmentId) return error(res, 400, "bad-request", "sessionId/attachmentId required");
		if (sessionId.startsWith("acp:") && deps.agentHub?.enabled) return deps.agentHub.attachment(req, res, sessionId, attachmentId); // R5 Agent Hub (T-90)
		try {
			// 2026-12-24: DSH takes the whole reference (lib/timeline.js attachmentRefOf); a host that still reads the id
			// alone, or an image no summary has named since this plugin started, gets the id as before.
			const known = attachmentRefOf(attachmentId);
			let value;
			try {
				value = await apiRpc("session.attachment", known ? { sessionId, attachment: known } : { sessionId, attachmentId }, 30_000);
			} catch (err) {
				if (!known || !/input-invalid|arguments-invalid|bad-request/.test(String(err?.code ?? ""))) throw err;
				value = await apiRpc("session.attachment", { sessionId, attachmentId }, 30_000);
			}
			const ref = value?.attachment;
			if (!ref || typeof value?.data !== "string" || value.data === "") {
				logAttachmentFailure(ctx.logger, sessionId, attachmentId, 404, "attachment-not-found");
				return error(res, 404, "attachment-not-found");
			}
			guardRes(res);
			// T-129: thumbnails, Range, and an ASCII meta header (a Chinese image name used to throw ERR_INVALID_CHAR here).
			await sendAttachment(req, res, Buffer.from(value.data, "base64"), {
				url, key: `${sessionId}/${attachmentId}`, logger: ctx.logger, thumbs: deps.config?.attachmentThumbs?.enabled !== false,
				mediaType: typeof ref.mediaType === "string" ? ref.mediaType : "image/jpeg", meta: ref,
			});
		} catch (err) {
			const [status, code, detail] = rpcError(err, "attachment-failed");
			logAttachmentFailure(ctx.logger, sessionId, attachmentId, status, code);
			if (res.headersSent) return res.destroy();
			return error(res, status, code, detail);
		}
		return;
	}

	// v2.7.2：排队消息视图（对齐 PC 端 Queue Dock）——读 agent.inbox 的 next-turn/next-step 队列
	// v3.0.0（方案 A）：视图 = 内核 inbox 行 + 插件持存行（运行中移动端排队的消息在插件侧暂存）
	if (rest === "/queue") {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId");
		if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
		const sessions = ctx.get("sessions");
		const agents = ctx.get("agents");
		const agent = agents ? agents.get(sessionId) : undefined;
		if (!agent && !sessions?.get(sessionId)) return error(res, 404, "session-not-found");
		// 会话存在但无 agent（休眠）：仍可看到插件持存行（移动端排队消息不丢）
		sendJson(res, 200, { ok: true, queue: queueRowsOf(sessionId) });
		return;
	}

	// v2.7.2：对排队中消息的操作（对齐 PC 端 session.updateQueue）：edit / remove / steer
	// v3.0.0（方案 A）：插件持存行优先在插件侧处理（删除/编辑永远成功；插队=立即 steer 注入当前运行）
	if (rest === "/messages") {
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
		const itemId = typeof body?.itemId === "string" ? body.itemId : "";
		const action = body?.action;
		if (!sessionId || !itemId) return error(res, 400, "bad-request", "sessionId/itemId required");
		if (!action || !["edit", "remove", "steer"].includes(action.kind)) {
			return error(res, 400, "bad-request", "action.kind must be edit | remove | steer");
		}
		if (action.kind === "edit") {
			// review：edit 需非空且至少一个 text block（空 content 会让消息变空且无法再操作）
			if (!Array.isArray(action.content) || action.content.length === 0) {
				return error(res, 400, "bad-request", "edit requires non-empty content");
			}
			if (!action.content.some((b) => b?.type === "text" && typeof b.text === "string")) {
				return error(res, 400, "bad-request", "edit requires at least one text block");
			}
		}
		// ── 插件持存行分支 ──
		const held = [...heldOf(sessionId)];
		const heldIdx = held.findIndex((m) => m.id === itemId);
		if (heldIdx !== -1) {
			const agents = ctx.get("agents");
			const agent = agents?.get(sessionId);
			try {
				if (action.kind === "edit") {
					const newText = action.content.filter((b) => b?.type === "text").map((b) => b.text).join("");
					held[heldIdx] = { ...held[heldIdx], text: newText, at: Date.now() };
				} else if (action.kind === "remove") {
					held.splice(heldIdx, 1);
				} else {
					// steer：立即注入当前运行（下一步边界执行）；agent 刚好空闲则降级 followup。
					// v3.1.5 S5：**没有 live agent 时不得出队**——此前会 splice + 落盘 + 回 200，
					// 但下面两个分支都要求 agent 存在（图片分支虽走内核 queue，语义仍是"插队"），
					// 结果是消息既没注入、也从持存队列里消失（静默丢消息）。改为显式 409 并
					// 保留队列行：客户端可重试，或等 agent 回来由 releaseHeld 自动释放。
					if (!agent) {
						return error(res, 409, "steer-unavailable", "会话当前不在内存中，无法插队（消息仍在排队，稍后会自动释放）");
					}
					const item = held.splice(heldIdx, 1)[0];
					if (item.images?.length) {
						// v3.0.0 图像链路：持存图片条目的插队 → 内核 prompt（运行中 steer/空闲 queue）
						const running = agent.status !== "idle" && typeof agent.steer === "function";
						await promptImage(sessionId, running ? "steer" : "queue", heldContentOf(item));
					} else {
						const wrist = item.via === "wrist"; // T-148: "send now" keeps the watch mark, as the idle release does
						const message = createUserMessage({ content: [{ type: "text", text: item.text }], source: wrist ? { kind: "user", via: "wrist" } : { kind: "user" } });
						if (wrist) markWristMessage(message.id, item);
						if (agent.status !== "idle" && typeof agent.steer === "function") {
							agent.steer(message);
						} else {
							agent.followup(message);
						}
					}
				}
				heldQueue.set(sessionId, held);
				persistHeld();
				broadcastQueue(sessionId);
				sendJson(res, 200, { ok: true, accepted: true });
			} catch (err) {
				return error(res, 500, "queue-hold-failed", failureDetail(err)); // v3.1.5 S7：详情脱敏
			}
			return;
		}
		try {
			const value = await apiRpc("session.updateQueue", { sessionId, itemId, action });
			sendJson(res, 200, { ok: true, ...(value ?? {}) });
		} catch (err) {
			ctx.logger.warn(`mobile-remote: updateQueue failed: ${err?.message ?? err}`);
			return error(res, ...rpcError(err, "update-queue-failed"));
		}
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
