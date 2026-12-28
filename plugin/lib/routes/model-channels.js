/**
 * T-394 (b): the phone's "Model channels" page, the parts lib/routes/models.js does not have (that file keeps the
 * provider list, the save and the probe and calls in here):
 *
 *   GET  (inside /llm-providers)   `agents`: the agents installed here and the channel each one uses;
 *                                  `newChatDefault`: the model and effort a new DSH chat starts with.
 *   POST /llm-providers/agents     { agent, channel | null }: give an agent a channel's endpoint and key, or its own
 *                                  login back. Only agents of AGENT_CHANNELS, only a channel of the agent's protocol
 *                                  that has a key. Takes effect at the agent's next start (lib/acp/hub.js spawnFor).
 *   POST /llm-providers/default    { provider, model, reasoningEffort? }: DSH 0.3's `agentDefaultModel` service. It is
 *                                  the one default DSH keeps, and DSH itself overwrites it with every model chosen in
 *                                  any chat (dsh-api-session-controller selectModel → saveSelection): it is "the last
 *                                  choice". The answer says so (`followsLast`), and the phone shows it. A host without
 *                                  the service (0.2.x) cannot set it (`settable: false`).
 */
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { requirePost, sendJson } from "../http-util.js";
import { redactSecretText } from "../api-helpers.js";
import { AGENT_CHANNELS, ChannelProbeError, channelProfile, isChannelApi, normalizeHeaders, probeChannel } from "../model-channels.js";
import { isCustomRoute } from "../custom-llm-providers.js";

const defaultService = (ctx) => {
	try {
		const svc = ctx?.get?.("agentDefaultModel");
		return svc && typeof svc.currentSelection === "function" ? svc : null;
	} catch {
		return null;
	}
};

/**
 * What a new DSH chat starts with: { provider, model, reasoningEffort?, settable, followsLast }. On a host without the
 * service (0.2.x) provider and model are null and the phone shows the catalog's deployment default (GET /catalog).
 */
export function newChatDefault({ ctx }) {
	const svc = defaultService(ctx);
	if (svc) {
		try {
			const s = svc.currentSelection();
			if (s?.provider && s?.model) {
				return {
					provider: s.provider, model: s.model,
					...(s.reasoningEffort !== undefined ? { reasoningEffort: String(s.reasoningEffort) } : {}),
					settable: typeof svc.saveSelection === "function", followsLast: true,
				};
			}
		} catch {
			// unreadable: as a host without it
		}
	}
	return { provider: null, model: null, settable: false, followsLast: true };
}

/** The agents for the "who uses it" part: installed agents, each with the channel it uses (null = its own login). */
export async function channelAgents(agentHub) {
	if (!agentHub?.channelShares) return [];
	let installed = [];
	try {
		installed = (await agentHub.installedAgents?.()) ?? [];
	} catch {
		installed = [];
	}
	const shares = agentHub.channelShares.all();
	return installed.map((a) => ({
		id: a.id,
		name: AGENT_CHANNELS[a.id]?.name ?? a.name,
		// The protocol this agent can take a channel of; null: it keeps its own login, nothing to offer.
		api: AGENT_CHANNELS[a.id]?.api ?? null,
		channel: shares[a.id]?.channel ?? null,
	}));
}

/** Probe text for the phone, by code (lib/routes/models.js puts it beside the code). */
const PROBE_TEXT = {
	unreachable: "无法连接这个地址：请检查网络和地址",
	unauthorized: "地址拒绝了这个 Key（401 / 403）：请检查 API Key",
	"not-this-protocol": "这个地址不像所选协议的服务：换一个协议，或检查地址",
	"http-error": "这个地址返回了错误",
	"invalid-key": "API Key 里有不能放进请求头的字符：只粘贴 Key 本身",
	"protocol-unsupported": "不支持这个协议",
};

/**
 * The probe of a channel (ns `llm-pi-ai`, a protocol named): our own request with the draft's headers. A blank key
 * on a saved channel uses its stored key, read from the host's credential store for this request only.
 * Answers { ok, models } or 400 `probe-<code>` (probe-unreachable, probe-unauthorized, probe-not-this-protocol, …).
 */
