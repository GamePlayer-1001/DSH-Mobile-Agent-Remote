/**
 * T-315 (D113, after Bark's `/:key/title/body` and `/mcp/:key`): "push to my phone". Scripts, CI and any agent on
 * this computer push a notification to the paired phone through a local address; DSH's own agent, the Agent Hub's
 * sessions (T-356, through their dsh-team MCP server, lib/acp/hub.js) and outside MCP clients get the tool `notify_phone`. The text goes the same way as every other notification: sealed on this
 * computer with the phone's key (lib/phone-push.js), so the Worker, Apple and Google see an opaque box only.
 *
 *   POST http://127.0.0.1:<port>/notify            {"title": "...", "body": "...", "from"?: "CI"}   Authorization: Bearer <token>
 *   GET|POST http://127.0.0.1:<port>/<token>/<title>[/<body>]                                       (Bark style)
 *   POST http://127.0.0.1:<port>/mcp   (Authorization: Bearer <token>)  or  /mcp/<token>             (MCP, JSON responses)
 *
 * The address and the token are in `<state dir>/notify-phone.json` (0600), and the plugin's log names that file
 * when it starts. Nothing of it goes to the phone.
 *
 * Threat reasoning (what can reach this and what it can do):
 *   - Reach. It listens on 127.0.0.1 only (`notifyPhone.host` in the config can say otherwise; then a warning is
 *     logged at every start), and each request's peer address is checked again, so even a server bound wider by
 *     mistake answers 403 to anything not loopback. Not on the LAN, not through the relay, not through the plugin's
 *     LAN bridge. Tested both ways (test/notify-phone.test.mjs).
 *   - Who on this computer. Any local process can connect, so a token is needed: 32 random bytes, generated once,
 *     kept in a 0600 file in the plugin's state dir (other users of the computer cannot read it). Compared in
 *     constant time. Ten wrong tokens in a minute block the address for a minute (no guessing).
 *   - Web pages. A browser on this computer can send requests to 127.0.0.1 too. A page cannot read the token file, so
 *     it cannot authenticate; on top of that any request carrying an `Origin` header (every cross-site fetch and form
 *     post does) is refused, and the `Host` header must be a loopback name, which closes DNS rebinding.
 *   - What a token holder can do: put a notification on the phone, nothing else. No reading, no answering, no
 *     approvals; the text is capped (120 / 600 characters) and the pushes are rate-limited (20 a minute), so a
 *     runaway script cannot flood the phone or the Worker. The phone shows who sent it ("Script", or the name the
 *     caller gave: an MCP client's own name, `from`) next to this computer's name; that name is the caller's claim,
 *     which is why it is always shown as a sender and never as the system or as DSH itself.
 *   - The phone's off switch (`phoneNotify` in PATCH /api/assistant) turns the whole thing off: every request then
 *     gets 409 and nothing is sent. `notifyPhone.enabled: false` in the config does not even open the port.
 *   - Logs carry counts and outcomes only, never the token or the text.
 */
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeState } from "./proactive.js";
import { readBody, sendJson } from "./http-util.js";
import { createLoginRateLimiter } from "./rate-limit.js";

export const NOTIFY_FILE = "notify-phone.json";
export const DEFAULT_NOTIFY_PORT = 17_351;
export const TITLE_MAX = 120;
export const BODY_MAX = 600;
export const FROM_MAX = 40;
export const PUSHES_PER_MINUTE = 20;
const BODY_BYTES = 16 * 1024;
const MCP_SESSIONS = 32;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/** "Script" in the phone's language (the sender of a push that named none). */
const SCRIPT = {
	"zh-Hans": "脚本", "zh-Hant": "腳本", "en-US": "Script", "en-GB": "Script", ja: "スクリプト", ko: "스크립트", es: "Script",
	fr: "Script", it: "Script", de: "Skript", ru: "Скрипт", tr: "Betik", vi: "Tập lệnh", th: "สคริปต์",
};

// eslint-disable-next-line no-control-regex
const oneLine = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
// eslint-disable-next-line no-control-regex
const text = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim().slice(0, max) : "");

/** The sender as the phone shows it: `{ kind: "script" }` or `{ kind: "agent", name }`. */
export function senderOf(name) {
	const n = oneLine(name, FROM_MAX);
	return n ? { kind: "agent", name: n } : { kind: "script" };
}

