/**
 * HTTP routes (T-222 step 3): MCP Apps, reached through lib/routes/mcp.js. Rules and limits: lib/mcp-apps.js.
 *
 *   POST /api/mcp-apps/list     { source, name, cwd? }        → { ok, server, agent, apps: [{ uri, title, tools }] }
 *   POST /api/mcp-apps/open     { source, name, cwd?, uri }   → { ok, appId, server, agent, uri, title, html, bytes, networkOrigin }
 *   POST /api/mcp-apps/call     { appId, tool, arguments? }   → { ok, needsApproval, approvalId, tool, arguments } | { ok, result }
 *   POST /api/mcp-apps/approve  { approvalId, allow }         → { ok, result } | { ok, denied: true }
 *   POST /api/mcp-apps/close    { appId }                     → { ok }
 *   POST /api/mcp-apps/for-tool { tool, agent?, cwd? }        → { ok, found, source?, server?, uri?, title? }
 *       `tool` is a chat tool name (`mcp__server__tool`); asked only when the reader expands that tool's card. Reads the
 *       server's tool list, never a page; the app then opens through /open like any other.
 *
 * A paired, authenticated phone only (a computer device, D23, is refused; so is an unpaired plugin). The phone is
 * identified by its relay device id (or "local" on the plain LAN), and an app answers only the phone that opened it.
 * On the paid relay (`linkOf` = "relay") the HTML and results have smaller caps; both travel in the phone's normal
 * requests, so the relay counts their bytes like any other.
 */
import { mobileRemoteStateDir } from "../auto-config.js";
import { sendJson } from "../http-util.js";
import { McpError, fileSources, parseJsonConfig, projectDir, projectServerEnabled, readCodexServers, readConfigFile, readMcpServersJson, readSource, insideProject } from "../mcp-config.js";
import { McpApps, mcpToolNameParts, toolServerName } from "../mcp-apps.js";
import { launchSpec } from "../mcp-app-client.js";
import { linkOf } from "./dev-preview.js";
import { workspaceTrustOf } from "./workspace-trust.js";

const stores = new WeakMap();
const plain = (v) => v && typeof v === "object" && !Array.isArray(v);
const DSH_MCP_MODULE = "@deepseek-ai/dsh-mcp-manager";

/** The raw entry of one server in a file source, with whether its agent has it on. */
function fileEntry(src, name) {
	if (src.root && !insideProject(src.file, src.root)) throw new McpError(403, "outside-project");
	const text = readConfigFile(src.file);
	if (text === null) throw new McpError(404, "unknown-server");
	if (src.kind === "codex") {
		const row = readCodexServers(text).find((r) => r.name === name);
		return row ? { raw: row.raw, enabled: row.enabled } : null;
	}
	const row = readMcpServersJson(parseJsonConfig(text)).find((r) => r.name === name);
	if (!row) return null;
	if (src.kind !== "mcp-json") return { raw: row.raw, enabled: row.enabled };
	const settings = (src.settingsFiles ?? []).map((f) => {
		try { return insideProject(f, src.root) ? parseJsonConfig(readConfigFile(f) ?? "") : {}; } catch { return {}; }
	});
	return { raw: row.raw, enabled: projectServerEnabled(name, settings) };
}

/** The launch spec of an enabled server the phone named; project servers only in a trusted folder (T-220). */
export function resolveServerFor(deps, { home, env, stateDir }) {
	return ({ sourceId, name, cwd }) => {
		if (typeof sourceId !== "string" || typeof name !== "string" || !name || name.length > 100) throw new McpError(400, "bad-request", "source and name");
		const project = typeof cwd === "string" && cwd ? projectDir(cwd) : null;
		let entry;
		let agent;
		let root = null;
		if (sourceId === "dsh") {
			let rows = [];
			try { rows = deps.ctx?.get?.("configEditor")?.configuration?.() ?? []; } catch { /* none */ }
			const servers = (Array.isArray(rows) ? rows : []).find((r) => r?.entry?.options?.name === DSH_MCP_MODULE)?.entry?.options?.config?.servers;
			const raw = plain(servers) && Object.hasOwn(servers, name) ? servers[name] : null;
			entry = raw ? { raw, enabled: raw.enabled !== false } : null;
			agent = "dsh";
		} else {
			const src = fileSources({ home, env, project }).find((s) => s.id === sourceId);
			if (!src) throw new McpError(404, "unknown-source");
			entry = fileEntry(src, name);
			agent = src.agent;
			root = src.root ?? null;
		}
		if (!entry) throw new McpError(404, "unknown-server");
		if (!entry.enabled) throw new McpError(409, "server-off", "turn the server on first");
		if (root && workspaceTrustOf(deps, { stateDir }).trustedRoot(root) === null) {
			throw new McpError(403, "workspace-not-trusted", "trust this folder first: its servers run code on the computer");
		}
		let spec;
		try { spec = launchSpec(entry.raw, { env, cwd: root, home }); } catch (err) { throw new McpError(422, err?.code ?? "bad-server", err?.message); }
		return { spec, agent, key: `${sourceId}\0${name}\0${root ?? ""}` };
	};
}

