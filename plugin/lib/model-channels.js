/**
 * T-394 (b): model channels. A channel is a custom provider route of the host's `llm-pi-ai` settings
 * (lib/custom-llm-providers.js). What this file adds:
 *
 *   - three protocols the phone may pick, each one DSH 0.3.0-rc.4 serves (dsh-llm-pi-ai: `api` of a profile;
 *     its model discovery reads the same three) — OpenAI chat completions, Anthropic Messages, OpenAI Responses;
 *   - optional request headers, stored in the profile's `headers` (rc.4 sends them on every request and on discovery);
 *   - our own probe of a draft endpoint (`probeChannel`), so a header or protocol not saved yet is probed as typed and a
 *     failure names its reason (unreachable, refused key, not this protocol);
 *   - "one key for the other agents": which agent uses which channel (`createChannelShares`, a 0600 file holding no
 *     secret) and the variables that agent is started with (`channelLaunchEnv`). Only agents whose own documentation
 *     names variables for an endpoint and a key are offered, each for the protocol it speaks
 *     (docs/research/model-channels-2026-12-23.md). Nothing is written into an agent's own config files; an agent
 *     nobody picked a channel for starts exactly as before, with its own login.
 *
 * A key is never logged, never put in a URL and never returned: the probe's errors carry a code, not the request.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { CUSTOM_NS, isCustomRoute } from "./custom-llm-providers.js";
import { readSettingsSection } from "./host-compat.js";

/** The protocols a channel may speak: the phone's name → the host's `api` id. */
export const CHANNEL_PROTOCOLS = Object.freeze({
	openai: "openai-completions",
	anthropic: "anthropic-messages",
	responses: "openai-responses",
});
const API_IDS = new Set(Object.values(CHANNEL_PROTOCOLS));
/** Whether `api` is one of the channel protocols. */
export const isChannelApi = (api) => typeof api === "string" && API_IDS.has(api);

// ── request headers ──
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
/** Names the probe and the host set themselves: a channel may not replace them. */
const RESERVED_HEADERS = new Set(["authorization", "x-api-key", "host", "content-length", "content-type", "connection", "transfer-encoding", "anthropic-version", "accept"]);
export const MAX_HEADERS = 16;
const MAX_HEADER_VALUE = 1024;

/**
 * Check a set of headers from the phone. `previous` (the stored set) lets a value be `null`: keep the stored value
 * of that name (the phone is only ever shown the names). Returns `{ ok: true, headers }` or `{ ok: false, code }`.
 */
