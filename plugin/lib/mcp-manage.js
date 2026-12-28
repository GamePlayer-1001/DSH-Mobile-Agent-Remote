/**
 * T-331 (D120): DSH 0.3's own MCP management, from the phone. Three Remote services of the host, all through the
 * public gateway (lib/rpc-adapter.js `createHostGateway`), so a host without one simply does not show what it serves
 * (the manager part exists from 0.2.2-rc.5 on, Connectors and accounts from 0.3.0):
 *
 *   mcpManager/watch | probe | restart          @deepseek-ai/dsh-mcp-manager: live status (tools, authorisation, last
 *                                               error) of every server, a test connection, a restart of one server.
 *   connectors/watchServers | saveServer |      @deepseek-ai/dsh-client-ui-connectors: the custom server rows of DSH's
 *     removeServer | setServerEnabled |         Connectors tab. A save writes DSH's own configuration (the host's
 *     scanImports | importServers               ConfigEditor) with a revision check, secrets live in DSH's credential
 *                                               store under references, an import re-reads the file and writes an item
 *                                               only while its digest is the previewed one and the name is free.
 *   connectorAccounts/watch | start | cancel    @deepseek-ai/dsh-client-ui-connector-account: official connector
 *                                               accounts. Authorisation happens on the computer: the page to sign in
 *                                               on is opened there, never sent to the phone.
 *
 * Why the Connectors service and not the manager's `servers` config: a server the phone adds must show (and be
 * editable) in DSH's own Connectors tab, which lists only these rows.
 *
 * What the phone may send and never receives (D120): no secret value either way. A row's header and environment
 * values are not sent, only their names; a URL, command or argument that looks like a credential arrives masked, and
 * an edit that sends a masked value back keeps the value on the computer. The draft a save sends is rebuilt here
 * from the row's own config, so every stored credential reference stays where it is. A server with the same name is
 * never overwritten: an import whose name is taken needs a new name, and that one is checked again.
 *
 * Write rules (as T-222): a paired, authenticated phone, `confirm: true`, the list's revision (changed on the
 * computer → `changed-on-disk`), and a copy of the server rows in `mcp-backups/` before each change.
 */
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { redactPathText, redactSecretText } from "./api-helpers.js";
import { openInBrowser } from "./first-pair-page.js";
import { looksSecret } from "./host-plugins.js";
import { MASK, McpError, maskArgs, maskUrl, pruneBackups, readCodexServers, serverView } from "./mcp-config.js";
import { isEndpointUnavailable } from "./rpc-adapter.js";

/** DSH's server name rule (connectors server-form `SERVER_NAME`). */
export const ROW_NAME = /^[A-Za-z0-9_-]{1,32}$/;
const SECRET_VALUE = /^\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}$/;
const BEARER_VALUE = /^Bearer \$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}$/;
const FIRST_FRAME_MS = 8_000;
const CALL_MS = 60_000;
const OPEN_WAIT_MS = 15_000;
const CLAUDE_MAX = 32 * 1024 * 1024;

const plain = (v) => v && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" ? v : "");

/** A host's diagnostic text as the phone may see it: no paths, no tokens, short. */
export const cleanError = (t) => (typeof t === "string" && t
	? redactPathText(redactSecretText(t.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (u) => maskUrl(u)))).slice(0, 300)
	: null);

/** `LocalizedText` (a string, or `{ en, …tags }`) in the phone's language. */
export function pickText(t, lang) {
	if (typeof t === "string") return t;
	if (!plain(t)) return "";
	const tag = typeof lang === "string" ? lang : "";
	const base = tag.split("-")[0];
	const zh = base === "zh" ? (/Hant|TW|HK|MO/i.test(tag) ? ["zh-Hant", "zh-TW", "zh"] : ["zh-Hans", "zh-CN", "zh"]) : [];
	for (const k of [tag, ...zh, base, "en"]) if (k && typeof t[k] === "string") return t[k];
	const any = Object.values(t).find((v) => typeof v === "string");
	return any ?? "";
}

