/**
 * DSH Mobile-Agent Remote（@dsh-mobile/mobile-remote）— 手机远程操作 dsh agent 的 host 插件。
 *
 * 在 web profile 的 webserver 上注册 /m 前缀路由，提供移动端 API 与 SSE 事件桥：
 * 发消息（agent.followup / steer）、看进度与收通知（session/event + agent/status
 * 事件桥 → SSE）、会话历史、二维码。
 *
 * 设计依据见 docs/CONSOLIDATED-DOCUMENTATION.en.md Part 01 ~ Part 04。
 */
import { PROTECTED_PATH_MESSAGE, setPersonalSecretsProtected as setPS } from "./secret-paths.js";
import { protocolInfo, registerFeature } from "./protocol.js"; import { createTurnTracker, dshEventAdapter, summaryText } from "./turn-result.js"; import { createPhoneActions } from "./phone-actions.js"; import { createScreenControl } from "./screen-control.js"; import { attachLiveActivity } from "./live-activity.js"; import { answerOnlyQuestion, createWristSeen, createWristSender } from "./wrist-reply.js"; import { PHONE_PUSH_KINDS, attachPushAnswers, createPhonePush, phoneActionText, replyTarget, workerEndpoint } from "./phone-push.js";
import { networkInterfaces, hostname } from "node:os";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, sep, resolve } from "node:path";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { performance } from "node:perf_hooks";
import QRCode from "qrcode";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { setSandboxMode } from "@deepseek-ai/dsh-sandbox-policy";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { createTitleCache } from "./session-title-cache.js";
import { sessionForToolEvents, workspacePaths } from "./workspace-compat.js";
import { createSessionTitleRefresher, DEFAULT_TITLE_REFRESH_BUDGET_MS, DEFAULT_TITLE_REFRESH_CONCURRENCY } from "./session-title-refresh.js";
export { normalizeCodexUsage, normalizeDeepSeekBalance, normalizeOpenCodeUsage, usageWindowLabel } from "./account-usage.js";
import { createMemoryHost } from "./memory/host.js"; import { sideQuestionForks } from "./side-question.js";
import { createContextRestore } from "./context-restore.js"; import { createInterruptedTurns } from "./interrupted-turns.js"; import { handleInterruptedRoutes } from "./routes/interrupted.js";
import { handleContextRestoredRoutes } from "./routes/context-restored.js";
import { createTranslationCache } from "./translation-cache.js";
import { handleTranslationRoutes } from "./routes/translation.js";
import { createAssistantPrefs } from "./assistant-prefs.js";
import { installAssistantContext } from "./assistant-context.js";
import { createApprovalQuiet } from "./approval-quiet.js"; import { createRingAgain } from "./ring-again.js"; import { createNotifyPhone } from "./notify-phone.js";
import { activePersonaCard, createPersonaCardStore, createPersonaRoutes } from "./persona-cards.js";
import { createGitReadService } from "./git-read-service.js";
import { createLoginRateLimiter } from "./rate-limit.js";
import { RPC_ENDPOINT_RENAMES, RPC_PAYLOAD_ADAPTER, RPC_STREAM_METHODS, createHostGateway, invokeRpc, projectionOf } from "./rpc-adapter.js";
import { guardRes, sendJson, sendError, readBody, requireGet } from "./http-util.js";
// D44 / T-127: the access token is never taken in clear from another device; phones use the encrypted LAN path (/v1/lan) or the relay.
const PLAIN_REFUSED_DETAIL = "这台电脑只接受局域网加密连接：请把 App 和电脑上的插件更新到最新版，然后在电脑上重新扫描「连接移动端设备」的二维码 / this computer accepts only the encrypted local connection: update the app and the plugin, then scan the computer's pairing QR code again";
import { AUTO as AUTO_TOKEN, effectiveAuthSetting, mobileRemoteStateDir, resolveAuthToken, resolveLanBridgeEnabled, resolveLanBridgePort, formatConnectionBanner } from "./auto-config.js";
import { loadOrCreateIdentity, loadRetiredIdentities } from "./relay/identity.js";
import { DeviceStore } from "./relay/devices.js";
import { createResumableUploads } from "./resumable-upload.js";
import { RelayConnector } from "./relay/connector.js"; import { P2pHost } from "./relay/p2p.js";
import { createRelayDemand } from "./relay/on-demand.js"; import { createOfflineWatch } from "./relay/offline-watch.js";
import { createHttpReplayer } from "./relay/serve.js";
import { isAllowedRelayUrl } from "./relay/pairing.js"; import { startOwnTunnel } from "./relay/own-tunnel.js";
import { acceptWebSocket, rejectUpgrade } from "./relay/ws-server.js";

export { Config, DEFAULT_ENUMERATION_BUDGET_MS, DEFAULT_WARM_UP_TITLE_BUDGET_MS } from "./config.js";
import { DEFAULT_ENUMERATION_BUDGET_MS, DEFAULT_WARM_UP_TITLE_BUDGET_MS } from "./config.js";
import { advertisedIpv4, advertisedIpv6, localIpv4 } from "./net-interfaces.js";
import { ipv6FirewallHint, startLanIpv6 } from "./lan-ipv6.js";
import { FILE_RANGE_CAPABILITIES, clampText, mapBounded, normalizeServerPath, orderQrAddresses, pruneReceiptMap, receiptExpired, redactPathText, requestAbort, requestHeaderText, validateQuestionAnswers } from "./api-helpers.js";
import { capabilityState, firstRootAgent, hostPeerSource, jobsCallerFor, jobsNeedsSessionId, readSettingsSection, readSettingsSectionStrict } from "./host-compat.js";
import { pushToChannel as deliverPush } from "./push.js";
import { createProactiveScheduler } from "./proactive.js";
import { CHATTING_MS, DEFAULT_IDLE_MS, isUserIdle, pickMaterial } from "./proactive-material.js";
import { createReminderRoutes, createReminderStore } from "./reminders.js";
import { createBreakReminder, isUserActivityEvent } from "./break-reminder.js";
import { createKeepAwake, hubTurnsRunning, jobsRunning } from "./keep-awake.js";
import { turnCheckpoints } from "./checkpoints.js";
import { createDshStallWatch } from "./stall-watch.js"; import { handleStallRoutes } from "./routes/stall.js"; // T-130 (1), T-374
import { computerMayAsk } from "./peer/computer-access.js";
import { kindLabelOf, notifyBody, notifyHeadline, parseHm, shouldSuppressForQuietHours } from "./notify-copy.js"; import { pushCopy } from "./push-copy.js";
import { askDetail, createApprovalRisk } from "./approval-risk.js"; // T-132
import { compareSessionsForList, latestMessageTimeOf, planMessageTimePrune } from "./session-list.js";
import { STREAM_CURSOR_HEADER, createStreamLog } from "./event-stream-log.js"; import { pingDue, quietAllows, wantsQuiet } from "./quiet-stream.js"; // T-225
import { createFirstLines } from "./session-first-line.js"; // T-386
import { EVENT_TIMELINE_CAPABILITIES, blocksToText, detailEventFor, isDetailVisibleType, isLiveTimelineRecord, isTimelineRecord, isVisibleConversationMessage, markWristMessage, stripConversationReferences, phoneTimelineEvent } from "./timeline.js";
import { SEEDED_PREFIX_ERROR_MESSAGE, classifyTurnOutlineReadError, createTurnOutlineQueue, raceWithDeadline, turnOutlineCapabilityOf, turnOutlineStateOf } from "./turn-outline.js";
import { handleAppStateRoutes } from "./routes/app-state.js";
import { handleBackupRoutes } from "./routes/backup.js";
import { handleGitRoutes } from "./routes/git.js";
import { handlePairingRoutes } from "./routes/pairing.js"; import { maybeOpenFirstPairPage } from "./first-pair-page.js"; // T-296
import { handleSendRoutes } from "./routes/send.js"; import { handleSideQuestionRoutes } from "./side-question.js"; // T-212
import { handleSessionsRoutes } from "./routes/sessions.js"; import { handleSessionImportRoutes } from "./routes/session-import.js"; // T-337
import { handleHistoryRoutes } from "./routes/history.js";
import { handleModelsRoutes } from "./routes/models.js";
import { handleNotificationsRoutes } from "./routes/notifications.js";
import { handleUsageRoutes } from "./routes/usage.js"; import { createUsageHistory } from "./usage-history.js"; import { createQuota } from "./quota/service.js";
import { createQuotaChannels } from "./quota/channels.js";
import { handleDshSettingsRoutes } from "./routes/dsh-settings.js"; // T-335
import { handleDiagnosticsRoutes } from "./routes/diagnostics.js"; import { handleLogSummaryRoutes } from "./routes/log-summary.js"; import { createLogSummary } from "./log-summary.js"; // T-200
import { handleFilesRoutes } from "./routes/files.js";
import { handleAgentsRoutes } from "./routes/agents.js";
import { handleHostServicesRoutes } from "./routes/host-services.js"; // plan appendix D #12 / #6 / #13
import { handleTemplatesRoutes } from "./routes/templates.js"; import { createTemplateSync } from "./templates-sync.js"; // T-187
import { handleToolboxRoutes } from "./routes/toolbox.js"; import { handleAgentHubRoutes } from "./routes/agent-hub.js"; import { createAgentHub } from "./acp/wire.js"; // R5 Agent Hub (T-88–T-90)
import { createToolbox } from "./toolbox.js";
import { runRouteGroups } from "./routes/route-groups.js"; import { handleTerminalRoutes } from "./routes/terminal.js"; // T-166
import { handlePluginUpdateRoutes } from "./routes/plugin-update.js"; import { handleSessionFoldersRoutes, registerSessionFolders } from "./routes/session-folders.js"; // T-189, T-192
import { enterWork, runtimeForm, watchDesktop } from "./update-control.js";
import { handleReplyVersionsRoutes } from "./routes/reply-versions.js"; import { handleDraftsRoutes } from "./routes/drafts.js"; // T-195, T-219
import { handlePrStatusRoutes } from "./routes/pr-status.js"; import { handleMcpRoutes } from "./routes/mcp.js"; import { handleAutostartRoutes } from "./routes/autostart.js"; // T-191, T-222, T-205
import { handleTransferRoutes, handleTransferWire } from "./routes/transfer.js"; // T-245
import { handleDevPreviewRoutes } from "./routes/dev-preview.js"; // T-242
import { handleWorkspaceTrustRoutes } from "./routes/workspace-trust.js"; import { handleDevicesRoutes } from "./routes/devices.js"; // T-220, T-334
export { codexProxyUrl } from "./account-usage-query.js";
export { classifyFetchFailure, normalizeServerPath, orderQrAddresses, pruneReceiptMap, receiptExpired, redactPathText, requestAbort, requestHeaderText, safeFailureReason, validateQuestionAnswers } from "./api-helpers.js";
export { capabilityState, firstRootAgent, hostPeerSource, jobsCallerFor, jobsNeedsSessionId, liveRootAgents, readSettingsSection, readSettingsSectionStrict } from "./host-compat.js";
export { ntfyPublish } from "./push.js";
export { CORPUS_FRESH_MS, compareSessionsForList, latestMessageTimeOf, planMessageTimePrune, sessionListSortKey } from "./session-list.js";
export { MESSAGE_EVENT_TYPES, blocksToText, detailEventFor, isDetailVisibleType, isLiveTimelineRecord, isMessageEventType, isTimelineRecord, isVisibleConversationMessage, summarizeEvent } from "./timeline.js";
export { clampTurnOutline, classifyTurnOutlineReadError, createTurnOutlineQueue, raceWithDeadline, turnOutlineCapabilityOf, turnOutlineStateOf } from "./turn-outline.js";

// T-53: handleApi's route groups (lib/routes/*.js), in the order their blocks had inside it.
const ROUTE_GROUPS = [
	handleAppStateRoutes,
	handleBackupRoutes,
	handleGitRoutes,
	handlePairingRoutes, handleDevicesRoutes,
	handleSendRoutes,
	handleSessionsRoutes, handleSessionImportRoutes,
	handleHistoryRoutes,
	handleContextRestoredRoutes, handleInterruptedRoutes, handleStallRoutes,
	handleTranslationRoutes,
	handleModelsRoutes,
	handleNotificationsRoutes,
	handleUsageRoutes, handleDshSettingsRoutes,
	handleDiagnosticsRoutes,
	handleFilesRoutes,
	handleAgentsRoutes, handleHostServicesRoutes,
	handleToolboxRoutes, handleAgentHubRoutes, handleTerminalRoutes, handlePluginUpdateRoutes, handleTemplatesRoutes, handlePrStatusRoutes, handleSessionFoldersRoutes,
	handleReplyVersionsRoutes, handleDraftsRoutes, handleTransferRoutes, handleDevPreviewRoutes,
	handleSideQuestionRoutes, handleLogSummaryRoutes, handleMcpRoutes, handleWorkspaceTrustRoutes, handleAutostartRoutes,
];

/** Cordis 插件名（cordis.patch.yml 中按此 id 引用）。 */
export const name = "mobile-remote";

/** 必需服务：webServer 是路由载体；agents/sessions 惰性获取。 */
export const inject = ["webServer"];

/** 旧宿主逐个标题兜底的读取宽度：与宿主 `persistedReadConcurrency` 默认值一致（≤4）。 */
const TITLE_FALLBACK_READ_WIDTH = DEFAULT_TITLE_REFRESH_CONCURRENCY;

/**
 * A-11: is this request path one of the desktop-only API endpoints (no phone token; DSH's own
 * login on hosts with route auth)? Same rule as handleApi's `desktopOnlyRest`, plus anything that
 * merely looks like one after case folding or percent-decoding, so a spelling can't slip past.
 */
export function isDesktopOnlyApiPath(pathname, apiPrefix) {
	const rest = String(pathname).slice(String(apiPrefix).length);
	if (rest === "/qr-config" || rest.startsWith("/agent-hub/") || rest.startsWith("/relay/")) return true;
	let decoded = rest;
	try {
		decoded = decodeURIComponent(rest);
	} catch {
		/* keep the raw form */
	}
	const folded = decoded.toLowerCase().replace(/\/+/g, "/");
	return folded.includes("qr-config") || folded.includes("agent-hub/") || folded.startsWith("/relay/") || folded === "/relay";
}

