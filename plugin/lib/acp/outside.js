/**
 * The Agent Hub's outside endpoint (T-317, D115): an MCP server over HTTP on loopback, so an outside Claude Code,
 * Codex or any MCP client (and the `dsh-mobile-agents thread …` command line) can start, follow and answer Agent Hub
 * sessions, after T3 Code's `/mcp` and `t3 thread start/send --wait`.
 *
 *   POST http://127.0.0.1:<port>/mcp      Authorization: Bearer <token>      Content-Type: application/json
 *
 * MCP Streamable HTTP, answered with plain JSON (no event stream, no MCP session id: every request stands alone).
 * Tools, per access level (lib/acp/outside-store.js; each level includes the ones before it):
 *   read   agents_list, threads_list, thread_read, thread_wait
 *   send   thread_send, thread_answer (answer a question; refuse or cancel an approval), thread_cancel
 *   start  thread_start
 *
 * Threat model and the rules that answer it
 *   - Off by default, and off means absent: no socket is listening at all (not a 404 behind a listener). It is
 *     turned on, and connections are added, only at the computer: `dsh-mobile-agents outside on | add` or the
 *     plugin's desktop panel (lib/routes/outside-panel.js) writes `<acp dir>/outside.json` (0600). No phone or
 *     relayed route can turn it on, add a connection or raise a level.
 *   - Not reachable from the network: the server binds 127.0.0.1 only, never 0.0.0.0 or a LAN address, and every
 *     request's peer address is checked again (127.0.0.0/8, ::1, ::ffff:127.x); anything else is dropped.
 *     The plugin's main server (which may face the LAN or the relay) has no `/mcp` route at all.
 *   - DNS rebinding: a web page the user opens could point its own host name at 127.0.0.1 and reach this port from
 *     the browser. Its requests carry that host name, so the `Host` header must be exactly 127.0.0.1:<port>,
 *     localhost:<port> or [::1]:<port>, and an `Origin` header, if present, must be one of those same loopback
 *     origins; anything else is 403 before the token is even looked at. The token must come in an `Authorization`
 *     header and the body must be `application/json`: a cross-site page can send neither without a CORS preflight,
 *     and this server answers no preflight (no CORS headers, OPTIONS is 405).
 *   - A token per connection, 256 random bits, shown once and stored only as its SHA-256 (compared in constant time).
 *     A local process that holds a token acts with that token's level and nothing more: it is one more client of
 *     the Hub with the rights of a phone session, minus what its level withholds, and inside the Hub every rule
 *     still applies (protected paths, the agent's "connect" switch, ask-modes only, process limits). Allowing an
 *     agent's action (an approval) stays with the phone: an outside connection may refuse or cancel one, never
 *     allow it, so even a "start" token cannot run a command the user did not approve. A process that can read the
 *     user's files could read the token from wherever the user kept it; that is the same trust as the user's own
 *     shell, which is why the levels exist and why nothing here raises a level on its own.
 *   - Cut at once: the store is re-read before every request, so a cut (from the phone, via `/agents/outside/cut`,
 *     or `dsh-mobile-agents outside cut`) stops the token on the next request; a `thread_wait` in progress ends,
 *     and the agent processes that connection started are ended, as for a revoked phone.
 *   - Bounded: 1 MiB per request body, 240 s per `thread_wait` call (callers loop), 20 connections.
 * Nothing a session says is written to disk or the log here; the log gets only "connection X used tool Y".
 */
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { isAbsolute } from "node:path";
import { LEVELS, MCP_PATH, OutsideStore, levelAllows } from "./outside-store.js";
import { parseHubSessionId } from "./hub.js";
import { sendJson } from "../http-util.js";

export { MCP_PATH };
const MAX_BODY = 1024 * 1024;
export const MAX_WAIT_MS = 240_000;
const POLL_MS = 150;
const DEVICE_PREFIX = "outside:";

