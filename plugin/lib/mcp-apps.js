/**
 * T-222 step 3: MCP Apps (the `ui://` HTML of an MCP server) on the phone, under the six T-204 requirements
 * (docs/research/t222-mcp-apps-threats-2026-12-10.md). This file is the computer's half:
 *
 *   - A server is reached only after the phone taps it (list), only if its agent has it switched on, and a project's
 *     server only in a folder the user trusted (T-220). One connection per server, closed after [IDLE_MS].
 *   - The phone may open only a `ui://` resource that server advertises (a tool's `_meta.ui.resourceUri` or a listed
 *     resource), served as HTML, within [HTML_MAX] ([HTML_MAX_RELAY] on the paid relay, refused with its own code).
 *   - An open app gets an id bound to the phone that opened it and to that one server. A tool call names only a
 *     tool of that server (from its own `tools/list`), arguments within [ARGS_MAX]. Every call needs a one-time
 *     approval the phone asks for outside the WebView, except a tool the server marks read-only (`readOnlyHint`),
 *     which follows the agents' own rule (Codex asks for each MCP call unless it is read-only). An approval is
 *     single-use, expires, and never covers another tool, another app or another server.
 *   - Results are cut to `content`, `structuredContent` and `isError`, within [RESULT_MAX] ([RESULT_MAX_RELAY] on
 *     the relay); nothing else of the computer (sessions, files, the pairing token) is reachable from here.
 */
import { randomBytes } from "node:crypto";
import { McpError } from "./mcp-config.js";
import { McpClientError, connectMcp, listAll } from "./mcp-app-client.js";

export const HTML_MAX = 1024 * 1024; // the app's HTML preview limit (kHtmlByteLimit)
export const HTML_MAX_RELAY = 256 * 1024;
export const ARGS_MAX = 32 * 1024;
export const RESULT_MAX = 512 * 1024;
export const RESULT_MAX_RELAY = 128 * 1024;
export const IDLE_MS = 5 * 60_000;
export const APP_TTL_MS = 30 * 60_000;
export const APPROVAL_TTL_MS = 2 * 60_000;
export const MAX_APPS = 8; // per phone
export const MAX_CLIENTS = 4;
export const MAX_RUNNING = 2; // tool calls in flight per app
/** MCP tool names (letters, digits, `_`, `-`, `.`, `/`; 1-128). */
export const TOOL_NAME = /^[A-Za-z0-9_./-]{1,128}$/;
const APP_ID = /^[a-f0-9]{32}$/;

const plainObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const text = (v, max = 120) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, " ").trim().slice(0, max) : "");

/** A `ui://` address: no spaces or control characters, at most 2 KiB. */
export const isUiUri = (u) => typeof u === "string" && u.length <= 2048 && /^ui:\/\/[^\s\u0000-\u001f\u007f]+$/.test(u);

/** The `ui://` resource a tool declares (`_meta.ui.resourceUri`, or the older flat key). */
export const toolUiUri = (t) => {
	const u = t?._meta?.ui?.resourceUri ?? t?._meta?.["ui/resourceUri"];
	return isUiUri(u) ? u : null;
};

/** Whether the app may call [t]: `_meta.ui.visibility` without "app" keeps a tool for the model only. */
export const toolCallableFromApp = (t) => {
	const v = t?._meta?.ui?.visibility;
	return !Array.isArray(v) || v.includes("app");
};

/** A tool the server marks read-only runs without a card (the agents' own rule); every other one asks. */
export const needsApproval = (t) => t?.annotations?.readOnlyHint !== true;

