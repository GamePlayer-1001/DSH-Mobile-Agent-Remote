/**
 * HTTP routes: the diagnostics report.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { readdir } from "node:fs/promises";
import { capabilityState, hostPeerSource, jobsNeedsSessionId, readSettingsSectionStrict } from "../host-compat.js";
import { requireGet, sendJson } from "../http-util.js";
import { NOT_HANDLED } from "./route-groups.js";

export async function handleDiagnosticsRoutes(deps, req, res, url, rest, method, miss) {
	const {
		actionEntries, apiRpc, approvalMode, authEnabled, config, ctx, eventsCapable, firstAgent, gatewayPeer,
		lanEnabled, lanHost, lanPort, name, notifStore, pendingApprovals, pendingFrames, pendingQuestions,
		pluginVersion, pushStatus, quietHoursConfigProblem, runtimeForm, runtimeMetrics,
	} = deps;
	// ── 环境诊断（能力探测，让个性化差异可见） ──
	if (rest === "/diagnostics") {
		if (requireGet(method, res)) return;
		// 服务探测（兼容性诊断）：每个内核服务缺失时的降级行为见 docs/CONSOLIDATED-DOCUMENTATION.en.md Part 09
		const probe = (name) => {
			try {
				return ctx.get(name) !== undefined;
			} catch {
				return false;
			}
		};
		const services = {
			webServer: !!(ctx.webServer && typeof ctx.webServer.register === "function"),
			agents: probe("agents"),
			sessions: probe("sessions"),
			llm: probe("llm"),
			permissionPresets: probe("permissionPresets"),
			agentPresets: probe("agentPresets"),
			workspaceRegistry: probe("workspaceRegistry"),
			approval: probe("approval"),
			credentials: probe("credentials"),
			messageFeedback: probe("messageFeedback"),
			userQuestions: probe("userQuestions"),
		};
		const checks = { modelsRpc: false, sessionsList: false, directories: false, workspaces: false, notifications: false, actions: false };
		try {
			const agents = ctx.get("agents");
			// v2.8.0 review：与 /catalog 同款 firstAgent 语义（roots 优先，无 root 退回 list 首项）
			const sid = firstAgent(agents)?.id;
			if (sid) {
				const directory = await apiRpc("session.models", { sessionId: sid });
				checks.modelsRpc = Array.isArray(directory?.groups) && directory.groups.length > 0;
			}
		} catch { /* false */ }
		try {
			checks.sessionsList = (ctx.get("sessions")?.list?.().length ?? 0) >= 0;
		} catch { /* false */ }
		try {
			const entries = await readdir(process.cwd(), { withFileTypes: true });
			checks.directories = entries.some((entry) => entry.isDirectory());
		} catch { /* false */ }
		try {
			checks.workspaces = (ctx.get("workspaceRegistry")?.list?.().length ?? 0) > 0;
		} catch { /* false */ }
		checks.notifications = notifStore.size >= 0;
		checks.actions = actionEntries.size >= 0;
		// v3.1.4（issue #14）：待答回放数与待答条目数**无条件输出**——
		// 此前挂在旧 apiProxy 分支内，现代内核下诊断页看不到，用户无法自查
		// "手机离线时审批帧有没有被记下来"（这正是 #14 Bug2 的排查现场）。
		// 语义：pendingFrames > 0 = 有离线期间挂起、手机重连会补发的待答帧；
		// pendingApprovals / pendingQuestions = 当前内存中的待答条目（手机可 /respond 结算）。
		checks.pendingFrames = pendingFrames.size;
		checks.pendingApprovals = pendingApprovals.size;
		checks.pendingQuestions = pendingQuestions.size;
		// v3.1.4（issue #14 建议 6）：各推送通道最近一次成功/失败（含错误摘要与时刻）。
		// App 诊断页对字符串值渲染为「ℹ key = value」，无需 App 侧改动即可直读。
		for (const target of config.pushUrls) {
			const status = pushStatus.get(target.name);
			checks[`push:${target.name}`] = status
				? `${status.ok ? "ok" : "fail"} ${new Date(status.at).toLocaleTimeString("zh-CN", { hour12: false })}${status.ok ? "" : ` · ${status.error}`}`
				: "idle（尚未投递）";
		}
		// v3.1.3（issue #9）：审批/问询呈现策略与通道（approvalMode 见 schema；
		// remoteEvents=true 表示瀑布已放行内核 $events 转发 → 桌面 GUI 与手机双端同卡）
		checks.approvalMode = approvalMode;
		checks.remoteEvents = eventsCapable();
		// ── v3.1.6(issue #19)：宿主能力三态报告（ADR 0017）────────────────────────
		// 插件**不设宿主版本门禁**，其成立前提就是"能力状态必须如实报出"。只报 services 的
		// 布尔存在性不够——本次四处不兼容全部是"服务在、调用不报错、语义已变"（能力语义漂移），
		// 两分法看不见它们，用户只会看到"某个功能没反应"。
		// 只列**本插件实际依赖且可能漂移**的接口，不做通用能力协商（宿主不提供契约版本）。
		const jobsSvc = ctx.get("jobs");
		const settingsSvc = ctx.get("settings");
		const gatewaySvc = ctx.get("typertGateway");
		const presetsSvc = ctx.get("permissionPresets");
		const workspaceSvc = ctx.get("workspaceRegistry");
		// issue #34：0.2.1 的进程内 peer 来源（`connection.createPeer`）；旧代靠网关 operator 兜底
		let connectionSvc;
		try {
			connectionSvc = ctx.get("connection");
		} catch {
			connectionSvc = undefined;
		}
		const peerSource = hostPeerSource(gatewaySvc, connectionSvc);
		// 真实探测，而不是只看工厂存在：`createPeer` 存在但抛错/返回空时，网关调用同样必失败，
		// 只探成员会把这种"假绿灯"留在面板上（正是本项要消灭的形态）。T-51：支持的宿主（≥0.2.1-rc.2）都要 Peer。
		const eventsPeerProbe = (() => {
			if (!gatewaySvc) return { state: "missing" };
			const peer = peerSource === "createPeer" ? gatewayPeer() : undefined;
			return peer && peer === deps.cachedOwnerPeer ? { state: "ok" } : { state: "drift", reason: "gateway-peer-source-missing" };
		})();
		// issue #30 评审 WARNING 3：`settings.read` **不能只看方法是否存在**。严格读取器已经能识别
		// "get()/describe() 抛错、describe 返回非数组、已认识命名空间的描述符缺 value"，真实读取会
		// 据此判为读不到；诊断必须共享同一判定，否则用户遇到 Codex/配置读取失败时，本次新增的三态
		// 诊断反而是绿的——正是 #19 要消灭的"语义漂移不可见"。
		// 探针命名空间取插件**真实读取**的那些：静态两处 + 运行中 llm 提供的可配置 provider。
		const settingsProbeNamespaces = new Set(["llm-openai-codex", "llm-pi-ai"]);
		try {
			for (const provider of ctx.get("llm")?.listConfigurableProviders?.() ?? []) {
				if (typeof provider?.settingsNs === "string" && provider.settingsNs !== "") {
					settingsProbeNamespaces.add(provider.settingsNs);
				}
			}
		} catch {
			// 取 provider 清单失败不影响其它能力项探测
		}
		const settingsReadProbe = (() => {
			if (!settingsSvc) return { state: "missing" };
			for (const ns of settingsProbeNamespaces) {
				const result = readSettingsSectionStrict(settingsSvc, ns);
				// "命名空间不存在"是合法状态（ok + value undefined），只有读不到才算漂移
				if (!result.ok) return { state: "drift", reason: result.reason };
			}
			return { state: "ok" };
		})();
		const hostCapabilities = {
			"jobs.callerShape": capabilityState(jobsSvc, (s) => typeof s.list === "function" && typeof s.kill === "function"),
			"jobs.eventsApi": capabilityState(jobsSvc, (s) => typeof s.events?.subscribe === "function" || typeof s.onJobsChanged === "function"),
			"settings.read": settingsReadProbe.state,
			// T-51：插件只用网关的公开契约（invoke / stream / wireStream.open）
			"gateway.wireStream": capabilityState(gatewaySvc, (s) => typeof s.invoke === "function" && typeof s.stream === "function" && typeof s.wireStream?.open === "function"),
			"permissionPresets.apply": capabilityState(presetsSvc, (s) => Array.isArray(s.names) && typeof s.apply === "function"),
			// 评审 WARNING 5：目录读取实际依赖的是私有 `presets`（见 /catalog 的 presetSpecs），
			// 与上面的 names/apply 是**不同**的成员。只探 names/apply 会出现：presets 缺失 →
			// 目录静默退化成"只有内置 read-only"，而诊断六项全绿、用户无法归因。
			// 故按**目录读取同一判据**单独探一项，把该降级显式报出。
			"permissionPresets.catalog": capabilityState(presetsSvc, (s) => s.presets !== null && typeof s.presets === "object"),
			"workspaceRegistry.stateWrite": capabilityState(workspaceSvc, (s) => typeof s.enqueueOperation === "function" && typeof s.requireState === "function" && typeof s.setState === "function"),
			// issue #34：上一项只探"开流方法在不在"。0.2.1 方法都在，但进程内调用还必须有活 Peer
			// （网关不再兜底）——只探存在性会把「开流必失败」报成绿灯，正是 ADR 0017 要防的
			// "服务在、成员在、语义已变"。
			"gateway.eventsPeer": eventsPeerProbe.state,
		};
		checks.hostCapabilities = hostCapabilities;
		// 已探测到的代际选择：便于人工核对插件实际走了哪条路径（排查"为什么这个功能表现不同"）
		checks.hostGeneration = {
			jobsCaller: jobsSvc ? (jobsNeedsSessionId(jobsSvc) ? "sessionId" : "agent") : "unknown",
			settingsRead: settingsSvc ? (typeof settingsSvc.get === "function" ? "get" : typeof settingsSvc.describe === "function" ? "describe" : "unknown") : "unknown",
			wireStreamArgs: gatewaySvc ? (typeof gatewaySvc.wireStream?.open === "function" ? "controlArg" : "legacyArg") : "unknown",
			// issue #34：实际走的 peer 路径（createPeer=0.2.1+ / none=必失败 / unknown=无网关）
			eventsPeer: !gatewaySvc ? "unknown" : eventsPeerProbe.state === "ok" ? peerSource : "none",
		};
		// 任一项非 ok 都必须给出可执行的原因，而不只是状态值
		const degradedCaps = Object.entries(hostCapabilities).filter(([, state]) => state !== "ok");
		// 需要归因的项（目前只有 settings.read 带 allow-list 原因码）：只报状态值查不出是哪一步坏了
		const hostCapabilityReasons = {};
		if (settingsReadProbe.reason) hostCapabilityReasons["settings.read"] = settingsReadProbe.reason;
		// issue #34：网关入口在、但拿不到可用 Peer —— 调用必失败，必须给出固定原因码
		if (eventsPeerProbe.reason) hostCapabilityReasons["gateway.eventsPeer"] = eventsPeerProbe.reason;
		if (Object.keys(hostCapabilityReasons).length > 0) checks.hostCapabilityReasons = hostCapabilityReasons;
		const capabilityNote = degradedCaps.length === 0
			? ""
			: `宿主能力非全绿：${degradedCaps.map(([name, state]) => `${name}=${state}${hostCapabilityReasons[name] ? `（${hostCapabilityReasons[name]}）` : ""}`).join("、")}——对应功能会明确报错或跳过，不会静默伪装成功（ADR 0017）`;
		const approvalNote = approvalMode === "both" && eventsCapable()
			? "approvalMode=both：桌面 GUI 与手机同卡、先答生效（$events 双端呈现，v3.1.3）"
			: approvalMode === "both"
				? "approvalMode=both 但 $events 通道不可用 → 按 mobile 语义降级（手机在线独占，桌面不弹）；看 checks.hostCapabilities.gateway.eventsPeer 与运行日志（0.2.1+ 的进程内开流需要活 Peer；该通道本身要求宿主 0.1.2-rc.1+ / 桌面 v2.0.5+）"
				: approvalMode === "desktop"
					? "approvalMode=desktop：审批/问询只走桌面 GUI，手机不弹卡"
					: "approvalMode=mobile：手机在线独占审批/问询（v3.1.2 行为），离线交桌面 GUI";
		sendJson(res, 200, {
			ok: true,
			plugin: { name: "dsh-mobile-remote", version: pluginVersion() },
			runtime: {
				// v3.1.3（真机验证发现）：DSH_DESKTOP 环境变量在桌面版插件加载链中并未置 1
				// （桌面启动器未传给插件进程）→ 桌面版恒显示 cli，误导诊断；改以
				// desktopBrowserAccess 服务探测（仅桌面版 2.0.5+ 提供，LAN 桥同源判定）兜底
				form: runtimeForm(ctx),
				host: ctx.webServer.host,
				port: ctx.webServer.port,
				cwd: process.cwd(),
				authEnabled,
				// v2.9.0：LAN 桥状态（enabled/配置端口 vs listening=实际监听成功；绑定失败时 QR/地址已回退）
				lanBridge: { enabled: lanEnabled, host: lanHost, port: lanPort, listening: deps.lanBridgeListening },
				// v3.1.3：实时计数指标（手机在线/会话/工作区/推送通道等，见 runtimeMetrics）
				metrics: runtimeMetrics(),
			},
			services,
			checks,
			notes: [
				approvalNote,
				// v3.1.0：建会话已对齐 PC 端 session.create 契约（setup 挂载预设组装）
				// ——skill 工具随预设装配，技能目录恢复注入；此前"移动端不注入技能目录"
				// 是插件缺 setup（经内核 composeAgent 对照确认），非内核缺陷。
				"skill-catalog: 移动端新建会话已随预设装配注入技能目录（v3.1.0 起）；若目录缺失请重启插件并查看本诊断",
				// v3.1.6(issue #19)：能力非全绿时才出现（常态不产生噪音）
				...(capabilityNote ? [capabilityNote] : []),
				...(quietHoursConfigProblem ? [quietHoursConfigProblem] : []),
			],
		});
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