/** The sender's words in [lang]. */
export function senderLabel(from, lang) {
	return from?.kind === "agent" && from.name ? from.name : SCRIPT[lang] ?? SCRIPT["en-US"];
}

/** Reads the token and address file, or makes the token (0600). `{ token, url? }`. */
export function loadOrCreateToken(dir) {
	const file = join(dir, NOTIFY_FILE);
	try {
		const data = JSON.parse(readFileSync(file, "utf8"));
		if (TOKEN_RE.test(data?.token ?? "")) return { file, token: data.token, url: typeof data.url === "string" ? data.url : undefined };
	} catch {
		// none yet, or unreadable: a new one
	}
	const token = randomBytes(32).toString("base64url");
	writeState(file, { v: 1, token });
	return { file, token };
}

const sameToken = (a, b) => {
	const x = Buffer.from(String(a ?? ""));
	const y = Buffer.from(String(b ?? ""));
	return x.length === y.length && timingSafeEqual(x, y);
};

const NOTIFY_TOOL = {
	name: "notify_phone",
	description:
		"Send a notification to the user's paired phone (DSH Mobile), for example when a long task finished or needs them. " +
		"End-to-end encrypted; the phone shows it with your name as the sender. Short title, optional body. " +
		"Use it sparingly: it interrupts the user.",
	parameters: {
		type: "object",
		properties: {
			title: { type: "string", description: `What happened, at most ${TITLE_MAX} characters.` },
			body: { type: "string", description: `Optional detail, at most ${BODY_MAX} characters.` },
		},
		required: ["title"],
		additionalProperties: false,
	},
};

/**
 * @param {object} o
 * @param {string} o.dir the plugin state directory (the token file)
 * @param {{enabled?: boolean, host?: string, port?: number}} [o.config] `notifyPhone` in the config
 * @param {() => boolean} o.enabled the phone's switch
 * @param {object} o.phonePush lib/phone-push.js (`active`, `notify`)
 * @param {(n: {title: string, body: string, from: object}) => void} [o.record] the app's notification list
 * @param {() => boolean} [o.appOpen] the app is in the foreground (it gets the list entry instead of a push)
 */
