/**
 * T-222 step 3: a small MCP client, only for MCP Apps (lib/mcp-apps.js). It reaches one server the way its agent's
 * config describes it (stdio command, or streamable HTTP) and speaks only what an app needs: `initialize`,
 * `tools/list`, `resources/list`, `resources/read` and `tools/call`. Requests the server sends back are refused
 * (no sampling, no roots, no elicitation), except `ping`.
 *
 * The launch spec is built on the computer from the agent's own entry and never leaves it (env and header values
 * included). A stdio server gets the usual system variables plus the entry's own `env` and the names in Codex's
 * `env_vars`, not the plugin's whole environment.
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { launchPlan } from "./win-launch.js";

export const PROTOCOL_VERSION = "2025-06-18";
/** The MCP Apps extension id and the resource type it serves (SEP-1865). */
export const UI_EXTENSION = "io.modelcontextprotocol/ui";
export const UI_MIME = "text/html;profile=mcp-app";

/** Largest message read from a server (stdio line or HTTP body). Bigger answers are refused, not cut. */
export const MAX_MESSAGE = 4 * 1024 * 1024;
const BASE_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TEMP", "TMP", "TERM",
	"SystemRoot", "SYSTEMROOT", "ComSpec", "PATHEXT", "WINDIR", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
	"ProgramFiles", "ProgramData", "NODE_EXTRA_CA_CERTS"];

export class McpClientError extends Error {
	constructor(code, message) {
		super(message ?? code);
		this.code = code;
	}
}

const plainObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const strings = (o) => (plainObj(o) ? Object.fromEntries(Object.entries(o).filter(([k, v]) => typeof k === "string" && typeof v === "string")) : {});

/**
 * How to reach a server, from the agent's raw entry (DSH, Codex, Antigravity or `.mcp.json` spellings).
 * @returns {{ kind: "stdio", command, args, env, cwd } | { kind: "http", url, headers }}
 */
export function launchSpec(raw, { env = process.env, cwd = null, home = homedir() } = {}) {
	const r = plainObj(raw) ? raw : {};
	const url = [r.url, r.serverUrl, r.httpUrl].find((u) => typeof u === "string" && u);
	if (url) {
		let u;
		try { u = new URL(url); } catch { throw new McpClientError("bad-server-url"); }
		if (u.protocol !== "https:" && u.protocol !== "http:") throw new McpClientError("bad-server-url");
		const headers = { ...strings(r.headers), ...strings(r.http_headers) };
		for (const [h, v] of Object.entries(strings(r.env_http_headers))) if (typeof env[v] === "string") headers[h] = env[v];
		if (typeof r.bearer_token_env_var === "string" && typeof env[r.bearer_token_env_var] === "string") headers.authorization = `Bearer ${env[r.bearer_token_env_var]}`;
		return { kind: "http", url: u.toString(), headers };
	}
	if (typeof r.command !== "string" || !r.command) throw new McpClientError("no-command", "the server has no command or address");
	const childEnv = {};
	for (const k of BASE_ENV) if (typeof env[k] === "string") childEnv[k] = env[k];
	for (const k of Array.isArray(r.env_vars) ? r.env_vars : []) if (typeof k === "string" && typeof env[k] === "string") childEnv[k] = env[k];
	Object.assign(childEnv, strings(r.env));
	const dir = typeof r.cwd === "string" && isAbsolute(r.cwd) ? r.cwd : cwd ?? home;
	return { kind: "stdio", command: r.command, args: (Array.isArray(r.args) ? r.args : []).map(String).slice(0, 200), env: childEnv, cwd: dir };
}

/** JSON-RPC over a line-delimited stdio child. */
export function stdioTransport(spec, onMessage, onClose, { spawnImpl = spawn, platform = process.platform, find } = {}) {
	// A Windows `.cmd` shim (`npx`) starts through its real target, never through a shell (lib/win-launch.js).
	let plan;
	try { plan = launchPlan(spec.command, spec.args, { platform, env: spec.env, ...find }); } catch { throw new McpClientError("server-start-failed", "unsafe-args"); }
	const child = spawnImpl(plan.command, plan.args, { cwd: spec.cwd, env: spec.env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true, shell: plan.shell });
	let buf = "";
	let closed = false;
	const close = (why) => {
		if (closed) return;
		closed = true;
		try { child.kill(); } catch { /* gone */ }
		onClose(why);
	};
	child.on("error", (err) => close(new McpClientError("server-start-failed", String(err?.code ?? err))));
	child.on("exit", () => close(new McpClientError("server-exited")));
	child.stdin.on("error", () => { /* the exit handler reports it */ });
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (d) => {
		buf += d;
		let i;
		while ((i = buf.indexOf("\n")) >= 0) {
			const line = buf.slice(0, i).trim();
			buf = buf.slice(i + 1);
			if (!line) continue;
			let m;
			try { m = JSON.parse(line); } catch { continue; }
			onMessage(m);
		}
		if (buf.length > MAX_MESSAGE) close(new McpClientError("message-too-large"));
	});
	return {
		send: async (m) => { if (!closed) child.stdin.write(`${JSON.stringify(m)}\n`); },
		close: () => close(new McpClientError("closed")),
	};
}

