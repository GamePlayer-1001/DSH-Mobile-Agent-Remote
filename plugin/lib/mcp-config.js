/**
 * T-222 (D86): the MCP servers each agent on this computer is set up with, and switching one on or off by writing
 * back to that agent's own config file. The phone never sees a secret: environment and header values are never
 * sent (only their names), arguments and URLs that look like credentials are masked.
 *
 * Where each agent keeps them (checked 2026-12-08 on this computer and in each agent's own docs):
 *   - DSH: the `@deepseek-ai/dsh-mcp-manager` plugin's `servers` (profile settings, `enabled` per entry), read and
 *     written through the host's config editor, status from `ctx.mcpManager.list()` (lib/routes/mcp.js).
 *   - Codex: `$CODEX_HOME/config.toml` (default `~/.codex`), tables `[mcp_servers.<name>]`, `enabled = false` turns
 *     one off; a project's `.codex/config.toml` the same way.
 *   - Antigravity: `~/.gemini/config/mcp_config.json` (its built-in docs: "Global Configuration"), `mcpServers`,
 *     `"disabled": true` turns one off. Tool names it last saw: `~/.gemini/antigravity-cli/mcp/<server>/<tool>.json`.
 *   - The project's `.mcp.json` (`mcpServers`, Claude Code's project file): switched through
 *     `.claude/settings.local.json` `disabledMcpjsonServers` / `enabledMcpjsonServers`, never by editing `.mcp.json`.
 *
 * Writing: the file is re-read and must still be what was listed (else `changed-on-disk`), a copy goes to this
 * plugin's state folder first (`mcp-backups/`, the last 30 kept), the new text is written beside it and renamed over
 * it. Only the one `enabled` / `disabled` line or key changes: TOML is edited line by line (comments and layout
 * kept); JSON is re-serialized with the file's own indentation (JSON has no comments to lose). A file that is a
 * symlink, sits under a symlinked folder that leads out of the project, or is protected (lib/protected-paths.js) is
 * not written.
 */
import { randomBytes } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { isSecretKey, looksSecret } from "./host-plugins.js";
import { isProtectedPath } from "./protected-paths.js";
import { redactUrlSecrets } from "./url-secrets.js";

export const MASK = "••••••";
/** Server names the agents accept (Codex: letters, digits, `_` and `-`; DSH's own pattern is narrower). */
export const SERVER_NAME = /^[A-Za-z0-9_.@-]{1,100}$/;
const MAX_FILE = 1024 * 1024;
const MAX_SERVERS = 200;
const MAX_TOOLS = 100;
const KEEP_BACKUPS = 30;

export class McpError extends Error {
	constructor(status, code, message) {
		super(message ?? code);
		this.status = status;
		this.code = code;
	}
}

/** `~/…` for a path under the home folder (what the phone shows). */
export const displayPath = (p, home = homedir()) => (p === home || p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p);

// ── masking ────────────────────────────────────────────────────────────────────────────────────────────────

/** One argument as the phone may see it: secrets after a secret-named flag, `KEY=secret` and credential-looking values masked. */
export function maskArgs(args) {
	const out = [];
	let prevSecretFlag = false;
	for (const raw of Array.isArray(args) ? args.slice(0, 50) : []) {
		const a = typeof raw === "string" ? raw : String(raw);
		if (prevSecretFlag && !a.startsWith("-")) {
			out.push(MASK);
			prevSecretFlag = false;
			continue;
		}
		prevSecretFlag = false;
		const eq = /^(-{0,2}[A-Za-z0-9_.-]+)=(.*)$/s.exec(a);
		if (eq) {
			out.push(isSecretKey(eq[1].replace(/^-+/, "")) || looksSecret(eq[2]) ? `${eq[1]}=${MASK}` : redactUrlSecrets(a, MASK));
			continue;
		}
		if (/^-{1,2}[A-Za-z]/.test(a) && isSecretKey(a.replace(/^-+/, ""))) {
			prevSecretFlag = true;
			out.push(a);
			continue;
		}
		out.push(looksSecret(a) ? MASK : redactUrlSecrets(a, MASK).slice(0, 300));
	}
	return out;
}

/** A URL without user info and with every query value masked; path secrets redacted. */
export function maskUrl(u) {
	if (typeof u !== "string" || !u) return null;
	try {
		const url = new URL(u);
		url.username = "";
		url.password = "";
		for (const k of [...url.searchParams.keys()]) url.searchParams.set(k, "x");
		return redactUrlSecrets(url.toString().replace(/=x(?=&|$)/g, `=${MASK}`), MASK).slice(0, 300);
	} catch {
		return MASK;
	}
}

