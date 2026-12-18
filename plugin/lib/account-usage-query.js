/**
 * 账户用量与额度的上游查询（DeepSeek 余额 / Codex / OpenCode Go）。归一化纯函数在 account-usage.js。
 * 从 lib/index.js 原样拆出（行为不变）。
 */
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeCodexUsage, normalizeDeepSeekBalance, normalizeOpenCodeUsage } from "./account-usage.js";
import { safeFailureReason } from "./api-helpers.js";
import { readSettingsSection, readSettingsSectionStrict } from "./host-compat.js";

/** 插件自身版本：作为 DSH 账号请求的客户端版本头（读不到时退回 unknown）。 */
const pluginVersion = (() => {
	try {
		return createRequire(import.meta.url)("../package.json").version ?? "unknown";
	} catch {
		return "unknown";
	}
})();

/** DSH 账号服务默认的客户端身份；手机端可覆盖语言与时区。 */
function accountClientMetadata(client = {}) {
	return {
		version: typeof client.version === "string" && client.version !== "" ? client.version : pluginVersion,
		locale: typeof client.locale === "string" && client.locale !== "" ? client.locale : "zh-CN",
		timezoneOffsetSeconds: Number.isFinite(client.timezoneOffsetSeconds)
			? client.timezoneOffsetSeconds
			: -new Date().getTimezoneOffset() * 60,
	};
}

/** DSH 内置的 DeepSeek 账号服务；旧版宿主没有该能力时返回 undefined。 */
function deepSeekAccountService(ctx) {
	try {
		const service = ctx?.get?.("deepseekAccount");
		return service && typeof service.getBalance === "function" ? service : undefined;
	} catch {
		return undefined;
	}
}

/** 充值入口：账号服务给了部署地址就用它，否则用官方平台地址。 */
const DEFAULT_DEEPSEEK_TOP_UP = "https://platform.deepseek.com/top_up";