export function normalizeHeaders(input, previous = {}) {
	if (input === undefined) return { ok: true, headers: undefined };
	if (input === null || typeof input !== "object" || Array.isArray(input)) return { ok: false, code: "headers-invalid" };
	const entries = Object.entries(input);
	if (entries.length > MAX_HEADERS) return { ok: false, code: "headers-too-many" };
	const out = {};
	const seen = new Set();
	const stored = new Map(Object.entries(previous ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
	for (const [rawName, rawValue] of entries) {
		const name = String(rawName).trim();
		const lower = name.toLowerCase();
		if (!HEADER_NAME.test(name)) return { ok: false, code: "header-name-invalid" };
		if (RESERVED_HEADERS.has(lower)) return { ok: false, code: "header-reserved" };
		if (seen.has(lower)) return { ok: false, code: "header-duplicate" };
		seen.add(lower);
		let value = rawValue;
		if (value === null) {
			value = stored.get(lower);
			if (typeof value !== "string") return { ok: false, code: "header-value-missing" };
		}
		if (typeof value !== "string") return { ok: false, code: "header-value-invalid" };
		value = value.trim();
		if (value === "" || value.length > MAX_HEADER_VALUE || /[\r\n\0]/.test(value) || /[^\t\x20-\x7e\x80-￿]/.test(value)) {
			return { ok: false, code: "header-value-invalid" };
		}
		out[name] = value;
	}
	return { ok: true, headers: out };
}

/** The names of a stored header set, for the phone (values may be secrets of their own: never sent). */
export const headerNames = (headers) => (headers && typeof headers === "object" && !Array.isArray(headers) ? Object.keys(headers) : []);

// ── probe ──
const ANTHROPIC_VERSION = "2023-06-01";
const trim = (s) => String(s).replace(/\/+$/, "");
/** The model-listing URL of a channel, as dsh-llm-pi-ai 0.3.0-rc.4 builds it (lib/types/discovery.js `listingUrl`). */
export function listingUrl(baseURL, api) {
	const base = trim(baseURL);
	if (api !== "anthropic-messages") return `${base}/models`;
	return `${base.endsWith("/v1") ? base.slice(0, -3) : base}/v1/models?limit=1000`;
}

export class ChannelProbeError extends Error {
	constructor(code, status) {
		super(status ? `${code} (HTTP ${status})` : code);
		this.code = code;
		if (status) this.status = status;
	}
}

/** A listing's models: the standard `data` array, or the `models` map some gateways send (as dsh-llm-pi-ai reads). */
function readListing(body) {
	let listed = null;
	if (Array.isArray(body?.data)) listed = body.data.map((raw) => [undefined, raw]);
	else if (body?.models && typeof body.models === "object" && !Array.isArray(body.models)) {
		listed = Object.entries(body.models).filter(([, raw]) => raw && typeof raw === "object" && !Array.isArray(raw));
	}
	if (!listed) return null;
	const models = [];
	for (const [key, raw] of listed) {
		const id = typeof key === "string" && key !== "" ? key : typeof raw?.id === "string" ? raw.id : "";
		if (id === "" || id.length > 200) continue;
		const name = [raw?.name, raw?.display_name, raw?.displayName].find((n) => typeof n === "string" && n !== "") ?? id;
		models.push({ id, name });
	}
	return models;
}

/**
 * Ask a draft endpoint for its models. Throws a ChannelProbeError whose `code` is one of `unreachable`,
 * `unauthorized` (401 / 403), `not-this-protocol` (404 / 405 / no listing in the answer), `http-error` (with
 * `status`) or `invalid-key` (a key no header can carry). The key goes only into the auth header.
 */
export async function probeChannel({ api, baseURL, apiKey, headers, fetchImpl = fetch, timeoutMs = 10_000 }) {
	if (!isChannelApi(api)) throw new ChannelProbeError("protocol-unsupported");
	const url = listingUrl(baseURL, api);
	const h = new Headers();
	for (const [name, value] of Object.entries(headers ?? {})) h.set(name, value);
	h.set("accept", "application/json");
	if (typeof apiKey === "string" && apiKey !== "") {
		if (/[^\x21-\x7e]/.test(apiKey)) throw new ChannelProbeError("invalid-key");
		if (api === "anthropic-messages") h.set("x-api-key", apiKey);
		else h.set("authorization", `Bearer ${apiKey}`);
	}
	if (api === "anthropic-messages") h.set("anthropic-version", ANTHROPIC_VERSION);
	let res;
	try {
		res = await fetchImpl(url, { method: "GET", headers: h, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
	} catch {
		throw new ChannelProbeError("unreachable");
	}
	if (res.status === 401 || res.status === 403) throw new ChannelProbeError("unauthorized", res.status);
	if (res.status === 404 || res.status === 405) throw new ChannelProbeError("not-this-protocol", res.status);
	if (!res.ok) throw new ChannelProbeError("http-error", res.status);
	let body;
	try {
		const text = await res.text();
		if (text.length > 8 * 1024 * 1024) throw new Error("too large");
		body = JSON.parse(text);
	} catch {
		throw new ChannelProbeError("not-this-protocol");
	}
	const models = readListing(body);
	if (!models) throw new ChannelProbeError("not-this-protocol");
	return models;
}

// ── which agent takes which channel ──
/**
 * Agents that take a channel's endpoint and key from variables, and the protocol each speaks
 * (docs/research/model-channels-2026-12-23.md has the sources). Any other agent keeps its own login.
 */
export const AGENT_CHANNELS = Object.freeze({
	// Claude Code (under @agentclientprotocol/claude-agent-acp): ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY,
	// ANTHROPIC_CUSTOM_HEADERS, ANTHROPIC_MODEL. Anthropic Messages only.
	"claude-acp": Object.freeze({ name: "Claude Agent", api: "anthropic-messages" }),
	// Codex through @agentclientprotocol/codex-acp 2.16.0: CODEX_CONFIG (a provider entry with `env_key`) and
	// MODEL_PROVIDER. Codex 0.175 speaks only the Responses protocol (`wire_api = "chat"` is refused).
	"codex-acp": Object.freeze({ name: "Codex", api: "openai-responses" }),
});
/** The Codex provider id we add for the session (a name no built-in Codex provider uses). */
export const CODEX_PROVIDER_ID = "dsh-channel";
/** The variable Codex reads the channel's key from (`env_key`); never Codex's own login variables. */
export const CODEX_KEY_VAR = "DSH_CHANNEL_API_KEY";

const SHARES_FILE = "model-channel-agents.json";

/** Which agent uses which channel, kept in `<dir>/model-channel-agents.json` (mode 0600; route ids only, no key). */
export function createChannelShares({ dir }) {
	const path = join(dir, SHARES_FILE);
	const read = () => {
		try {
			if (!existsSync(path)) return {};
			const j = JSON.parse(readFileSync(path, "utf8"));
			const out = {};
			for (const [agent, v] of Object.entries(j?.agents ?? {})) {
				if (Object.hasOwn(AGENT_CHANNELS, agent) && isCustomRoute(v?.channel)) out[agent] = { channel: v.channel };
			}
			return out;
		} catch {
			return {};
		}
	};
	return {
		path,
		/** { agentId: { channel } } */
		all: read,
		get: (agent) => read()[agent] ?? null,
		/** Give [agent] the channel [route], or back its own login with null. */
		set(agent, route) {
			if (!Object.hasOwn(AGENT_CHANNELS, agent)) throw Object.assign(new Error("agent-unsupported"), { code: "agent-unsupported" });
			if (route !== null && !isCustomRoute(route)) throw Object.assign(new Error("unknown-channel"), { code: "unknown-channel" });
			const next = read();
			if (route === null) delete next[agent];
			else next[agent] = { channel: route };
			mkdirSync(dir, { recursive: true });
			const tmp = `${path}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify({ v: 1, agents: next }), { mode: 0o600 });
			renameSync(tmp, path);
			return next;
		},
		/** A channel was deleted: the agents using it go back to their own login. */
		forget(route) {
			const now = read();
			for (const [agent, v] of Object.entries(now)) if (v.channel === route) this.set(agent, null);
		},
	};
}

/** The stored profile of a channel route, or null. */
export function channelProfile(settings, route) {
	if (!settings || !isCustomRoute(route)) return null;
	let section;
	try {
		section = readSettingsSection(settings, CUSTOM_NS);
	} catch {
		return null;
	}
	const prof = section?.providers?.[route];
	return prof && typeof prof === "object" ? prof : null;
}

/** The variables [agent] is started with for [profile] and [key]. Pure; exported for the tests. */
export function agentEnvFor(agent, profile, key) {
	const headers = profile.headers && typeof profile.headers === "object" ? profile.headers : {};
	const model = Array.isArray(profile.models) && typeof profile.models[0]?.id === "string" ? profile.models[0].id : null;
	if (agent === "claude-acp") {
		const base = trim(profile.baseURL);
		return {
			ANTHROPIC_BASE_URL: base.endsWith("/v1") ? base.slice(0, -3) : base,
			ANTHROPIC_API_KEY: key,
			// A token or a cloud backend in the computer's own environment would win over the key: blank them for this
			// process only.
			ANTHROPIC_AUTH_TOKEN: "",
			CLAUDE_CODE_USE_BEDROCK: "",
			CLAUDE_CODE_USE_VERTEX: "",
			...(Object.keys(headers).length ? { ANTHROPIC_CUSTOM_HEADERS: Object.entries(headers).map(([n, v]) => `${n}: ${v}`).join("\n") } : {}),
			...(model ? { ANTHROPIC_MODEL: model } : {}),
		};
	}
	if (agent === "codex-acp") {
		const provider = {
			name: typeof profile.displayName === "string" && profile.displayName !== "" ? profile.displayName : "DSH channel",
			base_url: trim(profile.baseURL),
			env_key: CODEX_KEY_VAR,
			wire_api: "responses",
			...(Object.keys(headers).length ? { http_headers: headers } : {}),
		};
		return {
			CODEX_CONFIG: JSON.stringify({ model_providers: { [CODEX_PROVIDER_ID]: provider }, ...(model ? { model } : {}) }),
			MODEL_PROVIDER: CODEX_PROVIDER_ID,
			[CODEX_KEY_VAR]: key,
		};
	}
	return null;
}

/**
 * `launchEnv(agentId)` for the Hub: the variables of the channel picked for that agent, or null (nothing picked, the
 * channel gone, its protocol no longer the agent's, or no key stored). Resolves the key from the host's credential
 * store at each start; it is never cached or logged.
 */
export function channelLaunchEnv({ ctx, shares, logger }) {
	return async (agent) => {
		const share = shares?.get(agent);
		if (!share) return null;
		const want = AGENT_CHANNELS[agent]?.api;
		const why = (reason) => {
			logger?.warn?.(`mobile-remote: ${agent} starts with its own login: channel ${share.channel} ${reason}`);
			return null;
		};
		let settings = null;
		let credentials = null;
		try { settings = ctx?.get?.("settings"); credentials = ctx?.get?.("credentials"); } catch { /* host without them */ }
		const profile = channelProfile(settings, share.channel);
		if (!profile) return why("no longer exists");
		if (profile.api !== want) return why("speaks another protocol");
		if (typeof profile.baseURL !== "string" || profile.baseURL === "") return why("has no address");
		if (typeof profile.apiKeyEnv !== "string" || profile.apiKeyEnv === "" || !credentials) return why("has no key");
		let key;
		try {
			key = (await credentials.resolve(credentialRef(profile.apiKeyEnv)))?.value;
		} catch {
			return why("key could not be read");
		}
		if (typeof key !== "string" || key === "") return why("has no key");
		return agentEnvFor(agent, profile, key);
	};
}

/** Both start-environment sources (account folder, channel), merged; either may be absent, sync or async. */
export function composeLaunchEnv(...sources) {
	const list = sources.filter((s) => typeof s === "function");
	if (list.length === 0) return null;
	return async (agent) => {
		let out = null;
		for (const s of list) {
			let extra = null;
			try { extra = await s(agent); } catch { extra = null; }
			if (extra) out = { ...(out ?? {}), ...extra };
		}
		return out;
	};
}
