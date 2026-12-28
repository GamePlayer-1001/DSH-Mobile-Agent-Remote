/**
 * T-316 (D115, D116; D100's rules): an agent's accounts kept as separate config folders on this computer, besides
 * Cockpit Tools. Claude Code reads its login from `CLAUDE_CONFIG_DIR` (default `~/.claude`), Codex from `CODEX_HOME`
 * (default `~/.codex`); a person with two logins keeps two folders. The person at the computer lists them in
 * `quota.accountDirs` ([{ agent, dir, name? }]); the phone never sees a path, only an id (a hash) and the name.
 *
 * With 2 or more folders for an agent:
 *   - its quota is read once per folder (the reader started with that variable), one source per account;
 *   - the account in use is the one last switched to (kept in the quota state file), else the first listed;
 *   - the Hub starts that agent with the variable set to the account in use (`launchEnvFor`);
 *   - a switch (`POST /api/quota/switch` { platform: "dir:<agent>", id }) follows D100: the computer's own
 *     `quota.accountSwitch` on, no running turn of that agent, never a shell, only an id from this list.
 * With one folder the agent simply always starts with it. Nothing here reads or writes a credential.
 */
import { createHash } from "node:crypto";
import { basename, isAbsolute } from "node:path";

/** The agents whose account lives in a config folder, and the variable that names the folder. */
export const DIR_AGENTS = Object.freeze({ "claude-acp": "CLAUDE_CONFIG_DIR", "codex-acp": "CODEX_HOME" });
export const DIR_PLATFORM = "dir:";
export const MAX_DIRS = 8;

const label = (e) => {
	const name = typeof e.name === "string" ? e.name.trim().slice(0, 40) : "";
	return name || basename(e.dir).slice(0, 40) || e.dir.slice(-40);
};

/** The folders listed for [agent] (absolute paths, de-duplicated, at most MAX_DIRS): [{ id, dir, label }]. Pure. */
export function dirAccounts(config, agent) {
	if (!Object.hasOwn(DIR_AGENTS, agent)) return [];
	const list = Array.isArray(config?.quota?.accountDirs) ? config.quota.accountDirs : [];
	const seen = new Set();
	const out = [];
	for (const e of list) {
		if (out.length >= MAX_DIRS) break;
		if (e?.agent !== agent || typeof e.dir !== "string" || !isAbsolute(e.dir) || seen.has(e.dir)) continue;
		seen.add(e.dir);
		out.push({ id: `dir-${createHash("sha256").update(`${agent}\0${e.dir}`).digest("hex").slice(0, 12)}`, dir: e.dir, label: label(e) });
	}
	return out;
}

/** The account in use for [agent]: the one last switched to while it is still listed, else the first. Null: none listed. */
export function dirInUse(config, choices, agent) {
	const list = dirAccounts(config, agent);
	return list.find((a) => a.id === choices?.[agent]) ?? list[0] ?? null;
}

/** The variable to start [agent] with (`{ CLAUDE_CONFIG_DIR: dir }`), or null when no folder is listed for it. */
export function launchEnvFor(config, choices, agent) {
	const a = dirInUse(config, choices, agent);
	return a ? { [DIR_AGENTS[agent]]: a.dir } : null;
}

/** "dir:claude-acp" → "claude-acp"; null for any other platform. */
export function dirAgentOf(platform) {
	if (typeof platform !== "string" || !platform.startsWith(DIR_PLATFORM)) return null;
	const agent = platform.slice(DIR_PLATFORM.length);
	return Object.hasOwn(DIR_AGENTS, agent) ? agent : null;
}
