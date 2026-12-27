/**
 * HTTP routes: bootstrap, phone action results, Live Activity tokens, push registration, keep-awake, persona, presence, reminders, memory, assistant mode.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { FILE_RANGE_CAPABILITIES } from "../api-helpers.js";
import { HOST_LIMITS, bootstrapTables } from "../bootstrap-tables.js";
import { hostDshVersion } from "../host-version.js";
import { localSessionDirectory } from "../workspace-compat.js";
import { readBody, requireGet, requirePost, sendError, sendJson } from "../http-util.js";
import { protocolInfo } from "../protocol.js";
import { EVENT_TIMELINE_CAPABILITIES } from "../timeline.js";
import { turnOutlineCapabilityOf } from "../turn-outline.js";
import { NOT_HANDLED } from "./route-groups.js";
import { activeTunnelUrls } from "../relay/own-tunnel.js";

export async function handleAppStateRoutes(deps, req, res, url, rest, method, miss) {
	const {
		agentSessionId, assistantPrefs, authEnabled, basePath, config, ctx, error, handleMemory, handlePersona,
		handleReminders, ipv4Addresses, keepAwake, lanNoiseUrls, lanPort, liveActivity, noteUserActivity, optionalFeatures, phoneActions, phonePush, screenControl, pluginVersion,
		privateFirst, proactive, proactiveIdleMs, readJson, sessionTitleOf, shortSessionId, untitledSessionTitle = (id) => shortSessionId(id), isComputerDevice,
	} = deps;
	if (rest === "/bootstrap") {
		if (requireGet(method, res)) return;
		const computer = isComputerDevice(req); // D23: a computer learns no session, title or folder
		const agents = computer ? null : ctx.get("agents");
		const sessions = computer ? null : ctx.get("sessions");
		// 附标题（sessionTitleOf，空则兜底短码），供悬浮球/客户端"运行中会话"直接展示标题而非 session id
		const agentList = agents
			? agents.list().map((agent) => {
				// agentId 与 sessionId 不是同一标识（session: 前缀/子代理场景），
				// App 端按 session 维护页面状态：bootstrap 必须一并下发映射，
				// 否则冷启动/重连后只能等 agent/status 变化帧才知道会话在跑。
				const sid = agentSessionId(agent);
				const s = sessions?.get(sid);
				return {
					id: agent.id,
					sessionId: sid,
					status: agent.status,
					hasPending: agent.inbox?.hasPending ?? false,
					title: sessionTitleOf(s) ?? untitledSessionTitle(sid, s), // T-386
				};
			})
			: [];
		if (!computer) agentList.push(...(deps.agentHub?.runningRows?.(req) ?? [])); // T-402: the Hub's running turns too
		const sessionList = sessions
			? sessions.list().map((session) => ({ id: session.id, createdAt: session.header.createdAt, cwd: localSessionDirectory(ctx, session), title: sessionTitleOf(session) ?? untitledSessionTitle(session.id, session) }))
			: [];
		// v2.9.0：LAN 桥**实际监听成功**时首选地址 = 桥地址（手机可达），回环地址仅本机自连兜底；
		// 绑定失败（EADDRINUSE/端口非法）→ 回退 webserver 地址，扫码不指向死端口
		const urls = deps.lanBridgeListening
			? [...privateFirst(ipv4Addresses()).map((ip) => `http://${ip}:${lanPort}`), `http://127.0.0.1:${ctx.webServer.port}`]
			: [...privateFirst(ipv4Addresses()), "127.0.0.1"].map((ip) => `http://${ip}:${ctx.webServer.port}`);
		const dsh = hostDshVersion(ctx); // T-322
		sendJson(res, 200, {
			ok: true,
			...(dsh ? { host: { dsh } } : {}),
			auth: { enabled: authEnabled },
			server: { port: ctx.webServer.port, urls, path: basePath },
			plugin: { name: "dsh-mobile-remote", version: pluginVersion() },
			// T-61: protocol range, optional features and the oldest app it works with.
			...protocolInfo(optionalFeatures ? optionalFeatures() : phoneActions.features()),
			capabilities: {
				eventTimeline: EVENT_TIMELINE_CAPABILITIES,
				// 宿主是否**真的**挂了 `turnOutline` 投影单元、且观察接口可用，决定声明是
				// "支持"还是"能力缺失"——App 先读声明再决定是否渲染未加载刻度（不按宿主版本推断）。
				turnOutline: turnOutlineCapabilityOf(ctx),
				// v3.2.3：普通文件下载支持 Range/HEAD/ETag（大文件续传 + 前缀预览）。
				fileRange: FILE_RANGE_CAPABILITIES,
				// T-25：局域网加密通道。有这一项 = 手机可以在这些地址上走 Noise，不再在局域网上发口令。
				// （T-61 的特性列表里对应 "lan-noise"。）
				// T-412: a tunnel of the user's own rides along after the LAN addresses (apps before T-412 drop it: not ws://)
				...(lanNoiseUrls().length + activeTunnelUrls().length > 0 ? { lanNoise: { version: 1, urls: [...lanNoiseUrls(), ...activeTunnelUrls()] } } : {}),
				// T-106: is the computer held awake for a running task, and did the system refuse.
				keepAwake: keepAwake.status(),
				// v3.2.4（issue #55）：手机端待办等待上限（仅供显示剩余时间，结算仍以服务端为准）。
				hold: {
					version: 1,
					onlineMs: Math.max(0, Number(config.pendingTimeoutMs ?? 120_000) || 0),
					offlineMs: Math.max(0, Number(config.offlineHoldMs ?? 300_000) || 0),
				},
				// T-299 step 3: the size limits this plugin enforces (lib/bootstrap-tables.js).
				limits: HOST_LIMITS,
			},
			// T-299 step 3: agent modes and risk-reason words (feature `bootstrap-tables`).
			...bootstrapTables(),
			// Drawer v2: what the Agent Hub runs with (not the saved-but-not-restarted choice). Absent on
			// older plugins, so the app can tell "Hub off" from "plugin too old". Old apps ignore it.
			agentHub: { enabled: deps.agentHub?.enabled === true, roundtable: deps.agentHub?.discussionEnabled === true },
			agents: agentList,
			sessions: sessionList,
		});
		return;
	}

	// T-106: the "keep the computer awake while a task runs" switch, from the phone's per-computer settings.
	if (rest === "/keep-awake") {
		if (method !== "GET") {
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			if (typeof body?.enabled !== "boolean") return error(res, 400, "bad-request", "enabled must be true or false");
			try {
				keepAwake.setEnabled(body.enabled);
			} catch (err) {
				ctx.logger.warn?.(`mobile-remote: keep-awake setting not saved: ${err?.message ?? err}`);
				return error(res, 500, "keep-awake-save-failed");
			}
		}
		sendJson(res, 200, { ok: true, ...keepAwake.status() });
		return;
	}

	if (rest === "/phone-action-result" && await phoneActions.handle(req, res, method)) return; // T-41
	if (rest === "/screen-action-result" && screenControl && await screenControl.handle(req, res, method)) return; // T-99
	if (rest === "/live-activity/token" && await liveActivity.handle(req, res, method)) return; // T-36: Live Activity push token
	if (rest === "/push/register") {
		const stillPhone = (id) => deps.relay?.devices?.kindOf(id) === "phone";
		if (await phonePush.handle(req, res, method, stillPhone)) return;
	}
	// Persona cards (T-31): list, import (free since T-398, no entitlement anywhere), delete.
	if (rest === "/persona" || rest.startsWith("/persona/")) {
		if (await handlePersona(req, res, rest, method)) return;
	}

	// The main app came to the foreground (T-32 fix): the only signal for "the user returned".
	// The floating pet's event stream never sends it. `awayMs`: how long the app was in the
	// background (absent after a cold start). A return needs the app away ≥ the idle window and
	// no message typed in any client meanwhile; news is what finished since the later of the
	// last typed message, the app going to the background, and the last news already sent.
	if (rest === "/presence") {
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		if (body?.state === "background") {
			// A-14: pushes go out again while the app is in the background. Not a reaction, not activity.
			deps.presenceState = "background";
			sendJson(res, 200, { ok: true });
			return;
		}
		if (body?.state !== "foreground") return error(res, 400, "bad-request", "state must be \"foreground\" or \"background\"");
		const wasBackground = deps.presenceState === "background";
		deps.presenceState = "foreground";
		const t = Date.now();
		const idleMs = proactiveIdleMs();
		const awayMs = Number.isFinite(body.awayMs) && body.awayMs >= 0 ? body.awayMs : null;
		const wasAway = (awayMs === null || awayMs >= idleMs) && t - deps.lastTypedAt >= idleMs;
		if (wasAway) {
			deps.returned = { at: t, since: Math.max(deps.lastTypedAt, awayMs === null ? 0 : t - awayMs, deps.newsCursor) };
			setImmediate(() => void proactive.tick());
		} else if (wasBackground) {
			setImmediate(() => void proactive.tick()); // anything held while it was in the background
		}
		noteUserActivity(); // opening the app is a reaction (silence decay)
		sendJson(res, 200, { ok: true, returned: wasAway });
		return;
	}

	// Reminders (T-32): the "coming due" material of proactive messages.
	if (rest === "/reminders" || rest.startsWith("/reminders/")) {
		if (await handleReminders(req, res, rest, method)) return;
	}

	// 长期记忆（v3.3.0，T7）：/api/memory 下的列表 / 检索 / 新增 / 编辑 / 删除 / 导出。
	if (rest === "/memory" || rest.startsWith("/memory/")) {
		await handleMemory(req, res, url, rest, method);
		return;
	}
	// T-357 (D127): the camp's companions: her own persona and memory, in her session only (lib/memory/companion-routes.js).
	if (rest === "/companions" || rest.startsWith("/companions/")) {
		if (isComputerDevice(req)) return error(res, 403, "device-not-allowed", "only a paired phone may do this");
		await deps.handleCompanions(req, res, url, rest, method);
		return;
	}

	// 助手偏好（v3.3.0，T9）：读取 / 切换模式与人格。
	//
	// 为什么必须走服务端：模式决定 agent 能看到哪些记忆，人格决定它怎么说话——
	// 两件事都发生在电脑上。只写手机本地的话，切换只是换了一句提示，
	// 电脑上的助手毫不知情，用户回到对话里会发现"没变"。
	if (rest === "/assistant") {
		if (method === "GET") {
			sendJson(res, 200, { ok: true, ...assistantPrefs.get() });
			return;
		}
		if (method === "PATCH" || method === "POST") {
			let body;
			try {
				// readBody 返回的是原始字符串（见 http-util.js），这里必须自己 parse——
				// 直接当对象用会永远读到 undefined，于是非法值不被拦、正常值也写不进去。
				body = JSON.parse(await readBody(req));
			} catch {
				return error(res, 400, "bad-request", "请求体不是合法 JSON");
			}
			if (body === null || typeof body !== "object" || Array.isArray(body)) {
				return error(res, 400, "bad-request", "请求体必须是对象");
			}
			try {
				const { changed, ...next } = assistantPrefs.set({
					mode: body.mode,
					persona: body.persona,
					// 只有请求里带了 quietHours 才改它——App 切换模式时不该顺手
					// 把用户设好的安静时段冲回默认。
					quietHours: body.quietHours,
					// T-15: the app's switch for the break reminder; absent = unchanged.
					breakReminder: body.breakReminder,
					// T-31: the persona card the user picked; "none"/null = no card; absent = unchanged.
					personaCard: body.personaCard,
					// T-277: agents with "ask only about the risky ones" on; absent = unchanged, [] = none.
					quietApprovalAgents: body.quietApprovalAgents,
					// T-342: the card-format note in sessions started from the phone; absent = unchanged.
					cardNote: body.cardNote,
					// T-314: minutes before a waiting approval or question rings again (0 = off); absent = unchanged.
					ringAgainMinutes: body.ringAgainMinutes,
					// T-315: pushes from scripts and agents through the local address; absent = unchanged.
					phoneNotify: body.phoneNotify,
					// T-374: continue a turn stopped by the usage limit once it resets (off by default); absent = unchanged.
					resumeAfterLimit: body.resumeAfterLimit,
				});
				if (changed) noteUserActivity(); // A-20: an automatic re-sync is not someone working
				sendJson(res, 200, { ok: true, ...next });
			} catch (err) {
				// 非法值要明说，不能静默保留旧值——用户会以为切换成功了。
				error(res, 400, "bad-request", err?.message ?? "invalid value");
			}
			return;
		}
		sendError(res, 405, "method-not-allowed");
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