/** Reads a fetch body up to [max] bytes; more is an error. */
async function readCapped(res, max) {
	const reader = res.body?.getReader?.();
	if (!reader) return "";
	const chunks = [];
	let n = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		n += value.length;
		if (n > max) {
			try { await reader.cancel(); } catch { /* gone */ }
			throw new McpClientError("message-too-large");
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

/** JSON-RPC over streamable HTTP: one POST per message, the answer as JSON or as an SSE stream. */
function httpTransport(spec, onMessage, onClose, { fetchImpl = globalThis.fetch } = {}) {
	let session = null;
	let closed = false;
	return {
		send: async (m, timeoutMs) => {
			if (closed) throw new McpClientError("closed");
			const res = await fetchImpl(spec.url, {
				method: "POST",
				redirect: "error",
				headers: { ...spec.headers, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": PROTOCOL_VERSION, ...(session ? { "mcp-session-id": session } : {}) },
				body: JSON.stringify(m),
				signal: AbortSignal.timeout(timeoutMs ?? 20_000),
			});
			const sid = res.headers.get("mcp-session-id");
			if (sid && /^[\x21-\x7e]{1,200}$/.test(sid)) session = sid;
			if (res.status === 202 || m.id === undefined) { try { await res.body?.cancel?.(); } catch { /* none */ } return; }
			if (!res.ok) throw new McpClientError("server-http-error", `HTTP ${res.status}`);
			const text = await readCapped(res, MAX_MESSAGE);
			if (/text\/event-stream/i.test(res.headers.get("content-type") ?? "")) {
				for (const ev of text.split(/\r?\n\r?\n/)) {
					const data = ev.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
					if (!data) continue;
					try { onMessage(JSON.parse(data)); } catch { /* skip */ }
				}
			} else {
				try { onMessage(JSON.parse(text)); } catch { throw new McpClientError("bad-server-answer"); }
			}
		},
		close: () => { if (!closed) { closed = true; onClose(new McpClientError("closed")); } },
	};
}

/**
 * Connects and initializes. `request(method, params, timeoutMs)` resolves with the result or throws
 * `McpClientError` (`server-error` carries the server's message).
 */
export async function connectMcp(spec, { timeoutMs = 20_000, clientVersion = "1", fetchImpl } = {}) {
	const pending = new Map();
	let seq = 0;
	let gone = null;
	const onClose = (why) => {
		gone = why;
		for (const p of pending.values()) p.reject(why);
		pending.clear();
	};
	let transport;
	const onMessage = (m) => {
		if (!plainObj(m)) return;
		if (m.method !== undefined && m.id !== undefined) {
			// A request from the server: only ping is answered.
			void transport.send(m.method === "ping" ? { jsonrpc: "2.0", id: m.id, result: {} } : { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported by this client" } }).catch(() => {});
			return;
		}
		const p = pending.get(m.id);
		if (!p) return;
		pending.delete(m.id);
		if (m.error) p.reject(new McpClientError("server-error", String(m.error?.message ?? "error").slice(0, 300)));
		else p.resolve(m.result ?? {});
	};
	transport = spec.kind === "http" ? httpTransport(spec, onMessage, onClose, { fetchImpl }) : stdioTransport(spec, onMessage, onClose);
	const request = (method, params, ms = timeoutMs) => {
		if (gone) return Promise.reject(gone);
		const id = ++seq;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new McpClientError("server-timeout"));
			}, ms);
			timer.unref?.();
			pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
			transport.send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }, ms).catch((err) => {
				pending.get(id)?.reject(err instanceof McpClientError ? err : new McpClientError("server-unreachable", String(err?.message ?? err).slice(0, 200)));
				pending.delete(id);
			});
		});
	};
	const client = {
		request,
		close: () => transport.close(),
		get closed() { return gone !== null; },
	};
	try {
		const init = await request("initialize", {
			protocolVersion: PROTOCOL_VERSION,
			capabilities: { extensions: { [UI_EXTENSION]: { mimeTypes: [UI_MIME] } } },
			clientInfo: { name: "DSH Mobile", version: clientVersion },
		});
		client.serverInfo = plainObj(init?.serverInfo) ? { name: String(init.serverInfo.name ?? "").slice(0, 100) } : null;
		await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" }, timeoutMs).catch(() => {});
	} catch (err) {
		client.close();
		throw err;
	}
	return client;
}

/** Every page of a list method (`tools/list`, `resources/list`), at most [pages] pages and [max] items. */
export async function listAll(client, method, key, { pages = 5, max = 500 } = {}) {
	const out = [];
	let cursor;
	for (let i = 0; i < pages; i++) {
		const r = await client.request(method, cursor ? { cursor } : {});
		for (const item of Array.isArray(r?.[key]) ? r[key] : []) if (out.length < max) out.push(item);
		cursor = typeof r?.nextCursor === "string" && r.nextCursor ? r.nextCursor : undefined;
		if (!cursor || out.length >= max) break;
	}
	return out;
}