export function createNotifyPhone({ dir, config = {}, enabled, phonePush, record = () => {}, appOpen = () => false, connected = () => false, logger = {}, now = Date.now, version = "" }) {
	const log = (m) => logger.info?.(`mobile-remote: [notify-phone] ${m}`);
	const host = typeof config.host === "string" && config.host !== "" ? config.host : "127.0.0.1";
	const allowLan = !LOOPBACK.has(host) && host !== "localhost";
	const { file, token } = loadOrCreateToken(dir);
	const guard = createLoginRateLimiter({ maxFailures: 10, windowMs: 60_000, blockMs: 60_000 });
	const sent = []; // times of the pushes inside the last minute
	const mcpSessions = new Map(); // Mcp-Session-Id -> client name
	let server = null;
	let url = null;

	/** One push. `{ status, body }` for the HTTP answer. */
	const push = async ({ title, body, from }) => {
		if (!enabled()) return { status: 409, body: { error: "off-on-phone", detail: "Turned off on the phone (Settings > Notifications)." } };
		const t = oneLine(title, TITLE_MAX);
		const b = text(body, BODY_MAX);
		if (!t) return { status: 400, body: { error: "title-required" } };
		const cut = now() - 60_000;
		while (sent.length && sent[0] < cut) sent.shift();
		if (sent.length >= PUSHES_PER_MINUTE) return { status: 429, body: { error: "too-many", detail: `At most ${PUSHES_PER_MINUTE} a minute.` } };
		sent.push(now());
		let shown = false;
		try {
			record({ title: t, body: b, from });
			shown = connected();
		} catch {
			shown = false;
		}
		let phones = 0;
		if (phonePush?.active && !appOpen()) {
			// The sender goes in front of the title, in each phone's language, so every app version shows it.
			const copy = (lang) => ({ title: `${senderLabel(from, lang)}: ${t}`, body: b });
			phones = await phonePush.notify({ kind: "done", ...copy("en-US"), copy }).catch(() => 0);
		}
		log(`push: ${phones} phone(s)${shown ? ", app list" : ""}`);
		if (phones === 0 && !shown) return { status: 503, body: { error: "no-phone", detail: "No paired phone can receive notifications right now." } };
		return { status: 200, body: { ok: true, phones } };
	};

	const wordsOf = (r) => (r.status === 200 ? `Sent to ${r.body.phones} phone(s).` : `Not sent: ${r.body.detail ?? r.body.error}`);

	const tokenOf = (req) => {
		const auth = req.headers.authorization ?? "";
		const m = /^Bearer\s+(\S+)$/i.exec(auth);
		return m ? m[1] : req.headers["x-dsh-token"];
	};

	const mcpError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
	const mcp = async (req, res) => {
		let msg;
		try {
			msg = JSON.parse(await readBody(req, BODY_BYTES));
		} catch {
			return sendJson(res, 400, mcpError(null, -32700, "parse error"));
		}
		if (Array.isArray(msg) || msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return sendJson(res, 400, mcpError(msg?.id, -32600, "invalid request"));
		const { id, method, params } = msg;
		if (id === undefined) return res.writeHead(202).end(); // a notification (e.g. notifications/initialized)
		if (method === "initialize") {
			const sid = randomBytes(16).toString("hex");
			mcpSessions.set(sid, oneLine(params?.clientInfo?.name, FROM_MAX));
			while (mcpSessions.size > MCP_SESSIONS) mcpSessions.delete(mcpSessions.keys().next().value);
			return sendJson(res, 200, {
				jsonrpc: "2.0", id,
				result: { protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "dsh-notify-phone", version } },
			}, { "mcp-session-id": sid });
		}
		if (method === "ping") return sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
		if (method === "tools/list") {
			const { parameters, ...rest } = NOTIFY_TOOL;
			return sendJson(res, 200, { jsonrpc: "2.0", id, result: { tools: [{ ...rest, inputSchema: parameters }] } });
		}
		if (method === "tools/call") {
			if (params?.name !== NOTIFY_TOOL.name) return sendJson(res, 200, mcpError(id, -32602, "unknown tool"));
			const name = mcpSessions.get(String(req.headers["mcp-session-id"] ?? "")) || "Agent";
			const r = await push({ title: params?.arguments?.title, body: params?.arguments?.body, from: senderOf(name) });
			return sendJson(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: wordsOf(r) }], isError: r.status !== 200 } });
		}
		return sendJson(res, 200, mcpError(id, -32601, "method not found"));
	};

	/** The HTTP handler (exported for tests through the returned object). */
	const handle = async (req, res) => {
		const peer = req.socket?.remoteAddress ?? "";
		if (!allowLan && !LOOPBACK.has(peer)) return sendJson(res, 403, { error: "loopback-only" });
		// Browsers send Sec-Fetch-Site on every request, an image load without Origin too (T-380).
		if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) return sendJson(res, 403, { error: "no-browsers" });
		if (!allowLan && !LOOPBACK_HOST.test(String(req.headers.host ?? ""))) return sendJson(res, 403, { error: "bad-host" });
		let path;
		try {
			path = new URL(req.url ?? "/", "http://local").pathname.split("/").filter(Boolean).map(decodeURIComponent);
		} catch {
			return sendJson(res, 400, { error: "bad-path" });
		}
		// The token in the path (Bark style, /mcp/<token>) or in the header.
		let given = tokenOf(req);
		let rest = path;
		if (path[0] === "mcp" && path.length === 2) [given, rest] = [path[1], ["mcp"]];
		else if (path.length >= 2 && path[0] !== "notify" && path[0] !== "mcp") [given, rest] = [path[0], path.slice(1)];
		// Every local caller is 127.0.0.1: the block stops guessing, never the right token (T-380, 256-bit token).
		if (!sameToken(given, token)) {
			if (guard.blocked(peer)) return sendJson(res, 429, { error: "too-many-wrong-tokens" });
			guard.fail(peer);
			return sendJson(res, 401, { error: "token" });
		}
		guard.reset(peer);
		if (rest[0] === "mcp" && rest.length === 1) {
			if (req.method !== "POST") return sendJson(res, 405, { error: "method-not-allowed" });
			return mcp(req, res);
		}
		if (rest[0] === "notify" && rest.length === 1) {
			if (req.method !== "POST") return sendJson(res, 405, { error: "method-not-allowed" });
			let body;
			try {
				body = JSON.parse(await readBody(req, BODY_BYTES));
			} catch (err) {
				return sendJson(res, err?.status === 413 ? 413 : 400, { error: "bad-json" });
			}
			const r = await push({ title: body?.title, body: body?.body, from: senderOf(body?.from) });
			return sendJson(res, r.status, r.body);
		}
		if (path !== rest && rest.length >= 1 && rest.length <= 2 && (req.method === "GET" || req.method === "POST")) {
			const r = await push({ title: rest[0], body: rest[1] ?? "", from: senderOf("") });
			return sendJson(res, r.status, r.body);
		}
		return sendJson(res, 404, { error: "not-found" });
	};

	const listen = (port) => new Promise((resolve, reject) => {
		const s = createServer((req, res) => {
			handle(req, res).catch(() => {
				if (!res.headersSent) sendJson(res, 500, { error: "internal" });
			});
		});
		s.once("error", reject);
		s.listen(port, host, () => {
			s.off("error", reject);
			s.unref(); // never what keeps the host (or a test) running
			resolve(s);
		});
	});

	return {
		file,
		get url() {
			return url;
		},
		handle,
		/** Opens the port: the configured one, else the default, else any free one. Writes the address next to the token. */
		async start() {
			if (server || config.enabled === false) return url;
			const wanted = Number.isInteger(config.port) ? config.port : DEFAULT_NOTIFY_PORT;
			try {
				server = await listen(wanted);
			} catch {
				server = await listen(0);
			}
			const a = server.address();
			url = `http://${a.family === "IPv6" ? `[${a.address}]` : a.address}:${a.port}`;
			try {
				writeState(file, { v: 1, token, url });
			} catch {
				// the token file stays as it was
			}
			if (allowLan) logger.warn?.(`mobile-remote: [notify-phone] listening on ${host}, not loopback only: anyone on the network who has the token can push to your phone`);
			log(`push-to-phone address ${url} (token in ${file})`);
			return url;
		},
		async close() {
			const s = server;
			server = null;
			if (!s) return;
			const closed = new Promise((r) => s.close(() => r()));
			s.closeAllConnections?.(); // idle keep-alive connections would hold the close (and the plugin's unload)
			await closed;
		},
		/** Offers `notify_phone` to DSH's own agent when the host takes tools; removed when the plugin stops. */
		registerTool(ctx) {
			let tools;
			try {
				tools = ctx?.get?.("tools");
			} catch {
				tools = undefined;
			}
			if (typeof tools?.register !== "function") {
				try {
					tools = ctx?.tools;
				} catch {
					tools = undefined;
				}
			}
			if (typeof tools?.register !== "function" || config.enabled === false) return false;
			try {
				const off = tools.register(this.hostTool());
				if (typeof off === "function") ctx?.effect?.(() => off);
				return true;
			} catch (err) {
				logger.warn?.(`mobile-remote: [notify-phone] tool not registered (${err?.message ?? err})`);
				return false;
			}
		},
		/**
		 * T-356: the tool for the Agent Hub's sessions; null while `notifyPhone.enabled` is false. `send(name, args)` pushes
		 * under that agent's name, in the same 20 a minute as everything else here: `{ ok, text }`.
		 */
		get agentTool() {
			if (config.enabled === false) return null;
			const { parameters, ...rest } = NOTIFY_TOOL;
			return {
				// Read-only for the computer: it changes nothing there. Codex asks the phone before every other MCP call, and a
				// card about a notification would itself be the interruption.
				tool: { ...rest, inputSchema: parameters, annotations: { readOnlyHint: true } },
				send: async (name, args) => {
					const r = await push({ title: args?.title, body: args?.body, from: senderOf(name) });
					return { ok: r.status === 200, text: wordsOf(r) };
				},
			};
		},
		/** The tool for DSH's own agent (`ctx.get("tools").register`). */
		hostTool() {
			return {
				...NOTIFY_TOOL,
				output: {
					schema: { type: "object", properties: { phones: { type: "number" } }, required: ["phones"], additionalProperties: false },
					render: (_a, v) => [{ type: "text", text: `notify_phone: sent to ${v.phones} phone(s)` }],
				},
				async execute(args) {
					const r = await push({ title: args?.title, body: args?.body, from: senderOf("DSH") });
					if (r.status !== 200) throw new Error(r.body.detail ?? r.body.error);
					return { phones: r.body.phones };
				},
			};
		},
	};
}