/** The apps a server offers: `[{ uri, title, tools }]`, from its tools and its `ui://` resources (at most 50). */
export function uiAppsOf(tools, resources) {
	const out = new Map();
	for (const t of Array.isArray(tools) ? tools : []) {
		const uri = toolUiUri(t);
		if (!uri || typeof t?.name !== "string") continue;
		const e = out.get(uri) ?? { uri, title: text(t.title) || text(t.name), tools: [] };
		if (e.tools.length < 20) e.tools.push(text(t.name, 128));
		out.set(uri, e);
	}
	for (const r of Array.isArray(resources) ? resources : []) {
		if (!isUiUri(r?.uri) || out.has(r.uri)) continue;
		if (typeof r.mimeType === "string" && !/^text\/html/i.test(r.mimeType)) continue;
		out.set(r.uri, { uri: r.uri, title: text(r.title) || text(r.name) || r.uri.slice(0, 120), tools: [] });
	}
	return [...out.values()].slice(0, 50);
}

/**
 * The HTML of a `resources/read` answer for [uri], refused past [max] bytes. `connectDomains` is what the resource
 * asks for in `_meta.ui.csp` (used only to see whether it names the server's own origin).
 */
export function uiHtmlOf(result, uri, max, { relay = false } = {}) {
	const contents = Array.isArray(result?.contents) ? result.contents : [];
	const c = contents.find((x) => x?.uri === uri) ?? (contents.length === 1 ? contents[0] : null);
	if (!plainObj(c) || (typeof c.mimeType === "string" && !/^text\/html/i.test(c.mimeType))) throw new McpError(422, "mcp-app-not-html", "the server did not answer with HTML");
	const tooBig = () => (relay
		? new McpError(413, "mcp-app-too-large-relay", `this app is larger than ${HTML_MAX_RELAY / 1024} KB, the limit on the relay; open it on the same network or a direct connection`)
		: new McpError(413, "mcp-app-too-large", `this app is larger than ${HTML_MAX / 1024} KB`));
	let html;
	if (typeof c.text === "string") {
		if (c.text.length > max) throw tooBig();
		html = c.text;
	} else if (typeof c.blob === "string") {
		if (c.blob.length > Math.ceil((max * 4) / 3) + 4) throw tooBig();
		html = Buffer.from(c.blob, "base64").toString("utf8");
	} else throw new McpError(422, "mcp-app-not-html");
	const bytes = Buffer.byteLength(html);
	if (bytes > max) throw tooBig();
	// T-222 sign-off S4: the relay carries the page inside the JSON answer, where a control character takes 6 bytes;
	// the relay cap counts what travels.
	if (relay && Buffer.byteLength(JSON.stringify(html)) > max) throw tooBig();
	const csp = c._meta?.ui?.csp;
	const connectDomains = Array.isArray(csp?.connectDomains) ? csp.connectDomains.filter((d) => typeof d === "string").slice(0, 20) : [];
	return { html, bytes, connectDomains, prefersBorder: c._meta?.ui?.prefersBorder === true };
}

/** The server's own origin when it is an HTTP server and the app asked to reach exactly that origin; else null. */
export function networkOriginFor(spec, connectDomains) {
	if (spec?.kind !== "http") return null;
	let origin;
	let host;
	try { ({ origin, hostname: host } = new URL(spec.url)); } catch { return null; }
	// T-222 sign-off S3: a loopback address is the computer for the plugin but the phone itself for the page, so the
	// grant would reach the phone's own local services (the dev preview's loopback proxy, for one), never the server.
	if (/^(localhost|.*\.localhost|0\.0\.0\.0|127(\.\d{1,3}){3}|\[(::1?|::ffff:127(\.\d{1,3}){3}|::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4})\])$/i.test(host)) return null;
	for (const d of connectDomains ?? []) {
		try { if (new URL(d).origin === origin && /^https?:\/\/[^/]+\/?$/.test(d)) return origin; } catch { /* not a URL */ }
	}
	return null;
}

/**
 * The pairs `[server, tool]` a chat tool name may mean. Claude Code names an MCP tool `mcp__<server>__<tool>` (the
 * server's name with every character outside letters, digits, `_` and `-` written as `_`); a `__` inside either part
 * gives several readings, all returned.
 */