export const isLoopbackAddress = (a) => typeof a === "string" && (a === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a) || /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/i.test(a));
const loopbackHosts = (port) => [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
const header = (req, name) => {
	const h = req.headers[name];
	return Array.isArray(h) ? h[0] : h;
};

/** Host / Origin checks against DNS rebinding and cross-site pages: null when the request may go on. */
export function originProblem(req, port) {
	const hosts = loopbackHosts(port);
	const host = String(header(req, "host") ?? "").toLowerCase();
	if (!hosts.includes(host)) return "host-not-allowed";
	const origin = header(req, "origin");
	if (origin !== undefined && !hosts.map((h) => `http://${h}`).includes(String(origin).toLowerCase())) return "origin-not-allowed";
	return null;
}

const str = { type: "string" };
const TOOLS = [
	{ level: "read", name: "agents_list", description: "The coding agents this computer's Agent Hub may use.", inputSchema: { type: "object", properties: {} } },
	{ level: "read", name: "threads_list", description: "An agent's sessions (threads), optionally only those in one folder.", inputSchema: { type: "object", properties: { agent: str, cwd: str }, required: ["agent"] } },
	{ level: "read", name: "thread_read", description: "A session's events (messages, tool calls, turn ends) after `after` (an event seq), and its pending approvals and questions. `cwd` is needed for a session that is not open.", inputSchema: { type: "object", properties: { sessionId: str, cwd: str, after: { type: "integer" } }, required: ["sessionId"] } },
	{ level: "read", name: "thread_wait", description: "Wait (up to `timeoutSeconds`, at most 240) until the session's turn ends or it needs an answer. Answers `state` (idle | running | waiting-approval | waiting-answer | ended), the turn number and the agent's last reply. Call again while `state` is running.", inputSchema: { type: "object", properties: { sessionId: str, afterTurn: { type: "integer" }, timeoutSeconds: { type: "integer" } }, required: ["sessionId"] } },
	{ level: "send", name: "thread_send", description: "Send a message to a session (starts a turn). `cwd` is needed for a session that is not open.", inputSchema: { type: "object", properties: { sessionId: str, text: str, cwd: str }, required: ["sessionId", "text"] } },
	{ level: "send", name: "thread_answer", description: "Answer a session's pending question (`questionId`, `answers` by field name, or `action` decline | cancel), or refuse / cancel a pending approval (`approvalId`, `decision` reject | cancel). Allowing an action is left to the user's phone.", inputSchema: { type: "object", properties: { sessionId: str, questionId: str, answers: { type: "object" }, action: str, approvalId: str, decision: str }, required: ["sessionId"] } },
	{ level: "send", name: "thread_cancel", description: "Stop the session's running turn.", inputSchema: { type: "object", properties: { sessionId: str }, required: ["sessionId"] } },
	{ level: "start", name: "thread_start", description: "Start a new session of `agent` in the folder `cwd` (absolute), optionally with a first message `text`. `mode` may only be one that asks before acting.", inputSchema: { type: "object", properties: { agent: str, cwd: str, text: str, mode: str }, required: ["agent", "cwd"] } },
];
const INSTRUCTIONS = "DSH Agent Hub on this computer: start (thread_start), follow (thread_read, thread_wait) and answer (thread_send, thread_answer) coding-agent sessions. Approvals are allowed only on the user's phone; thread_wait reports waiting-approval meanwhile.";

/** A request the Hub's own route handler can read (lib/acp/hub.js `handle`), with a JSON body. */
function innerRequest(method, path, body) {
	const req = new EventEmitter();
	req.method = method;
	req.url = path;
	req.headers = body === undefined ? {} : { "content-type": "application/json" };
	req.socket = { remoteAddress: "127.0.0.1" };
	req.pause = () => {};
	setImmediate(() => {
		if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body)));
		req.complete = true;
		req.emit("end");
	});
	return req;
}
/** And a response that collects what it answered. */
function innerResponse() {
	const res = new EventEmitter();
	let status = 0;
	const chunks = [];
	const done = new Promise((resolve) => res.once("finish", resolve));
	Object.assign(res, {
		headersSent: false,
		writeHead(s) { status = s; res.headersSent = true; return res; },
		setHeader() {}, flushHeaders() {},
		write(c) { chunks.push(Buffer.from(c)); return true; },
		end(c) { if (c) chunks.push(Buffer.from(c)); res.emit("finish"); },
		destroy() { res.emit("finish"); },
	});
	return { res, result: async () => {
		await done;
		const text = Buffer.concat(chunks).toString("utf8");
		let json = null;
		try {
			json = JSON.parse(text);
		} catch {
			/* not JSON */
		}
		return { status, json };
	} };
}

const toolError = (message, code) => Object.assign(new Error(message), { toolError: true, code });

