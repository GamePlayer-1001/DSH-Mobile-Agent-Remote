/**
 * HTTP routes: account usage, balance, token usage, defaults.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { queryAccountUsage, queryDeepSeekAccountBalance } from "../account-usage-query.js";
import { requireGet, requirePost, sendJson } from "../http-util.js";
import { rpcError } from "../rpc-adapter.js";
import { NOT_HANDLED } from "./route-groups.js";
import { addTokenUsage, emptyTotals, isUsageEvent } from "../usage-history.js";

export async function handleUsageRoutes(deps, req, res, url, rest, method, miss) {
	const {
		apiRpc, contextWindowMap, ctx, error, eventsOf, readJson,
	} = deps;
	// ── 用量与额度（DeepSeek / Codex / OpenCode Go，凭据只在电脑端使用） ──
	if (rest === "/account-usage") {
		if (requireGet(method, res)) return;
		const now = Date.now();
		const forceRefresh = url.searchParams.get("refresh") === "1";
		if ((!forceRefresh || (now - deps.accountUsageLastForcedAt < 2_000)) && deps.accountUsageCache && now - deps.accountUsageCache.at < 60_000) {
			sendJson(res, 200, deps.accountUsageCache.body);
			return;
		}
		if (!deps.accountUsageInFlight) {
			if (forceRefresh) deps.accountUsageLastForcedAt = now;
			// 手机的语言/时区只影响 DeepSeek 账号请求的身份头，不影响余额口径。
			const timezoneOffsetSeconds = Number(url.searchParams.get("tz"));
			deps.accountUsageInFlight = queryAccountUsage(ctx, {
				locale: url.searchParams.get("lang") ?? undefined,
				timezoneOffsetSeconds: Number.isFinite(timezoneOffsetSeconds) ? timezoneOffsetSeconds : undefined,
			}, { codexConnect: deps.config?.quota?.codexConnect === true }).then((body) => { // T-134: off unless the owner says
				if (body.failedCount === 0) deps.accountUsageCache = { at: Date.now(), body };
				else deps.accountUsageCache = null;
				return body;
			}).finally(() => {
				deps.accountUsageInFlight = null;
			});
		}
		try {
			sendJson(res, 200, await deps.accountUsageInFlight);
		} catch {
			// 单个来源失败已在 queryAccountUsage 内收敛；此处只防止意外的整体失败泄露细节。
			return error(res, 502, "account-usage-failed");
		}
		return;
	}

	// ── 余额查询（DSH 登录的 DeepSeek 账号优先，其次官方 /user/balance；凭据不经过移动端） ──
	if (rest === "/balance") {
		if (requireGet(method, res)) return;
		const now = Date.now();
		// 缓存兜底：官方 API 慢/抖动（国内常见）时，60 秒内直接返回最近一次成功结果
		if (deps.balanceCache && now - deps.balanceCache.at < 60000) {
			sendJson(res, 200, deps.balanceCache.body);
			return;
		}
		// 用 DeepSeek 账号登录的用户没有 API Key：先问宿主账号服务要余额。
		const account = await queryDeepSeekAccountBalance(ctx);
		if (account.status === "ready" && account.wallets.length > 0) {
			deps.balanceCache = {
				at: now,
				body: {
					ok: true,
					balance: {
						is_available: true,
						balance_infos: account.wallets.map((wallet) => ({
							currency: wallet.currency,
							total_balance: wallet.balance,
						})),
					},
					...(account.bonusWallets.length > 0 ? {
						bonus_infos: account.bonusWallets.map((wallet) => ({
							currency: wallet.currency,
							total_balance: wallet.balance,
						})),
					} : {}),
					topUpUrl: account.links?.topUpUrl ?? "https://platform.deepseek.com/top_up",
				},
			};
			sendJson(res, 200, deps.balanceCache.body);
			return;
		}
		let key;
		try {
			const credentials = ctx.get("credentials");
			if (credentials?.resolve) {
				const resolved = await credentials.resolve(credentialRef("DEEPSEEK_API_KEY"));
				key = resolved?.value;
			}
		} catch {
			// 回退到环境变量
		}
		if (!key) key = process.env.DEEPSEEK_API_KEY;
		if (!key) {
			if (account.status === "failed") return error(res, 502, "balance-failed", account.failedReason ?? "账号余额查询失败");
			return error(res, 400, "no-api-key", "未登录 DeepSeek 账号，也没有配置 DEEPSEEK_API_KEY（电脑端 设置 → 模型 里填写，或登录账号）");
		}
		try {
			const response = await fetch("https://api.deepseek.com/user/balance", {
				headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
				signal: AbortSignal.timeout(15_000),
			});
			if (!response.ok) {
				if (deps.balanceCache) {
					deps.balanceCache.body.stale = true;
					sendJson(res, 200, deps.balanceCache.body);
					return;
				}
				return error(res, 502, "balance-failed", `DeepSeek API HTTP ${response.status}`);
			}
			const data = await response.json();
			deps.balanceCache = { at: now, body: { ok: true, balance: data } };
			sendJson(res, 200, deps.balanceCache.body);
		} catch (err) {
			if (deps.balanceCache) {
				deps.balanceCache.body.stale = true;
				sendJson(res, 200, deps.balanceCache.body);
				return;
			}
			return error(res, 502, "balance-failed", err.message);
		}
		return;
	}

	// ── T-134 quota per agent (lib/quota/service.js): detected agents only; 404 while `quota.enabled` is off ──
	if (rest === "/quota/agents") {
		if (requireGet(method, res)) return;
		const body = await deps.quota?.agents?.({ force: url.searchParams.get("refresh") === "1" });
		if (!body) return error(res, 404, "not-found");
		sendJson(res, 200, body);
		return;
	}

	// ── T-184 option 3: the magpie switch (off by default); GET reads it, POST {enabled} sets it ──
	if (rest === "/quota/magpie") {
		if (!deps.quota?.enabled || typeof deps.quota.setMagpie !== "function") return error(res, 404, "not-found");
		if (method !== "GET") {
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			if (typeof body?.enabled !== "boolean") return error(res, 400, "bad-request", "enabled must be true or false");
			sendJson(res, 200, { ok: true, ...deps.quota.setMagpie(body.enabled) });
			return;
		}
		sendJson(res, 200, { ok: true, ...deps.quota.magpie() });
		return;
	}

	// ── T-258 (D100): the account switch. POST {platform, id}; the computer's own setting must be on (else 403), the agent
	// must have no running turn (409). GET lists the recent switches (the app's activity list). Never a lock-screen,
	// watch or push route: only the app's own request reaches this. ──
	if (rest === "/quota/switch") {
		if (!deps.quota?.enabled || typeof deps.quota.switchAccount !== "function") return error(res, 404, "not-found");
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		if (typeof body?.platform !== "string" || typeof body?.id !== "string") return error(res, 400, "bad-request", "platform and id are required");
		const out = await deps.quota.switchAccount({ platform: body.platform, id: body.id });
		if (!out.ok) return error(res, out.status, out.code);
		sendJson(res, 200, out);
		return;
	}
	if (rest === "/quota/switches") {
		if (requireGet(method, res)) return;
		const body = deps.quota?.switches?.();
		if (!body) return error(res, 404, "not-found");
		sendJson(res, 200, { ok: true, ...body });
		return;
	}

	// ── T-230: the quota alert settings; GET reads them, POST merges a patch (levels, early, drop, dropPoints, dropMinutes, idle) ──
	if (rest === "/quota/alerts") {
		if (!deps.quota?.enabled || typeof deps.quota.setAlertPrefs !== "function") return error(res, 404, "not-found");
		if (method !== "GET") {
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			const prefs = deps.quota.setAlertPrefs(body);
			if (!prefs) return error(res, 400, "bad-request", "levels: up to 2 whole numbers 1-50; dropPoints 5-80; dropMinutes 10-240; early, drop, idle: true or false");
			sendJson(res, 200, { ok: true, prefs });
			return;
		}
		sendJson(res, 200, { ok: true, prefs: deps.quota.alertPrefs() });
		return;
	}

	// ── T-135 token history by day, agent and model (lib/usage-history.js); only while `usageHistory.enabled` ──
	if (rest === "/usage/history") {
		if (requireGet(method, res)) return;
		if (!deps.usageHistory?.enabled) return error(res, 404, "not-found");
		sendJson(res, 200, deps.usageHistory.history({ days: url.searchParams.get("days") ?? 14 }));
		return;
	}

	// ── 会话 token 统计（聚合 assistant/message 的 usage） ──
	if (rest === "/usage") {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId");
		if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
		const sessions = ctx.get("sessions");
		const session = sessions?.get(sessionId);
		if (!session) return error(res, 404, "session-not-found");
		// T-135: the same fold as the token history (lib/usage-history.js), so the two always agree.
		const total = emptyTotals();
		let lastUsage = null; // 最近一次请求的用量样本（圆环同 PC 端口径：只取最新一轮，不用累计总量）
		const usageEvents = eventsOf(session);
		for (const event of usageEvents) {
			if (!isUsageEvent(event)) continue;
			addTokenUsage(total, event.data.usage);
			lastUsage = event.data.usage;
		}
		const billed = total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens;
		total.cacheHitRate = billed > 0 ? total.cacheReadTokens / billed : 0;
		// 上下文压力（圆环用）：最近一次请求的 prompt 侧 token，与 PC 端 contextPressure 同口径
		if (lastUsage) {
			total.pressureTokens = (lastUsage.inputTokens ?? 0) + (lastUsage.cacheReadTokens ?? 0) + (lastUsage.cacheWriteTokens ?? 0);
		}
		// 上下文窗口（PC 端圆环同源数据）：优先实时捕获值，回退扫描会话事件
		let contextWindow = contextWindowMap.get(sessionId);
		if (contextWindow === undefined) {
			for (let i = usageEvents.length - 1; i >= 0; i--) {
				const event = usageEvents[i];
				if (event.type === "request/context" && Number.isInteger(event.data?.contextWindow)) {
					contextWindow = event.data.contextWindow;
					break;
				}
			}
		}
		sendJson(res, 200, {
			ok: true,
			sessionId,
			usage: total,
			...(contextWindow === undefined ? {} : { contextWindow }),
		});
		return;
	}

	// 修改默认配置（Agent 预设 / 权限预设）——走 /api 桥 settings.update，
	// 与 PC 端设置页同一写入通道；不在 HTTP 回调里直接调 settings 服务（无 fiber 会崩进程）。
	if (rest === "/defaults") {
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		// Reject a session-only selection before either settings write, even in a mixed request.
		if (body.permissionPreset === "auto") {
			return error(res, 400, "session-only-permission", "自动审查仅限当前会话。请在会话输入框旁的权限菜单中选择，不能设为默认权限。");
		}
		// v3.1.5 S1：默认权限预设与会话级两条路径（/sessions 创建、/session-config）同款判据——
		// 否则手机端可绕过"选择完全访问需显式确认风险"的契约，静默把**全局**默认改成
		// danger-full-access（之后所有新建会话，含桌面端新建，都无沙箱）。preset 名同样先过
		// 内核声明的清单（与 applyPermissionPreset 的白名单同源），未知值不再转发给内核。
		if (typeof body.permissionPreset === "string" && body.permissionPreset !== "") {
			if (body.permissionPreset === "danger-full-access" && body.confirmDanger !== true) {
				return error(res, 400, "risk-confirmation-required", "选择完全访问需显式确认风险");
			}
			const permissionPresets = ctx.get("permissionPresets");
			if (!permissionPresets) return error(res, 503, "permission-service-unavailable", "权限服务不可用");
			if (!Array.isArray(permissionPresets.names) || !permissionPresets.names.includes(body.permissionPreset)) {
				return error(res, 400, "unknown-permission-preset", `unknown permission preset "${body.permissionPreset}"`);
			}
		}
		try {
			if (typeof body.agentPreset === "string" && body.agentPreset !== "") {
				await apiRpc("settings.update", { ns: "agent-presets", patch: { default: body.agentPreset } });
			}
			if (typeof body.permissionPreset === "string" && body.permissionPreset !== "") {
				await apiRpc("settings.update", { ns: "permission", patch: { defaultPreset: body.permissionPreset } });
			}
			sendJson(res, 200, { ok: true });
		} catch (e) {
			error(res, ...rpcError(e, "update-failed"));
		}
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
