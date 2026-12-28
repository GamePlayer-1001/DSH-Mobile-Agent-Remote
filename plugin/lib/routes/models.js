/**
 * HTTP routes: model catalog, LLM providers, per-session config.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { deriveKeyRef } from "../account-usage-query.js";
import { redactPathText, redactSecretText } from "../api-helpers.js";
import { CUSTOM_NS, customDirEntry, customProviderRows, isCustomRoute } from "../custom-llm-providers.js";
import { isChannelApi, normalizeHeaders } from "../model-channels.js";
import { channelAgents, handleChannelRoutes, newChatDefault, probeChannelRoute } from "./model-channels.js"; // T-394
import { readSettingsSection, readSettingsSectionStrict } from "../host-compat.js";
import { requireGet, requirePost, sendJson } from "../http-util.js";
import { MAX_IMAGES_HARD } from "../image-limits.js";
import { projectionOf, rpcError } from "../rpc-adapter.js";
import { NOT_HANDLED } from "./route-groups.js";
import { trimTrailingSlashes } from "../trim-slashes.js";

export async function handleModelsRoutes(deps, req, res, url, rest, method, miss) {
	const {
		apiRpc, applyPermissionPreset, config, ctx, error, failureDetail, firstAgent, name, readJson,
		readSessionConfig, removeCredential,
	} = deps;
	// ── 移动端 v2：目录 / 配置 / 新建会话 / 通知 / 动作 ──
	if (rest === "/catalog") {
		if (requireGet(method, res)) return;
		// 目录缓存（15 秒）：避免每次打开页面都重新探测模型/预设
		const now = Date.now();
		if (url.searchParams.get("refresh") !== "1" && deps.catalogCache && now - deps.catalogCache.at < 15000) {
			sendJson(res, 200, deps.catalogCache.body);
			return;
		}
		const agents = ctx.get("agents");
		const first = firstAgent(agents);
		const models = [];
		// 旧字段仍下发供旧客户端读取；新界面严禁据此显示当前模型的可选强度。
		const reasoningEfforts = new Set();
		let deploymentDefault;
		const pushModels = async (provider, list) => {
			for (const model of list ?? []) {
				models.push({
					provider,
					id: model.id,
					name: model.name ?? model.id,
					...(model.description === void 0 ? {} : { description: model.description }),
					...(model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow }),
					...(model.reasoning === undefined ? {} : { reasoning: {
						efforts: (model.reasoning.efforts ?? []).map(({ id, name, description }) => ({ id, name, ...(description === undefined ? {} : { description }) })),
						...(model.reasoning.defaultEffort === undefined ? {} : { defaultEffort: model.reasoning.defaultEffort }),
					} }),
					// v3.0.0 图像链路：模型图片能力标注（inputModalities 含 "image"）
					...(llmRef ? { imageSupported: await imageSupportedOf(provider, model.id) } : {}),
				});
				for (const effort of model.reasoning?.efforts ?? []) reasoningEfforts.add(effort.id);
			}
		};
		const llmRef = ctx.get("llm");
		// v3.0.0 图像链路：模型图片能力（llm.resolveModelInfo → inputModalities），会话级缓存
		const imageSupportedCache = new Map();
		const imageSupportedOf = async (provider, modelId) => {
			const key = `${provider}/${modelId}`;
			if (imageSupportedCache.has(key)) return imageSupportedCache.get(key);
			let ok = false;
			try {
				const info = await llmRef.resolveModelInfo(provider, modelId);
				ok = Array.isArray(info?.inputModalities) && info.inputModalities.includes("image");
			} catch {
				ok = false;
			}
			imageSupportedCache.set(key, ok);
			return ok;
		};
		// v3.0.0 图像链路：限额从内核 session.history projections 取（与 PC 端同一组数字），取不到用内核默认。
		// v3.0.0(热修 02)：maxMessageImageBytes 兜底修正为 200MB——内核默认
		// DEFAULT_MAX_MESSAGE_IMAGE_BYTES = 200*1024*1024，此前误写 20MB，projection 缺失时
		// App 端总大小会被错误限制在 20MB（单张限额两者一致，均为 20MB）。
		const imageLimitsDefaults = {
			limitBy: "bytes",
			maxImagesHard: MAX_IMAGES_HARD,
			maxImageBytes: 20 * 1024 * 1024,
			maxImagesPerMessage: 20,
			maxMessageImageBytes: 200 * 1024 * 1024,
			maxImagePixels: 64e6,
			maxImageDimension: 8192,
			mediaTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"],
		};
		let imageLimitsCache = { at: 0, value: null };
		const imageLimitsOf = async (sessionId) => {
			if (imageLimitsCache.value && Date.now() - imageLimitsCache.at < 5 * 60 * 1000) return imageLimitsCache.value;
			try {
				const value = await apiRpc("session.control", {}, 15000);
				const limits = projectionOf(value, sessionId)?.imageLimits ?? null;
				if (limits && typeof limits === "object") {
					// The kernel's own count stays (old apps count by it); "limitBy bytes" is only advertised when the kernel
					// gives none, so the default 20 is then kept for old apps.
					const merged = { ...imageLimitsDefaults, ...limits };
					if (Object.hasOwn(limits, "maxImagesPerMessage")) {
						delete merged.limitBy;
						delete merged.maxImagesHard;
					}
					imageLimitsCache = { at: Date.now(), value: merged };
					return imageLimitsCache.value;
				}
			} catch {
				// 拿不到：兜底默认
			}
			return imageLimitsDefaults;
		};
		let providers = [];
		try {
			const llm = ctx.get("llm");
			if (first) {
				const directory = await apiRpc("session.models", { sessionId: first.id });
				deploymentDefault = directory?.default;
				for (const group of directory?.groups ?? []) await pushModels(group.id, group.models);
			} else if (llm) {
				// 无运行中 agent 时目录仍可提供部署默认及每模型能力。
				try {
					const directory = await apiRpc("session.models", {});
					deploymentDefault = directory?.default;
					for (const group of directory?.groups ?? []) await pushModels(group.id, group.models);
				} catch {
					for (const p of await llm.listProviders()) {
						await pushModels(p.id, await llm.listModels(p.id));
					}
				}
			}
			if (llm) {
				// 提供商元信息（显示名 + dormant 状态），供移动端分组显示
				let registered = [];
				let configurable = [];
				try {
					registered = await llm.listProviders();
					configurable = await llm.listConfigurableProviders();
				} catch {
					// 服务不可用：元信息留空（模型仍可显示）
				}
				const dormantIds = new Set(
					configurable.filter((c) => !registered.some((r) => r.id === c.provider)).map((c) => c.provider)
				);
				providers = [
					...registered.map((p) => ({ id: p.id, name: p.name, dormant: false })),
					...configurable
						.filter((c) => dormantIds.has(c.provider))
						.map((c) => ({ id: c.provider, name: c.displayName, dormant: true })),
				];
			}
		} catch {
			// 目录不可用时返回空列表，客户端显示"暂无模型"
		}
		const permissionPresets = ctx.get("permissionPresets");
		// v3.1.6(issue #19)：presets 是宿主 TS-private 成员；缺失时退化为"只列内置 read-only"，
		// 而不是抛 TypeError 让整个目录端点失败（该端点还承载模型目录，不应互相拖累）。
		const presetSpecs = permissionPresets?.presets;
		const presetEntries = presetSpecs && typeof presetSpecs === "object"
			? Object.entries(presetSpecs).map(([id, spec]) => ({ id, name: spec?.name ?? id, description: spec?.description }))
			: [];
		const permissionList = [
			{ id: "read-only", name: "Read Only", description: "只读 · 拒绝一切写入操作" },
			...presetEntries.filter((entry) => entry.id !== "read-only"),
		];
		const agentPresets = [];
		try {
			const presets = ctx.get("agentPresets");
			if (presets) {
				for (const preset of await presets.list()) {
					agentPresets.push({ id: preset.id, name: preset.name ?? preset.id, description: preset.description ?? "" });
				}
			}
		} catch {
			// 预设目录不可用时返回空列表
		}
		const defaults = {
			provider: deploymentDefault?.provider,
			model: deploymentDefault?.model,
			reasoningEffort: deploymentDefault?.reasoningEffort,
			permissionPreset: permissionPresets?.defaultSettings?.()?.defaultPreset,
			agentPreset: ctx.get("agentPresets")?.defaultId,
		};
		// v3.0.0 图像链路：图片限额下发（App 端发送前同 PC 端限制提示）
		const imageLimits = first ? await imageLimitsOf(first.id) : imageLimitsDefaults;
		deps.catalogCache = { at: now, body: {
			ok: true,
			models,
			providers,
			reasoningEfforts: [...reasoningEfforts],
			permissionPresets: permissionList,
			agentPresets,
			defaults,
			imageLimits,
		} };
		sendJson(res, 200, deps.catalogCache.body);
		return;
	}

	// ── v2.6：模型提供商（与 PC 端 设置→模型 同一配置通道） ──
	// T-394: the agents' channel choice and the new-chat default (lib/routes/model-channels.js).
	if (rest === "/llm-providers/agents" || rest === "/llm-providers/default") {
		await handleChannelRoutes(deps, req, res, rest, method);
		return;
	}
	if (rest === "/llm-providers") {
		const llm = ctx.get("llm");
		if (!llm) return error(res, 503, "llm-unavailable");
		const settings = ctx.get("settings");
		const credentials = ctx.get("credentials");
		if (method === "GET" || method === "HEAD") {
			// T-325: what cannot be read is named in `errors`, so the phone does not show "no providers" (or a
			// half-empty row) for a read failure. What could be read is still sent.
			const errors = new Set();
			const failed = (code, cause) => {
				errors.add(code);
				ctx.logger.warn(`mobile-remote: llm-providers ${code}: ${redactSecretText(cause?.message ?? cause, "")}`);
			};
			const listed = async (read) => {
				try {
					return await read();
				} catch (err) {
					failed("provider-list-unreadable", err);
					return null;
				}
			};
			const registeredRead = await listed(() => llm.listProviders());
			const configurableRead = await listed(() => llm.listConfigurableProviders());
			if (registeredRead === null && configurableRead === null) return error(res, 502, "providers-unreadable");
			const registered = registeredRead ?? [];
			const configurable = configurableRead ?? [];
			const describeKey = async (entry) => {
				if (!credentials || !entry.apiKeyRef) return;
				try {
					const info = await credentials.describe(credentialRef(entry.apiKeyRef));
					entry.keyConfigured = info?.configured ?? false;
					entry.keyWritable = info?.writable ?? false;
				} catch (err) {
					failed("credentials-unreadable", err);
				}
			};
			const rows = [];
			const seen = new Set();
			for (const p of registered) {
				rows.push({ id: p.id, name: p.name, dormant: false, settingsNs: null, settingsPath: [], baseURL: null, apiKeyRef: null, keyConfigured: false, keyWritable: false, catalogModels: null });
				seen.add(p.id);
			}
			for (const c of configurable) {
				const row = rows.find((r) => r.id === c.provider);
				const entry = row ?? { id: c.provider, name: c.displayName, dormant: true, settingsNs: c.settingsNs, settingsPath: c.settingsPath ?? [], baseURL: null, apiKeyRef: null, keyConfigured: false, keyWritable: false, catalogModels: null };
				entry.settingsNs = c.settingsNs;
				entry.settingsPath = c.settingsPath ?? [];
				if (settings && entry.settingsNs) {
					// v3.1.6(issue #19)：0.2.0 移除了 settings.get(ns)，改由 describe() 提供；
					// 跨代读取由 readSettingsSectionStrict 收敛：读不到记进 errors，命名空间不存在则留空。
					const section = readSettingsSectionStrict(settings, entry.settingsNs);
					if (!section.ok) failed("provider-settings-unreadable", section.reason);
					let prof = section.ok ? section.value : undefined;
					for (const k of entry.settingsPath) prof = prof?.[k];
					if (prof && typeof prof === "object") {
						entry.baseURL = typeof prof.baseURL === "string" ? prof.baseURL : null;
						entry.apiKeyRef = typeof prof.apiKeyEnv === "string" && prof.apiKeyEnv !== "" ? prof.apiKeyEnv : null;
						entry.catalogModels = Array.isArray(prof.models)
							? prof.models.map((m) => ({ id: m.id, name: m.name ?? m.id }))
							: null;
					}
				}
				await describeKey(entry);
				if (row) Object.assign(row, entry);
				else rows.push(entry);
			}
			// T-170 stage 2: custom OpenAI-protocol providers added from the phone or the desktop's custom card.
			let custom = [];
			try {
				custom = customProviderRows(settings, configurable);
			} catch (err) {
				failed("provider-settings-unreadable", err);
			}
			for (const entry of custom) {
				await describeKey(entry);
				// T-394: a saved channel the host has registered is listed from its profile (address, key, protocol).
				const live = rows.find((r) => r.id === entry.id);
				if (!live) rows.push(entry);
				else if (!live.settingsNs) Object.assign(live, entry);
				else Object.assign(live, { custom: true, api: entry.api, headerNames: entry.headerNames });
			}
			// T-394: who uses which channel, and what a new chat starts with.
			const agents = await channelAgents(deps.agentHub);
			const newChat = newChatDefault({ ctx });
			sendJson(res, 200, { ok: true, providers: rows, agents, newChatDefault: newChat, ...(errors.size > 0 ? { errors: [...errors] } : {}) });
			return;
		}
		if (method === "POST") {
			const body = await readJson(req, res);
			if (body === undefined) return;
			const provider = typeof body.provider === "string" ? body.provider : "";
			const ns = typeof body.settingsNs === "string" ? body.settingsNs : "";
			const baseURL = typeof body.baseURL === "string" ? body.baseURL.trim() : "";
			const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
			// 安全：只允许写入配置目录中声明的命名空间（防止任意 settings 写入）
			let configurable = [];
			try {
				configurable = await llm.listConfigurableProviders();
			} catch {
				// 目录不可用
			}
			const dir = configurable.find((c) => c.provider === provider && c.settingsNs === ns) ?? customDirEntry(provider, ns, configurable);
			if (!dir) return error(res, 400, "unknown-provider", "提供商不在可配置目录中");
			if (!settings) return error(res, 503, "settings-unavailable");
			if (baseURL === "") return error(res, 400, "baseURL-required");
			// T-394: a channel speaks one of three protocols and may carry request headers (lib/model-channels.js).
			const custom = ns === CUSTOM_NS && isCustomRoute(provider);
			if (body.api !== undefined && custom && !isChannelApi(body.api)) return error(res, 400, "protocol-unsupported");
			const path = dir.settingsPath ?? [];
			// 密钥引用：profile 已记录则沿用（与 PC 端一致），否则按 deriveKeyRef 派生
			let ref = null;
			let existingProfile = null;
			try {
				// v3.1.6(issue #19)：跨代读取（0.1.x 走 get，0.2.x 走 describe）。
				const section = readSettingsSection(settings, ns);
				let prof = section;
				for (const k of path) prof = prof?.[k];
				if (prof && typeof prof === "object") {
					existingProfile = prof;
					if (typeof prof.apiKeyEnv === "string" && prof.apiKeyEnv !== "") ref = prof.apiKeyEnv;
				}
			} catch {}
			// 模型归一化：接受 [{id, name?}] 或字符串数组
			const normalizeModels = (list) =>
				list
					.map((m) =>
						typeof m === "string"
							? { id: m }
							: { id: String(m?.id ?? ""), ...(typeof m?.name === "string" && m.name !== "" ? { name: m.name } : {}) }
					)
					.filter((m) => m.id !== "");
			const models = Array.isArray(body.models) && body.models.length > 0 ? normalizeModels(body.models) : null;
			let ops;
			let keyRemovalError = false;
			// v2.9.0 review(M#12)：settings.mutate/credentials.set 在 HTTP 回调直调（无 fiber），
			// 失败不能裸抛（会沿 handleApi 外层 catch 落 500 internal）——显式捕获映射 4xx+ 日志
			try {
			if (path.length === 0) {
				// deepseek 风格（整节即 profile）：字段级补丁，保留其他配置
				ops = [{ op: "set", path: ["baseURL"], value: baseURL }];
				if (models) ops.push({ op: "set", path: ["models"], value: models });
				if (apiKey !== "" || body.removeKey === true) {
					if (!credentials) return error(res, 503, "credentials-unavailable");
					ref = ref ?? deriveKeyRef(provider);
					ops.push({ op: "set", path: ["apiKeyEnv"], value: ref });
					if (apiKey !== "") await credentials.set(credentialRef(ref), apiKey);
					else keyRemovalError = await removeCredential(credentials, ref);
				}
			} else {
				// pi-ai 风格（providers.<route>）：整体 profile（与 PC 端 CustomProviderCard 同款形状）
				if (apiKey !== "" || body.removeKey === true) {
					if (!credentials) return error(res, 503, "credentials-unavailable");
					ref = ref ?? deriveKeyRef(provider);
					if (apiKey !== "") await credentials.set(credentialRef(ref), apiKey);
					else keyRemovalError = await removeCredential(credentials, ref);
				}
				const profile = {
					...(existingProfile && typeof existingProfile === "object" ? existingProfile : {}),
					...(typeof body.displayName === "string" && body.displayName !== "" ? { displayName: body.displayName } : {}),
					...(typeof body.api === "string" && body.api !== "" ? { api: body.api } : {}),
					baseURL,
					...(models ? { models } : {}),
				};
				if (custom && body.headers !== undefined) {
					const h = normalizeHeaders(body.headers, existingProfile?.headers ?? {});
					if (!h.ok) return error(res, 400, h.code);
					if (Object.keys(h.headers).length > 0) profile.headers = h.headers;
					else delete profile.headers;
				}
				if (apiKey !== "" || body.removeKey === true) {
					if (apiKey !== "") profile.apiKeyEnv = ref;
					else delete profile.apiKeyEnv;
				}
				ops = [{ op: "set", path, value: profile }];
			}
			await settings.mutate(ns, ops);
			} catch (err) {
				const message = redactSecretText(err?.message ?? err, apiKey); // T-182
				ctx.logger.warn(`mobile-remote: llm-providers 写入失败：${message}`);
				return error(res, err?.status ?? 400, "provider-write-failed", failureDetail({ message })); // v3.1.5 S7：详情脱敏
			}
			// 审计 S5：删除凭据失败不再静默 —— 配置层已不再引用该 key，但凭据库里可能仍有残留，
			// 用 keyRemovalError 如实告知客户端（追加字段，旧客户端忽略即可）。
			sendJson(res, 200, { ok: true, provider, apiKeyRef: ref, keyConfigured: apiKey !== "", ...(keyRemovalError ? { keyRemovalError: true } : {}) });
			return;
		}
		return error(res, 405, "method-not-allowed");
	}

	if (rest === "/llm-providers/probe") {
		if (requirePost(method, res)) return;
		const llm = ctx.get("llm");
		if (!llm) return error(res, 503, "llm-unavailable");
		const body = await readJson(req, res);
		if (body === undefined) return;
		const ns = typeof body.settingsNs === "string" ? body.settingsNs : "";
		const baseURL = typeof body.baseURL === "string" ? body.baseURL.trim() : "";
		const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
		if (ns === "" || baseURL === "") return error(res, 400, "bad-request", "settingsNs 与 baseURL 必填");
		// 安全：仅允许探测配置目录声明的命名空间
		let configurable = [];
		try {
			configurable = await llm.listConfigurableProviders();
		} catch {
			// 目录不可用
		}
		if (!configurable.some((c) => c.settingsNs === ns)) return error(res, 400, "unknown-namespace");
		// T-394: a channel (protocol named, or a saved channel route) is probed by us with its draft headers.
		if (ns === CUSTOM_NS && (typeof body.api === "string" || typeof body.protocol === "string" || isCustomRoute(body.provider))) {
			return probeChannelRoute({ ctx, error, fetchImpl: deps.probeFetch }, res, body);
		}
		try {
			let discovered = null;
			let usedFallback = false;
			try {
				discovered = await llm.discoverModels(ns, {
					baseURL,
					// DSH reads `api` and `apiKey` (LlmModelDiscoveryRequest, 0.2.2-rc.5 to 0.3.0-rc.4).
					...(typeof body.protocol === "string" && body.protocol !== "" ? { api: body.protocol } : {}),
					...(apiKey !== "" ? { apiKey } : {}),
				});
			} catch (err) {
				// 内核适配器未注册模型探测（rc.5 deepseek 适配器即如此）：
				// 回退 OpenAI 兼容 `GET {baseURL}/models` 探测（dormant 提供商均为 chat-completions 协议）
				if (String(err?.message ?? err).includes("no model discovery")) {
					usedFallback = true;
					const headers = { accept: "application/json", ...(apiKey !== "" ? { authorization: `Bearer ${apiKey}` } : {}) };
					const resp = await fetch(`${trimTrailingSlashes(baseURL)}/models`, { headers, signal: AbortSignal.timeout(10_000) });
					if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
					const j = await resp.json();
					discovered = (Array.isArray(j?.data) ? j.data : []).map((m) => ({
						id: typeof m.id === "string" ? m.id : String(m.id ?? ""),
						...(typeof m.name === "string" ? { name: m.name } : {}),
						...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
					}));
				} else {
					throw err;
				}
			}
			sendJson(res, 200, { ok: true, models: discovered ?? [], fallback: usedFallback });
		} catch (err) {
			const raw = redactSecretText(err?.message ?? err, apiKey); // T-182
			// v3.1.0：探测报错可操作化——适配器的机械原文映射为中文修复建议（原始错误保留供排查）
			const friendly =
				/(^|\s)(401|403)\b|answered 401|answered 403|HTTP 401|HTTP 403/.test(raw)
					? "API Key 无效或未填写：请在该条目填入有效的 API Key 后重试（探测不会携带已保存的密钥）；DeepSeek 官方模型内置可用，无需探测"
					: /could not reach|fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ERR_CONNECTION|ERR_SOCKET|ETIMEDOUT|timed out|timeout/i.test(raw)
						? "无法连接该端点：请检查网络与 baseURL（需以 http:// 或 https:// 开头并含主机名，如 https://api.deepseek.com）"
						: /404|not found/i.test(raw)
							? "该端点没有 /models 接口（HTTP 404）：请确认 baseURL 为该服务的 API 根地址，或改用手动输入模型"
							: null;
			// v3.1.5 S7：探测错误里的原始异常可能带本机路径 → 脱敏后再回客户端
			return error(res, 400, "probe-failed", redactPathText(friendly ? `${friendly}（原始错误：${raw}）` : raw));
		}
		return;
	}

	if (rest === "/session-config") {
		let sessionId = url.searchParams.get("sessionId");
		let body;
		if (method === "POST") {
			body = await readJson(req, res);
			if (body === undefined) return;
			if (typeof body?.sessionId === "string") sessionId = body.sessionId;
		}
		if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
		if (method === "GET" || method === "HEAD") {
			const config = await readSessionConfig(sessionId);
			sendJson(res, 200, { ok: true, sessionId, config });
			return;
		}
		if (method === "POST") {
			const sessions = ctx.get("sessions");
			const session = sessions?.get(sessionId);
			const modelConfigPatch = body.model !== undefined || body.provider !== undefined || body.reasoningEffort !== undefined || body.resetReasoningEffort !== undefined;
			// 模型选择由 session.selectModel 解析/恢复持久会话；sessions map 只含当前挂载会话。
			// 权限预设仍依赖本地 Session 对象，不能在缺失时应用。
			if (!session && (!modelConfigPatch || body.permissionPreset !== undefined)) return error(res, 404, "session-not-found");
			if (modelConfigPatch) {
				if (body.resetReasoningEffort !== undefined && body.resetReasoningEffort !== true) return error(res, 400, "bad-request", "invalid resetReasoningEffort");
				if (body.resetReasoningEffort === true && body.reasoningEffort !== undefined) return error(res, 400, "bad-request", "choose effort or reset, not both");
				const explicitModel = body.model !== undefined || body.provider !== undefined;
				if (explicitModel && (typeof body.provider !== "string" || !body.provider || typeof body.model !== "string" || !body.model)) {
					return error(res, 400, "bad-request", "provider and model required together");
				}
				if (body.reasoningEffort !== undefined && (typeof body.reasoningEffort !== "string" || !body.reasoningEffort)) {
					return error(res, 400, "bad-request", "invalid reasoningEffort");
				}
				// 不带模型只改强度：严格复用待生效选择，绝不拿 lastUsed 或 DeepSeek 兜底。
				const current = explicitModel ? undefined : await readSessionConfig(sessionId);
				const provider = explicitModel ? body.provider : current?.provider;
				const model = explicitModel ? body.model : current?.model;
				if (!provider || !model) return error(res, 409, "model-selection-unavailable", "无法确认待生效模型，请重新选择模型");
				try {
					await apiRpc("session.selectModel", {
						sessionId, provider, model,
						// 新模型与“跟随默认”都省略 effort，由内核按该模型目录决定。
						...(body.reasoningEffort === undefined ? {} : { reasoningEffort: body.reasoningEffort }),
					});
				} catch (err) {
					return error(res, ...rpcError(err, "model-select-failed"));
				}
			}
			if (body.permissionPreset !== undefined) {
				if (body.permissionPreset === "danger-full-access" && body.confirmDanger !== true) {
					return error(res, 400, "risk-confirmation-required", "选择完全访问需显式确认风险");
				}
				try {
					applyPermissionPreset(session, body.permissionPreset);
				} catch (err) {
					return error(res, err.status ?? 400, "permission-apply-failed", err.message);
				}
			}
			const config = await readSessionConfig(sessionId);
			sendJson(res, 200, { ok: true, sessionId, config });
			return;
		}
		return error(res, 405, "method-not-allowed");
	}
	miss.now = true;
	return NOT_HANDLED;
}
