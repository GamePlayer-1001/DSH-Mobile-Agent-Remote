/**
 * T-220 (D86): an untrusted-workspace warning. Before an agent works in a folder, the phone learns what in it could
 * make an agent run something on its own, so a cloned repository's hooks or MCP servers do not run unseen.
 *
 * Three checks, all by reading a fixed list of files (nothing is run, no git process):
 *   - first use: this computer has not checked the folder before (the first run counts every DSH workspace that
 *     already exists as known, so an update does not flag every old project);
 *   - a git remote whose owner (`github.com/acme`) none of the user's other checked folders has;
 *   - agent-executable config: `.mcp.json`; `.claude/settings*.json` with hooks, a status line, helpers or MCP;
 *     `.codex/config.toml` and `.codex/hooks.json`; `.gemini/settings.json`; `.vscode/tasks.json` that runs on
 *     folder open; `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` front matter with hooks or commands; `.envrc`.
 *
 * `warn` is true when the folder is not trusted and it has such config, an unfamiliar remote, or is a git checkout
 * used here for the first time (a fresh empty folder is not worth a warning). "Trust this folder" is stored on this
 * computer (`workspace-trust.json` in this plugin's state folder) and covers the folders inside it.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { maskUrl, projectDir } from "./mcp-config.js";

const FILE = "workspace-trust.json";
const MAX_SEEN = 2000;
const MAX_READ = 256 * 1024;

const readSmall = (file) => {
	try {
		const st = lstatSync(file);
		if (!st.isFile() || st.size > MAX_READ) return st.isFile() ? "" : null;
		return readFileSync(file, "utf8");
	} catch {
		return null;
	}
};
const json = (text) => {
	try { const v = JSON.parse(text); return v && typeof v === "object" ? v : null; } catch { return null; }
};
const nonEmpty = (v) => (Array.isArray(v) ? v.length > 0 : v && typeof v === "object" ? Object.keys(v).length > 0 : Boolean(v));

/** What in `root` an agent could run on its own: `[{ kind: mcp|hooks|command|tasks|settings, path }]`. */
export function agentConfigFindings(root) {
	const out = [];
	const add = (kind, path) => { if (!out.some((f) => f.kind === kind && f.path === path)) out.push({ kind, path }); };
	if (readSmall(join(root, ".mcp.json")) !== null) add("mcp", ".mcp.json");
	for (const rel of [".claude/settings.json", ".claude/settings.local.json"]) {
		const text = readSmall(join(root, rel));
		if (text === null) continue;
		const s = json(text);
		if (!s) { add("settings", rel); continue; }
		if (nonEmpty(s.hooks)) add("hooks", rel);
		if (["statusLine", "apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "otelHeadersHelper"].some((k) => nonEmpty(s[k]))) add("command", rel);
		if (nonEmpty(s.mcpServers) || s.enableAllProjectMcpServers === true || nonEmpty(s.enabledMcpjsonServers)) add("mcp", rel);
	}
	const codex = readSmall(join(root, ".codex/config.toml"));
	if (codex !== null) {
		if (/^\s*\[\s*mcp_servers\b/m.test(codex) || /^\s*mcp_servers\s*=/m.test(codex)) add("mcp", ".codex/config.toml");
		if (/^\s*(notify|hooks)\s*=|^\s*\[\s*hooks\b/m.test(codex)) add("hooks", ".codex/config.toml");
		if (!out.some((f) => f.path === ".codex/config.toml")) add("settings", ".codex/config.toml");
	}
	if (readSmall(join(root, ".codex/hooks.json")) !== null) add("hooks", ".codex/hooks.json");
	const gemini = readSmall(join(root, ".gemini/settings.json"));
	if (gemini !== null) {
		const g = json(gemini);
		if (nonEmpty(g?.mcpServers)) add("mcp", ".gemini/settings.json");
		if (nonEmpty(g?.hooks)) add("hooks", ".gemini/settings.json");
		if (!out.some((f) => f.path === ".gemini/settings.json")) add("settings", ".gemini/settings.json");
	}
	const tasks = readSmall(join(root, ".vscode/tasks.json"));
	if (tasks !== null && /"runOn"\s*:\s*"folderOpen"/.test(tasks)) add("tasks", ".vscode/tasks.json");
	for (const rel of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
		const text = readSmall(join(root, rel));
		const fm = text ? /^---\r?\n([\s\S]*?)\r?\n---/.exec(text) : null;
		if (fm && /^(hooks|commands)\s*:/m.test(fm[1])) add("hooks", rel);
	}
	if (readSmall(join(root, ".envrc")) !== null) add("command", ".envrc");
	return out.slice(0, 20);
}

/** The git config of the checkout `root` is in (walking up), following a worktree's `.git` file. */
function gitConfigOf(root) {
	let dir = root;
	for (let i = 0; i < 64; i++) {
		const dot = join(dir, ".git");
		try {
			const st = lstatSync(dot);
			let gitDir = dot;
			if (st.isFile()) {
				const m = /^gitdir:\s*(.+)$/m.exec(readSmall(dot) ?? "");
				if (!m) return null;
				gitDir = resolve(dir, m[1].trim());
				const common = readSmall(join(gitDir, "commondir"));
				if (common) gitDir = resolve(gitDir, common.trim());
			}
			return readSmall(join(gitDir, "config"));
		} catch { /* not here */ }
		const up = dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
	return null;
}

/** The remote URLs in a git config text. */
export function gitRemotes(configText) {
	const out = [];
	let inRemote = false;
	for (const line of String(configText ?? "").split(/\r?\n/)) {
		const sect = /^\s*\[\s*([^\]\s"]+)(?:\s+"([^"]*)")?\s*\]/.exec(line);
		if (sect) { inRemote = sect[1].toLowerCase() === "remote"; continue; }
		const m = inRemote ? /^\s*url\s*=\s*(.+?)\s*$/i.exec(line) : null;
		if (m && !out.includes(m[1])) out.push(m[1]);
	}
	return out.slice(0, 10);
}

/** `host/owner` of a remote URL (`git@github.com:acme/x.git` → `github.com/acme`); `local` for a path. */
export function remoteOwner(url) {
	const u = String(url ?? "").trim();
	const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)([^/\s]+)\//.exec(u);
	if (scp) return `${scp[1].toLowerCase()}/${scp[2].toLowerCase()}`;
	try {
		const p = new URL(u);
		if (p.protocol === "file:") return "local";
		const owner = p.pathname.split("/").filter(Boolean)[0];
		return owner ? `${p.hostname.toLowerCase()}/${owner.toLowerCase()}` : p.hostname.toLowerCase();
	} catch {
		return "local";
	}
}

/** A remote as the phone may see it: no user info, no token. */
export const showRemote = (url) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? maskUrl(url) : String(url).replace(/^[^@/\s]+@/, "").slice(0, 300));

/**
 * @param {{ dir: string, workspaces?: () => string[], now?: () => number, logger?: any }} opts
 */
export function createWorkspaceTrust({ dir, workspaces = () => [], now = Date.now, logger } = {}) {
	const file = join(dir, FILE);
	let state = null;
	const load = () => {
		if (state) return state;
		const text = readSmall(file);
		const s = text ? json(text) : null;
		if (s && typeof s.trusted === "object" && typeof s.seen === "object") {
			state = { v: 1, trusted: s.trusted ?? {}, seen: s.seen ?? {} };
			return state;
		}
		// First run: the folders DSH already knows are not new.
		state = { v: 1, trusted: {}, seen: {} };
		for (const p of (() => { try { return workspaces() ?? []; } catch { return []; } })()) {
			if (typeof p !== "string" || !p) continue;
			try {
				const real = realpathSync(p);
				state.seen[real] = { at: now(), owners: gitRemotes(gitConfigOf(real)).map(remoteOwner) };
			} catch { /* gone */ }
		}
		return state;
	};
	const save = () => {
		const s = load();
		const keys = Object.keys(s.seen);
		if (keys.length > MAX_SEEN) {
			keys.sort((a, b) => (s.seen[a]?.at ?? 0) - (s.seen[b]?.at ?? 0));
			for (const k of keys.slice(0, keys.length - MAX_SEEN)) delete s.seen[k];
		}
		try {
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
			renameSync(tmp, file);
		} catch (err) {
			logger?.warn?.(`mobile-remote: workspace trust not saved: ${err?.code ?? err}`);
		}
	};
	const trustedRoot = (real) => {
		const s = load();
		for (const t of Object.keys(s.trusted)) {
			const rel = relative(t, real);
			if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(sep))) return t;
		}
		return null;
	};

	return {
		/** `{ path, trusted, firstUse, remotes, unknownRemotes, findings, warn }` for the phone. */
		check(cwd) {
			const real = projectDir(cwd);
			const s = load();
			const firstUse = !Object.hasOwn(s.seen, real);
			const remotes = gitRemotes(gitConfigOf(real));
			const owners = remotes.map(remoteOwner);
			const known = new Set();
			for (const [p, v] of Object.entries(s.seen)) if (p !== real) for (const o of v?.owners ?? []) known.add(o);
			const unknownRemotes = known.size ? remotes.filter((r, i) => owners[i] !== "local" && !known.has(owners[i])).map(showRemote) : [];
			const findings = agentConfigFindings(real);
			const trusted = trustedRoot(real) !== null;
			s.seen[real] = { at: now(), owners };
			save();
			const isGit = remotes.length > 0 || existsSync(join(real, ".git"));
			return {
				path: real,
				trusted,
				firstUse,
				unknownRemotes,
				findings,
				warn: !trusted && (findings.length > 0 || unknownRemotes.length > 0 || (firstUse && isGit)),
			};
		},
		/** Trust the folder (and those inside it). */
		trust(cwd) {
			const real = projectDir(cwd);
			load().trusted[real] = now();
			save();
			return { path: real, trusted: true };
		},
		trustedRoot: (cwd) => trustedRoot(projectDir(cwd)),
	};
}