const keysOf = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).filter((k) => typeof k === "string").slice(0, 50) : []);

/**
 * One server as the phone sees it. `raw` is the agent's own entry (already parsed); values of `env`, headers and
 * anything else are never copied, only what is listed here.
 */
export function serverView(name, raw, { enabled, switchable = true, tools = null, status = null } = {}) {
	const r = raw && typeof raw === "object" ? raw : {};
	const url = typeof r.url === "string" ? r.url : typeof r.serverUrl === "string" ? r.serverUrl : typeof r.httpUrl === "string" ? r.httpUrl : null;
	const command = typeof r.command === "string" ? r.command : null;
	const envKeys = [...new Set([...keysOf(r.env), ...(Array.isArray(r.env_vars) ? r.env_vars.filter((v) => typeof v === "string") : [])])].slice(0, 50);
	const headerKeys = [...new Set([...keysOf(r.headers), ...keysOf(r.http_headers), ...keysOf(r.env_http_headers)])].slice(0, 50);
	return {
		name,
		transport: url ? "http" : command ? "stdio" : "unknown",
		...(command ? { command: looksSecret(command) ? MASK : command.slice(0, 300) } : {}),
		...(command ? { args: maskArgs(r.args) } : {}),
		...(url ? { url: maskUrl(url) } : {}),
		envKeys,
		headerKeys,
		enabled: enabled !== false,
		switchable,
		...(tools ? { tools: tools.slice(0, MAX_TOOLS) } : {}),
		...(status ? { status } : {}),
	};
}

// ── Codex TOML (line based) ────────────────────────────────────────────────────────────────────────────────

/** Splits a dotted TOML key (`mcp_servers."my server".env`) into its parts; null when it is not a plain key. */
export function tomlKeyParts(s) {
	const parts = [];
	let i = 0;
	const src = s.trim();
	while (i < src.length) {
		while (src[i] === " " || src[i] === "\t") i++;
		let part;
		if (src[i] === '"' || src[i] === "'") {
			const q = src[i];
			const end = src.indexOf(q, i + 1);
			if (end < 0) return null;
			part = src.slice(i + 1, end);
			i = end + 1;
		} else {
			const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i));
			if (!m) return null;
			part = m[0];
			i += part.length;
		}
		parts.push(part);
		while (src[i] === " " || src[i] === "\t") i++;
		if (i < src.length) {
			if (src[i] !== ".") return null;
			i++;
		}
	}
	return parts.length ? parts : null;
}