/** At most this many servers are tried for one tool name (several may share a sanitized name). */
const FOR_TOOL_TRIES = 3;

/**
 * The enabled servers whose name, as Claude Code writes it into a tool name, is [serverPart]: `[{ sourceId, name, agent }]`,
 * the session's own agent first. Names only; nothing is started and no project file outside a project is read.
 */
export function serversNamed(deps, { home, env }, { serverPart, agent, cwd }) {
	const project = typeof cwd === "string" && cwd ? projectDir(cwd) : null;
	const all = [];
	let rows = [];
	try { rows = deps.ctx?.get?.("configEditor")?.configuration?.() ?? []; } catch { /* none */ }
	const servers = (Array.isArray(rows) ? rows : []).find((r) => r?.entry?.options?.name === DSH_MCP_MODULE)?.entry?.options?.config?.servers;
	if (plain(servers)) for (const [name, raw] of Object.entries(servers)) if (plain(raw) && raw.enabled !== false) all.push({ sourceId: "dsh", name, agent: "dsh" });
	for (const src of fileSources({ home, env, project })) {
		for (const s of readSource(src, { home }).servers) if (s.enabled) all.push({ sourceId: src.id, name: s.name, agent: src.agent });
	}
	return all.filter((c) => toolServerName(c.name) === serverPart).sort((a, b) => (b.agent === agent) - (a.agent === agent));
}

/** The MCP Apps store of one plugin instance (tests pass `connect`). */
export function mcpAppsOf(deps, o = {}) {
	let s = stores.get(deps);
	if (!s) {
		s = new McpApps({ resolveServer: resolveServerFor(deps, o), ...(o.connect ? { connect: o.connect } : {}), logger: deps.ctx?.logger });
		deps.ctx?.effect?.(() => () => s.dispose());
		stores.set(deps, s);
	}
	return s;
}

export async function handleMcpAppsRoutes(deps, req, res, rest, o) {
	const { error, readJson } = deps;
	const name = rest.slice("/mcp-apps/".length);
	if (!["list", "open", "call", "approve", "close", "for-tool"].includes(name)) return error(res, 404, "not-found");
	if (deps.authEnabled !== true) return error(res, 403, "pairing-required", "MCP Apps need a paired, authenticated phone");
	// T-222 sign-off S1: a relayed device must have a current phone record (as for the terminal and the dev preview); an
	// id whose record is gone (revoked while its session lingers) is not a phone, though isComputerDevice says false.
	const peer = deps.relayPeerOf?.(req) ?? null;
	if (peer !== null && deps.relay?.devices?.kindOf?.(peer) !== "phone") return error(res, 403, "device-not-allowed", "only a paired phone may do this");
	const body = await readJson(req, res, 64 * 1024);
	if (body === undefined) return;
	if (!plain(body)) return error(res, 400, "bad-request", "a JSON object");
	const device = peer ?? "local";
	const relay = linkOf(deps, req) === "relay";
	const apps = mcpAppsOf(deps, { ...o, stateDir: o.stateDir ?? deps.stateDir ?? mobileRemoteStateDir() });
	try {
		if (name === "for-tool") {
			let tries = 0;
			for (const [serverPart, tool] of mcpToolNameParts(body.tool)) {
				for (const c of serversNamed(deps, o, { serverPart, agent: body.agent, cwd: body.cwd })) {
					if (tries++ >= FOR_TOOL_TRIES) return sendJson(res, 200, { ok: true, found: false });
					try {
						const r = await apps.forTool({ sourceId: c.sourceId, name: c.name, cwd: body.cwd, tool });
						if (r.found) return sendJson(res, 200, { ok: true, ...r, source: c.sourceId });
					} catch { /* a server that is off, untrusted or fails to start has no app to offer */ }
				}
			}
			return sendJson(res, 200, { ok: true, found: false });
		}
		if (name === "list") return sendJson(res, 200, { ok: true, ...(await apps.list({ sourceId: body.source, name: body.name, cwd: body.cwd })) });
		if (name === "open") return sendJson(res, 200, { ok: true, ...(await apps.open({ device, sourceId: body.source, name: body.name, cwd: body.cwd, uri: body.uri, relay })) });
		if (name === "call") return sendJson(res, 200, { ok: true, ...(await apps.call({ device, appId: body.appId, tool: body.tool, args: body.arguments, relay })) });
		if (name === "approve") return sendJson(res, 200, { ok: true, ...(await apps.approve({ device, approvalId: body.approvalId, allow: body.allow, relay })) });
		apps.close({ device, appId: body.appId });
		return sendJson(res, 200, { ok: true });
	} catch (err) {
		if (err instanceof McpError) return error(res, err.status, err.code, err.message !== err.code ? err.message : undefined);
		return error(res, 502, "mcp-app-failed", String(err?.message ?? err).slice(0, 300));
	}
}