// ── views ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One server's live state from `mcpManager/watch` as the phone sees it. */
export function liveView(v) {
	const s = plain(v?.status) ? v.status : {};
	const state = typeof s.state === "string" ? s.state : "unknown";
	const a = plain(v?.authorization) ? v.authorization : null;
	let auth = null;
	if (state === "waiting-authorization") auth = "needed";
	if (a) {
		if (["starting", "waiting-browser", "exchanging", "committing"].includes(a.phase)) auth = "pending";
		else if (a.phase === "authorized" && state !== "waiting-authorization") auth = "authorized";
	}
	return {
		state,
		...(state === "connected" && Number.isInteger(s.toolCount) ? { toolCount: s.toolCount } : {}),
		...(auth ? { auth } : {}),
		...(cleanError(s.lastError ?? a?.lastError ?? s.error) ? { error: cleanError(s.lastError ?? a?.lastError ?? s.error) } : {}),
		...(s.reason === "cleanup" ? { error: cleanError(s.result?.cleanupError) ?? "cleanup" } : {}),
	};
}

/** How a row's server signs in: `oauth`, a bearer `token` kept in DSH's credentials, or `none`. */
export function authKind(raw) {
	if (plain(raw?.oauth)) return "oauth";
	const h = plain(raw?.headers) ? raw.headers : {};
	const k = Object.keys(h).find((x) => x.toLowerCase() === "authorization");
	return k && BEARER_VALUE.test(str(h[k])) ? "token" : "none";
}

/** What the phone may know of a row's config: `serverView` (masked, header and environment names only) and more. */
export function rowView(row) {
	const raw = plain(row?.raw) ? row.raw : null;
	const http = raw?.transport !== "stdio";
	return {
		...serverView(row.name, raw ? (http ? { url: str(raw.url), headers: raw.headers } : { command: str(raw.command), args: raw.args, env: raw.env }) : {}, {}),
		...(raw?.cwd && !http ? { cwd: looksSecret(str(raw.cwd)) ? MASK : str(raw.cwd).slice(0, 300) } : {}),
		rowId: row.id,
		auth: raw ? authKind(raw) : "none",
		editable: Boolean(raw),
		removable: row.inherited !== true,
		...(row.state === "failed" && cleanError(row.error) ? { rowError: cleanError(row.error) } : {}),
	};
}

/** The connectors `ServerDraft` of a row's config (the host's `draftFromEntry`): secret rows keep their references. */
export function draftFromRow(name, raw) {
	const rows = (o) => Object.entries(plain(o) ? o : {}).map(([key, v]) => {
		const m = SECRET_VALUE.exec(str(v));
		return m ? { key, value: "", secret: true, ref: m[1] } : { key, value: str(v), secret: false };
	});
	const headers = plain(raw.headers) ? raw.headers : {};
	const authKey = Object.keys(headers).find((k) => k.toLowerCase() === "authorization");
	const bearer = authKey === undefined ? null : BEARER_VALUE.exec(str(headers[authKey]));
	const other = Object.fromEntries(Object.entries(headers).filter(([k]) => bearer === null || k !== authKey));
	const oauth = plain(raw.oauth) ? raw.oauth : {};
	return {
		name,
		transport: raw.transport === "stdio" ? "stdio" : "streamable-http",
		url: str(raw.url),
		headers: rows(other),
		command: str(raw.command),
		args: Array.isArray(raw.args) ? raw.args.map(str) : [],
		env: rows(raw.env),
		cwd: str(raw.cwd),
		auth: bearer !== null ? "token" : raw.oauth !== undefined ? "oauth" : "none",
		token: "",
		...(bearer ? { tokenRef: bearer[1] } : {}),
		clientId: str(oauth.clientId),
		scope: str(oauth.scope),
	};
}

const hasMask = (v) => typeof v === "string" && v.includes(MASK);
/** The phone's value for one field: the computer's own when the phone sent back the masked form; a mask otherwise refused. */
function unmask(sent, original, masked) {
	if (typeof sent !== "string") throw new McpError(400, "bad-request", "a text field");
	if (original !== undefined && sent === masked) return original;
	if (hasMask(sent)) throw new McpError(400, "secret-in-field", "a masked value cannot be written");
	if (sent.length > 4096 || sent.includes("\0")) throw new McpError(400, "bad-request", "field too long");
	return sent;
}

