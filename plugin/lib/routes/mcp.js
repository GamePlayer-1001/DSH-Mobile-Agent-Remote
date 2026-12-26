/**
 * HTTP routes (T-222, D86): the MCP servers of DSH and of each agent on this computer, switched on or off from the
 * phone, and a skill's SKILL.md to read. The file formats and the write rules are in lib/mcp-config.js.
 *
 *   POST /api/mcp/list    { cwd? }                                → { ok, sources: [{ id, agent, scope, path, exists, servers, error? }] }
 *   POST /api/mcp/toggle  { source, name, enabled, cwd?, confirm } → { ok, source: <that source again>, backup }
 *   T-331 (D120), hosts with the endpoints (lib/mcp-manage.js); `/mcp/list` also answers `manage: { status, probe, restart,
 *   edit, import, accounts } | null` and, for DSH's servers, live status, row ids and the list's `revision`:
 *   POST /api/mcp/probe          { name }                                   → { ok, result: { ok, toolNames | stage, message } }
 *   POST /api/mcp/restart        { name, confirm }                          → { ok }
 *   POST /api/mcp/server/save    { id?, name?, revision, server, enabled?, confirm } → { ok, backup }
 *   POST /api/mcp/server/remove  { id, revision, confirm }                  → { ok, backup }
 *   POST /api/mcp/import/scan    {}                                         → { ok, revision, sources }
 *   POST /api/mcp/import         { id, digest, as?, confirm }               → { ok, backup, name }
 *   POST /api/mcp/accounts       { lang? }                                  → { ok, available, accounts }
 *   POST /api/mcp/accounts/start { key, operation, confirm? }               → { ok, id }
 *   POST /api/mcp/accounts/cancel { key, id }                               → { ok }
 *   POST /api/mcp/accounts/open  { key }                                    → { ok } (the sign-in page, on the computer)
 *   T-404 (lib/mcp-advanced.js): a DSH server's timeouts, reconnect and tool loading; `manage.advanced` says the host has it:
 *   POST /api/mcp/server/advanced      { name }                             → { ok, available, editable?, values, defaults, revision }
 *   POST /api/mcp/server/advanced/save { name, revision, changes, confirm } → the same view, read back; `null` = DSH's default
 *   POST /api/skill-doc   { sessionId, name, cwd? }                → { ok, name, text, truncated }
 *   POST /api/mcp-apps/*                                           T-222 step 3, MCP Apps (lib/routes/mcp-apps.js)
 *
 * `cwd` is the session's folder: with it the project's `.mcp.json` and `.codex/config.toml` are listed too. Phones
 * only (a computer device, D23, is refused), and a change needs an authenticated phone and `confirm: true`, like
 * the host plugin switches (lib/host-plugins.js). Nothing here starts a server or lists its tools by running it:
 * tools are shown only where the agent already saved them (Antigravity) or the host reports them (DSH).
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { mobileRemoteStateDir } from "../auto-config.js";
import { sendJson } from "../http-util.js";
import { McpError, SERVER_NAME, fileSources, projectDir, readSource, serverView, toggleFileServer } from "../mcp-config.js";
import { createMcpManage } from "../mcp-manage.js";
import { findServer, readAdvanced, writeAdvanced } from "../mcp-advanced.js";
import { isProtectedPath } from "../protected-paths.js";
import { handleMcpAppsRoutes } from "./mcp-apps.js";
import { NOT_HANDLED } from "./route-groups.js";

export const DSH_MCP_MODULE = "@deepseek-ai/dsh-mcp-manager";
const SKILL_NAME = /^[\w-]{1,80}$/u;
const SKILL_MAX = 200 * 1024;

const get = (ctx, name) => { try { return ctx?.get?.(name); } catch { return undefined; } };
const plain = (v) => v && typeof v === "object" && !Array.isArray(v);

/** The config editor's row for DSH's MCP manager, or undefined. */
function dshRow(ctx) {
	const ed = get(ctx, "configEditor");
	if (typeof ed?.configuration !== "function") return { ed: undefined, row: undefined };
	let rows = [];
	try { rows = ed.configuration() ?? []; } catch { /* none */ }
	return { ed, row: (Array.isArray(rows) ? rows : []).find((r) => r?.entry?.options?.name === DSH_MCP_MODULE) };
}

