/**
 * T-184 option 2: is an agent routed through a local gateway such as magpie (yetone/magpie, 127.0.0.1:3425)?
 *
 * A pool gateway rewrites the agent's own config so its requests go to the gateway, which spends whichever account
 * it picks. The agent's quota row (lib/quota/service.js) is then still the account the agent itself is signed in to,
 * but no longer "what this agent spends", so the row is marked `routedVia`:
 *   "magpie"         the gateway is magpie (Codex `model_provider = "magpie"`, or a loopback URL on port 3425)
 *   "local-gateway"  some other gateway on this computer (a loopback base URL)
 *   null             the agent talks to its vendor (or to a remote host, which is not ours to judge)
 *
 * What is read (the files the agents themselves read; only these keys, never a key or token):
 *   Codex        `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`): `model_provider` (or the active
 *                `[profiles.<name>]`'s), `[model_providers.<id>].base_url`, top-level `openai_base_url`; else the
 *                `OPENAI_BASE_URL` environment variable. magpie writes `openai_base_url` for a ChatGPT login and
 *                `model_provider = "magpie"` with `[model_providers.magpie]` otherwise (magpie internal/agent/codex.go).
 *   Claude Code  `ANTHROPIC_BASE_URL` in the environment, else `env.ANTHROPIC_BASE_URL` in
 *                `$CLAUDE_CONFIG_DIR/settings.json` (default `~/.claude/settings.json`), which is where magpie writes it.
 * The URL itself never leaves this module: only the verdict does.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const MAGPIE_PORT = 3425;
const MAX_FILE = 1 << 20;

/** Read a small text file, or null (missing, unreadable, too big). */
function readSmall(path) {
	try {
		if (statSync(path).size > MAX_FILE) return null; // checked before reading, not after
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

/** A loopback host: 127.0.0.0/8, ::1, localhost, *.localhost, 0.0.0.0. */
export function isLoopbackHost(host) {
	const h = String(host ?? "").toLowerCase().replace(/^\[|\]$/g, "");
	return h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "0.0.0.0" || /^127(\.\d{1,3}){3}$/.test(h);
}

/** A base URL → "magpie" | "local-gateway" | null. */
export function classifyBaseUrl(url) {
	if (typeof url !== "string" || url.trim() === "") return null;
	let u;
	try { u = new URL(url.trim()); } catch { return null; }
	if (!/^https?:$/.test(u.protocol) || !isLoopbackHost(u.hostname)) return null;
	const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
	return port === MAGPIE_PORT ? "magpie" : "local-gateway";
}

/**
 * The few TOML keys we need: `key = "string"` (basic or literal) and `key = 'string'` per `[table]`, plus inline
 * `key = { base_url = "…" }` is not needed (magpie writes a table). Anything else is skipped, not an error.
 * @returns {Record<string, Record<string, string>>} table name ("" = top level) → string keys
 */
export function readTomlStrings(text) {
	const out = { "": {} };
	let table = "";
	for (const raw of String(text ?? "").split(/\r?\n/)) {
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) continue;
		const head = /^\[\s*([^\[\]]+?)\s*\]\s*(#.*)?$/.exec(line);
		if (head) {
			table = head[1].split(".").map((p) => p.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1")).join(".");
			out[table] ??= {};
			continue;
		}
		const kv = /^("[^"]*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(#.*)?$/.exec(line);
		if (!kv) continue;
		const key = kv[1].replace(/^["'](.*)["']$/, "$1");
		const value = kv[2] !== undefined ? kv[2].replace(/\\(["\\])/g, "$1") : kv[3];
		(out[table] ??= {})[key] = value;
	}
	return out;
}

/** Codex: the routing verdict from its config.toml (and OPENAI_BASE_URL). */
export function codexRouting({ env = process.env, home = homedir(), read = readSmall } = {}) {
	const dir = typeof env.CODEX_HOME === "string" && env.CODEX_HOME.trim() !== "" ? env.CODEX_HOME.trim() : join(home, ".codex");
	const t = readTomlStrings(read(join(dir, "config.toml")) ?? "");
	const top = t[""] ?? {};
	const profile = top.profile ? t[`profiles.${top.profile}`] ?? {} : {};
	const provider = profile.model_provider ?? top.model_provider;
	if (provider === "magpie") return "magpie";
	if (provider && provider !== "openai") return classifyBaseUrl(t[`model_providers.${provider}`]?.base_url);
	return classifyBaseUrl(top.openai_base_url ?? env.OPENAI_BASE_URL);
}

/** Claude Code: the routing verdict from ANTHROPIC_BASE_URL (environment, else settings.json `env`). */
export function claudeRouting({ env = process.env, home = homedir(), read = readSmall } = {}) {
	if (typeof env.ANTHROPIC_BASE_URL === "string" && env.ANTHROPIC_BASE_URL.trim() !== "") return classifyBaseUrl(env.ANTHROPIC_BASE_URL);
	const dir = typeof env.CLAUDE_CONFIG_DIR === "string" && env.CLAUDE_CONFIG_DIR.trim() !== "" ? env.CLAUDE_CONFIG_DIR.trim() : join(home, ".claude");
	let settings;
	try { settings = JSON.parse(read(join(dir, "settings.json")) ?? "null"); } catch { settings = null; }
	return classifyBaseUrl(settings?.env?.ANTHROPIC_BASE_URL);
}