/**
 * The draft to save from the phone's fields. `raw` is the row's current config (an edit) or undefined (a new server,
 * which has no headers, environment or sign-in: secrets are added on the computer).
 */
export function draftFromPhone(name, server, raw) {
	if (!plain(server)) throw new McpError(400, "bad-request", "server");
	const base = raw ? draftFromRow(name, raw) : { name, transport: "streamable-http", url: "", headers: [], command: "", args: [], env: [], cwd: "", auth: "none", token: "", clientId: "", scope: "" };
	const transport = raw ? base.transport : server.transport === "stdio" ? "stdio" : "streamable-http";
	if (raw && server.transport !== undefined && (server.transport === "stdio") !== (transport === "stdio")) throw new McpError(400, "transport-fixed", "the connection type of a saved server is changed on the computer");
	const d = { ...base, transport };
	if (transport === "stdio") {
		if (server.command !== undefined) d.command = unmask(server.command, raw ? str(raw.command) : undefined, raw && looksSecret(str(raw.command)) ? MASK : str(raw?.command)).trim();
		if (server.args !== undefined) {
			if (!Array.isArray(server.args) || server.args.length > 50) throw new McpError(400, "bad-request", "args");
			const orig = raw && Array.isArray(raw.args) ? raw.args.map(str) : [];
			const masked = maskArgs(orig);
			d.args = server.args.map((a, i) => unmask(a, orig[i], masked[i])).map((a) => a.trim()).filter((a) => a !== "");
		}
		if (server.cwd !== undefined) d.cwd = unmask(server.cwd, raw ? str(raw.cwd) : undefined, raw && looksSecret(str(raw.cwd)) ? MASK : str(raw?.cwd)).trim();
		if (!d.command) throw new McpError(400, "command-missing");
	} else {
		if (server.url !== undefined) d.url = unmask(server.url, raw ? str(raw.url) : undefined, raw ? maskUrl(str(raw.url)) : undefined).trim();
		let ok = false;
		try { ok = ["http:", "https:"].includes(new URL(d.url).protocol); } catch { /* below */ }
		if (!ok) throw new McpError(400, "url-invalid");
	}
	return d;
}

// ── import sources read here (only to show a URL masked, and to import under a new name) ──────────────────────────

/** The servers of the Codex and Claude Code files, as the host's import reads them: `[{ kind, project, name, raw }]`. */
export function readImportFiles({ home = homedir(), env = process.env } = {}) {
	const out = [];
	const codexHome = typeof env.CODEX_HOME === "string" && isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : join(home, ".codex");
	try {
		for (const r of readCodexServers(readFileSync(join(codexHome, "config.toml"), "utf8"))) out.push({ kind: "codex", project: undefined, name: r.name, raw: r.raw });
	} catch { /* none */ }
	const claudeDir = typeof env.CLAUDE_CONFIG_DIR === "string" && isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : home;
	try {
		const file = join(claudeDir, ".claude.json");
		if (lstatSync(file).size <= CLAUDE_MAX) {
			const obj = JSON.parse(readFileSync(file, "utf8"));
			const add = (servers, project) => { for (const [name, raw] of Object.entries(plain(servers) ? servers : {})) if (plain(raw)) out.push({ kind: "claude-code", project, name, raw }); };
			add(obj?.mcpServers, undefined);
			for (const [dir, p] of Object.entries(plain(obj?.projects) ? obj.projects : {})) add(p?.mcpServers, dir);
		}
	} catch { /* none */ }
	return out;
}

/** The draft the host's import writes for one found server: a URL alone, or a command with its arguments and folder. */
export function importDraft(found, name) {
	const r = found.raw;
	const type = str(r.type);
	const stdio = typeof r.command === "string" && r.command !== "";
	if (!stdio && type && type !== "http" && type !== "streamable-http") throw new McpError(422, "import-unsupported", "this connection type cannot be imported");
	const d = { name, transport: stdio ? "stdio" : "streamable-http", url: stdio ? "" : str(r.url), headers: [], command: stdio ? r.command : "", args: stdio && Array.isArray(r.args) ? r.args.map(str) : [], env: [], cwd: stdio ? str(r.cwd) : "", auth: "none", token: "", clientId: "", scope: "" };
	if ([d.command, ...d.args, d.cwd, d.url].some((t) => /\$\{[^}]*\}/.test(t))) throw new McpError(422, "import-unsupported", "the server uses a variable");
	return d;
}