/** DSH's own servers: configured ones (switchable) and those other plugins registered (read-only). */
export async function readDshSource(ctx) {
	const view = { id: "dsh", agent: "dsh", scope: "user", path: null, exists: false, servers: [] };
	const manager = get(ctx, "mcpManager");
	const { ed, row } = dshRow(ctx);
	if (typeof manager?.list !== "function" && !row) return null;
	let statuses = [];
	try { statuses = typeof manager?.list === "function" ? (await manager.list()) ?? [] : []; } catch { /* below */ }
	const servers = plain(row?.entry?.options?.config?.servers) ? row.entry.options.config.servers : {};
	view.exists = true;
	const names = [...new Set([...Object.keys(servers), ...statuses.map((s) => s?.name).filter((n) => typeof n === "string")])];
	for (const name of names.slice(0, 200)) {
		const st = statuses.find((s) => s?.name === name);
		const configured = Object.hasOwn(servers, name);
		const state = typeof st?.status?.state === "string" ? st.status.state : null;
		const tools = Array.isArray(st?.status?.tools) ? st.status.tools.map((t) => (typeof t === "string" ? t : t?.name)).filter((t) => typeof t === "string").slice(0, 100) : null;
		view.servers.push(serverView(name, configured ? servers[name] : {}, {
			enabled: configured ? servers[name]?.enabled !== false : state !== "disabled",
			switchable: configured && Boolean(ed) && SERVER_NAME.test(name),
			tools,
			status: state,
		}));
	}
	return view;
}

async function toggleDsh(ctx, name, enabled) {
	const { ed, row } = dshRow(ctx);
	if (!ed || typeof ed.edit !== "function" || !row) throw new McpError(503, "config-editor-unavailable");
	const servers = row.entry?.options?.config?.servers;
	if (!plain(servers) || !Object.hasOwn(servers, name)) throw new McpError(404, "unknown-server", "only servers set up in DSH's settings can be switched");
	await ed.edit(row.entry, (cur) => {
		const all = plain(cur?.servers) ? cur.servers : {};
		if (!plain(all[name])) throw new McpError(409, "changed-on-disk");
		return { ...cur, servers: { ...all, [name]: { ...all[name], enabled } } };
	});
}

/** The SKILL.md of a skill: DSH's catalog path first, then the agents' usual skill folders. */
export async function readSkillDoc({ ctx, sessionId, name, cwd, home = homedir() }) {
	if (typeof name !== "string" || !SKILL_NAME.test(name)) throw new McpError(400, "bad-request", "name");
	const candidates = [];
	const catalog = get(ctx, "sessionSkillCatalog");
	if (typeof sessionId === "string" && sessionId && typeof catalog?.list === "function" && !sessionId.includes(":")) {
		try {
			const r = await catalog.list({ sessionId }, AbortSignal.timeout(10_000));
			const hit = (r?.skills ?? []).find((s) => s?.name === name);
			if (typeof hit?.path === "string" && /(^|[\\/])SKILL\.md$/.test(hit.path)) candidates.push(hit.path);
		} catch { /* fall back to folders */ }
	}
	let project = null;
	try { project = typeof cwd === "string" && cwd ? projectDir(cwd) : null; } catch { /* no project folders */ }
	const dirs = [
		...(project ? [".agents/skills", ".codex/skills", ".claude/skills", ".agent/skills", ".gemini/skills"].map((d) => join(project, d)) : []),
		...[".agents/skills", ".codex/skills", ".claude/skills", ".gemini/skills", ".gemini/antigravity-cli/builtin/skills", ".gemini/antigravity/builtin/skills"].map((d) => join(home, d)),
	];
	for (const d of dirs) candidates.push(join(d, name, "SKILL.md"));
	for (const file of candidates) {
		let real;
		try { real = realpathSync(file); } catch { continue; }
		if (!/(^|[\\/])SKILL\.md$/.test(real) || isProtectedPath(real)) continue;
		let st;
		try { st = lstatSync(real); } catch { continue; }
		if (!st.isFile()) continue;
		const buf = readFileSync(real);
		const truncated = buf.length > SKILL_MAX;
		return { name, text: buf.subarray(0, SKILL_MAX).toString("utf8"), truncated };
	}
	throw new McpError(404, "skill-doc-not-found");
}

/** The per-instance settings: where backups go (tests pass their own). */
const opts = new WeakMap();
export function configureMcpRoutes(deps, { stateDir, home, env, connect, open } = {}) {
	opts.set(deps, { stateDir, home, env, connect, open });
}