export function mcpToolNameParts(full) {
	if (typeof full !== "string" || full.length > 300 || !full.startsWith("mcp__")) return [];
	const rest = full.slice(5);
	const out = [];
	for (let i = rest.indexOf("__"); i > 0; i = rest.indexOf("__", i + 1)) {
		const tool = rest.slice(i + 2);
		if (TOOL_NAME.test(tool)) out.push([rest.slice(0, i), tool]);
	}
	return out;
}

/** A server's name as Claude Code writes it into a tool name. */
export const toolServerName = (name) => String(name).replace(/[^A-Za-z0-9_-]/g, "_");

/** Arguments: a plain object (or nothing), at most [ARGS_MAX] bytes of JSON. */
export function checkArgs(args) {
	if (args === undefined || args === null) return {};
	if (!plainObj(args)) throw new McpError(400, "bad-arguments", "arguments must be an object");
	if (Buffer.byteLength(JSON.stringify(args)) > ARGS_MAX) throw new McpError(413, "arguments-too-large", `arguments are limited to ${ARGS_MAX / 1024} KB`);
	return args;
}

/** What the app gets back: content, structuredContent, isError; refused past [max] bytes. */
export function resultOf(r, max, { relay = false } = {}) {
	const out = {
		content: Array.isArray(r?.content) ? r.content : [],
		...(plainObj(r?.structuredContent) ? { structuredContent: r.structuredContent } : {}),
		isError: r?.isError === true,
	};
	if (Buffer.byteLength(JSON.stringify(out)) > max) throw new McpError(413, relay ? "result-too-large-relay" : "result-too-large", `the tool answered more than ${max / 1024} KB`);
	return out;
}

const clientError = (err) => (err instanceof McpError ? err
	: err instanceof McpClientError ? new McpError(502, `mcp-${err.code}`, err.message !== err.code ? err.message : undefined)
		: new McpError(502, "mcp-server-failed", String(err?.message ?? err).slice(0, 200)));

/**
 * The open apps and server connections of one plugin instance.
 * `resolveServer({ sourceId, name, cwd })` → `{ spec, agent, key }` (throws `McpError`): the launch spec of an
 * enabled server the phone may reach; `connect(spec)` → an initialized client (tests pass a fake).
 */
export class McpApps {
	constructor({ resolveServer, connect = (spec) => connectMcp(spec), now = Date.now, logger } = {}) {
		this.resolveServer = resolveServer;
		this.connect = connect;
		this.now = now;
		this.logger = logger;
		this.clients = new Map(); // key → { client, spec, agent, name, used, tools }
		this.starting = new Map(); // key → the promise of a connection being made
		this.disposed = false;
		this.apps = new Map(); // appId → { device, key, server, agent, uri, created, running }
		this.approvals = new Map(); // id → { appId, device, tool, args, expires }
		this.timer = setInterval(() => this.sweep(), 30_000);
		this.timer.unref?.();
	}