// ── the service ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * @param {{ hostGateway: any, logger?: any, backupDir: () => string, home?: string, env?: object,
 *   open?: (url: string) => void, now?: () => number }} deps
 */
export function createMcpManage({ hostGateway, logger, backupDir, home = homedir(), env = process.env, open = (u) => openInBrowser(u, { logger }), now = Date.now }) {
	const opened = new Set();
	const gw = () => hostGateway?.gateway?.();

	const timed = (p, ms) => {
		let t;
		return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error("timeout"), { name: "TimeoutError" })), ms); })]).finally(() => clearTimeout(t));
	};
	/** First frame of a stream endpoint, or `undefined` when this host has no such endpoint. */
	const first = async (endpoint) => {
		if (!gw()) return undefined;
		const abort = new AbortController();
		try {
			const stream = await timed(hostGateway.stream(endpoint, {}, { signal: abort.signal }), FIRST_FRAME_MS);
			const r = await timed(stream[Symbol.asyncIterator]().next(), FIRST_FRAME_MS);
			return r?.done ? undefined : r?.value;
		} catch (err) {
			if (isEndpointUnavailable(err)) return undefined;
			throw err;
		} finally {
			abort.abort();
		}
	};
	/** A unary call; the host's refusal becomes an `McpError` the phone can read. */
	const call = async (endpoint, args) => {
		if (!gw()) throw new McpError(503, "mcp-manage-unavailable");
		try {
			return await timed(hostGateway.invoke(endpoint, args), CALL_MS);
		} catch (err) {
			if (isEndpointUnavailable(err)) throw new McpError(503, "mcp-manage-unavailable");
			if (err?.name === "TimeoutError") throw new McpError(504, "timeout");
			if (err?.code === "connectors/conflict") throw new McpError(409, "changed-on-disk", "the servers changed on the computer; list again");
			const code = typeof err?.code === "string" && /^[\w/-]{1,60}$/.test(err.code) ? err.code.replace(/^connectors\//, "") : "host-refused";
			throw new McpError(code === "refused" ? 422 : 400, code === "refused" ? "host-refused" : code, cleanError(err?.message) ?? undefined);
		}
	};

	/** Live manager views by name, or null on a host without `mcpManager/watch`. */
	const live = async () => {
		let v;
		try { v = await first("mcpManager/watch"); } catch (err) { logger?.warn?.(`mobile-remote: mcpManager/watch failed (${err?.code ?? err?.name ?? "error"})`); return null; }
		return Array.isArray(v) ? new Map(v.filter((s) => typeof s?.name === "string").map((s) => [s.name, s])) : null;
	};
	/** The Connectors tab's rows (`{ available, revision, servers }`), or null on a host without the service. */
	const rows = async () => {
		let v;
		try { v = await first("connectors/watchServers"); } catch (err) { logger?.warn?.(`mobile-remote: connectors/watchServers failed (${err?.code ?? err?.name ?? "error"})`); return null; }
		return plain(v) ? v : null;
	};
	const needRows = async (revision) => {
		const r = await rows();
		if (!r || r.available !== true) throw new McpError(503, "mcp-manage-unavailable", "this computer's DSH cannot keep custom servers");
		if (revision !== undefined && revision !== r.revision) throw new McpError(409, "changed-on-disk", "the servers changed on the computer; list again");
		return r;
	};
	/** A copy of the server rows (configs hold credential references, never values) before a change. */
	const backup = (list, tag) => {
		const dir = backupDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const name = `${new Date(now()).toISOString().replace(/[:.]/g, "-")}-dsh-${tag}.json`;
		writeFileSync(join(dir, name), JSON.stringify(list.servers.map((s) => ({ id: s.id, name: s.name, state: s.state, raw: s.raw })), null, 2), { mode: 0o600 });
		pruneBackups(dir);
		return name;
	};

	/** The DSH source of `/mcp/list`, decorated with live status and the Connectors rows, and what this host offers. */
	async function decorate(view) {
		const [l, r] = await Promise.all([live(), rows()]);
		const editable = r?.available === true;
		const manage = { status: Boolean(l), probe: Boolean(l), restart: Boolean(l), edit: editable, import: editable, accounts: Boolean(l) };
		if (!l && !editable) return { view, manage: null };
		const out = view ?? { id: "dsh", agent: "dsh", scope: "user", path: null, exists: true, servers: [] };
		const byName = new Map(out.servers.map((s) => [s.name, s]));
		for (const row of editable ? r.servers : []) {
			byName.set(row.name, { ...(byName.get(row.name) ?? {}), ...rowView(row), enabled: row.state !== "off", switchable: true });
		}
		for (const [name, s] of byName) {
			const lv = l?.get(name);
			if (lv) s.live = liveView(lv);
			if (s.live?.toolCount !== undefined && !s.tools) s.toolCount = s.live.toolCount;
		}
		out.servers = [...byName.values()];
		if (editable) out.revision = r.revision;
		out.exists = true;
		return { view: out, manage };
	}

	async function probe(name) {
		const r = await call("mcpManager/probe", { name });
		if (!plain(r)) return { ok: false, stage: "connect", message: null };
		return r.ok === true
			? { ok: true, toolNames: (Array.isArray(r.toolNames) ? r.toolNames : []).filter((t) => typeof t === "string").slice(0, 100), truncated: r.truncated === true, durationMs: Number(r.durationMs) || 0 }
			: { ok: false, stage: r.stage === "list" ? "list" : "connect", message: cleanError(r.message), durationMs: Number(r.durationMs) || 0 };
	}

	const restart = (name) => call("mcpManager/restart", { name });

	/** Add (no `id`) or edit one server row. Returns the backup's name. */
	async function save({ id, revision, name, server, enabled }) {
		const list = await needRows(revision);
		let draft;
		let row;
		if (id !== undefined) {
			row = list.servers.find((s) => s.id === id);
			if (!row) throw new McpError(404, "unknown-server");
			if (!plain(row.raw)) throw new McpError(409, "not-switchable", "this server is changed on the computer");
			draft = draftFromPhone(row.name, server, row.raw);
		} else {
			if (typeof name !== "string" || !ROW_NAME.test(name)) throw new McpError(400, "name-invalid");
			const lv = await live();
			if (list.servers.some((s) => s.name.toLowerCase() === name.toLowerCase()) || lv?.has(name)) throw new McpError(409, "name-taken");
			draft = draftFromPhone(name, server, undefined);
		}
		const b = backup(list, id === undefined ? "add" : "edit");
		await call("connectors/saveServer", { draft, revision: list.revision, ...(id !== undefined ? { id } : {}) });
		if (enabled === false && id === undefined) {
			const after = await needRows();
			const added = after.servers.find((s) => s.name === name);
			if (added) await call("connectors/setServerEnabled", { id: added.id, enabled: false, revision: after.revision });
		}
		return b;
	}

	async function remove({ id, revision }) {
		const list = await needRows(revision);
		const row = list.servers.find((s) => s.id === id);
		if (!row) throw new McpError(404, "unknown-server");
		if (row.inherited === true) throw new McpError(409, "not-removable", "this server comes with a bundle; switch it off instead");
		const b = backup(list, "remove");
		await call("connectors/removeServer", { id, revision: list.revision });
		return b;
	}

	/** Switch a Connectors row; null when `name` is no such row (or the host has none), for T-222's own switch. */
	async function setEnabled({ name, enabled, revision }) {
		const list = await rows();
		const row = list?.available === true && Array.isArray(list.servers) ? list.servers.find((s) => s.name === name) : undefined;
		if (!row) return null;
		if (revision !== undefined && revision !== list.revision) throw new McpError(409, "changed-on-disk", "the servers changed on the computer; list again");
		const b = backup(list, "switch");
		await call("connectors/setServerEnabled", { id: row.id, enabled, revision: list.revision });
		return b;
	}

	/** The import preview: each file, each server with what will be written (masked) and why it cannot be, if so. */
	async function scan() {
		const list = await needRows();
		const sources = await call("connectors/scanImports", {});
		const files = readImportFiles({ home, env });
		const findRaw = (kind, project, name) => files.find((f) => f.kind === kind && f.project === project && f.name === name)?.raw;
		return {
			revision: list.revision,
			sources: (Array.isArray(sources) ? sources : []).map((s) => ({
				kind: s?.kind === "claude-code" ? "claude-code" : "codex",
				path: typeof s?.path === "string" ? s.path.replace(home, "~") : "",
				state: ["missing", "unreadable", "read"].includes(s?.state) ? s.state : "unreadable",
				servers: (Array.isArray(s?.servers) ? s.servers : []).slice(0, 200).map((it) => {
					const raw = findRaw(s.kind, it.project, it.name);
					const stdio = typeof it.command === "string";
					const dropped = raw ? [...(Object.keys(raw.env ?? {}).length || raw.env_vars?.length ? ["env"] : []), ...(Object.keys(raw.headers ?? raw.http_headers ?? {}).length || raw.bearer_token_env_var || raw.env_http_headers ? ["headers"] : []), ...(raw.oauth || raw.auth ? ["auth"] : [])] : [];
					const b = plain(it.blocked) ? it.blocked : null;
					return {
						id: str(it.id), digest: str(it.digest), name: str(it.name),
						...(it.project ? { project: String(it.project).replace(home, "~") } : {}),
						transport: stdio ? "stdio" : "http",
						...(stdio ? { command: it.command.split(" ").map((a) => (looksSecret(a) ? MASK : a)).join(" ").slice(0, 600) } : {}),
						...(!stdio && raw && typeof raw.url === "string" ? { url: maskUrl(raw.url) } : {}),
						disabled: it.disabled === true,
						dropped,
						...(b ? { blocked: b.kind === "name-taken" ? "name-taken" : str(b.kind) || "entry" } : {}),
					};
				}),
			})),
		};
	}

	/**
	 * Import one previewed server. Same name free: the host's own import (it re-reads the file and checks the digest).
	 * Name taken: `as` must be a free name; the item must still be the previewed one (digest) and blocked only by its
	 * name; it is then saved under the new name as the host's import would write it.
	 */
	async function importOne({ id, digest, as }) {
		const list = await needRows();
		const backupName = backup(list, "import");
		if (as === undefined) {
			const out = await call("connectors/importServers", { picks: [{ id, digest }] });
			const r = Array.isArray(out) ? out.find((x) => x?.id === id) : null;
			if (r?.status === "imported") return { backup: backupName, name: null };
			if (r?.status === "failed") throw new McpError(422, "host-refused", cleanError(r.message) ?? undefined);
			throw new McpError(409, "changed-on-disk", "the server changed or its name is taken; preview again");
		}
		if (typeof as !== "string" || !ROW_NAME.test(as)) throw new McpError(400, "name-invalid");
		const lv = await live();
		if (list.servers.some((s) => s.name.toLowerCase() === as.toLowerCase()) || lv?.has(as)) throw new McpError(409, "name-taken");
		const sources = await call("connectors/scanImports", {});
		const item = (Array.isArray(sources) ? sources : []).flatMap((s) => (Array.isArray(s?.servers) ? s.servers.map((it) => ({ ...it, kind: s.kind })) : [])).find((it) => it.id === id);
		if (!item || item.digest !== digest) throw new McpError(409, "changed-on-disk", "the server changed; preview again");
		if (item.blocked?.kind !== "name-taken") throw new McpError(409, "import-unsupported");
		const found = readImportFiles({ home, env }).find((f) => f.kind === item.kind && f.project === item.project && f.name === item.name);
		if (!found) throw new McpError(409, "changed-on-disk", "the server changed; preview again");
		await call("connectors/saveServer", { draft: importDraft(found, as), revision: list.revision });
		return { backup: backupName, name: as };
	}

	// ── official connector accounts ──
	const accountsRaw = async () => {
		let v;
		try { v = await first("connectorAccounts/watch"); } catch (err) { logger?.warn?.(`mobile-remote: connectorAccounts/watch failed (${err?.code ?? err?.name ?? "error"})`); return null; }
		return plain(v) && Array.isArray(v.accounts) ? v.accounts : null;
	};
	const actionOf = (b, lang) => {
		const kind = b?.command?.kind;
		if (kind !== "start" && kind !== "cancel" && kind !== "open") return null;
		return {
			label: pickText(b.label, lang).slice(0, 80),
			kind,
			...(kind === "start" ? { operation: str(b.command.operation).slice(0, 60) } : {}),
			...(b.variant === "primary" ? { primary: true } : {}),
			...(plain(b.confirm) ? { confirm: { title: pickText(b.confirm.title, lang).slice(0, 200), body: pickText(b.confirm.body, lang).slice(0, 600), label: pickText(b.confirm.label, lang).slice(0, 60) } } : {}),
		};
	};
	/** Every account in the phone's language; the sign-in page's address is never included. */
	async function accounts(lang) {
		const list = await accountsRaw();
		if (!list) return null;
		return list.slice(0, 50).map((a) => {
			const d = plain(a?.display) ? a.display : {};
			return {
				key: str(a?.key),
				title: pickText(a?.copy?.title, lang).slice(0, 120),
				hint: pickText(a?.copy?.hint, lang).slice(0, 300),
				phase: ["checking", "connecting", "connected", "disconnected", "unavailable"].includes(d.phase) ? d.phase : "unavailable",
				status: pickText(d.status, lang).slice(0, 200),
				...(d.badge ? { badge: pickText(d.badge, lang).slice(0, 60) } : {}),
				...(d.detail ? { detail: pickText(d.detail, lang).slice(0, 300) } : {}),
				...(plain(d.failure) ? { failure: pickText(d.failure.text, lang).slice(0, 300) } : {}),
				...(a?.operation?.id ? { operation: str(a.operation.id), waitingBrowser: typeof a.operation.authorizationUrl === "string" } : {}),
				actions: (Array.isArray(d.buttons) ? d.buttons : []).map((b) => actionOf(b, lang)).filter(Boolean).slice(0, 6),
			};
		});
	}
	const accountButton = async (key, match) => {
		const list = await accountsRaw();
		if (!list) throw new McpError(503, "mcp-manage-unavailable");
		const acc = list.find((a) => a?.key === key);
		if (!acc) throw new McpError(404, "unknown-account");
		return { acc, button: (Array.isArray(acc.display?.buttons) ? acc.display.buttons : []).find(match) };
	};
	/** Open the account's sign-in page on this computer once (http/https only). */
	const openOnComputer = (acc, force = false) => {
		const url = acc?.operation?.authorizationUrl;
		const id = acc?.operation?.id;
		if (typeof url !== "string" || !/^https?:\/\//i.test(url) || (!force && opened.has(id))) return false;
		opened.add(id);
		open(url);
		return true;
	};
	/** Wait (in the background) for the operation's sign-in page and open it on the computer. */
	const followOpen = (key, id) => {
		const abort = new AbortController();
		const stop = setTimeout(() => abort.abort(), OPEN_WAIT_MS);
		void (async () => {
			try {
				const stream = await hostGateway.stream("connectorAccounts/watch", {}, { signal: abort.signal });
				for await (const v of stream) {
					const acc = (Array.isArray(v?.accounts) ? v.accounts : []).find((a) => a?.key === key);
					if (acc?.operation?.id !== id) continue;
					if (openOnComputer(acc)) break;
				}
			} catch { /* ended */ } finally {
				clearTimeout(stop);
				abort.abort();
			}
		})();
	};
	async function startAccount({ key, operation, confirm }) {
		const { button } = await accountButton(key, (b) => b?.command?.kind === "start" && b.command.operation === operation);
		if (!button) throw new McpError(409, "unknown-operation", "this action is not offered now; list again");
		if (plain(button.confirm) && confirm !== true) throw new McpError(400, "confirmation-required", "confirm on the phone first");
		const id = await call("connectorAccounts/start", { key, operation });
		if (typeof id === "string") followOpen(key, id);
		return typeof id === "string" ? id : null;
	}
	async function cancelAccount({ key, id }) {
		await call("connectorAccounts/cancel", { key, id });
	}
	async function reopenAccount({ key }) {
		const { acc } = await accountButton(key, () => false);
		if (!openOnComputer(acc, true)) throw new McpError(409, "nothing-to-open");
	}

	return { decorate, probe, restart, save, remove, setEnabled, scan, importOne, accounts, startAccount, cancelAccount, reopenAccount, live, rows };
}