export function apply(ctx, configInput) {
	setPS(configInput?.protectPersonalSecrets);
	const logSummary = createLogSummary(); const logger = logSummary.wrap(ctx.logger); // T-200: the phone's report reads a scrubbed summary of what passes through
	// 零配置（v3.2.4）：把 "@auto" 口令与 "auto" 开桥在这里**一次性**解析成真实值，
	// 之后整个函数（认证、qr-config、LAN 桥、诊断）看到的都是确定的 authToken / lanBridge.enabled。
	const bridgeSetting = configInput.lanBridge?.enabled;
	const lanBridgeResolved = resolveLanBridgeEnabled(bridgeSetting, {
		webHost: ctx.webServer?.host,
		webPort: ctx.webServer?.port,
		bridgePort: configInput.lanBridge?.port ?? 3080,
	});
	// T-03 (E6): an empty authToken switches auth off only when nothing but this computer can
	// reach the server; otherwise it is resolved exactly like "@auto".
	const authSetting = effectiveAuthSetting(configInput.authToken, {
		webHost: ctx.webServer?.host,
		lanBridgeEnabled: lanBridgeResolved,
		trustedHosts: configInput.trustedHosts,
		relayEnabled: Boolean(configInput.relay?.enabled),
	});
	const tokenInfo = resolveAuthToken(authSetting);
	if (authSetting === AUTO_TOKEN && configInput.authToken !== AUTO_TOKEN) {
		logger.warn(
			"mobile-remote: authToken is empty but this server is reachable from other devices (LAN, bridge, tunnel or relay), " +
				"so a generated token is used instead / authToken 为空但服务可被其他设备访问，已改用自动生成的口令",
		);
	}
	const config = {
		...configInput,
		authToken: tokenInfo.token,
		lanBridge: {
			...configInput.lanBridge,
			enabled: lanBridgeResolved,
			port: resolveLanBridgePort(bridgeSetting, configInput.lanBridge?.port ?? 3080, ctx.webServer?.port),
		},
	};
	const basePath = config.path;
	// 状态目录：与口令（auto-config）、中继身份同一个根，统一遵守 DSH_HOME（默认 ~/.dsh/mobile-remote）。
	const STATE_DIR = mobileRemoteStateDir(); logSummary.attachJournal(STATE_DIR); ctx.effect(() => () => logSummary.flush());
	const uploads = createResumableUploads(ctx, STATE_DIR);
	const usageHistory = createUsageHistory({ dir: STATE_DIR, enabled: config.usageHistory?.enabled !== false, logger, // T-135
		query: () => ctx.get("sessionQuery"), eventsOf: (s) => eventsOf(s) }); ctx.effect(() => () => usageHistory.dispose());
	const templateSync = createTemplateSync({ dir: STATE_DIR, enabled: config.templateSync?.enabled !== false, logger }); ctx.effect(() => () => templateSync.dispose()); // T-187
	// 长期记忆（T7）与营地伙伴自己的人格和记忆（T-357）：懒加载、默认关闭，见 lib/memory/host.js。
	const memory = createMemoryHost({ dir: STATE_DIR, enabled: () => Boolean(config.memory?.enabled), getMode: () => assistantPrefs.get().mode,
		blocksToText, broadcast: (msg) => broadcast(msg), logger, shortId: (sid) => shortSessionId(sid) });
	const handleReminders = createReminderRoutes({ store: () => reminderStore });
	const handlePersona = createPersonaRoutes({ store: () => personaCards, prefs: () => assistantPrefs.get() });
	// ── 主动消息调度器（v3.4.0，P0-5/P0-6）──────────────────────────────
	// 与推送的分工：推送是"任务状态变了，告诉你一声"（一定有事件）；主动消息是
	// "它自己挑时候开口"（可以没有事件）。后者必须有上限、安静时段与"别插嘴"，
	// 否则很快变成骚扰——用户第一件事就是永久关掉它，功能等于没做。
	//
	// 默认**关闭**（`config.proactive.enabled`）：用户没答应过"你可以主动找我"，
	// 就不该在升级后突然开始收到消息。与记忆库同一个原则。
	//
	// `nextFireAt` 落盘、每次 tick 重算，而不是排一个长 setTimeout：进程重启、
	// 笔记本合盖、系统时间跳变之后长定时器就永久失效，用户再也等不到这条提醒。
	// T-32 activity state for the proactive gates (§5.7). Activity = what a person does: a message
	// typed in any client (lastTypedAt too) or a phone write request. `returned` is set when the
	// app reconnects after the user has been idle: the moment "task news when you return" is for.
	let lastUserActivityAt = 0;
	let lastTypedAt = 0;
	// T-32 fix: `returned` is set only by the main app's foreground signal (POST /presence), never
	// by an event-stream connect: the Android floating pet keeps its own stream and reconnects
	// after network blips while the user is away. `newsCursor`: results up to here were reported.
	let returned = null; // { at, since }
	let newsCursor = 0;
	// A-14: the main app says when it goes to the background (POST /presence {state:"background"}).
	// iOS keeps a suspended app's socket open and the Android pet keeps its own stream, so an open
	// stream is not "the user can see it". Apps that never send "background" keep the old rule.
	let presenceState = "foreground";
	/** Someone can see the app now: a stream is open and the app did not say it went to the background. */
	const appInForeground = () => connections.size > 0 && presenceState !== "background";
	const proactiveIdleMs = () => config.proactive?.activeWindowMs ?? DEFAULT_IDLE_MS;
	/** Sessions whose agent is running (a reminder tied to one of them waits). */
	const runningSessions = () => {
		try {
			return (ctx.get("agents")?.list?.() ?? [])
				.filter((a) => a?.status === "running" || a?.status === "busy")
				.map((a) => agentSessionId(a));
		} catch {
			return [];
		}
	};
	let hubForKeepAwake = null; const tasksRunning = () => runningSessions().length > 0 || jobsRunning(ctx) || hubTurnsRunning(hubForKeepAwake); const quietNow = (kind, at = new Date()) => shouldSuppressForQuietHours({ kind, at, runtime: assistantPrefs.get().quietHours, fallback: config.quietHours }); const keepAwake = createKeepAwake({ dir: STATE_DIR, configEnabled: config.keepAwake?.enabled, isRunning: tasksRunning, logger }); // T-106; F8: Agent Hub turns too (the hub is created further down)
	const reminderStore = createReminderStore({ dir: STATE_DIR });
	const proactive = createProactiveScheduler({
		dir: STATE_DIR,
		isQuiet: () =>
			quietNow("reminder"),
		// Gate: the user has been idle ≥ 30 min (never while chatting); see isUserIdle for the return window.
		isUserActive: () =>
			!isUserIdle({
				now: new Date(),
				lastActivityAt: lastUserActivityAt,
				lastTypedAt,
				returnedAt: returned?.at ?? null,
				idleMs: proactiveIdleMs(),
			}),
		// Gate: no session is busy (an agent is running).
		isBusy: () => runningSessions().length > 0,
		// User-set reminders only wait while the user is chatting right now (T-32 fix).
		isChatting: () => Date.now() - lastTypedAt < CHATTING_MS,
		// Real things only (lib/proactive-material.js): due reminders, waiting approvals/questions,
		// task news on return, a morning summary. Nothing caused by absence.
		pick: async ({ level, now, sentKeys, dueOnly = false } = {}) => {
			const pending = [];
			for (const [key, frame] of pendingFrames) {
				if (!frame || typeof frame !== "object") continue;
				const approval = key.startsWith("a:");
				pending.push({
					key,
					id: approval ? String(frame.approvalId ?? key.slice(2)) : String(frame.questionId ?? frame.rpcId ?? key.slice(2)),
					sessionId: String(frame.sessionId ?? ""),
					approval,
					toolName: frame.toolName ?? null,
					at: Number(frame.at),
				});
			}
			const finished = [...notifStore.values()]
				.filter((n) => n.kind === "completed" || n.kind === "failed")
				.map((n) => ({ kind: n.kind, time: n.time, sessionId: n.sessionId }));
			return pickMaterial({
				now: now ?? new Date(),
				level,
				sentKeys,
				reminders: reminderStore.list(),
				pending,
				finished,
				returned,
				quietEnd: assistantPrefs.get().quietHours?.end,
				dueOnly,
				busySessions: runningSessions(),
			});
		},
		deliver: async (item) => {
			// With the app connected: into the notification center (mobile/notify), which the app
			// shows. Without: the same push channels and wording layer as every other push
			// (quiet hours, cooldown, redaction). Throw when nothing went out, so the scheduler
			// does not count it (see pushSend).
			// A-14: "connected" means in the foreground; a backgrounded app gets the push. When nothing
			// went out, throw: the item is not marked sent and goes out on a later tick (the app coming
			// back to the foreground is one).
			if (appInForeground()) {
				await pushNotification(item.sessionId ?? "", "reminder", item.text, item.sessionId ? {} : { fixedTitle: item.title });
			} else {
				const ok = await pushSend("reminder", item.sessionId ?? "", item.title ?? "", item.text);
				if (!ok) throw new Error(connections.size > 0 ? "app-in-background-no-push-channel" : "no-push-channel");
			}
			// T-32 fix: results reported once are not news again on the next return.
			if (item.kind === "news" && Number.isFinite(item.until)) {
				newsCursor = Math.max(newsCursor, item.until);
				returned = null;
			}
		},
		log: ({ reason, at }) => {
			// 只记判据与时刻，不记候选内容——日志也会被导出。
			logger.info?.(`mobile-remote: 主动消息 ${reason}（${at}）`);
		},
		config: {
			enabled: config.proactive?.enabled === true,
			dailyLimit: config.proactive?.dailyLimit,
			minGapMs: config.proactive?.minGapMs,
			tickMs: config.proactive?.tickMs,
		},
	});
	// 注意：这里**只创建不启动**。`start()` 会立刻跑一次 tick，而 tick 要用到
	// `assistantPrefs` / `pendingFrames` / `pushSend`——它们都定义在下面。
	// 启动放在它们全部就位之后（见 `proactive.start()` 的注释）。
	// 模式与人格必须同时作用在两处：通知措辞（下面 pushSend 已用 config.persona）
	// 与 agent 对话上下文（这里注册）。只写手机本地的话，电脑上的助手毫不知情。
	const assistantPrefs = createAssistantPrefs({
		dir: STATE_DIR,
		// quietHours from the config is the documented fallback (runtime prefs → config → 23:30–08:30).
		// Without it here, prefs always answered the hard default and a configured window was ignored.
		defaults: () => ({ mode: config.mode ?? "work", persona: config.persona ?? "colleague", quietHours: config.quietHours, cardNote: config.cardNote?.enabled !== false }),
	});
	// A-37: a quiet-hours window in the config that can't be read ("22:00:00", "10pm", "24:00") used
	// to mean "never quiet" without a word. Say so at start and in /diagnostics.
	const quietHoursConfigProblem = (() => {
		const q = config.quietHours;
		if (q === undefined || q === null) return null;
		if (parseHm(q.start) !== null && parseHm(q.end) !== null) return null;
		return `quietHours in the config is not "HH:MM"–"HH:MM" (start ${JSON.stringify(q.start)}, end ${JSON.stringify(q.end)}): this PC has no quiet hours from the config (only the app's own setting applies) / 配置里的安静时段格式不对（要 HH:MM），这台电脑没有按配置静音`;
	})();
	if (quietHoursConfigProblem) logger.warn(`mobile-remote: ${quietHoursConfigProblem}`);
	// 记忆 → agent 上下文（T7 的「能召回」）。只登记一次，provider 每次装配时才读库：
	// 这样记忆在对话中途被改/删，下一轮就生效，不需要重载插件。
	// 宿主没有 systemPrompt 服务时静默降级（记忆只能存、读不到），不影响其它功能。
	const memoryContextInstalled = memory.install(ctx);
	if (config.memory?.enabled && !memoryContextInstalled) {
		// 库有了、接口有了，但宿主没提供 systemPrompt：agent 读不到记忆。
		// 这时候「记忆功能开着」是句假话，明确说出来，别让人以为它在工作。
		logger.warn(
			"mobile-remote: 宿主没有 systemPrompt 服务，长期记忆只能存、不会进入对话上下文",
		);
	}
	// 人格与模式 → 对话上下文。与记忆分开注册：它们不依赖记忆库，关掉记忆也该生效。
	const personaCards = createPersonaCardStore({ dir: STATE_DIR });
	installAssistantContext(ctx, () => assistantPrefs.get(), () => activePersonaCard(personaCards, assistantPrefs.get()), () => Boolean(config.memory?.enabled), (scope) => memory.companions.of(scope));
	if (memoryContextInstalled) { const off = registerFeature("companion-scope"); ctx.effect(() => off); } // T-357: a host without the prompt service cannot give her either
	const contextRestore = createContextRestore({ enabled: config.contextRestore?.enabled !== false,
		stateDir: STATE_DIR, broadcast: (frame) => broadcast(frame), logger });
	contextRestore.install(ctx);
	const interrupted = createInterruptedTurns({ stateDir: STATE_DIR, broadcast: (frame) => broadcast(frame), logger }); ctx.effect(() => () => interrupted.dispose()); // T-333
	ctx.effect(() => () => contextRestore.dispose());
	const translationCache = createTranslationCache({ enabled: config.translationCache?.enabled !== false,
		stateDir: STATE_DIR, logger });
	translationCache.install();
	ctx.effect(() => () => translationCache.dispose());
	const gitRead = createGitReadService(ctx, {
		onChanged: (repositoryId, changeKind = "refs") => broadcast({ type: "git/changed", repositoryId, changeKind }),
	});
	const authEnabled = config.authToken !== "";
	// ── LAN 桥（v2.9.0）配置归一（apply 作用域：bootstrap/qr-config/diagnostics 也要读） ──
	const lanEnabled = Boolean(config.lanBridge?.enabled);
	const lanPort = config.lanBridge?.port ?? 3080;
	const lanHost = config.lanBridge?.host ?? "0.0.0.0";
	// ── 真实来源 IP 的内部通道（v3.1.5 S9）────────────────────────────
	// 场景：桌面版 webserver 只听回环，LAN 请求全部经桥转发 → 上游看到的 socket 恒为 127.0.0.1，
	// 于是登录限流把"所有手机"记成同一个来源：攻击者失败 10 次即可把合法用户锁在 429 之外
	// （反向也一样，攻击流量永远记不到攻击者头上）。
	// 修法：桥把 LAN 侧真实来源 IP 放进一个**内部头**（覆盖客户端传入的同名头），上游仅在
	// 「连接确实来自回环」且「值里的随机 nonce 与本进程一致」时才采信——nonce 只存在于本进程
	// 内存、不出现在任何响应里，因此本机其它进程/浏览器页面也无法伪造它来刷掉限流桶。
	const CLIENT_IP_HEADER = "x-dsh-mobile-client-ip";
	const bridgeIpToken = randomUUID();
	// ── 中继来源标记（v3.3）：连接器回放手机请求时写入，证明「这个请求已经过 Noise 握手 + 设备名单认证」。
	// 令牌只存在于本进程内存、不出现在任何响应里；LAN 桥会剥掉客户端传入的同名头。
	const RELAY_PEER_HEADER = "x-dsh-relay-peer";
	const relayToken = randomUUID();
	const relayTokenHash = createHash("sha256").update(relayToken).digest();
	/** 通过中继认证的设备 id；不是来自连接器（或令牌不对）则返回 null。只信回环连接上的头。 */
	const relayPeerOf = (req) => {
		const remote = String(req.socket?.remoteAddress ?? "");
		if (!(remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1")) return null;
		const raw = req.headers?.[RELAY_PEER_HEADER];
		const value = Array.isArray(raw) ? raw[0] : raw;
		if (typeof value !== "string") return null;
		const sep = value.indexOf("|");
		if (sep <= 0) return null;
		const given = createHash("sha256").update(value.slice(0, sep)).digest();
		if (!timingSafeEqual(given, relayTokenHash)) return null;
		return value.slice(sep + 1) || null;
	};
	const isComputerDevice = (req) => relayPeerOf(req) !== null && (relay?.devices?.kindOf?.(relayPeerOf(req)) ?? "gone") !== "phone"; // D23
	let lanServer = null;
	let lanIpv6 = null; // T-208: the encrypted LAN path on global IPv6 (lib/lan-ipv6.js)
	// 实际监听成功才算可用（绑定失败时 QR/地址回退回环，不指向死端口）
	let lanBridgeListening = false;
	// 在网桥连接集（卸载时全部销毁，不留半开）
	const lanBridgeSockets = new Set();
	// 审计 S7：按 **socket** 生命周期跟踪，而不是按单次响应的 close——keep-alive / SSE
	// 连接在第一条响应结束后仍活着，旧写法会把它从集合里漏掉，卸载时就销毁不到。
	const lanBridgeTracked = new WeakSet();
	if (!authEnabled) {
		// T-03: authEnabled is false only when nothing but this computer can reach the server (loopback
		// webserver, no LAN bridge, no relay, no trustedHosts), so this is not an exposure warning: it says
		// why a phone cannot connect and how to change that. Other devices get 401 (see the auth gate below).
		logger.warn(
			"mobile-remote: authToken 为空，且服务只有本机可达（没有 LAN 桥、中继和 trustedHosts）：只接受本机请求，其他设备会收到 401，手机目前连不上。" +
				"要让手机连接，请删掉空的 authToken（沿用默认的 \"@auto\" 会自动生成口令），或打开 lanBridge / relay（见 docs/files/USER-GUIDE.zh-CN.md「安全须知」）" +
				" / authToken is empty and only this computer can reach the server: other devices get 401 and phones cannot connect yet." +
				" Remove the empty authToken (the default \"@auto\" generates one) or enable lanBridge / relay to connect a phone",
		);
	} else if (config.authToken.length < 16) {
		// v2.9.0 review(B6)：弱口令告警(仅警告不阻断，避免既有用户升级即断)
		logger.warn("mobile-remote: authToken 短于 16 字符，建议更换为 ≥16 字符强随机口令");
	}

	// ── 移动端动作注册表服务（插件契约 v0.1，docs/CONSOLIDATED-DOCUMENTATION.en.md Part 03 §6.8） ──
	const actionEntries = new Map();
	const mobileActions = {
		register(spec) {
			if (typeof spec?.id !== "string" || spec.id === "") throw new Error("mobile-actions: action id must be a non-empty string");
			if (actionEntries.has(spec.id)) throw new Error(`mobile-actions: duplicate action id "${spec.id}"`);
			if (typeof spec?.handler !== "function") throw new Error(`mobile-actions: action "${spec.id}" needs a handler`);
			actionEntries.set(spec.id, {
				id: spec.id,
				title: String(spec.title ?? spec.id),
				icon: String(spec.icon ?? "zap"),
				fields: Array.isArray(spec.fields) ? spec.fields : [],
				handler: spec.handler,
			});
		},
		unregister(id) {
			actionEntries.delete(id);
		},
		list() {
			return [...actionEntries.values()].map(({ id, title, icon, fields }) => ({ id, title, icon, fields }));
		},
	};
	ctx.provide("mobileActions", mobileActions);

	// ── 通知中心：事件流聚合 + 已读持久化（文件，不用 settings 服务——无 fiber 的 HTTP 回调里调 settings 会崩进程） ──
	const READ_FILE = join(STATE_DIR, "read-notifs.json");
	const notifStore = new Map(); // id -> { kind, sessionId, title, detail, time }
	const readIds = new Set();
	// issue #20：标题事实按 session persistence revision 持久化；旧宿主没有 stat 时
	// 保留 5 分钟进程内缓存作为兼容降级。缓存只存标题，不阻塞首次列表响应。
	const titleCache = new Map(); // sessionId -> { title: string|null, at: ms }，非支持后端降级
	const TITLE_CACHE_TTL = 5 * 60 * 1000;
	// 通用 Persistence API 只保证 revision 在同一 service instance 内可比较。
	// 当前 JSONL 0.2.0-rc.2 的实现使用稳定文件 stat 元组（V3 再加语料 SHA）；
	// 仅对这个已知 token 形状 + 固定 root/encoding 开启跨重启命中，未知 provider fail closed。
	// 若宿主改变 revision 构造，即使字段形状不变也必须 bump jsonl-stat-v1 scheme tag。
	const isKnownJsonlRevision = (revision) => {
		if (typeof revision !== "string") return false;
		const parts = revision.split(":");
		return (parts.length === 5 || parts.length === 6)
			&& parts.slice(0, 5).every((part) => /^-?\d+$/.test(part))
			&& (parts.length === 5 || /^[0-9a-f]{64}$/.test(parts[5]));
	};
	const persistentTitleCache = createTitleCache({
		file: join(STATE_DIR, "session-titles.json"),
	});
	persistentTitleCache.load();
	// One cancellable revision-list snapshot per shared refresh pass. JSONL V3 stat(id)
	// recomputes a corpus hash per id; list() computes that hash once for the whole corpus.
	const titleRevisionLists = new WeakMap();
	const readTitleRevisionList = (persistence, signal) => {
		let pending = titleRevisionLists.get(signal);
		if (!pending) {
			pending = Promise.resolve()
				.then(() => persistence.list({ signal }))
				.then((snapshots) => new Map((Array.isArray(snapshots) ? snapshots : [])
					.map((snapshot) => [snapshot?.header?.id, snapshot])))
				.catch((error) => {
					if (signal.aborted) throw error;
					return new Map();
				});
			titleRevisionLists.set(signal, pending);
		}
		return pending;
	};
	let titleCacheFlushTimer = null;
	const flushTitleCache = () => {
		if (titleCacheFlushTimer) clearTimeout(titleCacheFlushTimer);
		titleCacheFlushTimer = null;
		persistentTitleCache.flush();
	};
	const scheduleTitleCacheFlush = () => {
		if (titleCacheFlushTimer) return;
		titleCacheFlushTimer = setTimeout(() => {
			titleCacheFlushTimer = null;
			persistentTitleCache.flush();
		}, 100);
		titleCacheFlushTimer.unref?.();
	};
	const titleRefresher = createSessionTitleRefresher({
		readRevision: async (id, signal) => {
			const persistence = ctx.get("sessionPersistence");
			const config = persistence?.config;
			const compression = config?.compression ?? "zstd";
			if (
				persistence?.name !== "session-persistence-jsonl"
				|| typeof config?.root !== "string"
				|| config.root === ""
				|| (compression !== "none" && compression !== "zstd")
				|| (typeof persistence.list !== "function" && typeof persistence.stat !== "function")
			) return null;
			const snapshot = typeof persistence.list === "function"
				? (await readTitleRevisionList(persistence, signal)).get(id)
				: await persistence.stat(id, { signal });
			if (!isKnownJsonlRevision(snapshot?.revision)) return null;
			// Root + encoding isolate persisted tokens from other stores; scheme tag invalidates
			// entries if the known JSONL stat-revision representation changes.
			return `jsonl-stat-v1:${JSON.stringify([resolve(config.root), compression, snapshot.revision])}`;
		},
		// issue #20 评审（note 904）：`readTitleSnapshots` **不是点读**——真实调用链是
		// readTitleSnapshots → SessionCorpus.projectMany → listPersisted → persistence.list()，
		// 每次调用都会枚举整个语料（逐文件读 header + stat，含历史代的语料 revision 哈希）。
		// 因此这里对**整轮 miss 只发一次**批量调用：枚举次数与 N 无关；该调用内部的读取
		// 并发由宿主自己的 `persistedReadConcurrency`（默认 4，projectMany 的有界 worker）约束，
		// 插件不再叠加任何 per-id 扇出。逐个 `readTitleSnapshot` 只作为旧宿主/整批故障的兜底，
		// 且用有界 worker（≤4）跑，避免把 N 个自带全量枚举的点读一次性并发出去。
		readTitles: async (ids, signal) => {
			const query = ctx.get("sessionQuery");
			if (typeof query?.readTitleSnapshots === "function") {
				try {
					const snapshots = await query.readTitleSnapshots(ids, signal);
					return new Map(ids.map((id, index) => {
						const result = snapshots?.[index];
						const rawTitle = result?.status === "fulfilled" ? result.value?.title?.title : undefined;
						return [id, result?.status === "fulfilled"
							? { ok: true, title: typeof rawTitle === "string" ? rawTitle : null }
							: { ok: false }];
					}));
				} catch (error) {
					if (signal.aborted) throw error;
					// 整批接口故障时保留旧宿主逐个兜底。
				}
			}
			if (typeof query?.readTitleSnapshot !== "function") return new Map();
			// 评审 note 908：派发前查取消——本轮已 abort 时不得再开新的读取（否则取消清理期间
			// 又叠加一路，与"≤4 读取宽度"和"取消即停"两条约定同时冲突）。
			if (signal?.aborted) throw signal.reason ?? new Error("session title refresh aborted");
			const results = await mapBounded(ids, TITLE_FALLBACK_READ_WIDTH, async (id) => {
				try {
					if (signal?.aborted) throw signal.reason ?? new Error("session title refresh aborted");
					const snapshot = await query.readTitleSnapshot(id, signal);
					return [id, { ok: true, title: typeof snapshot?.title?.title === "string" ? snapshot.title.title : null }];
				} catch (error) {
					if (signal.aborted) throw error;
					return [id, { ok: false }];
				}
			});
			return new Map(results);
		},
		getCachedTitle: (id, revision) => {
			if (revision !== null) return persistentTitleCache.get(id, revision);
			const cached = titleCache.get(id);
			return cached && Date.now() - cached.at < TITLE_CACHE_TTL
				? { hit: true, title: cached.title }
				: { hit: false };
		},
		setCachedTitle: (id, revision, title) => {
			if (revision !== null) persistentTitleCache.set(id, revision, title);
			titleCache.set(id, { title, at: Date.now() });
		},
		onCacheChange: scheduleTitleCacheFlush,
	});
	const resolveSessionTitles = (ids, signal, budgetMs = DEFAULT_TITLE_REFRESH_BUDGET_MS, options = {}) => titleRefresher.refresh(ids, {
		signal,
		budgetMs,
		...options,
	});
	const remainingTitleBudgetMs = (startedAt) => Math.max(
		0,
		DEFAULT_TITLE_REFRESH_BUDGET_MS - (performance.now() - startedAt),
	);
	// issue #27：枚举有自己的预算，与标题折叠预算**解耦**（见 Config.enumerationBudgetMs）。
	// 枚举是端点的核心数据；宿主刚重启时内核语料是冷的，枚举必然超过 1.5s 的标题预算，
	// 用标题预算掐枚举会让冷启动首次请求直接 504（而不是返回列表）。
	// 宿主传进来的是**原始** config（schema 默认值不在这里生效）→ 缺字段必须回落默认值，
	// 否则 `undefined - elapsed` 得到 NaN、`setTimeout(NaN)` 立即触发，冷启动会被误判成超时。
	const enumerationBudgetMs = Number.isFinite(config?.enumerationBudgetMs)
		? config.enumerationBudgetMs
		: DEFAULT_ENUMERATION_BUDGET_MS;
	// issue #28 复核 BLOCKING 1：**预热与 HTTP 共享同一次在途枚举**。
	// 之前预热与请求各自 new controller、各发一次 `listSessions`（评审实测 lists=2 / maxActive=2），
	// 违背「撞上预热不重复全量工作」。改为 owner 模型：
	//   - 在途枚举只有一份，后来者按 owner 加入同一个 promise；
	//   - 一个 owner 退出只移除自己，**全部** owner 都走了才中止底层 listSessions；
	//   - 失败/超时/完成都清空槽位——下一次请求重新枚举，列表保持新鲜（不缓存陈旧结果）。
	let sharedEnumeration = null;
	const runSharedEnumeration = (query) => {
		const controller = new AbortController();
		const shared = { controller, owners: new Set(), settled: false, promise: null };
		let timedOut = false;
		let timer;
		let abortHandler;
		if (enumerationBudgetMs === 0) {
			timedOut = true;
			controller.abort(new Error("session enumeration exceeded its budget"));
		} else {
			timer = setTimeout(() => {
				timedOut = true;
				controller.abort(new Error("session enumeration exceeded its budget"));
			}, enumerationBudgetMs);
		}
		shared.promise = (async () => {
			try {
				if (controller.signal.aborted) return { ok: false, timedOut };
				const aborted = new Promise((resolve) => {
					abortHandler = () => resolve({ kind: "aborted" });
					controller.signal.addEventListener("abort", abortHandler, { once: true });
					if (controller.signal.aborted) abortHandler();
				});
				const listed = Promise.resolve()
					.then(() => query.listSessions(controller.signal))
					.then((records) => ({ kind: "records", records }), () => ({ kind: "failed" }));
				const result = await Promise.race([listed, aborted]);
				if (result.kind !== "records" || controller.signal.aborted) return { ok: false, timedOut };
				return { ok: true, records: result.records };
			} finally {
				shared.settled = true;
				if (timer) clearTimeout(timer);
				if (abortHandler) controller.signal.removeEventListener("abort", abortHandler);
				if (sharedEnumeration === shared) sharedEnumeration = null;
			}
		})();
		sharedEnumeration = shared;
		return shared;
	};
	const enumerateSessionsShared = async (query, clientSignal) => {
		if (typeof query?.listSessions !== "function") return { ok: false, timedOut: false };
		let shared = sharedEnumeration;
		if (shared?.controller.signal.aborted) shared = null; // 已退休：重新开始
		if (!shared) shared = runSharedEnumeration(query);
		const owner = Symbol("session-enumeration-owner");
		shared.owners.add(owner);
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			shared.owners.delete(owner);
			// 只在**仍在途**时中止：正常完成之后不得把信号翻成 aborted（完成不是取消）
			if (shared.owners.size === 0 && !shared.settled && !shared.controller.signal.aborted) {
				// 全部 owner 都走了：中止底层枚举并退休，后来者重新开始
				shared.controller.abort(new Error("all session enumeration owners left"));
				if (sharedEnumeration === shared) sharedEnumeration = null;
			}
		};
		let abortHandler;
		const interrupted = new Promise((resolve) => {
			if (clientSignal) {
				abortHandler = () => resolve({ kind: "caller-aborted" });
				clientSignal.addEventListener("abort", abortHandler, { once: true });
				if (clientSignal.aborted) abortHandler();
			}
		});
		try {
			const outcome = await Promise.race([shared.promise, interrupted]);
			if (outcome?.kind === "caller-aborted") return { ok: false, timedOut: false };
			return outcome;
		} finally {
			if (clientSignal && abortHandler) clientSignal.removeEventListener("abort", abortHandler);
			release();
		}
	};
	// issue #28：宿主冷启动预热。冷路径会长时间占住事件循环（实测同一窗口内不碰语料的
	// `/m/api/bootstrap` 被推迟 8.48 秒），用户重启宿主后第一次 `/sessions` 可能要等 10–60 秒，
	// 远超 App 的 15 秒超时——而预算/定时器在这种阻塞下无法准时触发（#27 的 12 秒预算就因此没跑）。
	// 这里在初始化后主动跑一遍**与请求同一条**路径（枚举 → 标题折叠）：
	//   - 枚举走 `enumerateSessionsShared`：与请求**共享同一次在途枚举**（评审 BLOCKING 1），
	//     用户撞上预热时不会重复一次全量枚举；
	//   - 标题折叠用预热**自己的有限生命期**，且不允许提升为永久后台（评审 BLOCKING 2）——
	//     否则一次挂住的预热会让之后健康的请求一直 join 这个坏 run、只拿到短码。
	const WARM_UP_DELAY_MS = 1_000; // 给宿主自身启动留一点时间，又远早于人工打开 App
	const warmUpTitleBudgetMs = Number.isFinite(config?.warmUpTitleBudgetMs)
		? config.warmUpTitleBudgetMs
		: DEFAULT_WARM_UP_TITLE_BUDGET_MS;
	let warmUpTimer = null;
	let warmUpController = null;
	const warmUpSessionList = () => {
		warmUpTimer = null;
		if (disposed) return;
		const query = ctx.get("sessionQuery");
		if (typeof query?.listSessions !== "function") return;
		const controller = new AbortController();
		warmUpController = controller;
		void (async () => {
			try {
				const enumeration = await enumerateSessionsShared(query, controller.signal);
				if (disposed || !enumeration.ok) return;
				const ids = (enumeration.records ?? [])
					.map((record) => record?.header?.id)
					.filter((id) => typeof id === "string" && id !== "");
				if (ids.length === 0) return;
				// `runDeadlineMs` 是**源级**政策（评审复核 2）：它不因后来 HTTP 调用者把 run
				// 提升为永久后台而失效——到点即中止并退休坏 run，健康请求随后可重新读取。
				await resolveSessionTitles(ids, controller.signal, warmUpTitleBudgetMs, {
					backgroundOnBudget: false,
					runDeadlineMs: warmUpTitleBudgetMs,
				});
			} catch {
				// 预热失败不影响任何请求：真正的错误由请求路径自己上报
			} finally {
				if (warmUpController === controller) warmUpController = null;
			}
		})();
	};
	if (config?.warmUpOnStart !== false) {
		warmUpTimer = setTimeout(warmUpSessionList, WARM_UP_DELAY_MS);
		warmUpTimer.unref?.();
	}
	const NOTIF_MAX = 100;
	let catalogCache = null; // { at, body } 15 秒 TTL
	let balanceCache = null; // { at, body } 余额缓存 60 秒 TTL（官方 API 抖动时兜底）
	let accountUsageCache = null; // { at, body } 用量与额度查询快照 60 秒 TTL（仅进程内）
	let accountUsageInFlight = null; // 并发进入设置页时共享同一轮上游查询
	let accountUsageLastForcedAt = 0; // 防止 refresh=1 被按钮连点放大上游请求

	// ── 移动端「排队」持存区（v3.0.0 review 落实 · 方案 A）──────────────────
	// 语义：运行中由移动端 followup 发送的消息**不交给内核 next-turn**（内核会在当前轮结束的
	// 瞬间自动认领执行——PC 端同款语义，用户在移动端不想要），而是先在插件侧暂存：
	// + agent 真正空闲（整个任务/目标结束）后按序自动释放（followup → 新轮次执行）；
	// + dock 行操作全部在插件侧完成：删除/编辑永远成功（无"已被认领"竞态）；插队=立即 steer
	//   注入当前运行（下一步边界执行，与 PC 端插队一致）。
	// 持久化到文件（与 read-notifs 同目录），插件重启不丢暂存消息。
	const HELD_FILE = join(STATE_DIR, "held-queue.json");
	const heldQueue = new Map(); // sessionId -> [{ id, text, images?, at }]
	const heldOf = (sessionId) => heldQueue.get(sessionId) ?? [];
	const persistHeld = () => {
		try {
			mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
			const tmp = HELD_FILE + ".tmp";
			writeFileSync(tmp, JSON.stringify({ held: Object.fromEntries(heldQueue) }), "utf8");
			renameSync(tmp, HELD_FILE);
		} catch {
			// 写入失败仅影响暂存持久化
		}
	};
	const loadHeld = () => {
		try {
			const doc = JSON.parse(readFileSync(HELD_FILE, "utf8"));
			const held = doc?.held;
			if (held && typeof held === "object") {
				for (const [sid, list] of Object.entries(held)) {
					if (Array.isArray(list)) {
						heldQueue.set(sid, list
							// v3.0.0 图像链路：图片条目允许 text 为空（图像独占）；仅保留有内容(文本或图)的条目
							.filter((m) => typeof m?.id === "string" && m.id !== "" && (typeof m?.text === "string" || Array.isArray(m?.images) && m.images.length > 0))
							.map((m) => ({
								id: m.id,
								text: typeof m.text === "string" ? m.text : "",
								...(Array.isArray(m.images) && m.images.length > 0
									? { images: m.images.filter((im) => im && typeof im?.data === "string" && typeof im?.mediaType === "string") }
									: {}),
								at: Number(m.at) || 0, ...(m.via === "wrist" ? { via: "wrist", ...(m.voice === true ? { voice: true } : {}) } : {}), // T-107, T-148
							})));
					}
				}
			}
		} catch {
			// 文件不存在或损坏：保持内存态
		}
	};

	// ── v3.0.0(热修 05)：发送回执区（requestId 幂等）────────────────────────
	// 语义：客户端为每次发送生成 requestId；服务端在**投递之前**占位 in-progress，处理完成后
	// 记录结果快照（含 messageId/accepted/note/mode）。同一 sessionId+requestId 的重复请求
	// **直接返回第一次结果，不再投递**——这是「Connection reset by peer 后重试不产生重复消息」的根基。
	// 边界：单进程内 + TTL(15min) 幂等；进程重启后回执丢失，超期同 id 重试可能重复投递一次（已文档化）。
	const RECEIPT_FILE = join(STATE_DIR, "send-receipts.json");
	const RECEIPT_TTL = 15 * 60 * 1000;
	const RECEIPT_MAX = 2000;
	const sendReceipts = new Map(); // key -> { status: "in-progress"|"done"|"error", result, at }
	const receiptKeyOf = (sessionId, targetId, requestId) => `${sessionId ?? `root:${targetId}`}:${requestId}`;
	const persistReceipts = () => {
		try {
			mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
			const tmp = RECEIPT_FILE + ".tmp";
			writeFileSync(tmp, JSON.stringify({ receipts: Object.fromEntries(sendReceipts) }), "utf8");
			renameSync(tmp, RECEIPT_FILE);
		} catch {
			// 写入失败仅影响回执持久化
		}
	};
	// v3.0.0(热修 08)：委托顶层纯函数（全量清理、返回是否有删除；供读取路径判断是否需要持久化）
	const pruneReceipts = () => pruneReceiptMap(sendReceipts, Date.now(), RECEIPT_TTL, RECEIPT_MAX);
	const loadReceipts = () => {
		try {
			const doc = JSON.parse(readFileSync(RECEIPT_FILE, "utf8"));
			const receipts = doc?.receipts;
			if (receipts && typeof receipts === "object") {
				const now = Date.now();
				for (const [k, v] of Object.entries(receipts)) {
					if (!v || typeof v !== "object") continue;
					if (typeof v.status !== "string" || !["done", "error"].includes(v.status)) continue;
					if (now - Number(v.at) > RECEIPT_TTL) continue;
					sendReceipts.set(k, { status: v.status, result: v.result ?? null, at: Number(v.at) || now });
				}
			}
		} catch {
			// 文件不存在或损坏：保持内存态
		}
	};
	// 测试钩子：DSH_MOBILE_REMOTE_DROP_RESPONSE=1 —— /send 处理后销毁连接不回包（模拟"响应回程被切断"）
	const DROP_RESPONSE_HOOK = process.env.DSH_MOBILE_REMOTE_DROP_RESPONSE === "1";
	/** 会话队列统一视图：内核 inbox 行 + 插件持存行（持存排最后=发送时序）。 */
	const queueRowsOf = (sessionId) => {
		const agents = ctx.get("agents");
		const agent = agents?.get(sessionId);
		const rows = [];
		if (agent?.inbox) {
			for (const msg of agent.inbox.nextTurn ?? []) rows.push({ id: msg.id, text: messageTextOf(msg), placement: "queued" });
			for (const msg of (agent.inbox.nextStep ?? []).filter((m) => m?.source?.kind !== "user")) rows.push({ id: msg.id, text: messageTextOf(msg), placement: "context" });
			for (const msg of (agent.inbox.nextStep ?? []).filter((m) => m?.source?.kind === "user")) rows.push({ id: msg.id, text: messageTextOf(msg), placement: "steering" });
		}
		for (const held of heldOf(sessionId)) {
			rows.push({
				id: held.id,
				// v3.0.0 图像链路：图片独占行预览「[图片] ×N」；文本+图则「文本 [图片] ×N」
				text: held.text && held.images?.length
					? `${stripConversationReferences(held.text)} [图片] ×${held.images.length}`
					: held.images?.length
						? `[图片] ×${held.images.length}`
						: stripConversationReferences(held.text), // T-212
				placement: "queued",
			});
		}
		return rows;
	};
	const broadcastQueue = (sessionId) => {
		if (typeof sessionId !== "string" || sessionId === "") return;
		broadcast({ type: "mobile/queue", sessionId, rows: queueRowsOf(sessionId) });
	};
	/** 持存条目 → 内核 prompt content（文本+图 wire，与 PC 端同形状）。 */
	const heldContentOf = (h) => {
		const parts = [];
		if (h.text !== "") parts.push({ type: "text", text: h.text });
		for (const im of h.images ?? []) parts.push({ type: "image", mediaType: im.mediaType, data: im.data, ...(typeof im.name === "string" && im.name !== "" ? { name: im.name } : {}) });
		return parts;
	};
	/** 图片消息经内核 session.prompt 发送（与 PC 端同 wire；限额/降采样由内核负责）。 */
	const promptImage = (sessionId, mode, content) => apiRpc("session.prompt", { sessionId, mode, content });
	const imageReleasesInFlight = new Set(); // 正在经 session.prompt 投递的持存图片消息 id
	/** agent 空闲 → 释放持存消息（按发出时序 followup，新轮次执行；图片走 prompt）。
	 *  v3.1.5 S6：**逐条投递成功才移除**。此前是先把整队清空并落盘、再逐条投递——
	 *  followup 同步抛错或图片 prompt 异步失败时，消息既没发出去、也从持存队列里消失了
	 *  （静默丢消息）。现在失败条目保留待下次释放，异常只记日志、不冒进内核 emitter。 */
	const releaseHeld = (sessionId) => {
		const held = heldOf(sessionId);
		if (held.length === 0) return;
		const agents = ctx.get("agents");
		const agent = agents?.get(sessionId);
		if (!agent) return; // 会话不在内存：保留待下次
		const drop = (id) => {
			// 按 id 从**当前**队列里摘除：图片投递异步完成，不能拿循环开始时的快照覆盖
			heldQueue.set(sessionId, heldOf(sessionId).filter((row) => row.id !== id));
			persistHeld();
			broadcastQueue(sessionId);
		};
		let released = 0;
		let dispatching = 0;
		for (const h of held) {
			if (h.images?.length) {
				// 图片投递是异步的（最长 120 秒）、成功后才 drop：在途期间 idle 事件 / 30 秒兜底扫描再次进入这里，
				// 不跳过的话同一条图片消息会被再投递一次。
				if (imageReleasesInFlight.has(h.id)) continue;
				imageReleasesInFlight.add(h.id);
				dispatching += 1;
				promptImage(agent.id, "queue", heldContentOf(h)).then(
					() => {
						imageReleasesInFlight.delete(h.id);
						drop(h.id);
					},
					(err) => {
						imageReleasesInFlight.delete(h.id);
						logger.warn(`mobile-remote: 释放图片消息失败，保留待下次(${sessionId}): ${err?.message ?? err}`);
					},
				);
			} else {
				try {
					const message = createUserMessage({ content: [{ type: "text", text: h.text }], source: h.via === "wrist" ? { kind: "user", via: "wrist" } : { kind: "user" } }); if (h.via === "wrist") markWristMessage(message.id, h); // T-107, T-148
					agent.followup(message);
				} catch (err) {
					logger.warn(`mobile-remote: 释放排队消息失败，保留待下次(${sessionId}): ${err?.message ?? err}`);
					continue;
				}
				drop(h.id);
				released += 1;
			}
		}
		logger.info?.(`mobile-remote: 任务结束，释放 ${released} 条排队消息${dispatching ? `（${dispatching} 条图片投递中，失败会保留）` : ""}（${sessionId}）`);
	};
	// 插件自身版本（package.json 读取缓存，bootstrap/诊断共用）
	let pluginVersionCache = null;
	const pluginVersion = () => {
		if (pluginVersionCache === null) {
			try {
				pluginVersionCache = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? "unknown";
			} catch {
				pluginVersionCache = "unknown";
			}
		}
		return pluginVersionCache;
	};
	// 实时计数指标（/diagnostics runtime.metrics，v3.1.3，用户反馈）：
	// 手机在线数等真实数字，替代早期恒真的占位探测（sessionsList/notifications/actions ≥0
	// 恒 ✅，已随旧 era 项收敛不再输出）。App 诊断页按 label 直读；旧版 App 忽略未知字段。
	const runtimeMetrics = () => {
		let sessions = 0;
		let workspaces = 0;
		let agents = 0;
		try {
			sessions = ctx.get("sessions")?.list?.().length ?? 0;
		} catch {
			sessions = 0;
		}
		try {
			workspaces = ctx.get("workspaceRegistry")?.list?.().length ?? 0;
		} catch {
			workspaces = 0;
		}
		try {
			agents = ctx.get("agents")?.list?.().length ?? 0;
		} catch {
			agents = 0;
		}
		return {
			mobileOnline: connections.size, // SSE 在线手机连接数（0 = 手机离线）
			agents, // 运行中 agent（会话运行时）数
			sessions, // 会话总数
			workspaces, // 工作区数
			pushChannels: config.pushUrls?.length ?? 0, // 已配置推送通道数
		};
	};
	const loadReadIds = () => {
		try {
			const raw = readFileSync(READ_FILE, "utf8");
			const doc = JSON.parse(raw);
			if (doc && Array.isArray(doc.readNotifs)) {
				readIds.clear();
				for (const id of doc.readNotifs) readIds.add(String(id));
			}
		} catch {
			// 文件不存在或损坏：保持内存态
		}
	};
	const persistReadIds = () => {
		try {
			mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
			const tmp = READ_FILE + ".tmp";
			writeFileSync(tmp, JSON.stringify({ readNotifs: [...readIds] }), "utf8");
			renameSync(tmp, READ_FILE);
		} catch {
			// 写入失败仅影响已读持久化，不影响其他功能
		}
	};
	// v2.9.0 review(M#8)：已读/删除标记去抖落盘（500ms 合并批量操作，避免每次请求同步全量写盘阻塞事件循环）
	let readPersistTimer = null;
	const scheduleReadPersist = () => {
		if (readPersistTimer) return;
		readPersistTimer = setTimeout(() => {
			readPersistTimer = null;
			persistReadIds();
		}, 500);
		readPersistTimer.unref?.();
	};

	// ── 会话活跃时间（插件本地持久化）；归档状态直接使用内核 workspaceRegistry（与 PC 端同一份） ──
	const ACTIVITY_FILE = join(STATE_DIR, "session-activity.json");
	const activityMap = new Map(); // sessionId -> lastActivity(ms)
	// ── 最新消息时间（ADR 0013，会话列表排序依据）：只记 user/message 与 assistant/message ──
	// 与 activityMap 分开持久化：`lastActivity` 语义冻结给旧版 App，`lastMessageAt` 才是排序真源。
	const MESSAGE_TIME_FILE = join(STATE_DIR, "session-message-time.json");
	const messageTimeMap = new Map(); // sessionId -> lastMessageAt(ms)
	let messageTimePersistTimer = null;
	// 回填状态：会话日志读取结果（含"确无消息"的 null）进程内缓存，避免列表刷新反复读日志。
	const messageTimeBackfill = new Map(); // sessionId -> { at: ms, ok: boolean }（ok=false 走短 TTL 重试）
	// v3.1.6（issue #14 复核）：**全局**回填队列——并发上限是进程级约束，不是每请求的。
	// 此前每个 /sessions 请求各建队列+4 worker，两次快速刷新即同时跑 8 个全量读日志。
	const backfillQueue = []; // 待回填的 sessionId（FIFO）
	const backfillQueued = new Set(); // 已在队列中（去重，同一会话只入队一次）
	const backfillInFlight = new Set(); // 正在执行的会话
	const firstLines = createFirstLines({ eventsOf: (s) => eventsOf(s), shortId: (id) => shortSessionId(id), // T-386
		wasRead: (id) => messageTimeBackfill.get(id)?.ok });
	let backfillRunning = 0; // 当前在跑的回填任务数（全局，≤ MESSAGE_BACKFILL_CONCURRENCY）
	let disposed = false; // 插件已卸载：在飞回填不得再写表 / 再排持久化（热重载覆盖新实例数据的根因）
	const MESSAGE_BACKFILL_CONCURRENCY = 4; // ADR 0013：并发上限 4
	// 回填结果缓存 TTL。读**成功**（含"这个会话确实没有消息"）缓存久一点——否则一批冷会话
	// 每 60 秒就要重读一遍日志，正是 titleCache 用 5 分钟 TTL 规避的代价；
	// 读**失败**只缓存很短，让瞬时故障（存储抖动）能自愈，而不是让该会话永久失去排序键。
	const MESSAGE_BACKFILL_TTL = TITLE_CACHE_TTL;
	const MESSAGE_BACKFILL_RETRY_TTL = 60 * 1000;
	// v3.1.6（issue #14 复核）：按**会话存在性**剪枝，而不是按消息时间的新旧。
	// `messageTimeMap` 的值是「最近一条消息发生的时间」，不是记录的时效——一个 10 天
	// 没说话的会话依然存在，删掉它的排序键会让它回退 lastActivity 而莫名上浮，
	// 并触发反复回填。这里记录最近一次完整语料观测，只清理**确实已消失**的会话。
	// `corpusMisses` 实现「连续两次观测都缺失才删」：避免与新建会话落盘之间的竞态。
	const corpusIds = new Set(); // 最近一次完整语料（listSessions）观测到的会话 id
	const corpusMisses = new Set(); // 上一次观测缺失、待二次确认的 id
	let corpusObservedAt = 0; // 上述观测的时刻（ms）；过旧则不据此剪枝
	// 观测新鲜度上限（模块级 CORPUS_FRESH_MS，由 planMessageTimePrune 使用）：超过它说明最近没人拉过列表，
	// corpusIds 可能落后于新建的会话，此时剪枝会误删。等下一次 /sessions 刷新后再剪即可（剪枝本就只是清垃圾）。
	const contextWindowMap = new Map(); // sessionId -> 模型上下文窗口（request/context 事件，PC 圆环同源）
	let activityPersistTimer = null;
	// v3.1.6（issue #14）：消息时间表加载与持久化。只读数值，损坏即忽略（与活跃时间同策略）。
	const loadMessageTimes = () => {
		try {
			const doc = JSON.parse(readFileSync(MESSAGE_TIME_FILE, "utf8"));
			if (doc && typeof doc === "object") {
				messageTimeMap.clear();
				for (const [k, v] of Object.entries(doc)) {
					if (typeof v === "number" && Number.isFinite(v)) messageTimeMap.set(String(k), v);
				}
			}
		} catch {
			// 文件不存在或损坏：保持内存态
		}
	};
	const persistMessageTimesNow = () => {
		try {
			mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
			const tmp = MESSAGE_TIME_FILE + ".tmp";
			writeFileSync(tmp, JSON.stringify(Object.fromEntries(messageTimeMap)), "utf8");
			renameSync(tmp, MESSAGE_TIME_FILE);
		} catch {
			// 写入失败仅影响消息时间持久化（排序回退 lastActivity）
		}
	};
	const persistMessageTimesDebounced = () => {
		if (messageTimePersistTimer) return;
		messageTimePersistTimer = setTimeout(() => {
			messageTimePersistTimer = null;
			persistMessageTimesNow();
		}, 10000);
		messageTimePersistTimer.unref?.();
	};
	/** 记录最新消息时间：只升不降（乱序/回放事件不得把时间往回拉）。 */
	const touchMessageTime = (sessionId, time) => {
		if (typeof sessionId !== "string" || sessionId === "") return;
		if (typeof time !== "number" || !Number.isFinite(time)) return;
		const prev = messageTimeMap.get(sessionId);
		if (typeof prev === "number" && prev >= time) return;
		messageTimeMap.set(sessionId, time);
		persistMessageTimesDebounced();
	};
	const loadMetaFiles = () => {
		try {
			const doc = JSON.parse(readFileSync(ACTIVITY_FILE, "utf8"));
			if (doc && typeof doc === "object") {
				activityMap.clear();
				for (const [k, v] of Object.entries(doc)) {
					if (typeof v === "number" && Number.isFinite(v)) activityMap.set(String(k), v);
				}
			}
		} catch {
			// 文件不存在或损坏：保持内存态
		}
	};
	const persistActivityNow = () => {
		try {
			mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
			const tmp = ACTIVITY_FILE + ".tmp";
			writeFileSync(tmp, JSON.stringify(Object.fromEntries(activityMap)), "utf8");
			renameSync(tmp, ACTIVITY_FILE);
		} catch {
			// 写入失败仅影响活跃时间持久化
		}
	};
	/** 内核归档集合（与 PC 端共享的同一份状态）。 */
	const coreArchivedIds = () => {
		const registry = ctx.get("workspaceRegistry");
		const ids = registry?.archivedSessionIds;
		return new Set(Array.isArray(ids) ? ids.map(String) : []);
	};
	/** Use the public registry method when present. Keep the old fallback on legacy storage only. */
	const unarchiveCore = async (sessionId) => {
		const registry = ctx.get("workspaceRegistry");
		if (!registry) throw Object.assign(new Error("workspace registry unavailable"), { status: 503 });
		if (typeof registry.unarchiveSession === "function") return registry.unarchiveSession(sessionId);
		if (registry.environments || typeof registry.enqueueOperation !== "function"
			|| typeof registry.requireState !== "function"
			|| typeof registry.setState !== "function") {
			throw Object.assign(new Error("workspace state write is unavailable on this host"), { status: 503 });
		}
		await registry.enqueueOperation(async () => {
			const state = registry.requireState();
			await registry.setState({
				...state,
				archivedSessionIds: state.archivedSessionIds.filter((id) => id !== sessionId),
			});
		});
	};
	/** 记录会话活跃时间（去抖落盘：高频 chunk 只更新内存，静默 10 秒后写文件）。 */
	const touchActivity = (sessionId) => {
		if (typeof sessionId !== "string" || sessionId === "") return;
		activityMap.set(sessionId, Date.now());
		if (activityPersistTimer) return;
		activityPersistTimer = setTimeout(() => {
			activityPersistTimer = null;
			persistActivityNow();
		}, 10000);
		activityPersistTimer.unref?.();
	};
	/**
	 * 用会话日志**回填一次** `lastMessageAt`（ADR 0013）。
	 *
	 * 只在内存表没有该会话记录时调用；结果（含"确实没有消息"）写进
	 * `messageTimeBackfill` 进程内缓存并附 `ok` 标记，避免列表刷新反复读日志。
	 * 读取失败只缓存很短 TTL，让瞬时故障能自愈。
	 *
	 * **绝不阻塞列表响应**：调用方只负责 enqueue，真正的读日志由 [pumpBackfillQueue]
	 * 在响应之后驱动。
	 *
	 * v3.1.6（issue #14 复核）：卸载后不得再写。读日志是跨 await 的长操作，热重载时
	 * 旧实例的读可能在新实例已接管后才 resolve——若此时仍 `touchMessageTime`，
	 * 会在清理之后新建持久化定时器，用旧 map 覆盖新实例的文件。
	 */
	const backfillMessageTime = async (sessionId) => {
		if (disposed) return;
		const query = ctx.get("sessionQuery");
		if (!query) return;
		try {
			const loaded = await loadDormantSession(query, sessionId);
			if (disposed) return; // 等待期间插件已卸载：丢弃结果，不写表、不排持久化
			if (!loaded.ok) {
				// 会话不存在/损坏/读取失败：视为无记录（ADR 0013「回填失败即视为无记录」），
				// 但按**短 TTL** 缓存——会话可能只是暂时打不开，不该永久判定为"无消息"。
				messageTimeBackfill.set(sessionId, { at: Date.now(), ok: false });
				return;
			}
			const latest = latestMessageTimeOf(eventsOf(loaded.snapshot));
			if (latest !== null) touchMessageTime(sessionId, latest);
			firstLines.read(sessionId, eventsOf(loaded.snapshot));
			messageTimeBackfill.set(sessionId, { at: Date.now(), ok: true });
		} catch (err) {
			if (disposed) return;
			// 读取抛错：同样按短 TTL 缓存（下个窗口重试），且不影响本次列表响应
			logger.warn?.(`mobile-remote: lastMessageAt 回填失败（${sessionId}）：${failureDetail(err)}`);
			messageTimeBackfill.set(sessionId, { at: Date.now(), ok: false });
		}
	};
	/** 该会话当前是否**仍需**回填（已有结果或缓存未过期则不需要）。
	 *  入队与出队两处都调用：入队时过滤，出队时复查——后者保证重叠刷新
	 *  不会重复读已由别的任务完成的会话。 */
	const needsMessageBackfill = (sessionId, now) => {
		if (messageTimeMap.has(sessionId) && !firstLines.wants(sessionId)) return false;
		if (backfillInFlight.has(sessionId)) return false;
		const cached = messageTimeBackfill.get(sessionId);
		if (cached) {
			const ttl = cached.ok ? MESSAGE_BACKFILL_TTL : MESSAGE_BACKFILL_RETRY_TTL;
			if (now - cached.at < ttl) return false;
		}
		return true;
	};
	/**
	 * 从全局队列消费回填任务，直到队列空或已达并发上限。
	 *
	 * v3.1.6（issue #14 复核）：并发上限必须是**进程级全局**的。此前每个 `/sessions`
	 * 请求各建一个队列、各起 4 个 worker，两次快速刷新就会同时跑 8 个全量读日志，
	 * 突破 ADR/issue 明文的「并发上限 4」。现在所有请求共享这一个队列与
	 * `backfillRunning` 计数。
	 */
	const pumpBackfillQueue = () => {
		while (!disposed
			&& backfillRunning < MESSAGE_BACKFILL_CONCURRENCY
			&& backfillQueue.length > 0) {
			const id = backfillQueue.shift();
			backfillQueued.delete(id);
			// 出队复查：入队后可能已被别的任务完成，或缓存已新鲜——不重复读日志
			if (!needsMessageBackfill(id, Date.now())) continue;
			backfillRunning += 1;
			backfillInFlight.add(id);
			backfillMessageTime(id)
				.catch((err) => {
					// 浮动 promise 必须自行收口：宿主对 unhandled rejection 是 fail-loud（exit 1）
					logger.warn?.(`mobile-remote: lastMessageAt 回填任务异常：${failureDetail(err)}`);
				})
				.finally(() => {
					backfillRunning -= 1;
					backfillInFlight.delete(id);
					if (disposed) return;
					// 腾出并发额度后继续消费（队列可能在本任务执行期间又增长）
					pumpBackfillQueue();
				});
		}
	};
	/**
	 * 为缺少 `lastMessageAt` 的会话排入**全局**回填队列，**立即返回**。
	 * 列表响应先发出去，回填在后台完成后写内存表——下一次列表刷新即拿到真实时间。
	 */
	const scheduleMessageBackfill = (sessionIds) => {
		if (disposed) return;
		const now = Date.now();
		let added = false;
		for (const id of sessionIds) {
			// 已在队列里：不重复入队（同一会话只需读一次日志）
			if (backfillQueued.has(id)) continue;
			if (!needsMessageBackfill(id, now)) continue;
			backfillQueue.push(id);
			backfillQueued.add(id);
			added = true;
		}
		if (!added) return;
		pumpBackfillQueue(); // 有额度才真正开工；否则等既有任务腾出额度时自动续跑
	};
	// v3.1.2：0.1.2 的 Session 类改为 snapshotEvents()/eventAt()/seq（无 .events 数组）——
	// 统一取事件数组；休眠快照（readSession 返回值 {events}）与旧版会话保持兼容。
	const eventsOf = (session) => {
		if (!session) return [];
		const fn = session.snapshotEvents;
		if (typeof fn === "function") return fn.call(session) ?? [];
		return Array.isArray(session.events) ? session.events : [];
	};
	const eventBySeq = (session, seq) => {
		const n = Number(seq);
		if (!Number.isSafeInteger(n) || n < 0) return null;
		return eventsOf(session).find((event) => Number(event?.seq) === n) ?? null;
	};
	/** v3.1.2：从事件数组折叠会话配置（休眠会话读取用——0.1.2 模型选择事件为 model/selection）。 */
	const foldFromEvents = (events) => {
		const out = { model: undefined, provider: undefined, reasoningEffort: undefined, permissionPreset: undefined, agentPreset: undefined };
		for (const event of events) {
			if (event?.type === "model/selection") {
				if (event.data?.provider !== undefined) out.provider = event.data.provider;
				if (event.data?.model !== undefined) out.model = event.data.model;
				if (event.data?.reasoningEffort !== undefined) out.reasoningEffort = event.data.reasoningEffort;
			} else if (event?.type === "agent-preset/selected") {
				out.agentPreset = event.data?.agentPreset ?? out.agentPreset;
			} else if (event?.type === "permission/preset") {
				out.permissionPreset = event.data?.preset ?? out.permissionPreset;
			}
		}
		return out;
	};
	const sessionTitleOf = (session) => {
		// v2.7.2 review(S1)：session 可能为 undefined（会话刚销毁/不在 sessions 注册表），
		// 空守卫避免 TypeError 打崩审批帧桥/通知路径
		const all = eventsOf(session);
		for (let i = all.length - 1; i >= 0; i--) {
			const event = all[i];
			if (event.type === "session/title") {
				const title = event.data?.title;
				if (typeof title === "string" && title !== "") return title;
			}
		}
		return undefined;
	};
	// `fixedTitle` (T-15): a notification that belongs to no session (sessionId "") brings its own
	// title; there is no session title to look up or wait for.
	const pushNotification = async (sessionId, kind, detail, { fixedTitle, result, from } = {}) => { // from: T-315's sender
		const sessions = ctx.get("sessions");
		let session = sessions?.get(sessionId);
		let title = fixedTitle ?? notifyTitle(sessionId, session);
		// v3.1.2(悬浮球反馈)：会话标题由 LLM 异步生成，常晚于「任务完成」通知几秒才落地——
		// 等一小段再读一次，避免通知显示会话短码而非名称。
		if (fixedTitle === undefined && title === shortSessionId(sessionId)) {
			await new Promise((resolve) => setTimeout(resolve, 4000));
			session = sessions?.get(sessionId);
			title = notifyTitle(sessionId, session);
		}
		const now = Date.now();
		// v2.7.2：通知改由"真结束"判定驱动（见 armDone），每条通知独立成条、
		// 互不合并、不覆盖已读；id 带随机后缀防同毫秒碰撞（review）
		const id = `${sessionId}:${kind}:${now}:${Math.random().toString(36).slice(2, 8)}`;
		const extra = { ...(result ? { result } : {}), ...(from ? { from } : {}) }; // T-104
		notifStore.set(id, { id, kind, sessionId, title, detail, time: now, ...extra });
		if (notifStore.size > NOTIF_MAX) {
			const oldest = [...notifStore.keys()].sort((a, b) => notifStore.get(a).time - notifStore.get(b).time)[0];
			notifStore.delete(oldest);
			// v2.7.2 review(M4)：逐出通知时同步清理已读集合，避免 readIds 无界膨胀
			readIds.delete(oldest);
		}
		// 通知变化即时广播：移动端铃铛角标/通知页实时刷新（v2.7 修复：之前仅重连/下拉才拉取）
		broadcast({ type: "notifications/changed" });
		// v2.7.2：通知帧直推 SSE——悬浮球/App 渲染与通知中心同源（悬浮球不再自行按轮次弹）
		broadcast({ type: "mobile/notify", notification: { id, kind, sessionId, title, detail, time: now, ...extra } }); // T-104: `result` lets the app word the summary
	};

	// ── 推送桥：多通道（serverchan / ntfy / bark / generic） ──
	const pushCooldowns = new Map(); // `${sessionId}:${kind}` -> last push time
	// v3.1.4（issue #14 建议 6）：各通道最近一次投递结果（诊断页直读）——
	// 此前只能看服务端日志，用户排障时无法确认"到底发没发出去"。
	const pushStatus = new Map(); // channel name -> { ok, at, error? }
	// v2.6.0 推送脱敏：minimal（默认）只推事件类型 + 会话短码，核心内容不进第三方通道；
	// standard 恢复旧行为（会话标题 + 事件详情），仅信任通道时开启。
	const pushMinimal = config.pushContent !== "standard";
	// 返回 boolean：**是否真的交给了至少一个通道**。
	//
	// 为什么需要这个返回值：主动消息调度器要按「真的发出去了」才记账。没有通道时
	// 这里只能直接返回——如果让它看起来像成功，用户什么都没收到，配额却被扣了，
	// 那条提醒还会被永久标记为已发（`sentKeys`），等于永久丢掉一次提醒。
	const pushSend = async (kind, sessionId, title, detail, ask, ring) => { // ring: T-314, the phone only, once (lib/ring-again.js)
		const toPhone = PHONE_PUSH_KINDS[kind] !== undefined && phonePush.active && !appInForeground(); // T-42: the app's own push, E2E sealed
		if ((config.pushUrls.length === 0 && !toPhone) || phonePush.mutedEverywhere(sessionId, PHONE_PUSH_KINDS[kind])) return false;
		const key = `${sessionId}:${kind}`;
		const now = Date.now();
		const last = pushCooldowns.get(key) ?? 0;
		if (!ring) { // 节流
			if (now - last < config.pushCooldownMs) return false;
			pushCooldowns.set(key, now);
		}
		// 后面还有几处 `return;`（安静时段、非法时间）——它们同样意味着“没发出去”。
		// 统一改掉而不是让调用方去猜。
		const kindLabel = kindLabelOf(kind);
		const shortId = shortSessionId(sessionId);
		// 安静时段（T12）：完成与余额这两类不吵人；「等你回答」和「失败」照发——
		// 它们停在那里等人，憋到早上才算真的坏了。默认窗口 23:30–08:30。
		//
		// 取值顺序是**运行时偏好 → 部署配置 → 硬默认**：App 里改的时间必须在这里
		// 生效，否则用户在手机上设了 22:00，夜里照样按 23:30 被吵醒（这正是 T9/T10
		// 修过的同一类问题：写进了手机本地、没到电脑）。
		if (
			quietNow(kind)
		) {
			logger.info?.(`mobile-remote: 安静时段，跳过 ${kind} 推送（${sessionId}）`);
			return false;
		}
		// 标题：minimal 模式只给会话短码（不把会话标题外送）；正文三段式，minimal 不带 detail（第三方通道是外送面）。
		// T-183: written in each phone's language (lib/push-copy.js); the PC-side channels use the newest phone's.
		const copy = pushCopy({ kind, risk: ask?.risk, title: pushMinimal ? "" : title, shortId, detail: pushMinimal ? "" : redactPathText(detail), kindLabel, fallback: redactPathText(detail) });
		const { title: redactedTitle, body: redactedDetail } = copy(phonePush.lang);
		let delivered = toPhone ? await phonePush.notify({ kind: PHONE_PUSH_KINDS[kind], title: redactedTitle, body: redactedDetail, copy, sid: sessionId, ask, ring }).catch(() => 0) : 0;
		for (const target of ring ? [] : config.pushUrls) {
			// 通道协议不变：仍传 kindLabel 作为「事件类型」，只是标题/正文换成人话。
			const outcome = await pushTracked(target, kind, kindLabel, redactedTitle, redactedDetail, sessionId);
			if (!outcome.ok) logger.warn(`mobile-remote: push to "${target.name}" failed: ${outcome.error}`);
			else delivered += 1;
		}
		// 全部通道都失败时不谎报成功：主动消息的配额与 `sentKeys` 都按这个返回值记账。
		return delivered > 0;
	};
	// ── 真结束通知（v2.7.2）──────────────────────────────
	// 多轮大任务（goal 驱动/连续队列）每轮 turn/end 只暂存结果；agent 转 idle
	// 且稳定 doneGraceMs、无 active goal，才判定"对话真正结束"→ 通知一次。
	const pendingOutcomes = new Map(); // sessionId -> { kind, detail }
	const doneTimers = new Map(); // sessionId -> Timeout
	// review M2：needs-answer 时间窗去重——同一会话 10 秒内只发一条。
	// 场景：审批/提问帧桥（approval/question requested）与对应轮次 turn/end blocked
	// 走两条通道都会触发 needs-answer，避免通知中心出现同事件两条。
	const lastNeedsAnswerAt = new Map(); // sessionId -> last notify time
	const NEEDS_ANSWER_DEDUP_MS = 10_000;
	const approvalQuiet = createApprovalQuiet({ agents: () => assistantPrefs.get().quietApprovalAgents ?? [] }); // T-277 (1)
	const notifyNeedsAnswer = (sessionId, detail, ask, title, dedupId, meta) => { // title: a Hub session's (DSH looks its own up); meta: { agent, toolName, hasOptions, delegation } of an approval
		const now = Date.now();
		const dedupKey = dedupId ? `${sessionId}:${dedupId}` : sessionId;
		const last = lastNeedsAnswerAt.get(dedupKey) ?? 0;
		if (now - last < NEEDS_ANSWER_DEDUP_MS) return false; // 已发过，跳过
		lastNeedsAnswerAt.set(dedupKey, now);
		if (lastNeedsAnswerAt.size > 1024) lastNeedsAnswerAt.delete(lastNeedsAnswerAt.keys().next().value);
		// v3.1.5 S4：pushNotification 是 async（内部会 await 4s 等标题落地）——不 await 就必须挂
		// catch：rejection 默认是 unhandledRejection，会把宿主进程打崩（服务端复核 F2）。
		void pushNotification(sessionId, "needs-answer", detail).catch((err) => {
			logger.warn(`mobile-remote: pushNotification 失败（${sessionId}）：${err?.message ?? err}`);
		});
		// T-277 (1): the phone's "ask only about the risky ones" also holds the pushes sent from here, for a routine approval only.
		if (ask?.type === "approval" && meta && approvalQuiet.holds({ ...meta, risk: ask.risk, plan: ask.plan, preview: ask.text })) {
			logger.info?.(`mobile-remote: routine approval push held by the phone's quiet switch（${sessionId}）`);
			return true;
		}
		const sessions = ctx.get("sessions");
		const sess = sessions?.get(sessionId);
		const t = title || notifyTitle(sessionId, sess);
		if (askPending) ringAgain.arm(`${dedupKey}:${ask?.id ?? now}`, { isPending: askPending, sessionId, t, detail, ask }); // T-314
		void pushSend("needs-answer", sessionId, t, detail, ask).catch((err) => {
			// review：浮动 promise 兜底——失败只记日志，不冒泡
			logger.warn(`mobile-remote: pushSend 失败（${sessionId}）：${err?.message ?? err}`);
		});
		return true;
	};
	/** 宽限期内待发的通知定时器（审计 S1）：dispose 时必须一并清掉，
	 *  否则插件卸载后 5 秒内仍会通过已销毁的 ctx 发一次推送。 */
	const deferredAskTimers = new Set();
	/**
	 * 带宽限的待答通知：宽限期内条目已被结算就整条跳过。
	 * @param isPending 该条目是否仍挂着（按 phoneId 查 pending 表）
	 * @param fire 真正发通知的动作（notifyAsk / notifyQuestion）
	 */
	// T-314: a request still waiting after N minutes rings once more (lib/ring-again.js); askPending: the one being pushed
	let askPending = null;
	const ringAgain = createRingAgain({
		minutes: () => assistantPrefs.get().ringAgainMinutes, quiet: () => quietNow("stalled"), logger,
		ring: (e) => pushSend("needs-answer", e.sessionId, e.t, e.detail, e.ask, config.phonePush?.criticalRing === true ? "critical" : "normal"),
	});
	ctx.effect(() => () => ringAgain.dispose());
	const notifyAskDeferred = (sessionId, isPending, raw) => {
		const fire = () => { askPending = isPending; try { return raw(); } finally { askPending = null; } };
		if (APPROVAL_PUSH_GRACE_MS <= 0) return fire();
		const timer = setTimeout(() => {
			deferredAskTimers.delete(timer);
			if (disposed) return;
			if (typeof isPending === "function" && !isPending()) {
				logger.info?.("mobile-remote: 待答已在 " + APPROVAL_PUSH_GRACE_MS + "ms 内结算，跳过通知（" + sessionId + "）");
				return;
			}
			fire();
		}, APPROVAL_PUSH_GRACE_MS);
		timer.unref?.();
		deferredAskTimers.add(timer);
		return true;
	};
	const pendingEpochs = new Map(); // sessionId -> 自增序号（review M1：取消/重 arm 后旧回调失效）
	const bumpEpoch = (sessionId) => {
		pendingEpochs.set(sessionId, (pendingEpochs.get(sessionId) ?? 0) + 1);
	};
	const cancelDone = (sessionId) => {
		const t = doneTimers.get(sessionId);
		if (t) clearTimeout(t);
		doneTimers.delete(sessionId);
		pendingOutcomes.delete(sessionId);
		bumpEpoch(sessionId); // 使已排队的回调在 await 之后也判定失效
	};
	const armDone = (sessionId, kind, detail) => {
		const epoch = (pendingEpochs.get(sessionId) ?? 0) + 1;
		pendingEpochs.set(sessionId, epoch);
		pendingOutcomes.set(sessionId, { kind, detail });
		const old = doneTimers.get(sessionId);
		if (old) clearTimeout(old);
		const handle = setTimeout(async () => {
			try {
				doneTimers.delete(sessionId);
				const pending = pendingOutcomes.get(sessionId);
				if (!pending) return;
				// review M1：期间被 cancel/重新 arm（新轮次开始）→ 放弃本次判定
				if (pendingEpochs.get(sessionId) !== epoch) return;
				const agents = ctx.get("agents");
				const agent = agents?.get(sessionId);
				// 又跑起来了（新轮次已开始）→ 放弃本次判定
				if (agent && agent.status !== "idle") {
					pendingOutcomes.delete(sessionId);
					return;
				}
				// 会话仍有 active goal → 大任务还在进行，继续等（到期复查）
				const goals = ctx.get("goals");
				if (goals && agent) {
					try {
						const goal = await goals.get(agent);
						// review M1：await 期间可能 turn/start → cancelDone → epoch 变化，必须复查
						if (pendingEpochs.get(sessionId) !== epoch) return;
						if (goal && goal.phase === "active") {
							// 用当前 pending（而非闭包参数）重 arm，避免旧轮次详情覆盖新值
							armDone(sessionId, pending.kind, pending.detail);
							return;
						}
					} catch {
						// 查询失败不阻塞通知
					}
				}
				// 通知前最后校验一次
				if (pendingEpochs.get(sessionId) !== epoch) return;
				pendingOutcomes.delete(sessionId);
				const sessions = ctx.get("sessions");
				const session = sessions?.get(sessionId);
				// v3.1.5 S4：同 notifyNeedsAnswer——async 不 await 必须挂 catch（否则 unhandledRejection 崩进程）
				const result = turnResults.summaryOf(sessionId); const detail = result && summaryText(result) ? `${pending.detail}：${summaryText(result)}` : pending.detail; /* T-104: the app words `result` itself; push channels get the Chinese summary */ void pushNotification(sessionId, pending.kind, pending.detail, { result }).catch((err) => {
					logger.warn(`mobile-remote: pushNotification 失败（${sessionId}）：${err?.message ?? err}`);
				});
				void pushSend(pending.kind, sessionId, notifyTitle(sessionId, session), detail).catch((err) => {
					// review：浮动 promise 兜底——失败只记日志，不冒泡
					logger.warn(`mobile-remote: pushSend 失败（${sessionId}）：${err?.message ?? err}`);
				});
			} catch (err) {
				// v2.7.2 加固：定时器回调任何异常都不许外泄（async rejection 默认会让 Node 崩进程）
				logger.warn(`mobile-remote: done-timer failed for ${sessionId}: ${err?.message ?? err}`);
			}
		}, config.doneGraceMs);
		handle.unref?.();
		doneTimers.set(sessionId, handle);
	};
	const pushToChannel = (target, ...args) => deliverPush(logger, target, ...args);
	/**
	 * 投递一个通道并记录最近结果（v3.1.4，issue #14 建议 6）。
	 * **所有**投递入口都要走这里（`pushSend` 的事件推送 + `/push-test` 的手动自检），
	 * 否则"发送测试通知"成功之后诊断页仍显示 idle，用户无法据此排障。
	 */
	const pushTracked = async (target, ...args) => {
		try {
			await pushToChannel(target, ...args);
			pushStatus.set(target.name, { ok: true, at: Date.now() });
			return { ok: true };
		} catch (err) {
			const error = String(err?.message ?? err);
			pushStatus.set(target.name, { ok: false, at: Date.now(), error });
			return { ok: false, error };
		}
	};

	/** 报给手机的地址（含 Tailscale 100.x 段；虚拟机与容器网卡不报，见 ./net-interfaces.js）。 */
	const ipv4Addresses = () => advertisedIpv4(networkInterfaces());
	/** 地址排序（二维码首选/自动收集顺序）见 `orderQrAddresses`（issue #49）：
	 *  默认局域网私有地址优先；只有当机器上没有任何局域网私有地址时，才把
	 *  Tailscale CGNAT 提到最前，避免二维码首选到不可达地址。 */
	const privateFirst = (ips) => orderQrAddresses(ips);
	/**
	 * 局域网加密通道（T-25）的地址：LAN 桥在监听、且这台电脑有中继身份（配对与设备名单都在那里）时，
	 * 手机可以在桥端口上直接走 Noise（`ws://<局域网地址>:<桥端口>/v1/guest/<房间号>`）。
	 * 只报 IPv4 局域网地址，顺序与二维码一致；最多 4 个（配对链接的上限）。
	 */
	const lanNoiseUrls = () => {
		if (!lanBridgeListening || !relay) return [];
		// 桥绑在某一个地址上（不是 0.0.0.0）：只有那个地址连得上
		const hosts = lanHost === "0.0.0.0" || lanHost === "::" ? privateFirst(ipv4Addresses()) : [lanHost];
		const v6 = lanIpv6?.listening ? advertisedIpv6(networkInterfaces()).slice(0, 2) : []; // T-208, after IPv4
		return [...hosts.slice(0, 4).map((ip) => `ws://${ip}:${lanPort}`), ...v6.map((ip) => `ws://[${ip}]:${lanPort}`)];
	};
	/** Host 校验白名单（与 dsh /api 信任围栏同思路，阻断 DNS 重绑定）。
	 *  = 回环（含 IPv6 ::1）+ 本机全部 internal IPv4（含 Tailscale/ZeroTier/WireGuard 虚拟网段）+ 显式配置的 `trustedHosts`（内网穿透中转）。 */
	/** 审计 S9：`os.networkInterfaces()` 是按请求调用里最贵的一步（每个请求一次系统枚举，
	 *  且带 VPN/虚拟网卡的环境会有十几张网卡）。名字集 5 秒内的变化对连接没有意义，缓存它。
	 *  返回值仍是新的 Set —— 调用方（crossSiteBlocked）会往里加请求自身的 Host。 */
	let trustedHostsCache = { at: 0, values: null };
	const trustedHosts = () => {
		const now = Date.now();
		let values = trustedHostsCache.values;
		if (!values || now - trustedHostsCache.at >= 5_000) {
			values = [
				"127.0.0.1", "localhost", "::1",
				...localIpv4(networkInterfaces()),
				// v2.7.2 review：配置统一小写，避免大小写失配
				...config.trustedHosts.map((h) => String(h).toLowerCase()),
			];
			trustedHostsCache = { at: now, values };
		}
		return new Set(values);
	};

	// 常量时间比较：先 sha256 定长化再比较，消除"先比长度"的长度侧信道（v2.6.0）
	const tokenMatches = (given) => {
		const a = createHash("sha256").update(String(given ?? "")).digest();
		const b = createHash("sha256").update(config.authToken).digest();
		return timingSafeEqual(a, b);
	};
	// Audit 2026-12-02: the `dsh_mobile_token` cookie is no longer a credential (nothing in the plugin, app or site set it).
	const authorized = (req) => {
		if (!authEnabled) return true;
		if (relayPeerOf(req) !== null) return true; // 经中继的设备已在 Noise 握手里认证
		return tokenMatches(req.headers["x-mobile-token"]);
	};
	/** Host 头 → 主机名（IPv6 字面量去括号、去端口），Host 校验与跨站校验共用。 */
	const hostnameOf = (hostHeader) => {
		const host = String(hostHeader ?? "").toLowerCase();
		if (host.startsWith("[")) {
			// IPv6 字面量 [::1]:3080
			const end = host.indexOf("]");
			return end === -1 ? host : host.slice(1, end);
		}
		return host.split(":")[0];
	};
	const hostAllowed = (req) => trustedHosts().has(hostnameOf(req.headers.host));
	/**
	 * 跨站写防护（v3.1.5 S3）。Host 白名单只能挡住"解析到本机地址的域名"，挡不住
	 * "用户在同机浏览器里打开了恶意页面"——那种请求 Host 就是 127.0.0.1，天然过白名单；
	 * 认证未启用（authToken 默认空）时，一个 `mode:"no-cors"` 的简单 POST 无需预检即可
	 * 驱动 agent（读被 CORS 挡住，写没有）。
	 *
	 * 判据（只作用于非 GET/HEAD）：
	 *   - `Sec-Fetch-Site: cross-site|same-site` → 拒（浏览器自动加，页面改不了；非浏览器不发）；
	 *   - 带 `Origin`/`Referer` 且其主机不在允许集（本机回环 + 本机网卡 IP + 请求自身 Host
	 *     + trustedHosts 配置）→ 拒；`Origin: null` 或解析失败 → 拒（fail-closed）。
	 * 兼容性：App（dart:io）、curl、桌面原生客户端都**不带** Origin/Referer/Sec-Fetch-Site，
	 * 一律放行；桌面 GUI 只走 /qr-config（在本校验作用域之外，另有 loopback 检查）。
	 */
	const crossSiteBlocked = (req) => {
		const site = String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase();
		if (site === "cross-site" || site === "same-site") return true;
		const source = String(req.headers.origin ?? req.headers.referer ?? "").trim();
		if (source === "") return false;
		if (source === "null") return true;
		let sourceHost;
		try {
			sourceHost = hostnameOf(new URL(source).hostname);
		} catch {
			return true;
		}
		const allowed = trustedHosts();
		allowed.add(hostnameOf(req.headers.host)); // 同源：浏览器从本机地址发起的页面请求
		return !allowed.has(sourceHost);
	};

	// ── 登录限流（v2.6.0）：按来源 IP 固定窗口计数，防弱口令爆破（实现与策略注释见 lib/rate-limit.js）──
	const loginLimiter = createLoginRateLimiter(config.rateLimit);
	const rateLimitCfg = loginLimiter.cfg;
	const { blocked: rateBlocked, fail: rateFail, reset: rateReset } = loginLimiter;

	const error = sendError;
	// v2.7.2 review(M7)：请求体解析失败统一处理——超限透传 413，其余 400
	const bodyError = (err, res) => error(res, err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "bad-request");
	/** T-62: a file route asked for the DSH home (keys, token, relay key, memory). */
	const protectedPathError = (res) =>
		error(res, 403, "path-protected", PROTECTED_PATH_MESSAGE);
	// Phase 1(S1)：读请求体并解析 JSON；失败已响应（bodyError），返回 undefined 供调用点提前 return。
	// v3.0.0：接受可选 limit 参数并透传 readBody——/send（图片 base64 大 body）传入 64MB，
	// 其余端点保持默认 64KB。此前该参数被静默丢弃，图片 >64KB 即触发 req.destroy()，
	// 手机端表现为 "Connection reset by peer"/桥 502 "upstream webserver unreachable"。
	const readJson = async (req, res, limit) => {
		try {
			// JSON `null` 与 `{}` 等价（带 `?.` 的调用点一直当 `{}` 处理）；不归一的话，直接写 `body.xxx` 的调用点会抛 TypeError 落成 500。
			return JSON.parse(await readBody(req, limit)) ?? {};
		} catch (err) {
			// v3.1.2 调试：POST 400 定位——记录读体失败的真实原因与请求状态
			logger.warn(
				`mobile-remote: readJson 失败 url=${req.url} msg=${err?.message ?? err} ` +
				`complete=${String(req.complete)} readable=${String(req.readable)} destroyed=${String(req.destroyed)} ` +
				`contentLength=${req.headers["content-length"] ?? "-"} method=${req.method}`
			);
			return bodyError(err, res);
		}
	};

	// ── SSE 事件桥 ──────────────────────────────────────────────
	const connections = new Set();
	const streamLog = createStreamLog(); // T-225: numbered frames, replayed to a stream that reconnects with a cursor
	const dropConn = (res) => {
		connections.delete(res);
		try {
			res.destroy();
		} catch {
			// 已销毁
		}
	};
	const broadcast = (frame) => {
		const line = streamLog.line(frame); const quiet = quietAllows(frame);
		for (const res of connections) {
			if (res.dshQuiet && !quiet) continue; // T-370
			try {
				res.write(line); if (res.dshQuiet) res.dshWroteAt = Date.now();
				// v2.7.2 review(M5)：SSE 背压保护——慢客户端（弱网/后台）socket 缓冲满时
				// 帧会无限堆积内存；未确认字节超阈值直接踢掉（客户端会自动重连 + /history 补漏）
				if (typeof res.writableLength === "number" && res.writableLength > 256 * 1024) {
					logger.warn("mobile-remote: dropping slow SSE client (backpressure)");
					dropConn(res);
				}
			} catch {
				// 写失败（半开/客户端已死）→ 立即清理僵尸连接，避免占用 maxConnections 配额
				dropConn(res);
			}
		}
	};
	const wristSeen = createWristSeen(); /* T-107: wrist reply ids already seen */ const phonePush = createPhonePush({ dir: STATE_DIR, endpoint: workerEndpoint(config), pcName: () => config.relay?.name || hostname(), reply: () => { try { return replyTarget(relay); } catch { return null; } }, deviceOf: relayPeerOf, logger }); /* T-42, T-35 */ const quota = createQuota(STATE_DIR, config, ctx, () => phonePush, () => connections.size > 0, { busy: tasksRunning, quiet: () => quietNow("reminder"), hub: () => hubForKeepAwake, channels: createQuotaChannels({ targets: () => config.pushUrls, send: pushTracked, lang: () => phonePush.lang, logger }), onChanged: (body) => broadcast({ type: "quota/changed", quota: body }) }); /* T-134; T-230; T-258 */ const phoneActions = createPhoneActions({ ctx, broadcast, phoneConnected: () => connections.size > 0, pcName: config.relay?.name, canPush: () => phonePush.active && !appInForeground(), onRequest: (f) => void phonePush.notify({ kind: "phone-action", ...phoneActionText(f), copy: (l) => phoneActionText(f, l), sid: f.sessionId, ask: { type: "phone-action", id: f.id } }).catch(() => 0) }); const liveActivity = attachLiveActivity({ ctx, config, agentSessionId: (a) => agentSessionId(a), sessionTitleOf: (s) => sessionTitleOf(s), pending: () => [...pendingApprovals.values(), ...pendingQuestions.values()], deviceOf: relayPeerOf, askFrame: (e) => pendingFrames.get(`a:${e.rpcId}`), hub: () => agentHub, stopSession: (sessionId) => apiRpc("session.cancel", { sessionId }), phonePush, dir: STATE_DIR, watching: () => appInForeground(), todosOf: (a) => todosView(a.session), screenProgress: (sid) => screenControl.progressOf(sid) }); // T-36, T-131, T-228
	// T-315: the "push to my phone" address for scripts, CI and agents (loopback + token; lib/notify-phone.js)
	const notifyPhone = createNotifyPhone({
		dir: STATE_DIR, config: config.notifyPhone, enabled: () => assistantPrefs.get().phoneNotify !== false, phonePush, logger,
		record: (n) => void pushNotification("", "external", n.body, { fixedTitle: n.title, from: n.from }), appOpen: appInForeground, connected: () => connections.size > 0,
	});
	void notifyPhone.start().catch((err) => logger.warn(`mobile-remote: push-to-phone address not opened (${err?.code ?? err})`));
	ctx.effect(() => () => void notifyPhone.close());
	const toolbox = createToolbox({ ctx, broadcast, pcName: config.relay?.name }); const screenControl = createScreenControl({ ctx, pcName: config.relay?.name, deviceKind: (req) => { const id = relayPeerOf(req); return id === null ? "phone" : (relay?.devices?.kindOf?.(id) ?? "nobody"); } }); /* audit F6: paired phones only */ const optionalFeatures = () => [...phoneActions.features(), ...screenControl.features()];
	const turnResults = createTurnTracker({
		broadcast: (frame) => { if (!agentHub.broadcastTurnResult?.(frame)) broadcast(frame); },
		enabled: () => config.turnResult?.enabled !== false,
		active: () => connections.size > 0 || phonePush.active,
		workspaces: () => workspacePaths(ctx.get("workspaceRegistry")), logger,
	});
	const askRisk = createApprovalRisk();
	const onTurnEvent = dshEventAdapter(turnResults, { blocksToText, onToolCall: askRisk.noteCall });
	if (config.turnResult?.enabled !== false) { const off = registerFeature("turn-result"); ctx.effect(() => off); } { const off = registerSessionFolders(config); ctx.effect(() => off); } /* T-192 */ // T-52: tools from this PC to the phone's Toolbox tab; T-99: screen control, only for a phone that announced `x-dsh-screen-control` (the site APK); T-104: the result card
	const agentHub = createAgentHub({ ctx, config, logger, usageHistory, readJson, error, connections, relayPeerOf, relay: () => relay, dshDefaults: async () => (await apiRpc("session.models", {}))?.default, turnResults, onDiscussionEvent: (n) => { void pushSend(n.kind, n.sessionId, n.title, "").catch(() => {}); }, onAsk: (a) => notifyAskDeferred(a.sessionId, a.isPending, () => a.kind === "approval" ? notifyNeedsAnswer(a.sessionId, askDetail(a.toolName), a.allowFromPush === false ? undefined : { type: "approval", id: a.id, risk: a.risk, plan: a.plan, text: a.preview }, a.title || a.agent, a.allowFromPush === false ? a.id : undefined, { agent: a.agent, toolName: a.toolName, hasOptions: a.hasOptions, delegation: a.delegation }) : notifyNeedsAnswer(a.sessionId, "agent 正在等待你的回答", undefined, a.title || a.agent)), onSettled: (a) => void phonePush.resolved(a.id), onTurnEvent: (s, e) => interrupted.onHubEvent(s, e), onUsageLimit: (l) => quota.noteLimit(l), launchEnv: quota.launchEnv, dshReads: () => ({ eventsOf, loadDormantSession }), streamLog, notifyPhone, phoneParts: [phoneActions, screenControl] }); ctx.effect(() => () => agentHub.dispose()); hubForKeepAwake = agentHub; // R5: off unless agentHub.enabled
	// ── v2.7 任务（jobs）视图：与 PC 端 GUI 同源（apiproxy 模式）──
	// 内核任务注册表（ctx.jobs）按会话（agent）隔离；任务视图随 session/jobs 帧下发。
	const jobViews = (list) =>
		(list ?? []).map((job) => ({
			id: job.id,
			kind: job.kind ?? "task",
			label: job.label ?? job.kind ?? job.id,
			status: job.status,
			...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
			...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
		}));
	/**
	 * 会话任务清单视图（v3.1.4）：读内核 todo 投影（`dsh-tool-todo` 注册的 `todos`），
	 * 与 PC 端「任务」面板**同一数据源**——`todo/write` 整份覆盖、`turn/start` 清空。
	 * 投影不可用（旧内核 / 未装该工具 / 会话未激活）返回 null，App 退回历史事件折叠。
	 */
	const todosView = (session) => {
		try {
			const projections = ctx.get("sessionProjections");
			const list = projections?.stateOf?.(session, "todos");
			if (!Array.isArray(list)) return null;
			return list.slice(0, 50).map((todo) => ({
				content: clampText(String(todo?.content ?? ""), 200),
				status: ["pending", "in_progress", "completed"].includes(todo?.status) ? todo.status : "pending",
			}));
		} catch {
			return null;
		}
	};
	const sessionJobsFrames = () => {
		const agents = ctx.get("agents");
		const jobs = ctx.get("jobs");
		const sessions = ctx.get("sessions");
		if (!agents || !jobs || !sessions) return [];
		const out = [];
		for (const session of sessions.list?.() ?? []) {
			const agent = agents.get(session.id);
			if (!agent) continue;
			const views = jobViews(jobs.list(jobsCallerFor(jobs, agent, session.id)));
			if (views.length > 0) out.push({ type: "session/jobs", sessionId: session.id, jobs: views });
		}
		return out;
	};
	// ── 问询/审批桥（移动端弹窗）：rpcId → frame 待答清单，App 重连时补发 ──
	const pendingFrames = new Map(); // `q:${rpcId}` / `a:${approvalId}` -> { rpcId, at, ...frame }
	// 主动调度器在这里启动：`start()` 会立刻跑一次 tick，而 tick 要读 `pushSend`、`assistantPrefs`、
	// `pendingFrames`——三者必须已初始化，否则 TDZ 报错、插件加载阶段直接崩。
	if (config.proactive?.enabled) proactive.start();
	// ── Break reminder (T-15, §5.7, D10) ──────────────────────────────
	// Counts activity from clients only: user messages from any DSH client (onSessionEvent) and
	// write requests from the phone (handleApi). The agent's own output does not count, so an
	// unattended run never triggers it. Switches: `breakReminder.enabled` in the config (this PC:
	// false = off, true = on even without the app's switch) and `breakReminder` in the assistant
	// prefs (the app's setting). A-13: with neither set, it stays off, because the store apps up
	// to 3.2.7 have no switch and the reminder's text tells the user to use it.
	const breakReminder = createBreakReminder({
		isEnabled: () => {
			const pc = config.breakReminder?.enabled;
			if (pc === false || assistantPrefs.get().breakReminder === false) return false;
			return pc === true || assistantPrefs.breakReminderSetByApp();
		},
		isQuiet: (at) =>
			quietNow("break", at),
		remind: ({ at, workedMs }) => {
			const phoneOnline = appInForeground(); // A-14: a backgrounded app gets the push too
			// Three ways out, so it is never lost:
			//  - `break/reminder` frame: the pet stretches on it (T-29/T-40);
			//  - a sessionless entry in the notification center (`mobile/notify`), which the app
			//    already turns into a banner, and the Android service into a notification, even
			//    while the socket looks connected but the app is in the background;
			//  - a push through the configured channels when no app is connected at all.
			broadcast({ type: "break/reminder", at, workedMinutes: Math.floor(workedMs / 60_000) });
			void pushNotification("", "break", notifyBody({ kind: "break" }), { fixedTitle: notifyHeadline({ kind: "break" }) }).catch((err) => {
				logger.warn(`mobile-remote: break reminder notification failed: ${err?.message ?? err}`);
			});
			logger.info?.(`mobile-remote: break reminder after ${Math.floor(workedMs / 60_000)} min (phone ${phoneOnline ? "online" : "offline"})`);
			if (!phoneOnline) {
				void pushSend("break", "", "", "").catch((err) => {
					logger.warn(`mobile-remote: break reminder push failed: ${err?.message ?? err}`);
				});
			}
		},
	});
	breakReminder.start();
	/** A person did something (T-15, T-32). `typed`: a message typed in a DSH client. */
	const noteUserActivity = ({ typed = false } = {}) => {
		const t = Date.now();
		lastUserActivityAt = t;
		if (typed) lastTypedAt = t;
		breakReminder.activity();
		proactive.noteReaction();
	};
	// v2.7.2 review(M3)：上限 + TTL，防"永不回答的审批/提问帧"永久残留并在每次重连全量回放
	const PENDING_FRAMES_MAX = 200;
	const PENDING_FRAMES_TTL = 24 * 3600 * 1000;
	const pendingFrameSet = (key, frame) => {
		// review：先删再设，刷新插入序（超限逐出时不会误逐刚更新的帧）
		pendingFrames.delete(key);
		pendingFrames.set(key, { ...frame, at: Date.now() });
		if (pendingFrames.size > PENDING_FRAMES_MAX) {
			// Map 按插入序迭代：超限逐出最旧
			const oldest = pendingFrames.keys().next().value;
			pendingFrames.delete(oldest);
		}
	};
	/** `via`: how the stream authenticated ("token" or "relay"); token streams end when the token rotates (T-62 fix). */
	const connect = (res, via = "token", req) => {
		if (connections.size >= config.maxConnections) {
			res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ error: "too-many-connections" }));
			return;
		}
		// review：先挂清理监听再写头/回放——握手瞬间客户端断开时不会留下滞留连接
		//（此前 close/error 监听在写完后才挂,握手即断的死连接靠 25s 心跳兜底）
		res.dshQuiet = wantsQuiet(req); res.dshWroteAt = Date.now(); // T-370
		res.dshVia = via; phoneActions.attach(res, req); toolbox.attach(res, req); screenControl.attach(res, req); // T-41, T-52: a phone that announced `x-dsh-phone-actions` makes the phone tools available
		res.on("close", () => connections.delete(res));
		// 半开连接：客户端进程被杀/断网后 close 可能迟迟不来，error 事件立即清理僵尸
		res.on("error", () => connections.delete(res));
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			"connection": "keep-alive",
		});
		res.write(": connected\n\n");
		const resumed = streamLog.resume(req?.headers?.[STREAM_CURSOR_HEADER], res);
		res.write(`data: ${JSON.stringify({ type: "hello", serverTime: Date.now(), ...protocolInfo(optionalFeatures()), stream: resumed.stream, capabilities: { eventTimeline: EVENT_TIMELINE_CAPABILITIES, turnOutline: turnOutlineCapabilityOf(ctx), fileRange: FILE_RANGE_CAPABILITIES, hold: { version: 1, onlineMs: Math.max(0, Number(config.pendingTimeoutMs ?? 120_000) || 0), offlineMs: Math.max(0, Number(config.offlineHoldMs ?? 300_000) || 0) } } })}\n\n`);
		for (const text of resumed.frames) res.write(text); // T-225: what this stream missed, in order
		connections.add(res);
		// 补发断线期间挂起的问询/审批（与 PC 端 GUI 连接时的 pending 回放一致；超 TTL 的僵尸帧先清掉）
		for (const [key, f] of pendingFrames) {
			if (Date.now() - (f.at ?? 0) > PENDING_FRAMES_TTL) {
				pendingFrames.delete(key);
				continue;
			}
			res.write(`data: ${JSON.stringify({ type: "mobile/frame", frame: f })}\n\n`);
		}
		// v2.7：连接回放各会话任务视图（与 PC 端 GUI 同源）
		for (const f of [...sessionJobsFrames(), ...phoneActions.pendingFrames(), ...agentHub.pendingFrames(req), ...turnResults.frames((frame) => agentHub.mayReplayTurnResult?.(req, frame) ?? true)]) { // T-35: a request the lock screen's Allow opened the app for
			res.write(`data: ${JSON.stringify(f)}\n\n`);
		}
	};
	const onSessionEvent = (session, event) => {
		if (isLiveTimelineRecord(event)) {
			broadcast({ type: "session/event", sessionId: session.id, event: phoneTimelineEvent(event) });
		}
		// 会话有动静 = 标题可能变化：使该会话的标题缓存失效（活跃会话本就实时取标题，
		// 休眠会话不受影响——它没有实时事件流）
		titleCache.delete(session.id); usageHistory.observe(session, event); // T-135
		// v3.1.2(悬浮球反馈)：标题异步生成晚到——落地后回写刷新该会话既有通知的标题
		if (event.type === "session/title" && typeof event.data?.title === "string" && event.data.title !== "") {
			let changed = false;
			for (const n of notifStore.values()) {
				if (n.sessionId === session.id && n.title !== event.data.title) {
					n.title = event.data.title;
					changed = true;
				}
			}
			if (changed) broadcast({ type: "notifications/changed" });
		}
		// 任意会话事件都算活跃（旧版 App 的 lastActivity 排序依据），高频 chunk 只是内存更新
		touchActivity(session.id);
		// v3.1.6（issue #14 / ADR 0013）：最新消息时间——只认**用户可见的对话消息**，
		// 工具活动、生命周期、协议元数据、系统注入都不算。这是会话列表的新排序依据。
		if (isVisibleConversationMessage(event)) touchMessageTime(session.id, event.time);
		// 长期记忆写入（T7 + T-50）：lib/memory/turn-hook.js decides at turn/end what to keep.
		memory.turns.onEvent(session, event); agentHub.dshEvent?.(session, event);
		// Local Git snapshots, file previews and context recovery require a
		// known local execution target for this turn's tools.
		const view = sessionForToolEvents(ctx, session);
		onTurnEvent(view, event);
		if (view.header.cwd) contextRestore.onEvent(view, event);
		interrupted.onEvent(view, event);
		// T-15/T-32: a message the user typed in any client is activity (break reminder, proactive
		// gates, silence decay); injected messages and subagent sessions are not (isUserActivityEvent).
		if (isUserActivityEvent(session, event)) noteUserActivity({ typed: true });
		// 上下文窗口：request/context 事件携带模型上下文大小（PC 端圆环同源数据）
		if (event.type === "request/context" && Number.isInteger(event.data?.contextWindow)) {
			contextWindowMap.set(session.id, event.data.contextWindow);
			// 实时推送：移动端圆环随每轮请求即时更新，无需重进会话
			broadcast({ type: "session/context", sessionId: session.id, contextWindow: event.data.contextWindow });
		}
		// 通知聚合（v2.7.2）：
		// - needs-answer（blocked）→ 立即通知（交互式提问不能等）
		// - completed / failed → 先暂存，等"真结束"（agent idle + 宽限 + 无 active goal）再通知；
		//   真·子代理会话（header.origin === "subagent"，DSH 0.1.1-rc.2 内核标记）是父任务的
		//   一部分，一律不通知完成/失败；**fork 出的独立会话（仅 parentSession、无 origin）
		//   是用户自己的平行对话，照常通知**（v3.0.0 修正：此前按 parentSession 判定把 fork 也抑制了）
		liveActivity.sessionEvent(session, event); if (event.type === "turn/end") { // T-36: the activity ends with this turn's result
			const reason = event.data?.reason;
			const kind = reason?.kind;
			const turn = event.data?.turn;
			let notifKind;
			let detail;
			if (kind === "completed" || kind === "max-tokens") {
				notifKind = "completed";
				detail = kind === "max-tokens"
					? `任务完成（轮次 ${turn}，max-tokens 截断）`
					: `任务完成（轮次 ${turn}）`;
			} else if (kind === "error" || kind === "interrupted" || kind === "aborted") {
				notifKind = "failed";
				detail = kind === "error" && typeof reason?.error?.message === "string"
					? `任务失败：${reason.error.message.slice(0, 120)}`
					: `任务${kind === "aborted" ? "已取消" : "失败"}（轮次 ${turn}）`;
			} else if (kind === "blocked") {
				notifKind = "needs-answer";
				detail = "agent 正在等待你的回答";
			}
			if (notifKind) {
				if (notifKind === "needs-answer") {
					// review M2：与审批/提问帧桥共用时间窗去重，同一事件不双发
					notifyNeedsAnswer(session.id, detail);
					// 等回答期间不应再发"完成/失败"：清掉该会话待定结果
					cancelDone(session.id);
				} else if (session.header?.origin === "subagent" || sideQuestionForks().has(session.id)) { // T-357: nor a side question
					// 真·子代理会话：不通知（它是父任务的一部分，父任务结束才通知）；
					// fork 会话无 origin 标记 → 走正常通知（v3.0.0 修正）
					cancelDone(session.id);
				} else {
					armDone(session.id, notifKind, detail);
				}
			}
		} else if (event.type === "turn/start") {
			// 新一轮开始 = 上一轮结果作废（宽限判定一并取消）
			cancelDone(session.id);
		}
	};
	const onAgentStatus = (payload) => {
		// v2.7.2：帧补 sessionId（去 "session:" 前缀）与 child 标志，供悬浮球渲染/过滤
		const agentSession = payload.agent?.session;
		const sessionId = agentSessionId(payload.agent);
		broadcast({
			type: "agent/status",
			sessionId,
			agentId: payload.agent?.id ?? "", // review：payload.agent 可能缺失（防御）
			status: payload.status,
			// v3.0.0：child 判定对齐内核——仅 origin === "subagent" 是真子代理
			// （fork 出的独立会话也有 parentSession 但无 origin，应为正常主会话处理）
			child: agentSession?.header?.origin === "subagent",
		});
		// 恢复运行 = 宽限判定作废（防御：正常情况下 turn/start 已处理）
		if (payload.status === "running" && sessionId) cancelDone(sessionId);
		// v3.0.0（方案 A）：agent 真正空闲（整个任务/目标结束）→ 释放持存的排队消息
		if (payload.status === "idle" && sessionId) {
			if (turnCheckpoints.isRunning(sessionId)) turnCheckpoints.forgetSession(sessionId);
			releaseHeld(sessionId);
		}
		liveActivity.refresh(); keepAwake.update(); // T-36, T-106
	};

	// ── HTTP 处理器 ─────────────────────────────────────────────
	const serveQr = async (req, res, url) => {
		if (requireGet(req.method, res)) return;
		// v2.6.0：与 qr-config 同策略——仅电脑本机可访问（桌面设置页本就要求 loopback 才能拉到数据）
		if (!hostAllowed(req)) {
			error(res, 403, "host-not-allowed");
			return;
		}
		const gate = localDesktopGate(req);
		if (!gate.ok) {
			error(res, 403, gate.code, gate.detail);
			return;
		}
		const text = url.searchParams.get("text");
		if (!text) {
			error(res, 400, "bad-request", "missing ?text=");
			return;
		}
		try {
			// v2.7.2 review：serveQr 直写路径也挂 error noop（异步生成期间客户端断开 →
			// 对已销毁响应 writeHead/end emit 'error' 无监听会崩进程，与 sendJson 同款守卫）
			guardRes(res);
			const buffer = await QRCode.toBuffer(text, { width: 512, margin: 1, errorCorrectionLevel: "M" });
			res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store", "connection": "close" });
			res.end(buffer);
		} catch {
			error(res, 400, "bad-request", "qr encode failed");
		}
	};

	/** T-51: every DSH call goes through the public gateway contract, see createHostGateway in ./rpc-adapter.js. */
	const hostGateway = createHostGateway(ctx);
	ctx.effect(() => () => hostGateway.dispose());
	/** 手机 API 方法 → 内核 Remote 端点（改名 / 载荷适配见 ./rpc-adapter.js）。 */
	const apiRpc = async (method, payload) => {
		const endpoint = RPC_ENDPOINT_RENAMES[method] ?? method.replace(".", "/");
		const adapted = RPC_PAYLOAD_ADAPTER[method]?.(payload) ?? { request: payload };
		if (!RPC_STREAM_METHODS.has(method)) return invokeRpc(hostGateway, method, adapted);
		// 基线流（session/control 等）：首帧即基线快照，取完即断
		const abort = new AbortController();
		const stream = await hostGateway.stream(endpoint, adapted, { signal: abort.signal });
		const first = await stream[Symbol.asyncIterator]().next();
		abort.abort();
		return first?.value;
	};
	/** 用户消息 content blocks → 预览文本（队列视图显示用；对齐 PC 端 previewOf 语义）。 */
	const messageTextOf = (msg) => {
		const blocks = msg?.content;
		if (!Array.isArray(blocks)) return "";
		return blocks
			.map((b) => (b && typeof b === "object" && b.type === "text" && typeof b.text === "string" ? stripConversationReferences(b.text) : ""))
			.filter((t) => t !== "")
			.join(" ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 200);
	};
	// ── Phase 0 收敛 helper（统一散落各处的重复写法） ──
	/** 会话/agent id 归一（去 "session:" 前缀）。 */
	const agentSessionId = (agent) => agent?.session?.id ?? String(agent?.id ?? "").replace(/^session:/, "");
	/** 回环地址判定。 */
	const isLoopback = (remote) => remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
	/** 限流/本机判定的**有效来源 IP**（v3.1.5 S9）：回环连接优先采信桥写入的内部头
	 *  （nonce 校验见 CLIENT_IP_HEADER）；其余一律用 socket 来源。
	 *  注意用它替代裸 `req.socket.remoteAddress` 做"是否本机"判定时，桥后的 LAN 请求
	 *  会被正确识别为非本机（socket 是回环，但真实来源在头里）。 */
	const clientIpOf = (req) => {
		const remote = String(req.socket?.remoteAddress ?? "");
		if (!isLoopback(remote)) return remote;
		const raw = req.headers?.[CLIENT_IP_HEADER];
		const value = Array.isArray(raw) ? raw[0] : raw;
		if (typeof value !== "string" || value === "") return remote;
		const sep = value.indexOf("|");
		if (sep <= 0 || value.slice(0, sep) !== bridgeIpToken) return remote; // nonce 不符：本机伪造，忽略
		const forwarded = value.slice(sep + 1).trim();
		return forwarded === "" ? remote : forwarded;
	};
	/** T-379: did the LAN bridge forward this request? Only the bridge can write its in-memory nonce into the header. */
	const viaLanBridge = (req) => {
		if (!isLoopback(String(req.socket?.remoteAddress ?? ""))) return false;
		const raw = req.headers?.[CLIENT_IP_HEADER];
		const value = Array.isArray(raw) ? raw[0] : raw;
		return typeof value === "string" && value.indexOf("|") > 0 && value.slice(0, value.indexOf("|")) === bridgeIpToken;
	};
	/** 反向代理/隧道客户端会加上的来源头；出现任意一个 = 请求不是桌面 GUI 直连。 */
	const PROXY_HEADERS = [
		"x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "x-forwarded-server",
		"forwarded", "x-real-ip", "via", "x-original-forwarded-for", "x-client-ip", "true-client-ip", "cf-connecting-ip",
	];
	const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1"]);
	/**
	 * 「只给电脑本机桌面 GUI」端点（`/qr-config`、`/qr.png`、`/dev/approval-test`）的统一闸门。
	 *
	 * 旧判据只看 TCP 对端是不是 127.0.0.1——对端是「代理」而不是「真实客户端」时恒真：
	 * 本机的 Caddy/nginx/frpc/cloudflared/`tailscale serve`/socat 都从 127.0.0.1 回连本服务，
	 * 外网请求经它们转进来就被当成本机，无需口令即可取走 authToken（= 控制 agent）。
	 * 现在要求同时满足：
	 *   ① TCP 对端 **且** 有效来源 IP（`clientIpOf`，识别 LAN 桥）都是回环；
	 *   ② Host 头主机名是回环名（127.0.0.1 / localhost / ::1）——挡住「保留了 LAN IP/中继域名 Host」的反代；
	 *   ③ 没有任何代理来源头（`PROXY_HEADERS`）——挡住 Caddy/frp-http/cloudflared 等会加头的代理；
	 *   ④ 不是浏览器跨站请求（Sec-Fetch-Site）、Origin/Referer（若有）也是回环主机；
	 *   ⑤ 已配置 `trustedHosts`（中继形态）时默认整体关闭（`qrConfigBehindRelay`）。
	 * 剩余风险：②③ 能被「裸 TCP 隧道里的攻击者」自己伪造（头是他写的），所以 ⑤ 才是兜底；
	 * 推荐拓扑是让隧道/反代指向 LAN 桥端口——桥永远不转发这些端点（见 docs/CONSOLIDATED-DOCUMENTATION.en.md Part 04 §3b）。
	 */
	const localDesktopGate = (req, { relayGuard = true } = {}) => {
		const socketPeer = String(req.socket?.remoteAddress ?? "");
		if (!isLoopback(socketPeer) || !isLoopback(clientIpOf(req))) {
			return { ok: false, code: "loopback-only", detail: "仅电脑本机可访问" };
		}
		// T-379: a request the LAN bridge forwarded is never this computer's desktop, whatever its peer address: the
		// bridge rewrote Host and removed the forwarding headers the checks below look for.
		if (viaLanBridge(req)) return { ok: false, code: "loopback-only", detail: "仅电脑本机可访问（经局域网桥转发）" };
		if (!LOOPBACK_NAMES.has(hostnameOf(req.headers.host))) {
			return { ok: false, code: "loopback-only", detail: "仅电脑本机可访问（Host 必须是回环地址）" };
		}
		if (PROXY_HEADERS.some((h) => req.headers[h] !== undefined)) {
			return { ok: false, code: "loopback-only", detail: "仅电脑本机可访问（检测到代理转发头）" };
		}
		const site = String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase();
		if (site === "cross-site" || site === "same-site") {
			return { ok: false, code: "cross-site-blocked", detail: "跨站请求被拒绝" };
		}
		const source = String(req.headers.origin ?? req.headers.referer ?? "").trim();
		if (source !== "") {
			let sourceHost;
			try {
				sourceHost = hostnameOf(new URL(source).hostname);
			} catch {
				sourceHost = undefined;
			}
			if (sourceHost === undefined || !LOOPBACK_NAMES.has(sourceHost)) {
				return { ok: false, code: "cross-site-blocked", detail: "跨站请求被拒绝" };
			}
		}
		if (relayGuard && config.trustedHosts.length > 0 && !config.qrConfigBehindRelay) {
			return {
				ok: false,
				code: "qr-config-disabled",
				detail: "已配置 trustedHosts（中继形态），二维码端点默认关闭；请从 cordis.patch.yml 取口令手动输入，或在确认安全后设置 qrConfigBehindRelay: true",
			};
		}
		return { ok: true };
	};
	/** 首个 root agent（无 root 时退回任意 agent）。T-01: roots() is gone from DSH 0.2.2-rc.2, see firstRootAgent. */
	const firstAgent = (agents) => firstRootAgent(agents) ?? (typeof agents?.list === "function" ? agents.list()[0] : undefined);
	/** 会话短码（统一格式：前 8 + … + 后 4；短 id 原样）。 */
	const shortSessionId = (id) => (id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);
	/** 通知标题：会话标题兜底短码。 */
	const notifyTitle = (sessionId, session) => sessionTitleOf(session) ?? shortSessionId(sessionId);
	/**
	 * 枚举**休眠/归档**父会话的子代理会话（v3.1.6 / issue #14 US35）。
	 *
	 * 内核 `subagent.list` RPC 要求父 agent 活跃；而父会话归档或休眠时它在内存里没有
	 * agent 实例，于是入口会整体消失。但「父 agent 不活跃」不等于「会话不存在」——
	 * 这里直接按**直接父会话关系**从持久化语料里枚举，不依赖任何活跃 agent。
	 *
	 * 判定只认 `origin === "subagent"`：用户主动 fork 的会话只有 `parentSession`
	 * 而没有 `origin`，它不是子代理会话（ADR 0013）。嵌套子代理天然成立——
	 * 子代理自己的 `parentSession` 指向它的直接父会话。
	 *
	 * @returns `{ parentExists, entries }`；持久化语料不可读时返回 `null`（调用方保持 404，不假报存在）。
	 */
	const listPersistedSubagents = async (parentSessionId, signal) => {
		// 同一个 startedAt 服务两个预算：枚举用枚举预算、标题折叠用标题预算（issue #27）。
		const budgetStartedAt = performance.now();
		const query = ctx.get("sessionQuery");
		if (!query?.listSessions) return null;
		const enumeration = await enumerateSessionsShared(query, signal);
		if (!enumeration.ok) {
			// 取消与"读不到"由调用方保持既有处理；超时则明确报错，不能伪装成 404。
			if (signal?.aborted) return null;
			return enumeration.timedOut ? { timedOut: true } : null;
		}
		const records = enumeration.records;
		if (!Array.isArray(records)) return null;
		const headerOf = (r) => (ctx.get("sessions")?.get(r?.header?.id)?.header ?? r?.header);
		const parentExists = records.some((r) => r?.header?.id === parentSessionId);
		const children = records.filter((r) => {
			const h = headerOf(r);
			return h?.origin === "subagent" && h?.parentSession === parentSessionId;
		});
		// 与 /sessions 共用 revision 缓存、请求预算和 single-flight；预算外的工作仅在
		// 请求仍连接时转为后台预热，不让休眠子代理标题阻塞面板响应。
		const needTitle = children.filter((r) => r?.header?.id);
		const titleMap = await resolveSessionTitles(
			needTitle.map((r) => r.header.id),
			signal,
			remainingTitleBudgetMs(budgetStartedAt),
		);
		if (signal?.aborted) return null;
		return {
			parentExists,
			// 与活跃分支保持同一顺序：createdAt 降序（最新派生在最上），等值按 id 升序。
			// query.listSessions() 的内核排序是降序，但不能依赖它——显式排序才能与
			// 活跃分支的显式 sort 保持一致（issue #17 修正两分支顺序相反的缺陷）。
			entries: children.map((r) => {
				const id = r.header.id;
				const title = titleMap.get(id) ?? firstLines.title(id); // T-386
				// createdAt 用于客户端排序（issue #17）；缺失时交由客户端回退。
				const createdAt = typeof r?.header?.createdAt === "number" ? r.header.createdAt : undefined;
				return { id, kind: "child", status: "inactive", title, ...(createdAt === undefined ? {} : { createdAt }) };
			}).sort((a, b) => {
				const ta = typeof a.createdAt === "number" ? a.createdAt : Number.NEGATIVE_INFINITY;
				const tb = typeof b.createdAt === "number" ? b.createdAt : Number.NEGATIVE_INFINITY;
				if (ta !== tb) return tb - ta;
				return String(a.id).localeCompare(String(b.id));
			}),
		};
	};
	/** 折叠会话事件的 agent 预设（agent-preset/selected，无则 undefined）。 */
	const foldAgentPreset = (session) => {
		const all = eventsOf(session);
		for (let i = all.length - 1; i >= 0; i--) {
			const event = all[i];
			if (event.type === "agent-preset/selected") return event.data?.agentPreset;
		}
		return undefined;
	};
	/** 应用权限预设（workspace-write / danger-full-access 走 preset 服务，read-only 走 sandbox 事件）。 */
	const applyPermissionPreset = (session, preset) => {
		const permissionPresets = ctx.get("permissionPresets");
		const agents = ctx.get("agents");
		const agent = agents?.get(session.id);
		if (preset === "read-only") {
			setSandboxMode(session, "read-only");
			return;
		}
		if (!permissionPresets) throw Object.assign(new Error("permission service unavailable"), { status: 503 });
		// v3.1.6(issue #19)：names / apply 是宿主**未公开**（TS-private）的成员，没有契约保证。
		// 缺失时显式报 503，而不是让 TypeError 在调用栈某处被 try/catch 吞成"按了没反应"。
		if (!Array.isArray(permissionPresets.names)) {
			throw Object.assign(new Error("permission presets unavailable on this host"), { status: 503 });
		}
		if (!permissionPresets.names.includes(preset)) throw Object.assign(new Error(`unknown permission preset "${preset}"`), { status: 400 });
		if (typeof permissionPresets.apply !== "function") {
			throw Object.assign(new Error("applying a permission preset is unavailable on this host"), { status: 503 });
		}
		const approval = ctx.get("approval");
		permissionPresets.apply(session, preset, (policy) => {
			if (approval && agent) approval.setPolicy(agent, policy);
		});
	};
	// 休眠会话读取分类与降级（v3.1.5 加固，设计取舍见 GitLab issue 7）：
	// 不再把任意读取异常吞成「404 session-not-found」——会话不存在才 404；
	// 存储损坏返回 500 session-corrupt；其它回放/读取失败返回 500 session-read-failed。
	// 已知核心缺陷降级：DSH 0.1.5-rc.x 的 SessionQueryEngine.readSession() 用
	// Session.create（新建种子路径）校验完整持久化 seeded 日志，必定抛
	// "seeded session constructor seed must equal its inherited prefix"（会话存在但
	// 打开即 404）。仅对该精确错误且 readSurface 可用时，降级读 current surface
	// 打开会话；响应必须显式标记 degraded/current-surface，不得冒充完整历史。
	// 精确错误串见模块级 SEEDED_PREFIX_ERROR_MESSAGE（唯一定义，此处不再重复字面量）。
	/** 错误文本脱敏（v3.1.5 S7）：宿主错误 message 可能带工作区路径，
	 *  日志与 HTTP 响应统一走模块级 redactPathText，避免同一件事两套实现。 */
	const failureDetail = (err) => redactPathText(err?.message ?? String(err ?? "unknown"));
	/** 删除凭据（审计 S5）：失败不再静默吞掉 —— 记日志并回传「不确定是否已删」，
	 *  让客户端能在响应里如实呈现，而不是永远 200 + keyConfigured:false。 */
	const removeCredential = async (credentials, ref) => {
		try {
			await credentials.unset(credentialRef(ref));
			return false;
		} catch (err) {
			logger.warn(`mobile-remote: 删除 ${ref} 的 API Key 失败：${failureDetail(err)}`);
			return true;
		}
	};
	const loadDormantSession = async (query, sessionId) => {
		try {
			const snapshot = await query.readSession(sessionId);
			return { ok: true, snapshot };
		} catch (err) {
			const code = err?.code;
			if (code === "SESSION_QUERY_SESSION_NOT_FOUND") return { notFound: true };
			if (code === "SESSION_QUERY_CORRUPT_SESSION") return { corrupt: true, error: err };
			// SESSION_QUERY_PERSISTENCE_FAILED 及其它未分类错误一律归入 failed →
			// 500 session-read-failed（可排查的 code 随日志记录，HTTP 响应用固定文案）。
			if (typeof err?.message === "string" && err.message.includes(SEEDED_PREFIX_ERROR_MESSAGE)
				&& typeof query.readSurface === "function") {
				try {
					const surface = await query.readSurface(sessionId);
					// 注意：readSurface 返回 current surface；若会话历史全为 log-only 类型，
					// events 可能是空数组——降级响应会带 degraded+空时间线，属预期（会话有
					// 状态但不可还原渲染），不冒充完整历史。
					return { ok: true, snapshot: surface, degraded: true };
				} catch (surfaceErr) {
					return { failed: true, error: surfaceErr };
				}
			}
			return { failed: true, error: err };
		}
	};
	/** 配置折叠关心的事件类型（model/selection、permission/preset、agent-preset/selected）。 */
	const CONFIG_EVENT_TYPES = new Set(["model/selection", "permission/preset", "agent-preset/selected"]);
	/** 读取休眠会话用于折叠配置的事件：
	 *  - 正常路径：一次 readSession() 返回完整日志；
	 *  - 已知 seeded 核心缺陷（readSession 抛前缀校验错）：改用宿主 listEvents+readEvent
	 *    按类型取最新配置事件（不依赖任何新 HTTP 路由），保留原模型/权限/Agent preset；
	 *  - 宿主无 listEvents/readEvent：返回 { degraded: true }，由调用方回退默认配置并显式标记；
	 *  - 其它错误：原样抛出，由调用方分类处理。 */
	const readDormantConfigEvents = async (query, sessionId) => {
		try {
			const snapshot = await query.readSession(sessionId);
			return { events: snapshot?.events ?? [], degraded: false };
		} catch (err) {
			const seededFailure = typeof err?.message === "string"
				&& err.message.includes(SEEDED_PREFIX_ERROR_MESSAGE);
			if (!seededFailure) throw err;
			if (typeof query.listEvents !== "function" || typeof query.readEvent !== "function") {
				return { events: [], degraded: true };
			}
			try {
				const records = await query.listEvents(sessionId);
				const latestByType = new Map();
				for (const record of records ?? []) {
					if (CONFIG_EVENT_TYPES.has(record?.type)) latestByType.set(record.type, record.seq);
				}
				const windows = await Promise.all(
					[...latestByType.values()].map((seq) => query.readEvent({ sessionId, seq, before: 0, after: 0 })),
				);
				const events = windows.map((window) => window?.target).filter(Boolean).sort((a, b) => a.seq - b.seq);
				return { events, degraded: false };
			} catch (restoreErr) {
				logger.warn?.(`mobile-remote: 休眠配置事件恢复失败（${sessionId}）：${failureDetail(restoreErr)}`);
				return { events: [], degraded: true };
			}
		}
	};
	/**
	 * 把休眠（未挂载）会话恢复成 live agent——`/send`、`/commands`(GET/POST) 共用同一条路径。
	 *
	 * v3.2.0（issue #25 真机验收）：此前只有 `/send` 会恢复休眠会话，命令端点直接
	 * `agents.get()` → 未命中就 404。用户在旧会话（App 会列出全部持久化会话）里点命令，
	 * 只会看到「命令列表加载失败：session not found: …」，表现为"命令不能用"。
	 *
	 * 为什么必须带折叠出来的模型：`agents.resume` 会**真的挂载** agent；若用默认模型挂载，
	 * 后续 `/send` 因 `target` 已存在而跳过折叠，会把该会话的模型静默降级。
	 *
	 * @returns {Promise<{agent: any, configDegraded: boolean}|null>} 恢复失败返回 null（调用方落 404）
	 */
	const resumeDormantAgent = async (sessionId) => {
		const agents = ctx.get("agents");
		const presets = ctx.get("agentPresets");
		const query = ctx.get("sessionQuery");
		let folded = {};
		let configDegraded = false;
		if (query?.readSession) {
			try {
				const result = await readDormantConfigEvents(query, sessionId);
				folded = foldFromEvents(result?.events ?? []);
				configDegraded = result?.degraded === true;
			} catch (err) {
				configDegraded = true;
				logger.warn?.(`mobile-remote: 休眠配置折叠失败（${sessionId}）：${err?.code ?? failureDetail(err)}，使用默认配置继续恢复`);
			}
		}
		try {
			const preset = folded.agentPreset ?? presets?.defaultId ?? "standard";
			let setup;
			if (presets && typeof presets.mount === "function") {
				const composed = await presets.resolve(preset);
				setup = async (agentCtx) => { await presets.mount(agentCtx, composed.id); };
			}
			const handle = await agents.resume({
				resumeSessionId: sessionId,
				...(folded.model ? { agentOptions: { provider: folded.provider ?? "deepseek-official", model: folded.model, ...(folded.reasoningEffort ? { reasoningEffort: folded.reasoningEffort } : {}) } } : {}),
				...(setup ? { setup } : {}),
			});
			const agent = handle?.agent ?? agents.get(sessionId);
			return agent ? { agent, configDegraded } : null;
		} catch (err) {
			logger.warn?.(`mobile-remote: 休眠会话恢复失败（${sessionId}）：${err?.message ?? err}`);
			return null;
		}
	};
	/** 读取一个会话的当前配置（模型/推理/权限/预设），失败字段降级为 undefined。 */
	const readSessionConfig = async (sessionId) => {
		const config = { model: undefined, provider: undefined, reasoningEffort: undefined, permissionPreset: undefined, agentPreset: undefined };
		const sessions = ctx.get("sessions");
		const session = sessions?.get(sessionId);
		try {
			const control = await apiRpc("session.control", {});
			// next 是内核给下一次请求的权威选择；lastUsed 可能是切换模型前的一轮。
			const next = projectionOf(control, sessionId)?.modelSelection?.next;
			config.model = next?.model;
			config.provider = next?.provider;
			config.reasoningEffort = next?.reasoningEffort;
		} catch (err) {
			logger.warn(`mobile-remote: session.control RPC failed: ${err?.message ?? err}`);
		}
		if (session) {
			const permissionPresets = ctx.get("permissionPresets");
			try {
				// v3.1.2：0.1.2 起 current() 接收 session 对象（遍历 snapshotEvents），不再接受事件数组
				config.permissionPreset = permissionPresets?.current(session);
			} catch {
				// 保持 undefined
			}
			config.agentPreset = foldAgentPreset(session);
		} else {
			// v3.1.2：休眠会话（持久化未激活）——从日志折叠配置，修复重启后
			// 聊天页"模型/权限"标签为空的问题；seeded 核心缺陷时用
			// listEvents/readEvent 恢复配置事件（readDormantConfigEvents）
			try {
				const query = ctx.get("sessionQuery");
				if (query?.readSession) {
					const { events } = await readDormantConfigEvents(query, sessionId);
					Object.assign(config, foldFromEvents(events ?? []));
				}
			} catch (err) {
				// 折叠配置失败保持 undefined（聊天页用默认配置展示），但记录诊断，
				// 不再完全静默（区分不存在/损坏/读取失败见 loadDormantSession）
				logger.warn?.(`mobile-remote: 休眠会话配置折叠失败（${sessionId}）：${err?.code ?? failureDetail(err)}`);
			}
		}
		return config;
	};

	// issue #25 性能前置实测（2026-10-09）：3 路并发冷折叠 wall 3.3 s / 三者之和 4.5 s、
	// RSS 峰值 831 MB——代价近似叠加且吃内存。故端点侧把冷折叠**串行化（并发 1）**：
	// 打开会话的 App 一次只问一个 sessionId，排队代价可忽略，换来宿主内存与延迟可控。
	// 队列有界 + 截止时间从请求到达时算起（issue #25 评审 P1）：见 createTurnOutlineQueue。
	const turnOutlineQueue = createTurnOutlineQueue();

	// T-53: the route groups of handleApi live in lib/routes/*.js. They read this plugin's state through
	// these getters (late-bound: some of it is declared further down, and `let`s change at runtime).
	agentHub.receipts = { sendReceipts, pruneReceipts, persistReceipts, receiptKeyOf };
	const routeDeps = {
		streamLog,
		get disposed() { return disposed; },
		contextRestore, translationCache, interrupted,
		get DROP_RESPONSE_HOOK() { return DROP_RESPONSE_HOOK; }, wristSeen, // T-107: one id set for live and relay wrist replies
		get NOTIF_MAX() { return NOTIF_MAX; },
		get RECEIPT_TTL() { return RECEIPT_TTL; },
		get accountUsageCache() { return accountUsageCache; },
		set accountUsageCache(v) { accountUsageCache = v; },
		get accountUsageInFlight() { return accountUsageInFlight; },
		set accountUsageInFlight(v) { accountUsageInFlight = v; },
		get accountUsageLastForcedAt() { return accountUsageLastForcedAt; },
		set accountUsageLastForcedAt(v) { accountUsageLastForcedAt = v; },
		get actionEntries() { return actionEntries; },
		get activityMap() { return activityMap; },
		get agentSessionId() { return agentSessionId; },
		get apiRpc() { return apiRpc; },
		get applyPermissionPreset() { return applyPermissionPreset; },
		get approvalMode() { return approvalMode; },
		get assistantPrefs() { return assistantPrefs; },
		get personaCards() { return personaCards; },
		get authEnabled() { return authEnabled; },
		get balanceCache() { return balanceCache; },
		set balanceCache(v) { balanceCache = v; },
		get basePath() { return basePath; },
		get bodyError() { return bodyError; },
		get broadcast() { return broadcast; },
		get broadcastQueue() { return broadcastQueue; },
		get cachedOwnerPeer() { return hostGateway.peer; },
		get catalogCache() { return catalogCache; },
		set catalogCache(v) { catalogCache = v; },
		get config() { return config; },
		get connect() { return connect; },
		get connections() { return connections; },
		get contextWindowMap() { return contextWindowMap; },
		get coreArchivedIds() { return coreArchivedIds; },
		get corpusIds() { return corpusIds; },
		get corpusObservedAt() { return corpusObservedAt; },
		set corpusObservedAt(v) { corpusObservedAt = v; },
		get ctx() { return ctx; },
		get dropConn() { return dropConn; },
		get enumerateSessionsShared() { return enumerateSessionsShared; },
		get error() { return error; },
		get eventBySeq() { return eventBySeq; },
		get eventsCapable() { return eventsCapable; },
		get eventsOf() { return eventsOf; },
		get failureDetail() { return failureDetail; },
		get finishApproval() { return finishApproval; },
		get finishQuestion() { return finishQuestion; },
		get firstAgent() { return firstAgent; },
		get gatewayPeer() { return hostGateway.ownerPeer; },
		get hostGateway() { return hostGateway; },
		get getMemoryStore() { return memory.getBackupStore; },
		get gitRead() { return gitRead; },
		get handleMemory() { return memory.handleMemory; }, get handleCompanions() { return memory.handleCompanions; },
		get handlePersona() { return handlePersona; },
		get handleReminders() { return handleReminders; },
		get heldContentOf() { return heldContentOf; },
		get heldOf() { return heldOf; },
		get heldQueue() { return heldQueue; },
		get ipv4Addresses() { return ipv4Addresses; },
		get jobViews() { return jobViews; },
		get keepAwake() { return keepAwake; }, get quota() { return quota; }, get usageHistory() { return usageHistory; }, get templateSync() { return templateSync; },
		get lanBridgeListening() { return lanBridgeListening; },
		set lanBridgeListening(v) { lanBridgeListening = v; },
		get lanEnabled() { return lanEnabled; },
		get lanHost() { return lanHost; },
		get lanNoiseUrls() { return lanNoiseUrls; },
		get lanPort() { return lanPort; },
		get lastTypedAt() { return lastTypedAt; },
		set lastTypedAt(v) { lastTypedAt = v; },
		get listPersistedSubagents() { return listPersistedSubagents; },
		get loadDormantSession() { return loadDormantSession; },
		get localDesktopGate() { return localDesktopGate; },
		get messageTimeMap() { return messageTimeMap; },
		get mobileActions() { return mobileActions; },
		get name() { return name; },
		get newsCursor() { return newsCursor; },
		set newsCursor(v) { newsCursor = v; },
		get noteUserActivity() { return noteUserActivity; },
		get notifStore() { return notifStore; },
		get openRetiredRoom() { return openRetiredRoom; },
		get pendingApprovals() { return pendingApprovals; },
		get pendingFrames() { return pendingFrames; },
		get pendingQuestions() { return pendingQuestions; },
		get persistHeld() { return persistHeld; },
		get persistReceipts() { return persistReceipts; },
		get phoneActions() { return phoneActions; }, get screenControl() { return screenControl; }, get optionalFeatures() { return optionalFeatures; }, get liveActivity() { return liveActivity; }, get phonePush() { return phonePush; },
		get pluginVersion() { return pluginVersion; }, logSummary, // T-200
		get toolbox() { return toolbox; }, get agentHub() { return agentHub; },
		get presenceState() { return presenceState; },
		set presenceState(v) { presenceState = v; },
		get privateFirst() { return privateFirst; },
		get proactive() { return proactive; },
		get proactiveIdleMs() { return proactiveIdleMs; },
		get promptImage() { return promptImage; },
		get protectedPathError() { return protectedPathError; },
		get pruneReceipts() { return pruneReceipts; },
		get pushStatus() { return pushStatus; },
		get pushTracked() { return pushTracked; },
		get questionCancelledError() { return questionCancelledError; },
		get queueRowsOf() { return queueRowsOf; },
		get quietHoursConfigProblem() { return quietHoursConfigProblem; },
		get readIds() { return readIds; },
		get readJson() { return readJson; },
    get uploads() { return uploads; },
		get readSessionConfig() { return readSessionConfig; },
		get receiptKeyOf() { return receiptKeyOf; },
		get relay() { return relay; },
		set relay(v) { relay = v; },
		get relayPeerOf() { return relayPeerOf; },
		get isComputerDevice() { return isComputerDevice; }, clientIpOf,
		get answerWristQuestion() { return answerWristQuestion; },
		get remainingTitleBudgetMs() { return remainingTitleBudgetMs; },
		get removeCredential() { return removeCredential; },
		get resolveSessionTitles() { return resolveSessionTitles; },
		get resumeDormantAgent() { return resumeDormantAgent; },
		get returned() { return returned; },
		set returned(v) { returned = v; },
		get runtimeForm() { return runtimeForm; },
		get runtimeMetrics() { return runtimeMetrics; },
		get scheduleMessageBackfill() { return scheduleMessageBackfill; },
		get scheduleReadPersist() { return scheduleReadPersist; },
		get sendReceipts() { return sendReceipts; },
		get sessionTitleOf() { return sessionTitleOf; },
		get shortSessionId() { return shortSessionId; },
		get untitledSessionTitle() { return firstLines.title; },
		get wantsFirstLine() { return firstLines.wants; },
		get todosView() { return todosView; },
		get tokenInfo() { return tokenInfo; },
		get touchActivity() { return touchActivity; },
		get turnOutlineQueue() { return turnOutlineQueue; },
		get unarchiveCore() { return unarchiveCore; },
	};
	agentHub.enterWork = () => enterWork(routeDeps, "/agents/send", "POST"); agentHub.routeDeps = routeDeps; // T-390

	const handleApi = async (req, res, url, rest) => {
		if (!hostAllowed(req)) {
			error(res, 403, "host-not-allowed");
			return;
		}
		const method = req.method;
		if (rest.startsWith("/transfer-wire/")) return handleTransferWire(routeDeps, req, res, url, rest, method); // T-245, token-free
		// 只给电脑桌面 GUI 的端点（qr-config、relay 管理）：豁免口令（桌面没有口令），改由 localDesktopGate 把关。
		const desktopOnlyRest = rest === "/qr-config" || rest.startsWith("/agent-hub/") || rest.startsWith("/relay/"); // keep in step with isDesktopOnlyApiPath
		if (desktopOnlyRest && rest !== "/qr-config" && method !== "GET" && method !== "HEAD" && crossSiteBlocked(req)) {
			error(res, 403, "cross-site-blocked", "跨站请求被拒绝：请从 App 或桌面端发起");
			return;
		}
		// v2.6.0：口令启用时叠加登录限流——失败按来源 IP 计数，成功即重置。
		if (!desktopOnlyRest) {
			// v3.1.5 S3：非 GET/HEAD 的跨站请求直接拒。Host 白名单只能挡"域名解析到本机"，
			// 挡不住"用户在同机浏览器打开恶意页面"（那种请求 Host 就是 127.0.0.1）；认证未启用
			// （authToken 默认空）时，这条是唯一现实入口。详见 crossSiteBlocked。
			if (method !== "GET" && method !== "HEAD" && crossSiteBlocked(req)) {
				error(res, 403, "cross-site-blocked", "跨站请求被拒绝：请从 App 或桌面端发起");
				return;
			}
			if (authEnabled) {
				// v3.1.5 S9：经 LAN 桥转发的请求，socket 恒为回环——必须用有效来源 IP 计数，
				// 否则所有手机共用一个限流桶（他人失败 10 次就能把合法用户锁在 429 之外）。
				const ip = clientIpOf(req);
				// D44 / T-127: a token-bearing request from another device that did not come through a Noise session (relay or
				// /v1/lan) carries the token in clear. Refused before the token is checked, so it is never accepted or confirmed.
				if (relayPeerOf(req) === null && !isLoopback(ip)) return error(res, 403, "lan-encrypted-required", PLAIN_REFUSED_DETAIL);
				if (rateBlocked(ip)) {
					sendJson(
						res,
						429,
						{ error: "rate-limited", detail: "尝试次数过多，请稍后再试" },
						{ "retry-after": String(Math.ceil(rateLimitCfg.blockMs / 1000)) }
					);
					return;
				}
				if (!authorized(req)) {
					rateFail(ip);
					error(res, 401, "auth-required", "访问口令未通过验证");
					return;
				}
				rateReset(ip);
			} else {
				// T-03 (E6): auth is off only when the server is loopback-only (effectiveAuthSetting),
				// so anything that is not plainly this computer means that assumption broke: another
				// device, a tunnel or reverse proxy (ngrok/cloudflared/Caddy arrive from 127.0.0.1 but
				// add forwarding headers or keep a public Host), a cross-site page. Same checks as the
				// desktop-only endpoints. Fail closed instead of serving it without a token.
				const local = localDesktopGate(req, { relayGuard: false });
				if (!local.ok) {
					error(res, 401, "auth-required", `访问口令未启用，只接受本机请求 / authentication is off, so only this computer may connect (${local.detail})`);
					return;
				}
			}
			// T-15: an authenticated write from the phone is client activity for the break reminder.
			// Reads are left out: the app polls and reconnects in the background on its own.
			// A-20: /assistant counts only when it changed something (the app re-syncs it on every
			// reconnect); /presence decides for itself (see there).
			if ((method !== "GET" && method !== "HEAD") && rest !== "/presence" && rest !== "/assistant") noteUserActivity();
		}
		if (isComputerDevice(req) && !computerMayAsk(method, rest, url, routeDeps, req)) return error(res, 403, "device-not-allowed", "only a paired phone may do this");
		const leave = enterWork(routeDeps, rest, method);
		if (!leave) return error(res, 409, "update-running");
		try {
			if (await runRouteGroups(ROUTE_GROUPS, routeDeps, req, res, url, rest, method)) return;
		} finally { leave(); }

		error(res, 404, "not-found");
	};

	// ── 问询/审批 answerer（v3.1.2 → v3.1.3：issue #9 双端呈现 + 可配置策略）────────
	// 0.1.2 移除了 apiProxy（旧帧桥在桌面 2.0.5 下静默失效，手机永远收不到审批卡）；
	// 内核改为 Agent 作用域 Cordis 瀑布：approval/request、user-questions/request
	// 均可由监听方应答（无应答 → unavailable，fail-close）。
	//
	// issue #9（手机 App 在线时桌面端不再弹审批/问询）：v3.1.2 的 answerer 以
	// { prepend: true, global: true } 排在内核"转发桌面 GUI"的监听之前，手机在线即接管
	// 且不调用 next() → 下游转发监听不执行 → PC 端永远不弹，手机独占与桌面呈现互斥。
	// Cordis 瀑布是单链单返回值，一个"监听内联完成"的 answerer 无法两端同显；但 0.1.2
	// 内核的桌面弹卡并不在瀑布监听内联完成：dsh-api-remotes 把瀑布继续转成 typertGateway
	// 的 $events 远程事件——每个 $events 客户端（桌面 GUI 是其一）都收到同一事件副本，
	// 任一客户端先回 $events/result 即结算，其余客户端收 cancel 帧自动收卡
	// （@deepseek-ai/dsh-api-gateway：startRemoteEvent → deliverRemoteEvent →
	// receiveRemoteEventResult/settleRemoteEvent → finishRemoteEvent）。因此瀑布监听者只要
	// 不抢先消费（next() 放行），审批/问询就会广播给桌面 GUI 与本插件各自的 $events
	// 客户端——本插件在 both 模式下再挂一个进程内客户端，即可恢复 v3.1.1 帧桥
	// "两端同显、任一端先答即生效"（另一端的卡由结算 cancel 帧自动收起）。
	//
	// config.approvalMode（schema 见上，配置于 cordis.patch.yml）：
	//   both（默认）—— 桌面 GUI 与手机同时收到待办，先答生效（需网关 $events 通道，
	//     旧宿主自动降级 mobile 并记录日志）；手机在场时超时 fail-close（120s）。
	//   mobile —— v3.1.2 行为：手机在线即由手机独占应答，离线 next() 交桌面 GUI。
	//   desktop —— 一律 next() 交桌面 GUI（手机不弹审批/问询卡），适合常驻电脑前。
	const approvalMode = config.approvalMode ?? "both";
	/** 手机待办超时 fail-close（默认沿用 120s；v3.2.4 / issue #55 起可配）。 */
	const PENDING_TIMEOUT_MS = Math.max(0, Number(config.pendingTimeoutMs ?? 120_000) || 0);
	/** 手机离线时仍接管审批/问询的等待上限（修复：离线交桌面导致内核悬挂）。 */
	const OFFLINE_HOLD_MS = Math.max(0, Number(config.offlineHoldMs ?? 300_000) || 0);
	/** 审批/问询推送的宽限期（0 = 立即推）。 */
	const APPROVAL_PUSH_GRACE_MS = Math.max(0, Number(config.pushApprovalGraceMs ?? 5_000) || 0);
	/** 手机离线时是否同时放行桌面 GUI（双端呈现，先答者生效）。 */
	const offlineAlsoDesktop = config.offlineAlsoDesktop !== false;
	const pendingApprovals = new Map(); // phoneApprovalId -> { phoneId, sessionId, rpcId, timer, settle(outcome) }
	const pendingQuestions = new Map(); // phoneQuestionId -> { phoneId, sessionId, rpcId, timer, settle(value) }
	/**
	 * 手机离线时的待答条目寿命（v3.1.4，issue #14）。
	 * 无手机在线时，条目 + 回放帧只是"等手机回来再答"的记录：到期**成对清理**且**不结算**，
	 * 既不给桌面端流程添乱，也不会留下"点了没反应"的死卡（条目没了帧还在）。
	 */
	const OFFLINE_PENDING_TTL_MS = 30 * 60_000;
	/**
	 * 待答帧的回放存储读写（v3.1.4，issue #14 Bug2）。
	 * 键以 phoneId 为主（与 /respond 结算同源），并兼容 rpcId 形态的旧键；
	 * 写入与清理必须**成对**（报告人提醒：只修写入会出现反复回放的"幽灵审批卡"）。
	 */
	const askReplayKeys = (prefix, entry) =>
		[`${prefix}:${entry.phoneId}`, `${prefix}:${entry.rpcId}`].filter((key) => !key.endsWith(":"));
	const putAskReplay = (prefix, entry, frame) => pendingFrameSet(`${prefix}:${entry.phoneId}`, frame);
	const dropAskReplay = (prefix, entry) => {
		for (const key of askReplayKeys(prefix, entry)) pendingFrames.delete(key);
	};
	/** $events 进程内客户端就绪态（both 双端呈现的传输前提；事件按发生时刻实时判定）。 */
	const eventsState = { ready: false, clientId: "", peer: null };
	let eventsAbort = null; // AbortController：插件卸载时断开 $events 流
	const eventsCapable = () => eventsState.ready && eventsAbort !== null && !eventsAbort.signal.aborted;
	/**
	 * v3.1.5（PR #11 P0）：问询取消/超时的稳定 rejection（内核按 UserQuestionError 还原）。
	 * 形状必须能被内核两道解析认下：网关 `parseRemoteEventRejection`
	 * （@deepseek-ai/dsh-api-gateway/lib/index.js:158-166：只允许 name/message + 可选 code/details）
	 * 与 `restoreUserQuestionError`（@deepseek-ai/dsh-user-questions/lib/index.js:26-29：
	 * name === "UserQuestionError" + string message/code）。本地接管路径直接把该 Error 抛给瀑布，
	 * 内核同样按 record 形态还原。
	 */
	const questionCancelledError = (message = "the user cancelled ask_user_question", code = "ASK_CANCELLED") => {
		const error = new Error(message);
		error.name = "UserQuestionError";
		error.code = code;
		return error;
	};
	/** 结算回执：与浏览器 GUI 完全相同的 $events/result 通道（T-51：经 connection 的共享 /api 处理器，由网关拦截解析）。 */
	const postEventsOutcome = async (eventId, outcome, what) => {
		try {
			if (!eventsState.clientId) return false;
			const full = await hostGateway.answerEvent({ clientId: eventsState.clientId, eventId, outcome }, eventsState.peer);
			if (full?.ok !== true) {
				logger.warn?.(`mobile-remote: $events/result ${what}失败（${eventId} → ${full?.error?.code ?? "unknown"}）`);
				return false;
			}
			return true;
		} catch (err) {
			logger.warn?.(`mobile-remote: $events/result ${what}异常（${eventId}）：${err?.message ?? err}`);
			return false;
		}
	};
	const postEventsValue = (eventId, value) => postEventsOutcome(eventId, { kind: "result", value }, "结算");
	/**
	 * v3.1.5（PR #11 P0）：问询的"取消/超时/对端已答"必须走 rejection，**不能**再送
	 * `{ kind: "result", value: null }`。网关 `parseRemoteEventResult` 接受 null
	 * （@deepseek-ai/dsh-api-gateway/lib/index.js:33-40），此值会原样成为
	 * `ctx.userQuestions.ask()` 的返回值（api-remotes forwardWaterfall 的 result 分支，
	 * 见 lib/index.js:189-195），而 `dsh-user-questions` 对返回值零校验、内核
	 * `dsh-tool-ask-user` 紧接着读 `.answers`（lib/index.js:107）→ 抛 TypeError。
	 * rejected 则由网关还原成 UserQuestionError（ASK_CANCELLED），是内核识别的干净语义。
	 */
	const postEventsRejection = async (eventId, reason) => {
		const name = typeof reason?.name === "string" && reason.name !== "" ? reason.name : "UserQuestionError";
		const message = typeof reason?.message === "string" && reason.message !== ""
			? reason.message
			: "the user cancelled ask_user_question";
		const code = typeof reason?.code === "string" && reason.code !== "" ? reason.code : "ASK_CANCELLED";
		return postEventsOutcome(eventId, { kind: "rejected", error: { name, message, code } }, "拒绝回执");
	};
	// 结算 = 广播 resolved 帧（其它手机端收卡，v3.1.2 只结算不广播、超时后卡片残留）
	// + 瀑布落值/网关回执。所有路径先删条目再结算 → 幂等（先答/超时/取消/对端结算并发安全）。
	// v3.1.4（issue #14）：**回放存储与条目成对清理**——此前清理只写在旧 apiProxy 通道里，
	// 现代内核下一个都不执行（该通道是死代码）→ 手机重连时会把早已结算的请求当待办回放。
	const finishApproval = (entry, outcome) => {
		if (!pendingApprovals.has(entry.phoneId)) return false;
		pendingApprovals.delete(entry.phoneId);
		dropAskReplay("a", entry);
		if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
		logger.info?.(`mobile-remote: approval/request 结算（${entry.phoneId} → ${outcome}）`);
		broadcast({ type: "mobile/frame", frame: { type: "approval/resolved", approvalId: entry.phoneId, rpcId: entry.rpcId, sessionId: entry.sessionId, outcome } });
		void phonePush.resolved(entry.phoneId); // T-130 (2)
		entry.settle(outcome);
		return true;
	};
	/**
	 * 问询条目结算。`{ reject: true }` 走拒绝路径：远端条目把 reason 发成
	 * `$events/result` 的 `{ kind: "rejected", error }`，本地接管条目直接 reject 瀑布 promise。
	 */
	const answerWristQuestion = (sessionId, text) => answerOnlyQuestion(pendingQuestions, finishQuestion, sessionId, text); // T-107
	const finishQuestion = (entry, value, { reject = false } = {}) => {
		if (!pendingQuestions.has(entry.phoneId)) return false;
		pendingQuestions.delete(entry.phoneId);
		dropAskReplay("q", entry);
		if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
		logger.info?.(`mobile-remote: user-questions/request 结算（${entry.phoneId}${reject ? "，拒绝" : ""}）`);
		broadcast({ type: "mobile/frame", frame: { type: "question/resolved", questionRpcId: entry.rpcId, questionId: entry.phoneId, sessionId: entry.sessionId } });
		if (reject) {
			// 本地接管条目一定有 reject（见 holdQuestion）；远端条目由 postEventsRejection 兜底
			if (typeof entry.reject === "function") entry.reject(value);
			else void postEventsRejection(entry.rpcId, value);
		} else {
			entry.settle(value);
		}
		return true;
	};
	const armTimeout = (entry, onFire) => {
		const timer = setTimeout(onFire, entry.holdMs ?? PENDING_TIMEOUT_MS);
		timer.unref?.();
		entry.timer = timer;
	};
	/**
	 * 无手机在线时的**只清理**定时器（v3.1.4，issue #14）。
	 * 与 armTimeout 的关键区别：不结算、不 fail-close——手机不在场时是桌面端在处理审批，
	 * 不能被手机侧的 120s 超时误杀（报告人明确提醒的成对修复点）。
	 */
	const armOfflineReap = (entry, prefix) => {
		const timer = setTimeout(() => {
			if (!pendingApprovals.has(entry.phoneId) && !pendingQuestions.has(entry.phoneId)) return;
			pendingApprovals.delete(entry.phoneId);
			pendingQuestions.delete(entry.phoneId);
			void phonePush.resolved(entry.phoneId); // T-130 (2)
			dropAskReplay(prefix, entry);
			logger.info?.(`mobile-remote: 离线待答条目到期清理（${entry.phoneId}，不结算）`);
		}, OFFLINE_PENDING_TTL_MS);
		timer.unref?.();
		entry.timer = timer;
	};
	const notifyAsk = (sessionId, f) => notifyNeedsAnswer(sessionId, askDetail(f.toolName),
		{ type: "approval", id: f.approvalId, risk: f.risk, text: f.preview }, undefined, undefined,
		{ agent: null, toolName: f.toolName, hasOptions: Array.isArray(f.options) && f.options.length > 0, delegation: Boolean(f.delegate) }); // T-35, T-132, D76; T-277
	const notifyQuestion = (sessionId) => notifyNeedsAnswer(sessionId, "agent 正在等待你的回答");

	// 手机独占接管（mobile 模式 / both 无网关降级）：挂起瀑布，手机 /respond 结算，
	// 超时 fail-close。
	// v3.1.5（PR #11 P0）：rpcId 由空串改为 phoneKey。App 端只会回传帧里的 rpcId
	// （dsh-mobile-app/lib/api.dart 的 respond 契约只有 rpcId/approvalId/sessionId），
	// 旧值空串让服务端只能靠 `find(e => e.rpcId === "")` 命中"第一个"条目——
	// 多会话并发接管时会张冠李戴。
	const holdApproval = (req, sessionId) => {
		const phoneKey = `${sessionId}:${typeof req?.callId === "string" && req.callId !== ""
			? req.callId
			: Date.now().toString(36)}`;
		const phoneOnline = connections.size > 0;
		const holdMs = phoneOnline ? PENDING_TIMEOUT_MS : OFFLINE_HOLD_MS;
		logger.info?.(`mobile-remote: approval/request 手机接管（${sessionId} tool=${req?.toolName}${phoneOnline ? "" : `，手机离线，最多等待 ${Math.round(holdMs / 1000)}s`}）`);
		// v3.3.0：改为先建 Promise 再建条目，便于双端竞速时由调用方拿到 entry 收卡
		let resolveHeld;
		const held = new Promise((resolve) => { resolveHeld = resolve; });
		const entry = { phoneId: phoneKey, sessionId, rpcId: phoneKey, timer: null, holdMs, settle: resolveHeld };
		pendingApprovals.set(phoneKey, entry);
		armTimeout(entry, () => {
			// 手机无响应：fail-close（与内核 unavailable 语义一致），不悬挂工具调用
			logger.warn?.(`mobile-remote: approval/request 手机超时未应答 → unavailable（${phoneKey}）`);
			finishApproval(entry, "unavailable");
		});
		const requested = askRisk.frame(entry.rpcId, sessionId, phoneKey, req); // T-132: with its risk
		// v3.1.4（issue #14）：接管期间手机断线重连也能拿回卡片（与 $events 路径同一契约）
		putAskReplay("a", entry, requested);
		broadcast({ type: "mobile/frame", frame: requested });
		notifyAskDeferred(sessionId, () => pendingApprovals.has(phoneKey), () => notifyAsk(sessionId, requested));
		return { held, entry };
	};
	const holdQuestion = (req, sessionId) => {
		const phoneKey = `${sessionId}:${Date.now().toString(36)}`;
		const phoneOnline = connections.size > 0;
		const holdMs = phoneOnline ? PENDING_TIMEOUT_MS : OFFLINE_HOLD_MS;
		logger.info?.(`mobile-remote: user-questions/request 手机接管（${sessionId}${phoneOnline ? "" : `，手机离线，最多等待 ${Math.round(holdMs / 1000)}s`}）`);
		// v3.1.5（PR #11 P0）：rpcId = phoneKey（见 holdApproval 同名说明）；
		// 同时补 reject —— 取消/超时走 UserQuestionError 拒绝，不再 resolve(null)
		// （null 会让内核 dsh-tool-ask-user 读 .answers 抛 TypeError）。
		let resolveHeld;
		let rejectHeld;
		const held = new Promise((resolve, reject) => { resolveHeld = resolve; rejectHeld = reject; });
		const entry = {
			phoneId: phoneKey, sessionId, rpcId: phoneKey, timer: null, holdMs,
			// questions 必须随条目保存：/respond 的答案校验（validateQuestionAnswers）
			// 要拿原始提问核对选项/单选多选，缺失会让所有应答被判非法 400
			questions: Array.isArray(req?.questions) ? req.questions : [],
			settle: (value) => { resolveHeld(value); return true; },
			reject: (reason) => { rejectHeld(reason); return true; },
		};
		pendingQuestions.set(phoneKey, entry);
		armTimeout(entry, () => {
			logger.warn?.(`mobile-remote: user-questions/request 手机超时未应答 → 取消（${phoneKey}）`);
			finishQuestion(entry, questionCancelledError("ask_user_question timed out before the user answered"), { reject: true });
		});
		const requested = {
			type: "question/requested", rpcId: entry.rpcId, sessionId, questionId: phoneKey,
			// 内核瀑布值为顶层 questions（userQuestions.ask 传 {questions, agent, signal}，
			// GUI 端 $on 同样读 request.questions）；v3.1.2 误用 req.request.questions
			// → 手机端广播空问题列表（手机问询不可用的遗留根因之一，真机验证发现）
			questions: req?.questions ?? [],
		};
		putAskReplay("q", entry, requested); // v3.1.4：同上，断线重连可回放
		broadcast({ type: "mobile/frame", frame: requested });
		notifyAskDeferred(sessionId, () => pendingQuestions.has(phoneKey), () => notifyQuestion(sessionId));
		return { held, entry };
	};

	// $events 事件处理：瀑布经内核转发到达网关后才投给本客户端。
	// v3.1.4（issue #14 Bug1+Bug2）：**不再因手机离线而早退**——旧行为
	// `if (connections.size === 0) return;` 同时造成两件事：
	//   ① needs-answer 推送挂在本函数上 → App 关闭/被杀时永远收不到"需要你回答"
	//      （报告人 12 小时 ntfy 历史 0 条即此，而不是他推测的"推送挂在 apiProxy 上"）；
	//   ② 待答条目与回放帧都不建 → 手机事后打开既没有卡可显示、/respond 也无条目可结算。
	// 现在：无论手机是否在线都建条目 + 写回放存储；**只在手机在线时** arm fail-close 超时
	// （离线时由桌面端独自处理，不能被手机侧 120s 超时误杀），离线条目走 armOfflineReap。
	const onEventsWaterfall = (frame) => {
		const phoneOnline = connections.size > 0;
		const sessionId = typeof frame.agentId === "string" && frame.agentId !== "" ? frame.agentId : "";
		const eventId = typeof frame.eventId === "string" && frame.eventId !== "" ? frame.eventId : "";
		if (!sessionId || !eventId) return;
		const request = frame.request ?? {};
		if (frame.event === "approval/request") {
			const phoneKey = `${sessionId}:${typeof request.callId === "string" && request.callId !== ""
				? request.callId
				// 评审 WARNING 2：`callId` 缺失时**不能**回退到时间戳——宿主在新连接建立时会
				// 重放尚未结算的事件（dsh-api-gateway 的 remoteEventClients 交付逻辑），
				// 时间戳身份会让同一次回放生成第二个待办，于是「按 rpcId 查到旧条目、按最新
				// questionId 查到新条目」，合法回答被判 400。`eventId` 稳定且已是本条的 rpcId，
				// 用它兜底可让上面的 has() 去重真正生效。
				: eventId}`;
			if (pendingApprovals.has(phoneKey)) return;
			logger.info?.(`mobile-remote: approval/request 双端呈现（${sessionId} tool=${request?.toolName}${phoneOnline ? "" : "，手机离线→记账待回放"}）`);
			const entry = {
				phoneId: phoneKey, sessionId, rpcId: eventId, timer: null,
				settle: (outcome) => void postEventsValue(eventId, outcome),
			};
			pendingApprovals.set(phoneKey, entry);
			const requested = askRisk.frame(eventId, sessionId, phoneKey, request); // T-132
			putAskReplay("a", entry, requested); // 离线期间挂起 → 手机重连时由 connect() 回放
			if (phoneOnline) {
				armTimeout(entry, () => {
					// 手机在场但两端均未应答：fail-close（与 mobile 接管语义一致；另一端
					// 超时前先答则本端已由 cancel 帧收卡，此回调因条目删除而失效）
					logger.warn?.(`mobile-remote: approval/request 双端待办超时 → unavailable（${phoneKey}）`);
					finishApproval(entry, "unavailable");
				});
			} else {
				armOfflineReap(entry, "a");
			}
			broadcast({ type: "mobile/frame", frame: requested });
			// 推送与手机是否在线无关：App 关闭时这是**唯一**的提醒通道（issue #14 Bug1）。
			// 宽限期：桌面先答/自动批准时不该再响一次。
			notifyAskDeferred(sessionId, () => pendingApprovals.has(phoneKey), () => notifyAsk(sessionId, requested));
			return;
		}
		if (frame.event === "user-questions/request") {
			// 评审 WARNING 2：身份必须**稳定**（用 eventId，它同时是本条的 rpcId），
			// 不能用时间戳——宿主在新连接建立时会重放尚未结算的事件，时间戳身份会让
			// 同一次回放生成第二个待办；下面的 has() 守卫原本就存在，却因 key 每次都变
			// 而永不触发。稳定身份同时保证定时器与回放帧被复用，而不是各来一份。
			const phoneKey = `${sessionId}:${eventId}`;
			if (pendingQuestions.has(phoneKey)) return;
			logger.info?.(`mobile-remote: user-questions/request 双端呈现（${sessionId}${phoneOnline ? "" : "，手机离线→记账待回放"}）`);
			const entry = {
				phoneId: phoneKey, sessionId, rpcId: eventId, timer: null,
				// questions 随条目保存（/respond 校验用；网关投影后的 request 为顶层 questions）
				questions: Array.isArray(request?.questions) ? request.questions : [],
				settle: (value) => void postEventsValue(eventId, value),
				// v3.1.5（PR #11 P0）：取消/超时走 rejection（value:null 会让内核 TypeError）
				reject: (reason) => void postEventsRejection(eventId, reason),
			};
			pendingQuestions.set(phoneKey, entry);
			const requested = {
				type: "question/requested", rpcId: eventId, sessionId, questionId: phoneKey,
				// 网关投影后的 request 为顶层 questions（projectRemoteEventRequest 只剥
				// agent/signal；GUI $on 亦读 request.questions）
				questions: request?.questions ?? [],
			};
			putAskReplay("q", entry, requested);
			if (phoneOnline) {
				armTimeout(entry, () => {
					logger.warn?.(`mobile-remote: user-questions/request 双端待办超时 → 取消（${phoneKey}）`);
					finishQuestion(entry, questionCancelledError("ask_user_question timed out before the user answered"), { reject: true });
				});
			} else {
				armOfflineReap(entry, "q");
			}
			broadcast({ type: "mobile/frame", frame: requested });
			notifyAskDeferred(sessionId, () => pendingQuestions.has(phoneKey), () => notifyQuestion(sessionId));
			return;
		}
	};
	const onEventsCancel = (frame) => {
		// 另一客户端（桌面 GUI 等）已先答 / 请求被中止：结算网关会广播 cancel 帧 →
		// 本端条目收卡（手机端同步消失）。settle 的 $events/result 回执落在已结算的
		// 事件上会被网关忽略（pending 已移除），无副作用。
		const eventId = typeof frame.eventId === "string" ? frame.eventId : "";
		if (!eventId) return;
		for (const entry of pendingApprovals.values()) {
			if (entry.rpcId === eventId) {
				logger.info?.(`mobile-remote: approval/request 已被另一端处理（${entry.phoneId}）→ 手机收卡`);
				finishApproval(entry, "cancelled");
			}
		}
		for (const entry of pendingQuestions.values()) {
			if (entry.rpcId === eventId) {
				logger.info?.(`mobile-remote: user-questions/request 已被另一端处理（${entry.phoneId}）→ 手机收卡`);
				// v3.1.5（PR #11 P0）：对端已结算时本端只是收卡，但同样**不送 value:null**
				// ——统一走 rejection（落在已结算事件上会被网关忽略，无副作用）
				finishQuestion(entry, questionCancelledError(), { reject: true });
			}
		}
	};

	ctx.effect(() => {
		// both 模式：挂进程内 $events 客户端（异步就绪；就绪前瀑布按 mobile 语义工作，
		// 就绪后自动切换双端呈现——监听者按事件发生时刻的 eventsCapable() 实时判定）。
		if (approvalMode === "both") {
			const controller = new AbortController();
			eventsAbort = controller;
			(async () => {
				if (typeof hostGateway.gateway()?.wireStream?.open !== "function") {
					logger.info?.("mobile-remote: approvalMode=both 但宿主无 typertGateway → 按 mobile 语义降级");
					return;
				}
				// 内核 dsh-api-remotes 可能晚于本插件注册 $events 事件源（插件加载序不定）——
				// 就绪前的打开失败做有界重试（≈15s）。
				// v3.1.6(issue #19)：**就绪后断开改为退避重连**。原实现"就绪后一旦断开即永久放弃"，
				// 使 approvalMode=both 在首次断流后永久退化为手机独占，直到重启宿主——而桌面 GUI
				// 每次开关浏览器都会断流，实践中等于"该模式只在宿主刚启动的那段时间有效"。
				// 现语义：就绪前失败 = 事件源尚未注册（有界重试）；就绪后断开 = 瞬时断开（无限退避重连，
				// 只有插件卸载才停止）。退避与重试计数在**重新就绪后复位**。
				const READY_RETRY_MAX = 6;
				const RECONNECT_BASE_MS = 3000;
				const RECONNECT_MAX_MS = 60_000;
				// 退避等待：可被卸载中止，且**完成与取消两条路径都清理**定时器与监听器。
				// 只挂 `{ once: true }` 不够——定时器自然结束时监听器不会被移除，反复重连会
				// 持续泄漏监听器与闭包，且修复为无限重连后这种累积没有上界（评审 WARNING 4）。
				const sleepAbortable = (ms) => new Promise((resolve) => {
					const signal = controller.signal;
					if (signal.aborted) return resolve();
					let settled = false;
					const finish = () => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						signal.removeEventListener("abort", finish);
						resolve();
					};
					const timer = setTimeout(finish, ms);
					signal.addEventListener("abort", finish);
				});
				let lastErr;
				let notReadyAttempts = 0;
				let reconnectDelay = RECONNECT_BASE_MS;
				// 「当前连接是否就绪」与「是否曾经就绪」必须分开记录（评审 BLOCKING 1）。
				// 若沿用每轮开始前的快照判断：首轮连接在循环内部收到 ready 后即断流时，
				// 快照仍为 false → 被误判为「从未就绪」走有界重试，最终耗尽次数退出，
				// 于是「就绪后无限退避重连」根本无法兑现。everReady 单向置位：
				// 一旦就绪过，之后**任何**断流都只走退避重连，直到插件卸载。
				let everReady = false;
				while (!controller.signal.aborted) {
					try {
						const { stream, peer } = await hostGateway.openEvents(controller.signal);
						eventsState.peer = peer;
						for await (const frame of stream) {
							try {
								if (frame?.type === "ready" && typeof frame.clientId === "string" && frame.clientId !== "") {
									eventsState.clientId = frame.clientId;
									if (!eventsState.ready) {
										eventsState.ready = true;
										everReady = true; // 单向置位：此后再断流不会退回有界重试
										// 重新就绪 → 退避与重试计数复位（长连接断开后不该从 60s 起步）
										reconnectDelay = RECONNECT_BASE_MS;
										notReadyAttempts = 0;
										logger.info?.("mobile-remote: approvalMode=both → $events 双端呈现就绪（桌面 GUI 与手机同卡，先答生效）");
									}
								} else if (frame?.type === "waterfall" && eventsState.ready) {
									onEventsWaterfall(frame);
								} else if (frame?.type === "cancel" && eventsState.ready) {
									onEventsCancel(frame);
								}
							} catch (err) {
								logger.warn?.(`mobile-remote: $events 帧处理失败（${frame?.type ?? "?"}）：${err?.message ?? err}`);
							}
						}
						// 流正常结束（宿主/网关主动关闭）：与抛错同等对待，落到下方重连分支
						if (!controller.signal.aborted) lastErr = new Error("event stream ended by host");
					} catch (err) {
						lastErr = err;
					}
					if (controller.signal.aborted) return;
					// 任何断流都**立即**清空当前就绪态：断开期间瀑布要按 mobile 语义工作，
					// 诊断的 remoteEvents 也不得继续报告「通道可用」（评审 BLOCKING 1 后半句）。
					eventsState.ready = false;
					eventsState.clientId = "";
					if (everReady) {
						// 曾经就绪过 → 无限退避重连，只有插件卸载才停止
						logger.warn?.(`mobile-remote: $events 流断开（${lastErr?.message ?? lastErr}）→ ${Math.round(reconnectDelay / 1000)}s 后重连`);
						await sleepAbortable(reconnectDelay);
						reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
						continue;
					}
					// 从未就绪 → 有界启动重试（宿主事件源可能晚于本插件注册）
					notReadyAttempts += 1;
					if (notReadyAttempts >= READY_RETRY_MAX) break;
					await sleepAbortable(1000 * notReadyAttempts); // 1s/2s/3s/4s/5s
				}
				logger.info?.(`mobile-remote: approvalMode=both 但 $events 通道不可用（${lastErr?.message ?? lastErr}）→ 按 mobile 语义降级`);
			})();
		}
		// global:true —— 审批瀑布从 user-approval 服务自身 fiber 分发且带 agent 作用域过滤器
		// （cordis dispatch: hook.global || filter.call(agent, hook.ctx)）；非 global 的根监听不会入选
		// （这正是"两端都没弹卡、请求悬挂"的根因）。prepend:true 排在内核转发监听之前——
		// 是否抢先消费即 issue #9 的开关点：mobile（含 both 降级）手机在线即接管；
		// both 就绪 / desktop 一律 next() 放行内核转发（桌面弹卡），手机卡由 $events 补发。
		// 双端策略：approvalMode=both → 始终两端同显、先答生效（$events 不可用时用 hold+next 竞速复现）；
		// mobile → 手机在线即独占；离线时按 offlineAlsoDesktop 决定是否带桌面兜底。
		const dualRoute = (hold, next, onDownstream) => {
			const downstream = Promise.resolve().then(() => next());
			return Promise.race([hold, downstream]).then(
				(winner) => {
					// 下游抢答但结果是 `unavailable`（没有任何桌面 $events 客户端 / 转发通道超时）：
					// **不能**当成先答——手机侧卡片已经建好，用户可能正要作答。保留条目，
					// 等手机 /respond 或 hold 自己的 fail-close 超时给出最终结果
					// （真机验收 issue #46 时发现）。
					if (winner === "unavailable") return hold;
					// 真答复（桌面先答）/ 手机先答 / 取消：按先答生效，另一端收卡
					onDownstream();
					return winner;
				},
				(err) => {
					onDownstream();
					throw err;
				},
			);
		};
		const offApproval = ctx.on("approval/request", (req, next) => {
			const phoneOnline = connections.size > 0;
			const mobileHold = approvalMode !== "desktop" && !eventsCapable() && (phoneOnline || OFFLINE_HOLD_MS > 0);
			const sessionId = mobileHold ? (req?.agent?.session?.id ?? "") : "";
			if (!mobileHold || !sessionId) {
				logger.info?.("mobile-remote: approval/request 放行内核转发（桌面 GUI 弹卡）");
				return next();
			}
			const { held, entry } = holdApproval(req, sessionId);
			// both 的语义就是「两端同显、先答生效」。$events 不可用时用 hold + next 竞速在本地复现；
			// mobile 保持手机独占；离线场景由 offlineAlsoDesktop 决定是否带上桌面。
			const wantDual = approvalMode === "both" || (!phoneOnline && offlineAlsoDesktop);
			if (!wantDual) return held;
			logger.info?.(`mobile-remote: approval/request 双端呈现（${phoneOnline ? "手机在线" : "手机离线，桌面兜底"}），先答生效`);
			return dualRoute(held, next, () => finishApproval(entry, "cancelled"));
		}, { prepend: true, global: true });
		const offQuestion = ctx.on("user-questions/request", (req, next) => {
			const phoneOnline = connections.size > 0;
			const mobileHold = approvalMode !== "desktop" && !eventsCapable() && (phoneOnline || OFFLINE_HOLD_MS > 0);
			const sessionId = mobileHold ? (req?.agent?.session?.id ?? "") : "";
			if (!mobileHold || !sessionId) {
				logger.info?.("mobile-remote: user-questions/request 放行内核转发（桌面 GUI 弹卡）");
				return next();
			}
			const { held, entry } = holdQuestion(req, sessionId);
			const wantDual = approvalMode === "both" || (!phoneOnline && offlineAlsoDesktop);
			if (!wantDual) return held;
			logger.info?.(`mobile-remote: user-questions/request 双端呈现（${phoneOnline ? "手机在线" : "手机离线，桌面兜底"}），先答生效`);
			// 桌面先答时 held 会被 reject：挂一个空 catch，避免"未处理的 rejection"
			held.catch(() => void 0);
			return dualRoute(held, next, () => finishQuestion(entry, questionCancelledError("another client answered the question"), { reject: true }));
		}, { prepend: true, global: true });
		return () => {
			offApproval?.();
			offQuestion?.();
			eventsAbort?.abort();
			eventsAbort = null;
			eventsState.ready = false;
			eventsState.clientId = "";
			eventsState.peer = null;
			for (const entry of pendingApprovals.values()) if (entry.timer) clearTimeout(entry.timer);
			for (const entry of pendingQuestions.values()) if (entry.timer) clearTimeout(entry.timer);
			pendingApprovals.clear();
			pendingQuestions.clear();
		};
	});

	// ── 挂载与清理 ──────────────────────────────────────────────
	// ── 端到端加密中继（v3.3）：出站连接中继、按设备白名单放行、把手机请求回放给本机 ─────────────
	// 可用 = relay.enabled 且至少有一个合法的 wss:// 地址。
	// **按需连接（T-11）**：只有配对过手机、或刚生成了配对码时才去连（lib/relay/on-demand.js）。
	// 连接器只出站，不开入站端口；局域网地址与口令不受影响。
	const relayUrls = (config.relay?.urls ?? []).filter((u) => {
		const ok = isAllowedRelayUrl(u);
		if (!ok) logger.warn?.(`mobile-remote: 忽略不合法的中继地址（必须是 wss://）：${u}`);
		return ok;
	});
	// 测试注入点（relayPathCheck / relayWebSocketImpl / relayTiming / relayOnSignal）：生产不设。**不能直接读 `ctx.x`**：真实 cordis 的 ctx
	// 对没声明过的属性会抛错（"cannot get property … without inject"），以前这三处直接读，在真实 DSH 上中继初始化一进来就抛、
	// 被下面的 catch 吞掉，中继悄悄不启用（单元测试的假 ctx 读不到只返回 undefined，所以一直没暴露）。
	const testHook = (name) => {
		try { return ctx[name]; } catch { return undefined; }
	};
	let relay = null;
	// T-71 (D-01, C-15): the encrypted LAN path uses the same identity, device list and Noise
	// sessions as the relay, but it is free and must work with the relay switched off (D5, D20).
	// So the identity exists whenever the relay is allowed **or** the LAN bridge is on; only the
	// relay links themselves depend on relay.enabled. `relay.remote` says whether remote access
	// (the relay) is available; without it the connector has no links and never dials out.
	const relayRemote = Boolean(config.relay?.enabled) && relayUrls.length > 0;
	if (config.relay?.enabled && relayUrls.length === 0) {
		logger.warn?.("mobile-remote: relay.enabled 为 true 但没有合法的 relay.urls，中继未启用");
	}
	if (relayRemote || lanEnabled) {
		try {
			const dir = join(mobileRemoteStateDir(), "relay");
			const identity = loadOrCreateIdentity(dir, { log: (m) => logger.warn?.(`mobile-remote: ${m}`) });
			const devices = new DeviceStore({ dir, log: (m) => logger.warn?.(`mobile-remote: ${m}`) });
			const connector = new RelayConnector({
				identity,
				devices,
				urls: relayRemote ? relayUrls : [],
				nodesOnDemand: config.relay?.nodesOnDemand,
				serve: createHttpReplayer({
					port: () => ctx.webServer.port,
					basePath,
					relayToken,
					ipToken: bridgeIpToken,
					peerHeader: RELAY_PEER_HEADER,
					ipHeader: CLIENT_IP_HEADER,
					check: testHook("relayPathCheck"), // 仅测试注入；生产不设
				}),
				WebSocketImpl: testHook("relayWebSocketImpl"), // 仅测试注入；生产不设，用全局 WebSocket（Node ≥ 22）
				timing: testHook("relayTiming"), // 仅测试注入（缩短超时）；生产不设
				log: (m) => logger.warn?.(`mobile-remote: ${m}`),
			}); testHook("relayOnSignal")?.(connector); const p2p = config.p2p?.enabled ? new P2pHost({ connector, stun: config.p2p.stun, importer: testHook("p2pImporter"), ...(testHook("p2pTurnHosts") ? { turnHosts: testHook("p2pTurnHosts") } : {}), log: (m) => logger.warn?.(`mobile-remote: ${m}`) }) : null; // P2P signalling (T-26) + data channel (T-43, off by default); tests get the connector here
			const demand = relayRemote
				? createRelayDemand({ connector, devices, log: (m) => logger.warn?.(`mobile-remote: ${m}`) })
				: { active: false, start() { return false; }, stop() {}, sync() { return false; }, dispose() {} };
			relay = { identity, devices, connector, demand, offlineWatch: createOfflineWatch({ connector, devices, demand, phonePush, log: (m) => logger.warn?.(`mobile-remote: ${m}`) }), p2p, remote: relayRemote, urls: relayRemote ? relayUrls : [], name: config.relay?.name || hostname() }; attachPushAnswers({ connector, phonePush, room: () => relay?.identity.roomId, /* revoke swaps relay.identity (new room): audit 2026-12-02 */ approve: (id, outcome) => { const e = pendingApprovals.get(id); if (e) finishApproval(e, outcome); return Boolean(e) || agentHub.answerFromPush?.(id, outcome) === true; }, cancelPhoneAction: (id) => phoneActions.cancelFromPush(id), sendMessage: createWristSender({ ctx, resumeDormantAgent, heldQueue, heldOf, persistHeld, broadcastQueue, notify: (n) => phonePush.notify(n), seen: wristSeen, answer: answerWristQuestion, hub: () => agentHub }), card: liveActivity, logger }); // T-35, T-107, T-131
		} catch (err) {
			logger.warn?.(`mobile-remote: 中继初始化失败，已关闭：${err?.message ?? err}`);
		}
	}
	// T-62 fix: after a rotation the old room keeps answering for RETIRED_ROOM_MS. A host connection
	// with the old key and an empty device list refuses every phone with 4401, so the revoked phone
	// and the ones that must pair again hear "pair again" instead of waiting for a computer that
	// never comes. Idle it is one quiet socket (the relay answers pings itself); it closes at the
	// end of the window, and on the next start an expired entry is not reopened.
	const retiredRooms = new Set();
	const openRetiredRoom = ({ identity, until }) => {
		if (!relay?.remote || until <= Date.now()) return;
		const room = new RelayConnector({
			identity,
			devices: { authorize: () => null, onRevoke: () => () => {}, list: () => [] },
			urls: relayUrls,
			serve: () => {},
			WebSocketImpl: testHook("relayWebSocketImpl"), // see testHook: never read ctx.x directly
			timing: testHook("relayTiming"),
			log: (m) => logger.warn?.(`mobile-remote: (old room) ${m}`),
		});
		const close = () => {
			clearTimeout(timer);
			room.stop();
			retiredRooms.delete(close);
		};
		const timer = setTimeout(close, Math.min(until - Date.now(), 2 ** 31 - 1));
		timer.unref?.();
		retiredRooms.add(close);
		room.start();
		return room.online();
	};
	ctx.effect(() => {
		relay?.demand.start(); relay?.offlineWatch.start(); relay?.p2p?.start(); // 有已配对的手机才会真的去连；否则保持待命
		const tunnel = startOwnTunnel({ connector: relay?.connector, log: (m) => logger.info?.(m) }); // T-412
		if (relay) for (const retired of loadRetiredIdentities(join(mobileRemoteStateDir(), "relay"))) openRetiredRoom(retired);
		return () => {
			relay?.demand.stop(); relay?.offlineWatch.stop(); relay?.p2p?.stop(); tunnel?.stop();
			for (const close of [...retiredRooms]) close();
		};
	});

	ctx.effect(() => {
		gitRead.start();
		// 已读集合：文件持久化（不再注册 settings 命名空间）
		loadReadIds();
		// 会话活跃时间 + 归档清单
		loadMetaFiles();
		// v3.1.6（issue #14）：最新消息时间表（会话列表排序真源）
		loadMessageTimes();
		// v3.0.0（方案 A）：移动端持存排队消息（插件重启不丢，agent 空闲后释放）
		loadHeld();
		loadReceipts();
		// ── v3.1.6(issue #19)：旧代 apiProxy 帧桥整块删除 ──────────────────────
		// 该服务自 0.1.2-rc.1 起已从内核移除（0.1.5 与 0.2.0 内核树内均 0 命中，
		// 本仓 CHANGELOG 亦有记载）。保留它只有一个效果：让读者以为存在一条可用的
		// 旧代降级通道。问询/审批的现行路径是 approval/request 与 user-questions/request
		// 两个**瀑布**（见下方 waterfall 注册），与 apiProxy 无关。
		// ── LAN 桥（v2.9.0）━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
		// 桌面版（dsh-plugin-desktop）强制 webserver 只听 127.0.0.1（DesktopWebServer 构造器
		// 对非回环 host 直接 throw，用户 patch 也覆盖不了），手机无法直连 → 插件在 DSH 进程内
		// 自建 HTTP 监听，把 `${basePath}` 前缀请求**流式**转发到回环 webserver（SSE 长连可透传）。
		// 安全边界：①只转发移动端面；②`/api` 网关（桌面 GUI 内部 RPC）、`qr-config`、`qr.png`
		// （含 token / 仅本机语义）一律不转发；③口令短于 16 字符拒绝启动（LAN 暴露必须强口令；口令为空时 T-03 已改用自动生成的口令）；
		// ④Host 头重写为回环信任值 → 下游 hostAllowed 自然放行，真实鉴权仍由 token 把关。
		// ── 启动时告诉人「手机 App 要填哪两项」（v3.2.4 零配置）：地址 + 口令 ────────────
		// 只打印一次：桥监听成功 / 桥启动失败或不需要桥（web 版直接用 webserver 端口）时各自触发。
		let connectionAnnounced = false;
		const announceConnection = () => {
			if (connectionAnnounced) return;
			const port = lanBridgeListening ? lanPort : ctx.webServer?.port;
			if (!port) return; // 宿主还没给出端口：宁可不打印，也不打印一个坏地址
			connectionAnnounced = true;
			try {
				if (ctx.webServer?.port) {
					const dir = mobileRemoteStateDir();
					mkdirSync(dir, { recursive: true, mode: 0o700 });
					const file = join(dir, "web-port");
					const tmp = `${file}.${process.pid}.tmp`;
					writeFileSync(tmp, String(ctx.webServer.port), { mode: 0o600 });
					renameSync(tmp, file);
				}
			} catch (err) {
				logger.warn?.(`mobile-remote: could not save web server port: ${err?.message ?? err}`);
			}
			maybeOpenFirstPairPage({ deps: routeDeps, config, tokenInfo, logger, alive: () => !disposed }); // T-296
			if (config.printConnectionInfo === false) return;
			try {
				const hosts = privateFirst(ipv4Addresses());
				const addresses = (hosts.length > 0 ? hosts : ["127.0.0.1"]).map((ip) => `http://${ip}:${port}`);
				process.stderr.write(`${formatConnectionBanner({
					addresses,
					token: config.authToken,
					tokenIsAuto: tokenInfo.auto,
					// T-62: print the token only on the start that generated it.
					tokenNew: tokenInfo.generated === true,
					tokenFile: tokenInfo.file,
					persistError: tokenInfo.persistError,
					authEnabled,
				})}\n`);
			} catch (err) {
				logger.warn?.(`mobile-remote: 连接信息打印失败：${err?.message ?? err}`);
			}
		};
		if (lanEnabled) {
			// T-03: an empty authToken is already "@auto" here (effectiveAuthSetting).
			if (config.authToken.length < 16) {
				// v2.9.0 review(B6)：LAN 暴露必须 ≥16 字符强口令（与 docs/CONSOLIDATED-DOCUMENTATION.en.md Part 04 §2.1 承诺一致）；
				// 不做 schema min() 以免破坏既有用户加载——仅桥路径强制
				logger.warn(
					"mobile-remote: lanBridge 已启用但 authToken 短于 16 字符 —— 拒绝启动（LAN 暴露必须 ≥16 字符强随机口令）"
				);
			} else {
				try {
					lanServer = createHttpServer((req, res) => {
						lanBridgeSockets.add(req.socket);
						if (!lanBridgeTracked.has(req.socket)) {
							lanBridgeTracked.add(req.socket);
							req.socket.once("close", () => {
								lanBridgeTracked.delete(req.socket);
								lanBridgeSockets.delete(req.socket);
							});
						}
						// v3.1.5 S2：解析请求目标，只用 pathname+search 构造上游请求。
						// 此前是把 `req.url` 原样拼进 `http://127.0.0.1:<port>`——absolute-form 请求目标
						// （`GET http://evil/m/api/x HTTP/1.1`，代理场景的合法写法）会拼出非法 URL，
						// httpRequest 同步抛 ERR_INVALID_URL，而抛点在 request listener 内 = uncaughtException
						// → 未鉴权一条请求即可打崩宿主进程。现在在 **鉴权之前**就把这类目标拒掉。
						let target;
						try {
							target = new URL(req.url ?? "/", "http://placeholder");
						} catch {
							target = null;
						}
						if (!target || target.origin !== "http://placeholder") {
							logger.warn?.(`mobile-remote: lanBridge 拒绝非 origin-form 请求目标（${String(req.url ?? "").slice(0, 80)}）`);
							res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
							res.end(JSON.stringify({ error: "bridge-bad-request", detail: "request target must be origin-form" }));
							return;
						}
						const pathname = target.pathname;
						const upstreamPath = `${pathname}${target.search}`;
						// 只转发移动端 API 面（/m/api*）；任何编码/双斜杠/大小写变体到最后都会因
						// 上游 handleApi 的 rest 字面切片 ≠ 已知路由而 404；
						// **qr-config 必须显式排除**（唯一回传 authToken 的端点，LAN 不可达为硬性要求，
						// 见 docs/CONSOLIDATED-DOCUMENTATION.en.md Part 04 §3b）；qr.png（不以 /m/api 开头天然排除）、
						// 桌面 /api RPC 网关、/m 下其它面一律 404。
						// T-379: every desktop-only endpoint stays off the bridge, not just qr-config. A tunnel or reverse proxy
						// pointed at this port connects from 127.0.0.1, and the bridge removes its forwarding headers and rewrites
						// Host, so behind the bridge localDesktopGate would see a plain local request (relay pairing = a phone).
						if (!pathname.startsWith(`${basePath}/api`) || isDesktopOnlyApiPath(pathname, `${basePath}/api`)) {
							res.writeHead(404);
							res.end();
							return;
						}
						const upstreamHeaders = { ...req.headers };
						delete upstreamHeaders.host;
						delete upstreamHeaders.connection;
						delete upstreamHeaders["x-forwarded-for"];
						delete upstreamHeaders["x-forwarded-host"];
						delete upstreamHeaders["x-forwarded-proto"];
						delete upstreamHeaders.via;
						// v3.1.5 S9：写入内部真实来源 IP（**先删客户端同名头再写**，客户端无法指定）。
						// 上游只在"连接来自回环 + nonce 匹配"时采信，用于把登录限流记到真正的来源头上。
						delete upstreamHeaders[CLIENT_IP_HEADER];
						delete upstreamHeaders[RELAY_PEER_HEADER];
						upstreamHeaders[CLIENT_IP_HEADER] = `${bridgeIpToken}|${String(testHook("lanBridgePeer") ?? req.socket?.remoteAddress ?? "")}`; // the hook: tests play a phone on the LAN
						// v3.1.2(DSH Desktop 2.0.5+ / harness 0.1.2-rc.1)：桌面版 WebServer 给每个路由包了
						// desktop-browser-access 门禁——默认只放行带 x-dsh-desktop-renderer 能力头的
						// Electron 渲染器请求，手机（经 LAN 桥）与普通 HTTP 客户端一律 403 forbidden
						// （实测：桥后带正确 x-mobile-token 仍 403，根因在宿主门禁而非插件鉴权）。
						// 桌面启动器把 rendererHeader 经 ctx.desktopBrowserAccess 提供给同上下文插件，
						// 桥转发时补上该头即可通过门禁；桥的 LAN 面仍由插件 authToken（≥16 位）把关，
						// 不依赖/不开放桌面「允许浏览器打开」设置。web profile / 旧版桌面无此服务时自动跳过。
						const desktopAccess = ctx.get("desktopBrowserAccess");
						if (desktopAccess?.rendererHeader?.name && desktopAccess?.rendererHeader?.value) {
							upstreamHeaders[desktopAccess.rendererHeader.name] = desktopAccess.rendererHeader.value;
						}
						upstreamHeaders.host = `127.0.0.1:${ctx.webServer.port}`;
						// v3.1.5 S2：改用 {host,port,path} 传参（不再做 URL 字符串拼接），并加 try/catch——
						// 任何同步异常都收敛成 400 响应，绝不冒泡成 uncaughtException 打崩宿主。
						let upstream;
						try {
							upstream = httpRequest({
								host: "127.0.0.1",
								port: ctx.webServer.port,
								method: req.method,
								path: upstreamPath,
								headers: upstreamHeaders,
								// v3.0.0(热修 04)：禁用连接池（agent: false = 每请求新建、响应后即断）——
								// 桥复用被内层 5s keep-alive 关掉的半死上游 socket 时同样表现为
								// 手机侧 reset / 502 静默抖动；本地回环新建连接代价可忽略。
								agent: false,
							});
						} catch (err) {
							logger.warn(`mobile-remote: lanBridge 转发构造失败（${pathname}）：${err?.message ?? err}`);
							if (!res.headersSent) {
								res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
								res.end(JSON.stringify({ error: "bridge-bad-request", detail: "cannot build upstream request" }));
							} else {
								res.destroy();
							}
							return;
						}
						// 上游 15s 无响应（含慢 body）→ 断开，防 LAN 未鉴权请求挂起耗尽 socket。
						// **SSE 长连例外（v3.0.0 收窄）**：插件心跳 25s 间隔 > 15s 空闲会被误杀
						// （手机端表现为每条长连 15 秒即断、重连风暴）——events 路径超时放大到 60s：
						// 心跳/帧流每 25s 必然有一次 socket 活动，60s 不会被误杀；
						// 也不像"完全不设超时"那样让静默死链的上游 socket 成为僵尸（无回收、占满配额）。
						// v3.0.0(图像链路)：普通请求 15s→180s——手机上传 20MB 级 base64 图片经桥转发
						// 超过 15s 空闲即被销毁("Connection reset by peer"/"upstream webserver unreachable"),
						// 180s 覆盖大 body 上传+内核处理时延,僵尸防护由桥层 headersTimeout 15s 兜底。
						const isSse = pathname === `${basePath}/api/events`;
						upstream.setTimeout(isSse ? 60_000 : 180_000, () => upstream.destroy());
						guardRes(res);
						res.on("close", () => upstream.destroy());
						upstream.on("response", (upRes) => {
							// v3.0.0(热修 04)：响应头强制 connection: close（SSE 长连除外）——
							// 手机 dart:io 连接池不再复用本连接，消除 5s/15s 半关复用竞态；
							// SSE 维持 keep-alive 语义不变（流式至自然结束）。
							res.writeHead(upRes.statusCode ?? 502, {
								...upRes.headers,
								connection: isSse ? "keep-alive" : "close",
							});
							upRes.pipe(res);
							upRes.on("error", (err) => {
								// v3.0.0(热修 04)：此前该路径完全静默——响应回程被切断时
								// 服务端日志一片空白，手机端只见 reset，无法定位。补日志。
								logger.warn(`mobile-remote: lanBridge 上游响应流错误（${req.url ?? "/"}）：${err?.message ?? err}`);
								res.destroy();
							});
						});
						upstream.on("error", (err) => {
							logger.warn(`mobile-remote: lanBridge 上游连接错误（${req.url ?? "/"}）：${err?.message ?? err}`);
							if (res.headersSent) {
								res.destroy();
								return;
							}
							res.writeHead(502, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
							res.end(JSON.stringify({ error: "bridge-unavailable", detail: "upstream webserver unreachable" }));
						});
						req.pipe(upstream);
					});
					// v2.9.0 review：LAN 面防资源耗尽——连接上限、慢速头/体超时（SSE 不受影响：
					// 请求头已收齐即视为超时窗口结束，长连只受 upstream/SSE 心跳与背压控制）
					// v3.0.0(图像链路)：requestTimeout 60s→180s——20MB 级 base64 图片上传经桥
					// 转发可能超过 60s(手机热点上行慢);慢头仍由 headersTimeout 15s 拦截
					lanServer.maxConnections = 128;
					lanServer.headersTimeout = 15_000;
					lanServer.requestTimeout = 180_000;
					// T-25：局域网加密通道。手机在桥端口上升级到 WebSocket，走与中继相同的 Noise IK + 多路复用
					// （relay.connector.acceptDirect）。身份靠握手里的设备密钥，不带、也不需要访问口令。
					// 路径是 /v1/lan，不带房间号：局域网上是明文 WebSocket，房间号是这台电脑的长期标识。
					// 别的路径一律 404，不升级。
					lanServer.on("upgrade", (req, socket, head) => {
						let pathname = "";
						try {
							pathname = new URL(req.url ?? "/", "http://lan").pathname;
						} catch {
							return rejectUpgrade(socket, 400, "Bad Request");
						}
						if (!relay || pathname !== "/v1/lan") return rejectUpgrade(socket, 404, "Not Found");
						lanBridgeSockets.add(socket);
						socket.once("close", () => lanBridgeSockets.delete(socket));
						// 一条 Noise 消息最大 65535 字节（与中继的帧上限一致）
						const ws = acceptWebSocket(req, socket, head, { maxPayload: 65_535 + 64 });
						if (ws) relay.connector.acceptDirect(ws, { ip: String(req.socket.remoteAddress ?? "") });
					});
					lanServer.on("error", (err) => {
						lanBridgeListening = false;
						logger.warn(`mobile-remote: lanBridge 监听错误：${err?.message ?? err}`);
						announceConnection(); // 桥起不来：退回 webserver 地址，至少告诉人该填什么
					});
					lanServer.on("close", () => {
						lanBridgeListening = false;
					});
					lanServer.listen(lanPort, lanHost, () => {
						lanBridgeListening = true;
						if (lanHost === "0.0.0.0" && config.lanBridge?.ipv6 !== false && !lanIpv6) {
							lanIpv6 = startLanIpv6({
								port: lanPort,
								upgrade: (...a) => lanServer?.emit("upgrade", ...a),
								onListening: () => advertisedIpv6(networkInterfaces()).length > 0 && logger.info?.(ipv6FirewallHint(lanPort)),
								onStop: (err) => err && logger.info?.(`mobile-remote: IPv6 direct path off: ${err.message}`),
							});
						}
						logger.info?.(`mobile-remote: lanBridge 已监听 ${lanHost}:${lanPort} → 127.0.0.1:${ctx.webServer.port}${basePath}/api`);
						announceConnection();
					});
				} catch (err) {
					lanBridgeListening = false;
					logger.warn(`mobile-remote: lanBridge 启动失败：${err?.message ?? err}`);
				}
			}
		}
		// 没有开桥（web 版，或桥被拒绝启动）：手机直接连 webserver 端口。
		if (!lanServer) announceConnection();
		// webServer 守卫：纯 headless 形态（无 web 服务）下插件保持无操作，不崩进程。
		const web = ctx.webServer && typeof ctx.webServer.register === "function" ? ctx.webServer : null;
		// T-03 (A3): DSH master makes every registered route require a DSH login (`auth` defaults to
		// "required": 503/401 without a Peer). The phone has no DSH login; it proves itself with our
		// token, so the routes opt out with "anonymous", but only while our own auth is on. With our
		// auth off (loopback-only), DSH's login stays in front. rc.5 ignores the extra field.
		// A-11: the desktop-only endpoints (`/qr-config` hands out the token, `/relay/*` pairs a phone)
		// answer without our token to anything that looks local, which a raw TCP tunnel or another OS
		// user can fake. On hosts with route auth they keep DSH's login in front ("required"; DSH's own
		// page has it), and localDesktopGate stays as a second layer. `/qr.png` is desktop-only too, so
		// it keeps the host's default. A function rule is master's WebAuthenticationRule.
		const apiPrefix = `${basePath}/api`;
		const routeAuth = authEnabled ? { auth: (request) => (isDesktopOnlyApiPath(request?.url?.pathname ?? "", apiPrefix) ? "required" : "anonymous") } : {};
		const disposers = web ? [
			web.register({
				kind: "prefix",
				path: apiPrefix,
				...routeAuth,
				handler: (req, res) => {
					let url;
					try {
						url = new URL(req.url ?? "/", "http://x");
					} catch (err) {
						return bodyError(err, res);
					}
					const rest = url.pathname.slice(basePath.length + "/api".length);
					handleApi(req, res, url, rest).catch((err) => {
						// v2.7.2 review(S2)：catch 内再抛会变成 unhandled rejection 崩进程，
						// 记录日志并 try/catch 包裹兜底响应
						logger.warn(`mobile-remote: api handler error: ${err?.message ?? err}`);
						try {
							if (!res.headersSent) error(res, 500, "internal");
							else res.destroy();
						} catch {
							res.destroy?.();
						}
					});
				},
			}),
			web.register({
				kind: "exact",
				path: `${basePath}/qr.png`,
				// A-11: desktop-only (the QR carries the token): no "anonymous", the host's default applies.
				handler: (req, res) => {
					let url;
					try {
						url = new URL(req.url ?? "/", "http://x");
					} catch (err) {
						return bodyError(err, res);
					}
					serveQr(req, res, url).catch(() => {
						if (!res.headersSent) error(res, 500, "internal");
						else res.destroy();
					});
				},
			}),
		] : [];
		const offDesktop = watchDesktop(routeDeps);
		const unsubscribeSession = ctx.on("session/event", (s, e) => { onSessionEvent(s, e); stallWatch.observe(s, e); });
		const unsubscribeStatus = ctx.on("agent/status", onAgentStatus); phoneActions.register(); toolbox.register(); screenControl.register(); notifyPhone.registerTool(ctx); // T-41, T-52, T-99, T-315: after the session/event handler above (it must stay the first listener)
		// v2.7.2 review(M3/M4)：会话销毁 → 清理该会话全部跟踪状态（通知判定/活跃度/上下文/挂起帧）
		const unsubscribeDisposed = ctx.on("agent/disposed", ({ agent }) => {
			const sid = agentSessionId(agent);
			if (!sid) return;
			cancelDone(sid);
			turnCheckpoints.forgetSession(sid);
			activityMap.delete(sid);
			// 会话没了，这轮没落地的用户发言也不该留在内存里。
			memory.turns.forget(sid);
			contextWindowMap.delete(sid);
			titleCache.delete(sid);
			lastNeedsAnswerAt.delete(sid);
			pendingEpochs.delete(sid);
			// v3.0.0（方案 A）：会话销毁 → 持存排队消息一并清理（已被认领/丢弃语义，PC 端同理）
			if (heldQueue.has(sid)) {
				heldQueue.delete(sid);
				persistHeld();
			}
			for (const [key, f] of pendingFrames) {
				if (f.sessionId === sid) pendingFrames.delete(key);
			}
		});
		// v2.7.2 review(M4)：定期剪枝无界 Map（每 10 分钟）
		const pruneTimer = setInterval(() => {
			const now = Date.now();
			const HOUR = 3600 * 1000;
			for (const [k, t] of pushCooldowns) if (typeof t === "number" && now - t > 24 * HOUR) pushCooldowns.delete(k);
			for (const [k, t] of lastNeedsAnswerAt) if (typeof t === "number" && now - t > 10 * 60 * 1000) lastNeedsAnswerAt.delete(k);
			for (const [k, v] of titleCache) if (typeof v?.at === "number" && now - v.at > TITLE_CACHE_TTL) titleCache.delete(k);
			for (const [k, t] of activityMap) if (typeof t === "number" && now - t > 7 * 24 * HOUR) activityMap.delete(k);
			// v3.1.6（issue #14 复核）：消息时间表按**会话存在性**剪枝，不按消息时间新旧。
			// 判定收敛在纯函数 planMessageTimePrune（可单测），这里只做副作用。
			{
				const plan = planMessageTimePrune({
					messageTimeIds: [...messageTimeMap.keys()],
					corpusIds,
					corpusObservedAt,
					misses: corpusMisses,
					now,
				});
				for (const k of plan.remove) {
					messageTimeMap.delete(k);
					messageTimeBackfill.delete(k);
				}
				corpusMisses.clear();
				for (const k of plan.misses) corpusMisses.add(k);
			}
			// 回填缓存本身只是读取结果缓存：过期即失效，与会话存在性无关
			for (const [k, v] of messageTimeBackfill) {
				if (!corpusIds.has(k) && now - v.at > 7 * 24 * HOUR) messageTimeBackfill.delete(k);
			}
		}, 10 * 60 * 1000);
		pruneTimer.unref?.();
		// v3.0.0（方案 A）：持存消息释放守卫——agent/status idle 与 restart 恢复之外的兜底：
		// 每 30s 检查会话是否存在且空闲（插件重启后 agent 重载可能不再触发 idle 事件）
		const stallWatch = createDshStallWatch(routeDeps, { fed: true, logger, running: runningSessions, push: pushSend,
			titleOf: (sid) => notifyTitle(sid, ctx.get("sessions")?.get(sid)) }); // T-130 (1), T-374
		const heldSweepTimer = setInterval(() => {
			void stallWatch.tick();
			const agents = ctx.get("agents");
			for (const sid of heldQueue.keys()) {
				const agent = agents?.get(sid);
				if (agent && agent.status === "idle") releaseHeld(sid);
			}
		}, 30_000);
		heldSweepTimer.unref?.();
		// v2.7：任务视图变化 → 重发全部 session/jobs 帧（任务量少，全量最稳）
		// v3.1.6(issue #19)：0.2.0 移除了 onJobsChanged/onJobDone，改为统一的 events.subscribe。
		// 两个旧回调的行为完全一致（都是全量重发），故新代一个 { owners: "all" } 订阅即可覆盖
		// 生命周期事件（registered/progress/stopping/removed/settled）。旧代分支原样保留。
		// 注意旧代用的是 optional 调用：宿主若两者皆无，退化为"只在请求时推送"而非崩溃。
		const jobsRegistry = ctx.get("jobs");
		const rebroadcastSessionJobs = () => {
			// 没有移动端连接时，扫描的唯一目的（广播）不存在，直接跳过。
			if (connections.size === 0) return;
			for (const f of sessionJobsFrames()) broadcast(f);
		};
		let unsubscribeJobsEvents = null;
		let unsubscribeJobsChanged = null;
		let unsubscribeJobDone = null;
		if (jobsNeedsSessionId(jobsRegistry)) {
			// 评审 WARNING 3：统一事件流里含**高频 `output`** 事件（每次有效输出追加都发一次），
			// 而移动端的任务投影只有身份/标签/状态/起止时间，**不含输出内容**——output 触发的
			// 全量重发通常没有任何可见变化，却要为每个事件遍历全部会话并调 jobs.list。
			// 实测：40 会话 × 50 次 output = 2000 次 jobs.list（且零连接时也照跑）。
			// 故只处理真正影响投影的生命周期事件。
			unsubscribeJobsEvents = jobsRegistry?.events?.subscribe?.({ owners: "all" }, (event) => {
				if (event?.type === "output") return;
				rebroadcastSessionJobs();
			}) ?? null;
		} else {
			unsubscribeJobsChanged = jobsRegistry?.onJobsChanged?.(rebroadcastSessionJobs);
			unsubscribeJobDone = jobsRegistry?.onJobDone?.(rebroadcastSessionJobs);
		}
		const heartbeat = setInterval(() => {
			for (const res of [...connections]) {
				if (!pingDue(res)) continue; // T-370
				try {
					res.write(": ping\n\n"); res.dshWroteAt = Date.now();
					// review：心跳也做背压检查——卡死但不报错的慢客户端靠 5B/25s 永远到不了踢线
					if (typeof res.writableLength === "number" && res.writableLength > 256 * 1024) {
						dropConn(res);
					}
				} catch {
					dropConn(res); // 心跳写失败 → 僵尸连接立即清理
				}
			}
		}, 25000);
		heartbeat.unref();
		return () => {
			// v3.1.6（issue #14 复核）：先置卸载位并清空回填队列，再冲刷落盘。
			// 在飞的回填 await 期间会自行检查 disposed 并丢弃结果（否则热重载后
			// 会用旧实例的 map 覆盖新实例的 session-message-time.json）。
			disposed = true;
			// issue #28：卸载时停掉预热（未触发的 timer + 在飞的枚举/折叠）
			if (warmUpTimer) {
				clearTimeout(warmUpTimer);
				warmUpTimer = null;
			}
			warmUpController?.abort(new Error("mobile-remote: warm-up cancelled on dispose"));
			titleRefresher.dispose();
			flushTitleCache();
			backfillQueue.length = 0;
			backfillQueued.clear();
			// PR #31：Git 只读服务的轮询/缓存也要在卸载时停掉（两侧改动都需要，故合并保留）
			gitRead.stop();
			// v2.9.0 review(M#8)：卸载前冲刷未落盘的已读/活跃时间（去抖数据不丢）
			if (readPersistTimer) {
				clearTimeout(readPersistTimer);
				persistReadIds();
			}
			if (activityPersistTimer) {
				clearTimeout(activityPersistTimer);
				persistActivityNow();
			}
			// v3.1.6（issue #14）：消息时间表同样冲刷未落盘的写入
			if (messageTimePersistTimer) {
				clearTimeout(messageTimePersistTimer);
				persistMessageTimesNow();
			}
			for (const dispose of disposers) dispose();
			// v2.9.0：LAN 桥随插件卸载关闭（含在网连接，不留半开）
			try {
				lanServer?.close();
			} catch {}
			lanIpv6?.close();
			lanIpv6 = null;
			for (const socket of lanBridgeSockets) {
				try {
					socket.destroy();
				} catch {}
			}
			lanBridgeSockets.clear();
			lanServer = null;
			lanBridgeListening = false;
			offDesktop?.();
			unsubscribeSession();
			unsubscribeStatus(); liveActivity.close(); // T-36
			unsubscribeDisposed?.();
			clearInterval(pruneTimer);
			clearInterval(heldSweepTimer); stallWatch.stop();
			persistHeld(); // 卸载前冲刷持存排队消息
			// 主动调度器：停掉 tick（状态已落盘，下次启动接着算）
			try {
				proactive.stop();
			} catch {
				// 从未启动过，忽略
			}
			breakReminder.stop(); keepAwake.stop();
			memory.close();
			// v2.7.2 review：卸载时清理全部定时器与跟踪状态（避免对已 dispose 的 ctx 触发回调）
			for (const t of deferredAskTimers) clearTimeout(t);
			deferredAskTimers.clear();
			for (const t of doneTimers.values()) clearTimeout(t);
			doneTimers.clear();
			pendingOutcomes.clear();
			pendingEpochs.clear();
			lastNeedsAnswerAt.clear();
			unsubscribeJobsEvents?.();
			unsubscribeJobsChanged?.();
			unsubscribeJobDone?.();
			pendingFrames.clear();
			clearInterval(heartbeat);
			for (const res of connections) res.destroy();
			connections.clear();
		};
	}, "mobile-remote: /m routes and event bridge");
}