	async #server(sourceId, name, cwd) {
		const r = this.resolveServer({ sourceId, name, cwd });
		let c = this.clients.get(r.key);
		if (c && c.client.closed) { this.clients.delete(r.key); c = undefined; }
		if (!c) {
			// T-222 sign-off S2: requests that arrive while the server starts wait for that start; a second start would
			// leave a process no map holds, so neither the idle sweep nor dispose would ever close it.
			let starting = this.starting.get(r.key);
			if (!starting) {
				starting = (async () => {
					if (this.clients.size + this.starting.size >= MAX_CLIENTS) this.#closeOldestClient();
					let client;
					try { client = await this.connect(r.spec); } catch (err) { throw clientError(err); }
					if (this.disposed) { try { client.close(); } catch { /* gone */ } throw new McpError(410, "app-closed"); }
					const made = { client, spec: r.spec, agent: r.agent, name, used: this.now(), tools: null };
					this.clients.set(r.key, made);
					this.logger?.info?.(`mobile-remote: MCP Apps connected to ${name} (${sourceId})`);
					return made;
				})().finally(() => this.starting.delete(r.key));
				this.starting.set(r.key, starting);
			}
			c = await starting;
		}
		c.used = this.now();
		return { key: r.key, c };
	}

	async #tools(c, fresh = false) {
		if (!c.tools || fresh) {
			try { c.tools = await listAll(c.client, "tools/list", "tools"); } catch (err) { throw clientError(err); }
		}
		return c.tools;
	}

	#closeOldestClient() {
		const [key, c] = [...this.clients.entries()].sort((a, b) => a[1].used - b[1].used)[0] ?? [];
		if (!key) return;
		try { c.client.close(); } catch { /* gone */ }
		this.clients.delete(key);
		for (const [id, a] of this.apps) if (a.key === key) this.apps.delete(id);
	}

	/** The apps one server offers. Starts (or reuses) the connection: only ever on the phone's tap. */
	async list({ sourceId, name, cwd }) {
		const { c } = await this.#server(sourceId, name, cwd);
		const tools = await this.#tools(c, true);
		let resources = [];
		try { resources = await listAll(c.client, "resources/list", "resources"); } catch { /* tools are enough */ }
		return { server: name, agent: c.agent, apps: uiAppsOf(tools, resources) };
	}

	/**
	 * Whether [tool] of this server declares an app (`_meta.ui.resourceUri`): `{ found, uri, title, agent }`. Reads the
	 * tool list only, never a page. It starts the server like [list] does, so the phone asks only when the reader
	 * expands that tool's card in the chat.
	 */
	async forTool({ sourceId, name, cwd, tool }) {
		if (typeof tool !== "string" || !TOOL_NAME.test(tool)) throw new McpError(400, "bad-tool");
		const { c } = await this.#server(sourceId, name, cwd);
		const tools = await this.#tools(c, true);
		const t = tools.find((x) => x?.name === tool);
		const uri = t ? toolUiUri(t) : null;
		const app = uri ? uiAppsOf(tools, []).find((a) => a.uri === uri) : null;
		return app ? { found: true, server: name, agent: c.agent, uri, title: app.title } : { found: false };
	}

	/** Reads one advertised `ui://` resource and opens an app for [device]. */
	async open({ device, sourceId, name, cwd, uri, relay = false }) {
		if (!isUiUri(uri)) throw new McpError(400, "bad-uri", "a ui:// address");
		const { key, c } = await this.#server(sourceId, name, cwd);
		const tools = await this.#tools(c, true);
		let resources = [];
		try { resources = await listAll(c.client, "resources/list", "resources"); } catch { /* tools are enough */ }
		const app = uiAppsOf(tools, resources).find((a) => a.uri === uri);
		if (!app) throw new McpError(404, "unknown-app", "this server does not offer that app");
		let read;
		try { read = await c.client.request("resources/read", { uri }); } catch (err) { throw clientError(err); }
		const ui = uiHtmlOf(read, uri, relay ? HTML_MAX_RELAY : HTML_MAX, { relay });
		const mine = [...this.apps.entries()].filter(([, a]) => a.device === device).sort((a, b) => a[1].created - b[1].created);
		for (const [id] of mine.slice(0, Math.max(0, mine.length - MAX_APPS + 1))) this.#closeApp(id);
		const appId = randomBytes(16).toString("hex");
		this.apps.set(appId, { device, key, server: name, agent: c.agent, uri, created: this.now(), running: 0 });
		return {
			appId,
			server: name,
			agent: c.agent,
			uri,
			title: app.title,
			html: ui.html,
			bytes: ui.bytes,
			networkOrigin: networkOriginFor(c.spec, ui.connectDomains),
			prefersBorder: ui.prefersBorder,
		};
	}

	#app(appId, device) {
		const a = typeof appId === "string" && APP_ID.test(appId) ? this.apps.get(appId) : undefined;
		if (!a || a.device !== device || this.now() - a.created > APP_TTL_MS) throw new McpError(404, "unknown-app", "open the app again");
		const c = this.clients.get(a.key);
		if (!c || c.client.closed) throw new McpError(410, "app-closed", "open the app again");
		return { a, c };
	}

	/**
	 * A tool call the app asked for. Answers `{ needsApproval, approvalId, tool, title, arguments }` when the phone
	 * must ask first, or `{ result }` for a read-only tool.
	 */
	async call({ device, appId, tool, args, relay = false }) {
		const { a, c } = this.#app(appId, device);
		if (typeof tool !== "string" || !TOOL_NAME.test(tool)) throw new McpError(400, "bad-tool");
		const t = (await this.#tools(c)).find((x) => x?.name === tool);
		if (!t) throw new McpError(404, "unknown-tool", "only the tools of the server that made this app");
		if (!toolCallableFromApp(t)) throw new McpError(403, "tool-not-for-apps");
		const checked = checkArgs(args);
		if (!needsApproval(t)) return { result: await this.#run(a, c, tool, checked, relay) };
		const approvalId = randomBytes(16).toString("hex");
		for (const [id, p] of this.approvals) if (p.appId === appId) this.approvals.delete(id); // one waiting card per app
		this.approvals.set(approvalId, { appId, device, tool, args: checked, expires: this.now() + APPROVAL_TTL_MS });
		return { needsApproval: true, approvalId, server: a.server, agent: a.agent, tool, title: text(t.title) || null, arguments: checked };
	}

	/** The phone's answer to one approval. Single use: a second answer, another phone or a late one is refused. */
	async approve({ device, approvalId, allow, relay = false }) {
		const p = typeof approvalId === "string" && APP_ID.test(approvalId) ? this.approvals.get(approvalId) : undefined;
		if (!p || p.device !== device) throw new McpError(404, "unknown-approval");
		this.approvals.delete(approvalId);
		if (this.now() > p.expires) throw new McpError(410, "approval-expired", "ask again");
		if (allow !== true) return { denied: true };
		const { a, c } = this.#app(p.appId, device);
		return { result: await this.#run(a, c, p.tool, p.args, relay) };
	}

	async #run(a, c, tool, args, relay) {
		if (a.running >= MAX_RUNNING) throw new McpError(429, "busy", "wait for the running tool call");
		a.running++;
		c.used = this.now();
		try {
			const r = await c.client.request("tools/call", { name: tool, arguments: args }, 60_000);
			return resultOf(r, relay ? RESULT_MAX_RELAY : RESULT_MAX, { relay });
		} catch (err) {
			throw clientError(err);
		} finally {
			a.running--;
		}
	}

	#closeApp(appId) {
		this.apps.delete(appId);
		for (const [id, p] of this.approvals) if (p.appId === appId) this.approvals.delete(id);
	}

	close({ device, appId }) {
		const a = this.apps.get(appId);
		if (a && a.device === device) this.#closeApp(appId);
	}

	/** Expired apps and approvals; connections idle for [IDLE_MS] with no open app. */
	sweep() {
		const now = this.now();
		for (const [id, a] of this.apps) if (now - a.created > APP_TTL_MS) this.#closeApp(id);
		for (const [id, p] of this.approvals) if (now > p.expires) this.approvals.delete(id);
		for (const [key, c] of this.clients) {
			const inUse = [...this.apps.values()].some((a) => a.key === key);
			if (c.client.closed || (!inUse && now - c.used > IDLE_MS)) {
				try { c.client.close(); } catch { /* gone */ }
				this.clients.delete(key);
			}
		}
	}

	dispose() {
		this.disposed = true;
		clearInterval(this.timer);
		for (const c of this.clients.values()) { try { c.client.close(); } catch { /* gone */ } }
		this.clients.clear();
		this.apps.clear();
		this.approvals.clear();
	}
}