const managers = new WeakMap();
const backupDirOf = (deps) => join((opts.get(deps) ?? {}).stateDir ?? deps.stateDir ?? mobileRemoteStateDir(), "mcp-backups");
/** This plugin instance's T-331 service (lib/mcp-manage.js). */
export function mcpManageOf(deps) {
	let m = managers.get(deps);
	if (!m) {
		const o = opts.get(deps) ?? {};
		m = createMcpManage({ hostGateway: deps.hostGateway, logger: deps.ctx?.logger, backupDir: () => backupDirOf(deps), home: o.home, env: o.env, ...(o.open ? { open: o.open } : {}) });
		managers.set(deps, m);
	}
	return m;
}
const MANAGE = new Set(["/mcp/probe", "/mcp/restart", "/mcp/server/save", "/mcp/server/remove", "/mcp/import/scan", "/mcp/import", "/mcp/accounts", "/mcp/accounts/start", "/mcp/accounts/cancel", "/mcp/accounts/open", "/mcp/server/advanced", "/mcp/server/advanced/save"]);

/** T-331 routes; reads (`/mcp/accounts`, `/mcp/import/scan`) need no pairing, everything that acts does. */
async function handleManage(deps, res, rest, body) {
	const { error } = deps;
	const m = mcpManageOf(deps);
	const name = typeof body.name === "string" && SERVER_NAME.test(body.name) ? body.name : null;
	if (rest === "/mcp/accounts") {
		const accounts = await m.accounts(typeof body.lang === "string" ? body.lang.slice(0, 20) : "en");
		return sendJson(res, 200, { ok: true, available: Boolean(accounts), accounts: accounts ?? [] });
	}
	if (rest === "/mcp/import/scan") return sendJson(res, 200, { ok: true, ...(await m.scan()) });
	if (rest === "/mcp/server/advanced") return name ? sendJson(res, 200, { ok: true, ...readAdvanced(deps.ctx, name) }) : error(res, 400, "bad-request", "name");
	if (deps.authEnabled !== true) return error(res, 403, "pairing-required", "changing MCP servers needs a paired, authenticated phone");
	const confirmed = body.confirm === true;
	const needConfirm = () => error(res, 400, "confirmation-required", "confirm the change on the phone first");
	const log = (what) => deps.ctx?.logger?.info?.(`mobile-remote: MCP ${what} from the phone`);
	switch (rest) {
		case "/mcp/probe":
			if (!name) return error(res, 400, "bad-request", "name");
			return sendJson(res, 200, { ok: true, result: await m.probe(name) });
		case "/mcp/restart":
			if (!name) return error(res, 400, "bad-request", "name");
			if (!confirmed) return needConfirm();
			await m.restart(name);
			log(`server ${name} restarted`);
			return sendJson(res, 200, { ok: true });
		case "/mcp/server/save": {
			if (!confirmed) return needConfirm();
			if (typeof body.revision !== "string" || (body.id !== undefined && typeof body.id !== "string")) return error(res, 400, "bad-request", "revision and id");
			const backup = await m.save({ id: body.id, revision: body.revision, name: body.name, server: body.server, enabled: body.enabled });
			log(body.id === undefined ? `server ${body.name} added` : `server ${body.id} edited`);
			return sendJson(res, 200, { ok: true, backup });
		}
		case "/mcp/server/remove": {
			if (!confirmed) return needConfirm();
			if (typeof body.id !== "string" || typeof body.revision !== "string") return error(res, 400, "bad-request", "id and revision");
			const backup = await m.remove({ id: body.id, revision: body.revision });
			log(`server ${body.id} removed`);
			return sendJson(res, 200, { ok: true, backup });
		}
		case "/mcp/import": {
			if (!confirmed) return needConfirm();
			if (typeof body.id !== "string" || typeof body.digest !== "string") return error(res, 400, "bad-request", "id and digest");
			const r = await m.importOne({ id: body.id, digest: body.digest, as: body.as });
			log(`server imported${r.name ? ` as ${r.name}` : ""}`);
			return sendJson(res, 200, { ok: true, ...r });
		}
		case "/mcp/server/advanced/save": {
			if (!confirmed) return needConfirm();
			if (!name) return error(res, 400, "bad-request", "name");
			const r = await writeAdvanced({ ctx: deps.ctx, backupDir: backupDirOf(deps) }, name, { revision: body.revision, changes: body.changes });
			log(`server ${name} advanced settings changed (${Object.keys(body.changes).join(", ")})`);
			return sendJson(res, 200, { ok: true, backup: r.backup, ...r.view });
		}
		case "/mcp/accounts/start": {
			if (typeof body.key !== "string" || typeof body.operation !== "string") return error(res, 400, "bad-request", "key and operation");
			const id = await m.startAccount({ key: body.key, operation: body.operation, confirm: body.confirm });
			log(`account ${body.key} ${body.operation}`);
			return sendJson(res, 200, { ok: true, id });
		}
		case "/mcp/accounts/cancel":
			if (typeof body.key !== "string" || typeof body.id !== "string") return error(res, 400, "bad-request", "key and id");
			await m.cancelAccount({ key: body.key, id: body.id });
			return sendJson(res, 200, { ok: true });
		default:
			if (typeof body.key !== "string") return error(res, 400, "bad-request", "key");
			await m.reopenAccount({ key: body.key });
			return sendJson(res, 200, { ok: true });
	}
}