/** A TOML value we understand (strings, booleans, numbers, arrays of those, inline tables); undefined otherwise. */
export function tomlValue(text) {
	let i = 0;
	const s = text;
	const ws = () => { while (i < s.length && /[\s]/.test(s[i])) { if (s[i] === "#") break; i++; } };
	const skip = () => {
		for (;;) {
			ws();
			if (s[i] === "#") { while (i < s.length && s[i] !== "\n") i++; continue; }
			return;
		}
	};
	const value = () => {
		skip();
		const c = s[i];
		if (c === '"') {
			if (s.startsWith('"""', i)) { const end = s.indexOf('"""', i + 3); if (end < 0) throw new Error("toml"); const v = s.slice(i + 3, end); i = end + 3; return v.replace(/^\n/, ""); }
			let out = "";
			i++;
			while (i < s.length && s[i] !== '"') {
				if (s[i] === "\\") {
					const n = s[i + 1];
					out += n === "n" ? "\n" : n === "t" ? "\t" : n === "u" ? String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16)) : n;
					i += n === "u" ? 6 : 2;
					continue;
				}
				out += s[i++];
			}
			if (s[i] !== '"') throw new Error("toml");
			i++;
			return out;
		}
		if (c === "'") {
			if (s.startsWith("'''", i)) { const end = s.indexOf("'''", i + 3); if (end < 0) throw new Error("toml"); const v = s.slice(i + 3, end); i = end + 3; return v.replace(/^\n/, ""); }
			const end = s.indexOf("'", i + 1);
			if (end < 0) throw new Error("toml");
			const v = s.slice(i + 1, end);
			i = end + 1;
			return v;
		}
		if (c === "[") {
			i++;
			const arr = [];
			for (;;) {
				skip();
				if (s[i] === "]") { i++; return arr; }
				arr.push(value());
				skip();
				if (s[i] === ",") { i++; continue; }
				if (s[i] === "]") { i++; return arr; }
				throw new Error("toml");
			}
		}
		if (c === "{") {
			i++;
			const obj = {};
			for (;;) {
				skip();
				if (s[i] === "}") { i++; return obj; }
				const m = /^("[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)\s*=/.exec(s.slice(i));
				if (!m) throw new Error("toml");
				i += m[0].length;
				obj[m[1].replace(/^["']|["']$/g, "")] = value();
				skip();
				if (s[i] === ",") { i++; continue; }
				if (s[i] === "}") { i++; return obj; }
				throw new Error("toml");
			}
		}
		const m = /^(true|false|[+-]?[0-9][0-9_]*(\.[0-9_]+)?([eE][+-]?[0-9]+)?)/.exec(s.slice(i));
		if (!m) throw new Error("toml");
		i += m[0].length;
		return m[0] === "true" ? true : m[0] === "false" ? false : Number(m[0].replaceAll("_", ""));
	};
	try {
		const v = value();
		skip();
		return i >= s.length || s[i] === "\n" ? v : undefined;
	} catch {
		return undefined;
	}
}

const HEADER = /^\s*\[\s*([^[\]]+?)\s*\]\s*(?:#.*)?$/;

/** Each `[…]` table header of a TOML text: `{ line, parts }`; array tables (`[[…]]`) count as headers too. */
function tomlHeaders(lines) {
	const out = [];
	let inMulti = null;
	for (let n = 0; n < lines.length; n++) {
		const l = lines[n];
		if (inMulti) {
			if (l.includes(inMulti)) inMulti = null;
			continue;
		}
		const multi = /=\s*("""|''')/.exec(l);
		if (multi && l.indexOf(multi[1], multi.index + multi[0].length) < 0) { inMulti = multi[1]; continue; }
		if (/^\s*\[\[/.test(l)) { out.push({ line: n, parts: null }); continue; }
		const h = HEADER.exec(l);
		if (h) out.push({ line: n, parts: tomlKeyParts(h[1]) });
	}
	return out;
}

/** Key/value pairs of the lines [from, to) of a TOML text (multi-line arrays and strings joined). */
function tomlPairs(lines, from, to) {
	const out = {};
	for (let n = from; n < to; n++) {
		const m = /^\s*("[^"]*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(lines[n]);
		if (!m) continue;
		let text = m[2];
		let v = tomlValue(text);
		let k = n;
		while (v === undefined && k + 1 < to && k - n < 200) {
			k++;
			text += `\n${lines[k]}`;
			v = tomlValue(text);
		}
		if (v !== undefined) n = k;
		out[m[1].replace(/^["']|["']$/g, "")] = v;
	}
	return out;
}

/**
 * Codex's MCP servers in a config.toml: `[{ name, raw, enabled, switchable }]`. A server written as an inline table
 * under `[mcp_servers]` is listed but not switchable (there is no line of its own to change).
 */
export function readCodexServers(text) {
	const lines = String(text ?? "").split(/\r?\n/);
	const headers = tomlHeaders(lines);
	const servers = new Map();
	headers.forEach((h, idx) => {
		const p = h.parts;
		if (!p || p[0] !== "mcp_servers") return;
		const end = idx + 1 < headers.length ? headers[idx + 1].line : lines.length;
		const pairs = tomlPairs(lines, h.line + 1, end);
		if (p.length === 1) {
			for (const [name, v] of Object.entries(pairs)) {
				if (v && typeof v === "object" && !Array.isArray(v) && !servers.has(name)) servers.set(name, { name, raw: v, enabled: v.enabled !== false, switchable: false });
			}
			return;
		}
		const name = p[1];
		const s = servers.get(name) ?? { name, raw: {}, enabled: true, switchable: false };
		if (p.length === 2) {
			Object.assign(s.raw, pairs);
			s.enabled = pairs.enabled !== false;
			s.switchable = SERVER_NAME.test(name);
		} else if (p.length === 3) {
			s.raw[p[2]] = pairs;
		}
		servers.set(name, s);
	});
	return [...servers.values()].slice(0, MAX_SERVERS);
}

/** The text with `[mcp_servers.<name>]` switched on or off; everything else, comments included, unchanged. */
export function setCodexEnabled(text, name, enabled) {
	const eol = /\r\n/.test(text) ? "\r\n" : "\n";
	const lines = String(text).split(/\r?\n/);
	const headers = tomlHeaders(lines);
	const idx = headers.findIndex((h) => h.parts?.length === 2 && h.parts[0] === "mcp_servers" && h.parts[1] === name);
	if (idx < 0) throw new McpError(404, "unknown-server", `no [mcp_servers.${name}] table`);
	const start = headers[idx].line;
	const end = idx + 1 < headers.length ? headers[idx + 1].line : lines.length;
	for (let n = start + 1; n < end; n++) {
		const m = /^(\s*enabled\s*=\s*)(true|false)(\s*(?:#.*)?)$/.exec(lines[n]);
		if (m) {
			lines[n] = `${m[1]}${enabled ? "true" : "false"}${m[3]}`;
			return lines.join(eol);
		}
		if (/^\s*enabled\s*=/.test(lines[n])) throw new McpError(409, "not-switchable", "enabled has a value this app does not change");
	}
	if (enabled) return lines.join(eol); // no line: on by default
	lines.splice(start + 1, 0, "enabled = false");
	return lines.join(eol);
}

// ── JSON files ─────────────────────────────────────────────────────────────────────────────────────────────

/** `JSON.parse`, with an empty file read as `{}`; throws `bad-config` otherwise. */
export function parseJsonConfig(text) {
	if (!String(text ?? "").trim()) return {};
	try {
		const v = JSON.parse(text);
		if (v && typeof v === "object" && !Array.isArray(v)) return v;
	} catch { /* below */ }
	throw new McpError(422, "bad-config", "the file is not a JSON object");
}

/** Serialize like the file was: its indentation (tab or N spaces) and its final newline. */
export function stringifyLike(original, value) {
	const m = /\n([ \t]+)"/.exec(String(original ?? ""));
	const indent = m ? (m[1].startsWith("\t") ? "\t" : m[1].length) : 2;
	const eol = /\r\n/.test(original ?? "") ? "\r\n" : "\n";
	let out = JSON.stringify(value, null, indent);
	if (eol === "\r\n") out = out.replace(/\n/g, "\r\n");
	return /\r?\n$/.test(original ?? "\n") || !original ? out + eol : out;
}

/** Antigravity's `mcpServers`: `[{ name, raw, enabled }]`. */
export function readMcpServersJson(obj) {
	const servers = obj?.mcpServers;
	if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
	return Object.entries(servers).slice(0, MAX_SERVERS).filter(([, v]) => v && typeof v === "object").map(([name, raw]) => ({ name, raw, enabled: raw.disabled !== true, switchable: SERVER_NAME.test(name) }));
}

export function setAntigravityEnabled(text, name, enabled) {
	const obj = parseJsonConfig(text);
	const entry = obj.mcpServers?.[name];
	if (!entry || typeof entry !== "object" || Array.isArray(entry) || !Object.hasOwn(obj.mcpServers, name)) throw new McpError(404, "unknown-server");
	if (enabled) delete entry.disabled;
	else entry.disabled = true;
	return stringifyLike(text, obj);
}

/** Whether `.claude/settings*.json` leave a `.mcp.json` server on. Unlisted ones wait for approval, which counts as on. */
export function projectServerEnabled(name, settingsList) {
	let enabled = true;
	for (const s of settingsList) {
		if (Array.isArray(s?.disabledMcpjsonServers) && s.disabledMcpjsonServers.includes(name)) enabled = false;
		if (Array.isArray(s?.enabledMcpjsonServers) && s.enabledMcpjsonServers.includes(name)) enabled = true;
	}
	return enabled;
}

/** `.claude/settings.local.json` with one `.mcp.json` server switched (the two lists kept apart). */
export function setProjectServerEnabled(text, name, enabled) {
	const obj = parseJsonConfig(text);
	const list = (k) => (Array.isArray(obj[k]) ? obj[k].filter((v) => v !== name) : []);
	const on = list("enabledMcpjsonServers");
	const off = list("disabledMcpjsonServers");
	(enabled ? on : off).push(name);
	if (on.length || Object.hasOwn(obj, "enabledMcpjsonServers")) obj.enabledMcpjsonServers = on;
	if (off.length || Object.hasOwn(obj, "disabledMcpjsonServers")) obj.disabledMcpjsonServers = off;
	return stringifyLike(text || "{\n}\n", obj);
}

// ── files ──────────────────────────────────────────────────────────────────────────────────────────────────

/** A config file's text, or null when it is not there. Only regular files up to 1 MiB. */
export function readConfigFile(file) {
	let st;
	try { st = lstatSync(file); } catch (err) {
		if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
		throw new McpError(500, "read-failed", err?.code);
	}
	if (st.isSymbolicLink()) {
		try { st = statSync(file); } catch { return null; }
	}
	if (!st.isFile()) throw new McpError(422, "not-a-file");
	if (st.size > MAX_FILE) throw new McpError(413, "config-too-large");
	return readFileSync(file, "utf8");
}

/**
 * The project folder the phone named, made real: absolute, an existing folder, not the file system root and not
 * protected. Throws `bad-folder`.
 */
export function projectDir(cwd) {
	if (typeof cwd !== "string" || !cwd || cwd.length > 4096 || cwd.includes("\0") || !isAbsolute(cwd)) throw new McpError(400, "bad-folder");
	let real;
	try { real = realpathSync(cwd); } catch { throw new McpError(404, "folder-not-found"); }
	let st;
	try { st = statSync(real); } catch { throw new McpError(404, "folder-not-found"); }
	if (!st.isDirectory() || dirname(real) === real) throw new McpError(400, "bad-folder");
	if (isProtectedPath(real)) throw new McpError(403, "protected-path");
	return real;
}

/** Refuses a project file whose real folder is not inside the project (a symlinked `.claude/` or `.codex/`). */
export function insideProject(file, root) {
	let dir = dirname(file);
	for (;;) {
		try {
			const real = realpathSync(dir);
			const rel = relative(root, real);
			return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
		} catch (err) {
			if (err?.code !== "ENOENT") return false;
			const up = dirname(dir);
			if (up === dir) return false;
			dir = up;
		}
	}
}

/**
 * Write `next` over `file`, which must still hold `expected` (null: must not exist). A copy of the old text goes to
 * `backupDir` first. Refuses symlinks, protected paths and, for a project file (`root`), a folder outside the project.
 * @returns {{ backup: string | null }} the backup file's name (null for a new file)
 */
export function writeConfigFile(file, next, { expected, backupDir, root = null, tag = "config", now = Date.now } = {}) {
	if (isProtectedPath(file)) throw new McpError(403, "protected-path");
	if (root && !insideProject(file, root)) throw new McpError(403, "outside-project");
	let st = null;
	try { st = lstatSync(file); } catch (err) {
		if (err?.code !== "ENOENT") throw new McpError(500, "write-failed", err?.code);
	}
	if (st && !st.isFile()) throw new McpError(422, st.isSymbolicLink() ? "symlink-not-written" : "not-a-file");
	const current = st ? readFileSync(file, "utf8") : null;
	if (current !== expected) throw new McpError(409, "changed-on-disk", "the file changed on the computer; list again");
	let backup = null;
	if (st) {
		mkdirSync(backupDir, { recursive: true, mode: 0o700 });
		const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
		backup = `${stamp}-${tag}-${basename(file)}`;
		copyFileSync(file, join(backupDir, backup));
		pruneBackups(backupDir);
	} else {
		mkdirSync(dirname(file), { recursive: true });
		if (root && !insideProject(file, root)) throw new McpError(403, "outside-project");
	}
	const tmp = join(dirname(file), `.${basename(file)}.dsh-mobile-${randomBytes(4).toString("hex")}.tmp`);
	try {
		writeFileSync(tmp, next, { mode: st ? st.mode & 0o777 : 0o644, flag: "wx" });
		renameSync(tmp, file);
	} catch (err) {
		try { unlinkSync(tmp); } catch { /* gone */ }
		throw new McpError(500, "write-failed", err?.code ?? String(err));
	}
	return { backup };
}

/** Keep the newest backups of a folder (also T-331, lib/mcp-manage.js). */
export function pruneBackups(dir) {
	try {
		const names = readdirSync(dir).filter((n) => !n.startsWith(".")).sort();
		for (const n of names.slice(0, Math.max(0, names.length - KEEP_BACKUPS))) unlinkSync(join(dir, n));
	} catch { /* best effort */ }
}

/** Tool names Antigravity saved for a server (`<cacheDir>/<server>/<tool>.json`), or null. */
export function antigravityTools(cacheDir, name) {
	if (!SERVER_NAME.test(name) || name.startsWith(".")) return null;
	try {
		const names = readdirSync(join(cacheDir, name)).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).filter((n) => /^[\w.-]{1,120}$/.test(n)).sort();
		return names.length ? names.slice(0, MAX_TOOLS) : null;
	} catch {
		return null;
	}
}

// ── sources ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The file-backed sources for one computer (and one project folder when the phone named one).
 * @returns {Array<{ id, agent, scope, file, kind, switchFile?, settingsFiles?, root? }>}
 */
export function fileSources({ home = homedir(), env = process.env, project = null } = {}) {
	const codexHome = typeof env.CODEX_HOME === "string" && isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : join(home, ".codex");
	const out = [
		{ id: "codex", agent: "codex", scope: "user", file: join(codexHome, "config.toml"), kind: "codex" },
		{ id: "antigravity", agent: "antigravity", scope: "user", file: join(home, ".gemini", "config", "mcp_config.json"), kind: "antigravity" },
	];
	if (project) {
		out.push({ id: "codex-project", agent: "codex", scope: "project", file: join(project, ".codex", "config.toml"), kind: "codex", root: project });
		out.push({
			id: "project", agent: "claude", scope: "project", file: join(project, ".mcp.json"), kind: "mcp-json", root: project,
			switchFile: join(project, ".claude", "settings.local.json"),
			settingsFiles: [join(project, ".claude", "settings.json"), join(project, ".claude", "settings.local.json")],
		});
	}
	return out;
}

/** What one file-backed source lists: `{ id, agent, scope, path, exists, servers, error? }` (masked). */
export function readSource(src, { home = homedir(), toolCache = join(home, ".gemini", "antigravity-cli", "mcp") } = {}) {
	const view = { id: src.id, agent: src.agent, scope: src.scope, path: displayPath(src.file, home), exists: false, servers: [] };
	try {
		if (src.root && !insideProject(src.file, src.root)) throw new McpError(403, "outside-project");
		const text = readConfigFile(src.file);
		if (text === null) return view;
		view.exists = true;
		let rows;
		if (src.kind === "codex") rows = readCodexServers(text);
		else if (src.kind === "antigravity") rows = readMcpServersJson(parseJsonConfig(text));
		else {
			rows = readMcpServersJson(parseJsonConfig(text));
			const settings = (src.settingsFiles ?? []).map((f) => {
				try { return src.root && !insideProject(f, src.root) ? {} : parseJsonConfig(readConfigFile(f) ?? ""); } catch { return {}; }
			});
			rows = rows.map((r) => ({ ...r, enabled: projectServerEnabled(r.name, settings) }));
		}
		view.servers = rows.map((r) => serverView(r.name, r.raw, {
			enabled: r.enabled,
			switchable: r.switchable !== false,
			tools: src.kind === "antigravity" ? antigravityTools(toolCache, r.name) : null,
		}));
	} catch (err) {
		view.error = err instanceof McpError ? err.code : "read-failed";
	}
	return view;
}

/**
 * Switch one server of a file-backed source. Reads the file, changes the one entry, writes it back (backup first).
 * @returns {{ backup: string | null }}
 */
export function toggleFileServer(src, name, enabled, { backupDir }) {
	if (!SERVER_NAME.test(name)) throw new McpError(400, "bad-request", "server name");
	if (src.root && !insideProject(src.file, src.root)) throw new McpError(403, "outside-project");
	const text = readConfigFile(src.file);
	if (text === null) throw new McpError(404, "unknown-server");
	if (src.kind === "codex") {
		const row = readCodexServers(text).find((r) => r.name === name);
		if (!row) throw new McpError(404, "unknown-server");
		if (!row.switchable) throw new McpError(409, "not-switchable", "this server is written inline; change it on the computer");
		return writeConfigFile(src.file, setCodexEnabled(text, name, enabled), { expected: text, backupDir, root: src.root, tag: src.id });
	}
	if (src.kind === "antigravity") return writeConfigFile(src.file, setAntigravityEnabled(text, name, enabled), { expected: text, backupDir, root: src.root, tag: src.id });
	// `.mcp.json`: the server must be in it; the switch goes to .claude/settings.local.json.
	if (!readMcpServersJson(parseJsonConfig(text)).some((r) => r.name === name)) throw new McpError(404, "unknown-server");
	const current = readConfigFile(src.switchFile);
	return writeConfigFile(src.switchFile, setProjectServerEnabled(current ?? "", name, enabled), { expected: current, backupDir, root: src.root, tag: src.id });
}