export async function probeChannelRoute({ ctx, error, fetchImpl }, res, body) {
	const api = typeof body.api === "string" ? body.api : typeof body.protocol === "string" ? body.protocol : "openai-completions";
	if (!isChannelApi(api)) return error(res, 400, "protocol-unsupported");
	const baseURL = typeof body.baseURL === "string" ? body.baseURL.trim() : "";
	let u;
	try { u = new URL(baseURL); } catch { u = null; }
	if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return error(res, 400, "bad-request", "baseURL");
	const route = isCustomRoute(body.provider) ? body.provider : null;
	let settings = null;
	let credentials = null;
	try { settings = ctx.get("settings"); credentials = ctx.get("credentials"); } catch { /* absent */ }
	const saved = route ? channelProfile(settings, route) : null;
	// T-380: the stored key and header values go only to the saved channel's own origin, never to one the request names.
	const originOf = (v) => { try { return new URL(v).origin; } catch { return null; } };
	const stored = saved && originOf(saved.baseURL) === u.origin ? saved : null;
	const headers = normalizeHeaders(body.headers === undefined ? stored?.headers ?? {} : body.headers, stored?.headers ?? {});
	if (!headers.ok) return error(res, 400, headers.code);
	let apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
	if (apiKey === "" && stored && typeof stored.apiKeyEnv === "string" && stored.apiKeyEnv !== "" && credentials) {
		try {
			apiKey = (await credentials.resolve(credentialRef(stored.apiKeyEnv)))?.value ?? "";
		} catch {
			apiKey = "";
		}
	}
	try {
		const models = await probeChannel({ api, baseURL, apiKey, headers: headers.headers, ...(fetchImpl ? { fetchImpl } : {}) });
		sendJson(res, 200, { ok: true, models, fallback: false });
	} catch (err) {
		const code = err instanceof ChannelProbeError ? err.code : "unreachable";
		const status = err instanceof ChannelProbeError ? err.status : undefined;
		const text = `${PROBE_TEXT[code] ?? PROBE_TEXT.unreachable}${status ? `（HTTP ${status}）` : ""}`;
		ctx.logger?.warn?.(`mobile-remote: channel probe ${code}${status ? ` ${status}` : ""}: ${redactSecretText(u.origin, apiKey)}`);
		// `error` names the reason, so the phone (ApiException.code) words it in its own language; `detail` is for logs.
		sendJson(res, 400, { error: `probe-${code}`, code, ...(status ? { status } : {}), detail: text });
	}
}

/** POST /llm-providers/agents and /llm-providers/default. Returns false when the path is neither. */
export async function handleChannelRoutes(deps, req, res, rest, method) {
	if (rest !== "/llm-providers/agents" && rest !== "/llm-providers/default") return false;
	if (requirePost(method, res)) return true;
	const { ctx, error, readJson } = deps;
	const body = await readJson(req, res);
	if (body === undefined) return true;
	if (rest === "/llm-providers/agents") {
		const hub = deps.agentHub;
		if (!hub?.channelShares) return error(res, 409, "agent-hub-off"), true;
		const agent = typeof body.agent === "string" ? body.agent : "";
		const want = AGENT_CHANNELS[agent]?.api;
		if (!want) return error(res, 400, "agent-unsupported"), true;
		const route = body.channel === null ? null : typeof body.channel === "string" ? body.channel : undefined;
		if (route === undefined) return error(res, 400, "bad-request", "channel"), true;
		if (route !== null) {
			let settings = null;
			let credentials = null;
			try { settings = ctx.get("settings"); credentials = ctx.get("credentials"); } catch { /* absent */ }
			const prof = channelProfile(settings, route);
			if (!prof) return error(res, 404, "unknown-channel"), true;
			if (prof.api !== want) return error(res, 409, "protocol-mismatch"), true;
			let hasKey = false;
			try {
				hasKey = typeof prof.apiKeyEnv === "string" && prof.apiKeyEnv !== "" && Boolean((await credentials?.describe(credentialRef(prof.apiKeyEnv)))?.configured);
			} catch {
				hasKey = false;
			}
			if (!hasKey) return error(res, 409, "channel-has-no-key"), true;
		}
		try {
			hub.channelShares.set(agent, route);
		} catch (err) {
			return error(res, 500, "share-write-failed", redactSecretText(err?.message ?? err)), true;
		}
		sendJson(res, 200, { ok: true, agents: await channelAgents(hub) });
		return true;
	}
	// /llm-providers/default
	const svc = defaultService(ctx);
	if (!svc || typeof svc.saveSelection !== "function") return error(res, 409, "default-not-settable"), true;
	const provider = typeof body.provider === "string" ? body.provider : "";
	const model = typeof body.model === "string" ? body.model : "";
	const effort = typeof body.reasoningEffort === "string" && body.reasoningEffort !== "" ? body.reasoningEffort : undefined;
	if (!provider || !model || provider.length > 80 || model.length > 200) return error(res, 400, "bad-request", "provider and model required"), true;
	const selection = { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
	try {
		const llm = ctx.get("llm");
		// The check DSH makes when a chat picks a model (dsh-api-session-controller selectModel).
		if (typeof llm?.resolveCallConfig === "function") await llm.resolveCallConfig(selection);
	} catch (err) {
		return error(res, 400, "model-unavailable", redactSecretText(err?.message ?? err)), true;
	}
	try {
		await svc.saveSelection(selection);
	} catch (err) {
		return error(res, 502, "default-not-saved", redactSecretText(err?.message ?? err)), true;
	}
	const now = newChatDefault({ ctx });
	// saveSelection returns quietly on a host with no configuration editor: say so instead of "saved".
	if (now?.provider !== provider || now?.model !== model) return error(res, 409, "default-not-saved"), true;
	deps.catalogCache = null;
	sendJson(res, 200, { ok: true, newChatDefault: now });
	return true;
}