export async function handleMcpRoutes(deps, req, res, url, rest, method, miss) {
	const isApps = rest.startsWith("/mcp-apps/");
	if (rest !== "/mcp/list" && rest !== "/mcp/toggle" && rest !== "/skill-doc" && !isApps && !MANAGE.has(rest)) {
		miss.now = true;
		return NOT_HANDLED;
	}
	const { error, readJson } = deps;
	if (deps.isComputerDevice?.(req)) return error(res, 403, "device-not-allowed", "only a paired phone may do this");
	if (method !== "POST") return error(res, 405, "method-not-allowed");
	if (isApps) {
		const a = opts.get(deps) ?? {};
		return handleMcpAppsRoutes(deps, req, res, rest, { home: a.home ?? homedir(), env: a.env ?? process.env, stateDir: a.stateDir, connect: a.connect });
	}
	const body = await readJson(req, res);
	if (body === undefined) return;
	if (!plain(body)) return error(res, 400, "bad-request", "a JSON object");
	const o = opts.get(deps) ?? {};
	const home = o.home ?? homedir();
	const env = o.env ?? process.env;
	try {
		if (MANAGE.has(rest)) return await handleManage(deps, res, rest, body);
		if (rest === "/skill-doc") return sendJson(res, 200, { ok: true, ...(await readSkillDoc({ ctx: deps.ctx, sessionId: body.sessionId, name: body.name, cwd: body.cwd, home })) });
		const project = typeof body.cwd === "string" && body.cwd ? projectDir(body.cwd) : null;
		const sources = fileSources({ home, env, project });
		if (rest === "/mcp/list") {
			const { view: dsh, manage } = await mcpManageOf(deps).decorate(await readDshSource(deps.ctx));
			if (manage?.edit && typeof get(deps.ctx, "configEditor")?.configuration === "function") { // T-404: DSH 0.3 (its Connectors service)
				manage.advanced = true;
				for (const s of dsh?.servers ?? []) if (findServer(deps.ctx, s.name)) s.advanced = true;
			}
			return sendJson(res, 200, { ok: true, manage, sources: [...(dsh ? [dsh] : []), ...sources.map((s) => readSource(s, { home }))] });
		}
		if (deps.authEnabled !== true) return error(res, 403, "pairing-required", "changing MCP servers needs a paired, authenticated phone");
		if (body.confirm !== true) return error(res, 400, "confirmation-required", "confirm the change on the phone first");
		const { source, name, enabled } = body;
		if (typeof source !== "string" || typeof name !== "string" || !SERVER_NAME.test(name) || typeof enabled !== "boolean") {
			return error(res, 400, "bad-request", "source, name and enabled are required");
		}
		if (source === "dsh") {
			// T-331: a Connectors row (DSH 0.3) switches through its service; a manager `servers` entry as before.
			const backup = await mcpManageOf(deps).setEnabled({ name, enabled, revision: typeof body.revision === "string" ? body.revision : undefined });
			if (backup === null) await toggleDsh(deps.ctx, name, enabled);
			return sendJson(res, 200, { ok: true, source: (await mcpManageOf(deps).decorate(await readDshSource(deps.ctx))).view, backup });
		}
		const src = sources.find((s) => s.id === source);
		if (!src) return error(res, 404, "unknown-source");
		const { backup } = toggleFileServer(src, name, enabled, { backupDir: join(o.stateDir ?? deps.stateDir ?? mobileRemoteStateDir(), "mcp-backups") });
		deps.ctx?.logger?.info?.(`mobile-remote: MCP server ${name} ${enabled ? "on" : "off"} in ${src.id} (backup ${backup ?? "none: new file"})`);
		return sendJson(res, 200, { ok: true, source: readSource(src, { home }), backup });
	} catch (err) {
		if (err instanceof McpError) return error(res, err.status, err.code, err.message !== err.code ? err.message : undefined);
		return error(res, 400, "mcp-change-failed", String(err?.message ?? err).slice(0, 300));
	}
}