/**
 * @param {object} o
 * @param {string} o.dir           the Hub's folder (outside.json lives there)
 * @param {(req, res, url, sub, method, device) => Promise} o.handleAs   the Hub's routes for a given device
 * @param {Map} o.sessions         the Hub's open sessions (by hub id)
 * @param {(kind, agentId) => boolean} o.canSee
 * @param {object} o.catalog
 * @param {import("./processes.js").ProcessTable} o.processes
 */
export function createOutsideAccess({ dir, handleAs, sessions, canSee, catalog, processes, logger, host = "127.0.0.1", watchMs = 400, now = Date.now }) {
	const store = new OutsideStore({ dir, now });
	const lastUsed = new Map(); // connection id -> time (memory only)
	let server = null;
	let listening = null; // { port }
	let failure = null;
	let disposed = false;
	const sockets = new Set();
	const info = (m) => logger?.info?.(`mobile-remote: outside access: ${m}`);
	const warn = (m) => logger?.warn?.(`mobile-remote: outside access: ${m}`);

	const deviceOf = (conn) => ({ kind: "phone", id: `${DEVICE_PREFIX}${conn.id}`, outside: true, level: conn.level });
	/** Still a live connection? (lib/acp/wire.js `isPaired` asks this for an outside device.) */
	const isLive = (deviceId) => {
		store.refresh();
		return store.enabled && typeof deviceId === "string" && deviceId.startsWith(DEVICE_PREFIX) && store.has(deviceId.slice(DEVICE_PREFIX.length));
	};
	/** Connections that went away: what they started ends, as for a revoked phone. */
	let known = new Set(store.list().map((c) => c.id));
	const sweep = () => {
		const nowIds = new Set(store.enabled ? store.list().map((c) => c.id) : []);
		for (const id of known) if (!nowIds.has(id)) {
			const n = processes?.endDevice(`${DEVICE_PREFIX}${id}`, "outside-cut") ?? 0;
			if (n) info(`connection ${id} cut, ${n} agent process(es) ended`);
		}
		known = nowIds;
	};

	// ── the Hub's routes, as this connection ──
	async function hubCall(conn, method, path, body) {
		const url = new URL(path, "http://hub.local");
		const { res, result } = innerResponse();
		await handleAs(innerRequest(method, url.pathname + url.search, body), res, url, url.pathname, method, deviceOf(conn));
		return result();
	}
	const failed = (r) => toolError(r.json?.detail ? `${r.json.error}: ${r.json.detail}` : String(r.json?.error ?? `status ${r.status}`), r.json?.error);
	const sessionIdOf = (args) => {
		const id = typeof args?.sessionId === "string" ? args.sessionId : "";
		if (!parseHubSessionId(id)) throw toolError("sessionId must be a Hub session id (acp:<agent>:<id>)", "bad-request");
		return id;
	};

	const pendingOf = (s) => ({
		approvals: [...(s?.approvals?.entries() ?? [])].map(([id, p]) => ({ approvalId: id, tool: p.frame?.toolName ?? "", reason: p.frame?.reason ?? "" })),
		questions: [...(s?.questions?.entries() ?? [])].map(([id, p]) => ({ questionId: id, questions: p.frame?.questions ?? [] })),
	});
	const lastReply = (s, turn) => {
		const ev = s?.events ?? [];
		for (let i = ev.length - 1; i >= 0; i--) {
			const e = ev[i];
			if (e.type === "user/message" && String(e.data?.messageId ?? "").endsWith(`#u${turn}`)) break;
			if (e.type === "assistant/message" && typeof e.data?.text === "string") return e.data.text;
		}
		return "";
	};
	const stateOf = (s) => {
		if (!s || s.endReason || s.client?.exited) return "ended";
		if (s.approvals?.size) return "waiting-approval";
		if (s.questions?.size) return "waiting-answer";
		return s.turnRunning ? "running" : "idle";
	};

	async function waitTool(conn, args) {
		const id = sessionIdOf(args);
		if (!canSee("phone", parseHubSessionId(id).agentId)) throw toolError("session-not-found", "session-not-found");
		const limit = Math.min(MAX_WAIT_MS, Math.max(0, Number.isFinite(Number(args?.timeoutSeconds)) ? Number(args.timeoutSeconds) * 1000 : MAX_WAIT_MS));
		const after = Number.isInteger(args?.afterTurn) ? args.afterTurn : null;
		const until = now() + limit;
		const device = deviceOf(conn);
		for (;;) {
			if (!isLive(device.id)) throw toolError("this connection was cut", "connection-cut");
			const s = sessions.get(id);
			const st = stateOf(s);
			const fresh = after === null || (s && s.turn > after);
			if (st === "ended" || st.startsWith("waiting") || (st === "idle" && fresh) || now() >= until) {
				if (!s) return { sessionId: id, state: "ended" };
				return { sessionId: id, state: st === "idle" && !fresh ? "running" : st, turn: s.turn, reply: lastReply(s, s.turn), ...pendingOf(s) };
			}
			await new Promise((r) => setTimeout(r, POLL_MS));
		}
	}

	const tools = {
		async agents_list() {
			// The last known state only: listing never starts an agent.
			const all = await catalog.list({ cached: true, check: () => false });
			return { agents: all.filter((a) => canSee("phone", a.id) && a.command?.found !== false).map((a) => ({ id: a.id, name: a.name, version: a.version ?? null, state: a.state ?? null })) };
		},
		async threads_list(conn, args) {
			const agent = typeof args?.agent === "string" ? args.agent : "";
			const q = typeof args?.cwd === "string" && args.cwd ? `?cwd=${encodeURIComponent(args.cwd)}` : "";
			const r = await hubCall(conn, "GET", `/${encodeURIComponent(agent)}/sessions${q}`);
			if (r.status !== 200) throw failed(r);
			return { agent, sessions: r.json.sessions };
		},
		async thread_read(conn, args) {
			const id = sessionIdOf(args);
			const q = new URLSearchParams({ sessionId: id, ...(typeof args?.cwd === "string" && args.cwd ? { cwd: args.cwd } : {}) });
			const r = await hubCall(conn, "GET", `/history?${q}`);
			if (r.status !== 200) throw failed(r);
			const after = Number.isInteger(args?.after) ? args.after : 0;
			const s = sessions.get(id);
			return { sessionId: id, agent: r.json.agent, title: r.json.title ?? null, state: s ? stateOf(s) : "idle", turn: s?.turn ?? null, events: (r.json.events ?? []).filter((e) => !(e.seq <= after)), ...pendingOf(s) };
		},
		thread_wait: waitTool,
		async thread_send(conn, args) {
			const id = sessionIdOf(args);
			const text = typeof args?.text === "string" ? args.text : "";
			const r = await hubCall(conn, "POST", "/send", { sessionId: id, text, ...(typeof args?.cwd === "string" ? { cwd: args.cwd } : {}) });
			if (r.status !== 202) throw failed(r);
			return { sessionId: id, turn: r.json.turn };
		},
		async thread_answer(conn, args) {
			const id = sessionIdOf(args);
			let body;
			if (typeof args?.questionId === "string") body = { sessionId: id, questionId: args.questionId, answers: args.answers ?? {}, ...(args.action === "decline" || args.action === "cancel" ? { action: args.action } : {}) };
			else if (typeof args?.approvalId === "string") {
				if (args.decision === "cancel") body = { sessionId: id, approvalId: args.approvalId, kind: "cancel" };
				else if (args.decision === "reject") body = { sessionId: id, approvalId: args.approvalId, kind: "reject_once" };
				else throw toolError("an approval can only be refused (decision: reject) or cancelled here; allowing it is done on the phone", "allow-on-phone");
			} else throw toolError("questionId or approvalId is required", "bad-request");
			const r = await hubCall(conn, "POST", "/respond", body);
			if (r.status !== 200) throw failed(r);
			return { ok: true };
		},
		async thread_cancel(conn, args) {
			const r = await hubCall(conn, "POST", "/cancel", { sessionId: sessionIdOf(args) });
			if (r.status !== 200) throw failed(r);
			return { ok: true };
		},
		async thread_start(conn, args) {
			const agent = typeof args?.agent === "string" ? args.agent : "";
			const cwd = typeof args?.cwd === "string" ? args.cwd : "";
			if (!isAbsolute(cwd)) throw toolError("cwd must be an absolute folder", "bad-request");
			const r = await hubCall(conn, "POST", `/${encodeURIComponent(agent)}/sessions`, { cwd, ...(typeof args?.mode === "string" ? { mode: args.mode } : {}) });
			if (r.status !== 200) throw failed(r);
			const out = { sessionId: r.json.sessionId, agent };
			if (typeof args?.text === "string" && args.text.trim()) Object.assign(out, await tools.thread_send(conn, { sessionId: out.sessionId, text: args.text }));
			return out;
		},
	};

	async function rpc(conn, m) {
		if (m.method === "initialize") return { protocolVersion: typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "dsh-agents", version: "1" }, instructions: INSTRUCTIONS };
		if (m.method === "ping") return {};
		if (m.method === "tools/list") return { tools: TOOLS.filter((t) => levelAllows(conn.level, t.level)).map(({ level, ...t }) => t) };
		if (m.method === "tools/call") {
			const name = String(m.params?.name ?? "");
			const spec = TOOLS.find((t) => t.name === name);
			if (!spec) throw Object.assign(new Error(`unknown tool ${name}`), { code: -32602 });
			// The level is checked here, on every call: a tool not listed for this connection is refused all the same.
			if (!levelAllows(conn.level, spec.level)) return { content: [{ type: "text", text: `not allowed: this connection's level is "${conn.level}", ${name} needs "${spec.level}"` }], isError: true, structuredContent: { error: "level-too-low", level: conn.level, needs: spec.level } };
			info(`connection ${conn.id} (${conn.level}) used ${name}`);
			try {
				const result = await tools[name](conn, m.params?.arguments ?? {});
				return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
			} catch (err) {
				if (!err?.toolError) throw err;
				return { content: [{ type: "text", text: err.message }], isError: true, structuredContent: { error: err.code ?? "failed", detail: err.message } };
			}
		}
		throw Object.assign(new Error("Method not found"), { code: -32601 });
	}

	const reply = (res, status, body, headers = {}) => {
		if (res.headersSent) return;
		const text = body === null ? "" : JSON.stringify(body);
		res.writeHead(status, { ...(text ? { "content-type": "application/json" } : {}), "cache-control": "no-store", "content-length": Buffer.byteLength(text), ...headers });
		res.end(text);
	};

	async function onRequest(req, res) {
		res.on("error", () => {});
		if (!isLoopbackAddress(req.socket?.remoteAddress)) {
			req.socket?.destroy();
			return;
		}
		const port = listening?.port;
		const bad = originProblem(req, port);
		if (bad) return reply(res, 403, { error: bad });
		const path = String(req.url ?? "").split("?")[0];
		if (path !== MCP_PATH) return reply(res, 404, { error: "not-found" });
		if (req.method !== "POST") return reply(res, 405, { error: "method-not-allowed" }, { allow: "POST" });
		store.refresh();
		sweep();
		const auth = String(header(req, "authorization") ?? "");
		const conn = store.enabled && auth.startsWith("Bearer ") ? store.match(auth.slice(7).trim()) : null;
		if (!conn) return reply(res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
		if (!/^application\/json\b/i.test(String(header(req, "content-type") ?? ""))) return reply(res, 415, { error: "json-only" });
		let raw = "";
		try {
			raw = await new Promise((resolve, reject) => {
				const chunks = [];
				let size = 0;
				req.on("data", (c) => {
					size += c.length;
					if (size > MAX_BODY) reject(Object.assign(new Error("too large"), { status: 413 }));
					else chunks.push(c);
				});
				req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
				req.on("error", reject);
			});
		} catch (err) {
			return reply(res, err?.status ?? 400, { error: err?.status === 413 ? "too-large" : "bad-request" }, { connection: "close" });
		}
		let m;
		try {
			m = JSON.parse(raw);
		} catch {
			return reply(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
		}
		if (Array.isArray(m) || typeof m !== "object" || m === null || typeof m.method !== "string") return reply(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "one JSON-RPC request per POST" } });
		if (m.id === undefined || m.id === null) return reply(res, 202, null); // a notification
		lastUsed.set(conn.id, now());
		try {
			const result = await rpc(conn, m);
			return reply(res, 200, { jsonrpc: "2.0", id: m.id, result });
		} catch (err) {
			if (!Number.isInteger(err?.code)) warn(`${m.method} failed: ${err?.message ?? err}`);
			return reply(res, 200, { jsonrpc: "2.0", id: m.id, error: { code: Number.isInteger(err?.code) ? err.code : -32603, message: Number.isInteger(err?.code) ? String(err.message) : "internal error" } });
		}
	}

	function stopServer() {
		if (!server) return;
		const s = server;
		server = null;
		listening = null;
		s.close();
		for (const sock of sockets) sock.destroy();
		sockets.clear();
	}
	function startServer() {
		if (server || disposed) return;
		const s = createServer((req, res) => void onRequest(req, res));
		server = s;
		failure = null;
		s.on("connection", (sock) => {
			sockets.add(sock);
			sock.on("close", () => sockets.delete(sock));
		});
		s.on("error", (err) => {
			failure = err?.code ?? "listen-failed";
			warn(`could not listen on ${host}:${store.port}: ${err?.message ?? err}`);
			if (server === s) {
				server = null;
				listening = null;
			}
		});
		s.listen(store.port, host, () => {
			if (server !== s) return;
			listening = { port: s.address().port };
			info(`listening on ${host}:${listening.port}${MCP_PATH}`);
		});
	}
	/** Follow the file: on → listen, off → no listener at all; a removed connection's processes end. */
	function sync() {
		if (disposed) return;
		const changed = store.refresh();
		if (changed) sweep();
		if (store.enabled && !server && !failure) startServer();
		else if (store.enabled && server && listening && store.port !== 0 && listening.port !== store.port) {
			stopServer(); // the port changed
			startServer();
		} else if (!store.enabled && server) {
			stopServer();
			info("off");
		}
		if (!store.enabled) failure = null;
	}
	sync();
	const timer = setInterval(sync, watchMs);
	timer.unref?.();

	return {
		isLive,
		isOutside: (device) => device?.outside === true,
		/** For the tests and the phone view: where it listens now (null while off or not listening yet). */
		port: () => listening?.port ?? null,
		ready: async () => {
			for (let i = 0; i < 200 && store.enabled && !listening && !failure; i++) await new Promise((r) => setTimeout(r, 10));
			return listening?.port ?? null;
		},
		sync,
		/** The phone's view (`GET /agents/outside`): on/off and the connections, never a token or a hash. */
		view() {
			store.refresh();
			return { enabled: store.enabled, listening: Boolean(listening), port: listening?.port ?? store.port, ...(failure ? { failure } : {}), levels: LEVELS, connections: store.list().map((c) => ({ ...c, ...(lastUsed.has(c.id) ? { lastUsedAt: lastUsed.get(c.id) } : {}) })) };
		},
		/** The desktop panel's switch: the same file the command line writes, followed at once. */
		async setEnabled(on) {
			store.setEnabled(on);
			failure = null;
			sweep();
			sync();
			await this.ready();
		},
		/** The desktop panel's new connection: its record, and the token (never stored, only its hash). */
		add(name, level) {
			const added = store.add(name, level);
			sweep();
			info(`connection ${added.connection.id} (${level}) added from the desktop panel`);
			return added;
		},
		/** A cut from the phone (`POST /agents/outside/cut`) or the panel: the token stops working at once, its processes end. */
		cut(id, from = "from the phone") {
			const ok = typeof id === "string" && store.cut(id);
			if (ok) {
				lastUsed.delete(id);
				sweep();
				info(`connection ${id} cut ${from}`);
			}
			return ok;
		},
		dispose() {
			disposed = true;
			clearInterval(timer);
			stopServer();
		},
	};
}

/**
 * The phone's two routes (lib/acp/wire.js): `GET /agents/outside` lists the connections, `POST /agents/outside/cut`
 * `{ id }` cuts one. A paired phone (or the owner) only: never a computer device, never an outside connection
 * (those reach only the loopback endpoint). No phone route turns the endpoint on, adds a connection or changes a
 * level: that is done at the computer (command line, or the desktop panel's own route, lib/routes/outside-panel.js).
 */
export async function handleOutsideRoutes(outside, { req, res, sub, method, device, readJson, error, isPaired }) {
	if (!outside) return error(res, 404, "not-found");
	if (device.kind !== "phone" || device.outside) return error(res, 403, "device-not-allowed", "only a paired phone can see this");
	if (sub === "/outside") {
		if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
		return sendJson(res, 200, { ok: true, ...outside.view() });
	}
	if (method !== "POST") return error(res, 405, "method-not-allowed");
	const body = await readJson(req, res);
	if (body === undefined) return;
	if (!isPaired(device)) return error(res, 404, "not-found"); // revoked while the body arrived
	if (!outside.cut(typeof body?.id === "string" ? body.id : "")) return error(res, 404, "connection-not-found");
	return sendJson(res, 200, { ok: true, ...outside.view() });
}