/** 与 PC 端设置页一致的凭据引用派生规则（v2.6）：路由 id 大写 → `<ID>_API_KEY`。 */
export function deriveKeyRef(provider) {
	return `${String(provider).toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
}

async function resolveCredentialValue(ctx, ref) {
	let value;
	try {
		const credentials = ctx.get("credentials");
		if (credentials?.resolve) value = (await credentials.resolve(credentialRef(ref)))?.value;
	} catch {
		// 环境变量兜底；不把凭据服务异常暴露给手机端。
	}
	if ((!value || typeof value !== "string") && typeof process.env[ref] === "string") value = process.env[ref];
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

async function resolveOpenCodeCredential(ctx, profileRef) {
	const validRef = (value) => typeof value === "string"
		&& value !== "DEEPSEEK_API_KEY"
		&& /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
	if (validRef(profileRef)) {
		const explicit = await resolveCredentialValue(ctx, profileRef);
		if (explicit) return explicit;
	}
	try {
		const credentials = ctx?.get?.("credentials");
		const record = typeof credentials?.readRecord === "function"
			? await credentials.readRecord("llm-pi-ai/opencode-go")
			: undefined;
		if (record?.kind === "api-key" && typeof record.key === "string" && record.key.trim() !== "") return record.key;
	} catch {
		// 旧版 credentials 服务没有 readRecord 时继续走引用/环境变量回退。
	}
	for (const ref of ["OPENCODE_GO_API_KEY", "OPENCODE_API_KEY"]) {
		const fallback = await resolveCredentialValue(ctx, ref);
		if (fallback) return fallback;
	}
	return undefined;
}

async function loadCodexConnect() {
	let bareError;
	try {
		return await import("dsh-codex-connect");
	} catch (error) {
		bareError = error;
	}
	const dshHome = typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME.trim() !== ""
		? process.env.DSH_HOME
		: join(homedir(), ".dsh");
	for (const profile of ["web", "desktop", "cli"]) {
		try {
			const profileRequire = createRequire(join(dshHome, "profiles", profile, "package.json"));
			const entry = profileRequire.resolve("dsh-codex-connect");
			return await import(pathToFileURL(entry).href);
		} catch {
			// 继续尝试其他 DSH profile；缺失时最终按“未安装”处理。
		}
	}
	throw bareError;
}

/**
 * 读取 DSH 登录的 DeepSeek 账号余额。
 *
 * 很多人是在 DSH 里用 DeepSeek 账号登录（`deepseekAccount` 服务持有登录凭证），
 * 而不是在「设置 → 模型」里填 API Key；只查 DEEPSEEK_API_KEY 会让他们整块余额消失。
 * 返回值区分三态：`ready` / `signed-out` / `failed`，`unavailable` 表示宿主没有账号能力。
 */
export async function queryDeepSeekAccountBalance(ctx, client = {}) {
	const service = deepSeekAccountService(ctx);
	if (!service) return { status: "unavailable" };
	const metadata = accountClientMetadata(client);
	let links;
	try {
		const state = await service.getState?.();
		links = state?.links;
		// getState 不可用时仍尝试 getBalance：它自己会在未登录时返回 null。
		if (state && state.status !== "credential-stored") return { status: "signed-out", links };
	} catch {
		// 账号状态读失败不等于未登录：继续走余额查询，由它给出真实结果。
	}
	let balance;
	try {
		balance = await service.getBalance(metadata);
	} catch (err) {
		return { status: "failed", failedReason: safeFailureReason(err), links };
	}
	if (balance === null) return { status: "signed-out", links };
	if (balance?.status !== "ready") return { status: "failed", failedReason: "账号余额查询失败", links };
	let profile;
	try {
		const result = await service.getProfile?.(metadata);
		if (result?.status === "ready") profile = result.value;
	} catch {
		// 账号标签是可选的展示信息，读失败不影响余额。
	}
	return {
		status: "ready",
		wallets: Array.isArray(balance.value) ? balance.value : [],
		bonusWallets: Array.isArray(balance.bonusWallets) ? balance.bonusWallets : [],
		profile,
		links,
	};
}

/** CNY 优先；没有 CNY 时用第一个钱包（与 API Key 余额的取值规则一致）。 */
function preferredWallet(wallets) {
	return wallets.find((wallet) => wallet?.currency === "CNY") ?? wallets[0];
}

async function queryDeepSeekUsage(ctx, client = {}) {
	const account = await queryDeepSeekAccountBalance(ctx, client);
	const topUpUrl = account.links?.topUpUrl ?? DEFAULT_DEEPSEEK_TOP_UP;
	if (account.status === "ready") {
		const wallet = preferredWallet(account.wallets);
		const bonus = preferredWallet(account.bonusWallets);
		return {
			configured: true,
			source: {
				id: "deepseek",
				title: "DeepSeek",
				kind: "balance",
				...(wallet ? { amount: wallet.balance, currency: wallet.currency } : {}),
				...(bonus ? { bonus: { amount: bonus.balance, currency: bonus.currency } } : {}),
				available: true,
				topUpUrl,
				...(account.profile && (account.profile.name || account.profile.contact) ? {
					account: {
						...(typeof account.profile.name === "string" && account.profile.name !== "" ? { displayName: account.profile.name } : {}),
						...(typeof account.profile.contact === "string" && account.profile.contact !== "" ? { maskedEmail: account.profile.contact } : {}),
					},
				} : {}),
			},
		};
	}
	const key = await resolveCredentialValue(ctx, "DEEPSEEK_API_KEY");
	if (!key) {
		// 账号已登录但余额查询失败：把失败原因报上去，而不是退回"未配置"。
		if (account.status === "failed") {
			return { configured: true, failed: true, failedId: "deepseek", failedReason: account.failedReason };
		}
		return { configured: false };
	}
	try {
		const response = await fetch("https://api.deepseek.com/user/balance", {
			headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
			signal: AbortSignal.timeout(15_000),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return { configured: true, failed: true, failedId: "deepseek", failedReason: `HTTP ${response.status}` };
		}
		const data = await response.json();
		const balance = normalizeDeepSeekBalance(data);
		return {
			configured: true,
			source: {
				id: "deepseek",
				title: "DeepSeek",
				kind: "balance",
				...balance,
				topUpUrl,
			},
		};
	} catch (err) {
		return { configured: true, failed: true, failedId: "deepseek", failedReason: safeFailureReason(err) };
	}
}

/**
 * 读取 Codex 代理配置（导出以便单测：issue #21 的回归点正在这里）。
 *
 * 返回值三态，**必须区分**：
 * - `{ enabled: false }` —— 设置读得到，但用户没开代理（走直连是正确的）；
 * - `{ enabled: true, url }` —— 代理已启用且地址有效；
 * - `{ enabled: true, url: undefined, unreadable: true }` —— **读不到宿主设置**。
 *   这是插件与宿主的接口问题，不是用户的选择；原实现把它误判为"代理未启用"，
 *   于是静默改走直连、最终以"Codex 余额消失"的形式暴露，根因完全不可见。
 */
export function codexProxyUrl(ctx, mod) {
	const namespace = mod.OPENAI_CODEX_SETTINGS_NAMESPACE ?? "llm-openai-codex";
	let settingsSvc;
	try {
		settingsSvc = ctx?.get?.("settings");
	} catch {
		settingsSvc = undefined;
	}
	// issue #21：原实现用 `settings.get()` 读该命名空间，而宿主 0.2.0 **移除了该方法**
	// （同一处破坏在 issue #19 已修过另两个调用点，这一处因是可选链写法 `?.get?.(` 被漏掉）。
	// 更要紧的是**语义**：读不到配置 ≠ 代理未启用。原实现把前者当作后者 → 返回 enabled:false
	// → 插件静默改走直连 chatgpt.com → 连接超时 → 表现为"手机看不到 Codex 余额"，
	// 而配置本身（enableProxy:true + proxyUrl）一直好好的，用户完全看不出根因。
	//
	// 评审 WARNING 3 的补充：仅判断"读取方法存在"不够——`get()` 抛错、`describe()` 抛错、
	// 或 describe 返回形状不合法时，宽松读取会把它们一律折叠成 undefined，再由 `?? {}`
	// 伪装成"命名空间不存在"。故此处用**严格读取**，只有"读取成功且命名空间确实不存在"
	// 才允许判定为"用户没开代理"。
	const read = readSettingsSectionStrict(settingsSvc, namespace);
	if (!read.ok) return { enabled: true, url: undefined, unreadable: true, reason: read.reason };
	const settings = read.value ?? {};
	try {
		const resolved = typeof mod.resolveOpenAICodexSettings === "function"
			? mod.resolveOpenAICodexSettings(settings)
			: settings;
		const enabled = resolved?.enableProxy === true || settings?.enableProxy === true;
		// 命名空间确实不存在 ⇒ 用户没开代理，走直连是正确行为（区别于上面的"读不了"）
		if (!enabled) return { enabled: false, url: undefined };
		const url = typeof mod.resolveOpenAICodexProxyUrl === "function"
			? mod.resolveOpenAICodexProxyUrl(resolved)
			: resolved?.proxyUrl;
		return { enabled: true, url: typeof url === "string" && url.trim() !== "" ? url : undefined };
	} catch {
		return { enabled: true, url: undefined, unreadable: true, reason: "settings-resolve-threw" };
	}
}

async function queryCodexUsage(ctx) {
	let mod;
	try {
		mod = await loadCodexConnect();
	} catch {
		return { configured: false };
	}
	if (typeof mod?.OpenAICodexCredentialStore !== "function"
		|| typeof mod?.openAICodexAuthStatus !== "function"
		|| typeof mod?.readOpenAICodexRateLimits !== "function") return { configured: false };
	let store;
	let captured;
	let proxyManager;
	try {
		store = new mod.OpenAICodexCredentialStore();
		// 新版返回同一账户快照；旧版没有该方法时仍可读取额度，但账户标签降级为可选。
		captured = typeof store.captureActiveAccount === "function" ? await store.captureActiveAccount() : store;
		if (!captured) return { configured: false };
		const status = await mod.openAICodexAuthStatus(captured);
		if (status?.authenticated !== true) return { configured: false };
		const proxy = codexProxyUrl(ctx, mod);
		if (proxy.enabled && (!proxy.url || typeof mod.OpenAICodexProxyManager !== "function")) {
			// v3.1.6(issue #21)：**必须区分**「读不到宿主配置」与「用户没开代理」。
			// 前者是插件与宿主的接口问题，后者是用户的选择；原实现把两者都归为 failed，
			// 于是 Codex 余额整块消失而原因无法归因（见 failedReason 的两种措辞）。
			return {
				configured: true, failed: true, failedId: "codex",
				failedReason: proxy.unreadable
					? "读不到宿主设置（settings 服务没有可用的读取方法），无法判断 Codex 代理配置"
					: (proxy.url ? "宿主未提供代理管理器" : "代理已启用但未配置代理地址"),
			};
		}
		proxyManager = proxy.enabled ? new mod.OpenAICodexProxyManager() : undefined;
		const readUsage = () => mod.readOpenAICodexRateLimits(captured);
		const usage = normalizeCodexUsage(proxyManager ? await proxyManager.run(proxy.url, readUsage) : await readUsage());
		let active;
		try {
			const accounts = typeof captured.accounts === "function" ? await captured.accounts() : [];
			active = Array.isArray(accounts) ? accounts.find((account) => account?.active === true) : undefined;
		} catch {
			// 账户标签是可选展示信息；额度投影成功时不因标签读取失败而隐藏来源。
		}
		return {
			configured: true,
			source: {
				id: "codex",
				title: "Codex",
				kind: "quota",
				...usage,
				...(active && (active.displayName || active.maskedEmail) ? {
					account: {
						...(typeof active.displayName === "string" && active.displayName !== "" ? { displayName: active.displayName } : {}),
						...(typeof active.maskedEmail === "string" && active.maskedEmail !== "" ? { maskedEmail: active.maskedEmail } : {}),
					},
				} : {}),
			},
		};
	} catch (err) {
		// v3.1.6(issue #21)：失败原因要能对上号（此前只记 failed，用户无从判断是网络、
		// 凭据还是插件读不到宿主配置）。detail 走脱敏。
		return { configured: true, failed: true, failedId: "codex", failedReason: safeFailureReason(err) };
	} finally {
		try {
			await proxyManager?.dispose?.();
		} catch {
			// 代理池释放失败不应掩盖已拿到的额度快照。
		}
	}
}

/** OpenCode Go usage, as documented (T-134). Same `usage.{rolling,weekly,monthly}` shape as before. */
export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";

async function queryOpenCodeUsage(ctx) {
	let profile;
	try {
		// issue #21：与 codexProxyUrl 同一种写法（可选链），同样受"0.2.0 移除 settings.get()"影响。
		// 此处目前**碰巧仍有数据**（额度走的是凭据解析路径，profile 只用于取 apiKeyEnv），
		// 但同一形式的读取必须一并改为跨代版本——否则换个宿主版本就会静默失效。
		const settingsSvc = ctx?.get?.("settings");
		const section = readSettingsSection(settingsSvc, "llm-pi-ai");
		profile = section?.providers?.["opencode-go"];
	} catch {
		profile = undefined;
	}
	const key = await resolveOpenCodeCredential(ctx, profile?.apiKeyEnv);
	if (!key) return { configured: false };
	// 不接受设置页可配置的 baseURL，避免把套餐密钥发送到非官方/内网地址。
	// T-134: the documented route (https://opencode.ai/docs/console/go/#usage); `/zen/go/v1/usage` is in no doc.
	const url = OPENCODE_GO_USAGE_URL;
	try {
		const response = await fetch(url, {
			headers: { authorization: `Bearer ${key}`, accept: "application/json" },
			signal: AbortSignal.timeout(15_000),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return { configured: true, failed: true, failedId: "opencode-go", failedReason: `HTTP ${response.status}` };
		}
		const source = normalizeOpenCodeUsage(await response.json());
		return { configured: true, source: { id: "opencode-go", title: "OpenCode Go", kind: "quota", ...source } };
	} catch (err) {
		return { configured: true, failed: true, failedId: "opencode-go", failedReason: safeFailureReason(err) };
	}
}

/**
 * T-134 (owner, D59): Codex quota is read through the documented `codex app-server` (lib/quota/codex-app-server.js).
 * The dsh-codex-connect route below calls the undocumented chatgpt.com/backend-api/wham/usage, so it runs only when
 * `codexConnect` is true (config `quota.codexConnect`, off unless the owner turns it on).
 */
export async function queryAccountUsage(ctx, client = {}, { codexConnect = false } = {}) {
	const results = await Promise.all([
		queryDeepSeekUsage(ctx, client),
		codexConnect ? queryCodexUsage(ctx) : { configured: false },
		queryOpenCodeUsage(ctx),
	]);
	const sources = results.filter((result) => result?.source).map((result) => result.source);
	const failures = results.filter((result) => result?.configured === true && result?.failed === true);
	return {
		ok: true,
		fetchedAt: new Date().toISOString(),
		sources,
		availableCount: sources.length,
		failedCount: failures.length,
		// v3.1.6(issue #21)：此前只给 failedCount。用户看到的是「Codex 整块消失」，
		// 却无法判断是凭据没配、网络不通、还是插件读不到宿主配置——定位只能靠猜。
		// 现在把**哪个来源失败、为什么失败**一并给出（无失败时省略该字段，保持响应稳定）。
		...(failures.length > 0 ? {
			failures: failures.map((result) => ({
				id: result.failedId ?? "unknown",
				reason: result.failedReason ?? "未提供原因",
			})),
		} : {}),
	};
}
