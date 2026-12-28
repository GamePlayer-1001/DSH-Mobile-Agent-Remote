/**
 * Terminal on the phone (T-166, plan §5.23, D52): a paired phone opens, types into, resizes, renames and closes
 * terminals of a DSH session on this computer.
 *
 * Nothing here spawns a process. DSH has its own terminal service (`@deepseek-ai/dsh-api-terminal-controller`,
 * the desktop's sidebar terminal) and every DSH this plugin supports (0.2.1-rc.2 up to 0.2.3) offers the same
 * typed endpoints through the in-process gateway: `terminal/environment`, `shells`, `list`, `create`, `attach`
 * (one stream: screen snapshot, output, state and acks down; `write` / `resize` commands up), `rename` and
 * `close`. There are no separate `write`, `resize` or `follow` endpoints: input and resizing travel up the
 * `attach` stream. A DSH without the service answers 503 `terminal-unavailable`.
 *
 * Over HTTP the phone gets: GET /terminal/attach as an SSE stream (the plugin holds the `attach` stream and its
 * uplink) and POST /terminal/input for keys and resizes, matched to that stream by a random attachment id.
 *
 * Who may use it (checked on every request, before anything reaches DSH):
 *   - only a request that came through a Noise session (relay, encrypted LAN, P2P, a custom relay address):
 *     the connector's peer header (`relayPeerOf`). A request without it (the desktop browser, another program on
 *     this computer, the old plaintext LAN path, D44 / T-127) gets 403 `terminal-encrypted-only`;
 *   - only a device paired as a phone and still on the device list: a computer paired as a discussion host
 *     (D23) and a revoked device get 403 `device-not-allowed`. Watches and notification buttons have no HTTP path;
 *   - only while the per-computer switch is on (`terminal.json`, on by default, D52; a paired phone can switch it
 *     off and on). `terminal.allowed: false` in the plugin config turns it off for good from this computer.
 * Switching off and revoking a phone close at once the terminals phones opened (or that phone opened) and end
 * their streams. Logs never contain input or output; the phone keeps none on disk.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mobileRemoteStateDir } from "./auto-config.js";
import { isSshAlias, listSshHosts, sshLauncher } from "./ssh-hosts.js";
import { isProtectedPath } from "./protected-paths.js";
import { isEndpointUnavailable } from "./rpc-adapter.js";

/** Defaults of §5.23 that the owner still has to confirm. Each one can be changed in the plugin config `terminal`. */
export const TERMINAL_DEFAULTS = Object.freeze({
	/** Terminals one phone may have open on this computer at once (DSH itself allows 8 per session). */
	maxPerPhone: 4,
	/** Live output streams one phone may hold at once. */
	maxStreamsPerPhone: 6,
	/** A terminal a phone opened is closed after this long with no phone watching and no input or output. */
	idleCloseMs: 30 * 60_000,
	/** Output sent to one phone stream, bytes per second, and the burst on top. Beyond it DSH keeps the screen and
	 * the phone reattaches to a fresh snapshot instead of receiving every byte. */
	outputBytesPerSec: 128 * 1024,
	outputBurstBytes: 256 * 1024,
	/** Characters in one input request (a paste is split by the app). DSH's own limit is 64 KiB per command. */
	maxInputChars: 8192,
	/** Input requests per stream per second, and the burst. */
	inputPerSec: 40,
	inputBurst: 80,
});

const ID = /^[\w-]{1,128}$/u;
const SESSION = /^[^\s/\\?#]{1,200}$/u;
const HEARTBEAT_MS = 20_000;
const CALL_TIMEOUT_MS = 20_000;

/** A token bucket: `take(n)` says whether n units fit now; `waitFor(n)` resolves once they do (or the signal aborts). */
export function tokenBucket(ratePerSec, burst, now = () => Date.now()) {
	let tokens = burst;
	let at = now();
	const refill = () => {
		const t = now();
		tokens = Math.min(burst, tokens + ((t - at) / 1000) * ratePerSec);
		at = t;
	};
	return {
		take(n = 1) {
			refill();
			if (tokens < n) return false;
			tokens -= n;
			return true;
		},
		async waitFor(n, signal) {
			for (;;) {
				refill();
				if (tokens >= Math.min(n, burst) || signal?.aborted) {
					tokens -= Math.min(n, burst);
					return;
				}
				const ms = Math.ceil(((Math.min(n, burst) - tokens) / ratePerSec) * 1000);
				await new Promise((resolve) => {
					const timer = setTimeout(done, Math.max(5, ms));
					function done() {
						clearTimeout(timer);
						signal?.removeEventListener("abort", done);
						resolve();
					}
					signal?.addEventListener("abort", done, { once: true });
				});
			}
		},
	};
}

/**
 * The uplink DSH reads `attach` commands from. A hand-written async iterator, not a generator: DSH calls `return()`
 * when the attachment ends, and a generator suspended in an `await` would not settle that call until its next yield.
 */
export function createUplink() {
	const items = [];
	const waiters = [];
	let done = false;
	const finish = () => {
		done = true;
		items.length = 0;
		for (const w of waiters.splice(0)) w({ value: undefined, done: true });
	};
	const iterator = {
		next() {
			if (items.length > 0) return Promise.resolve({ value: items.shift(), done: false });
			if (done) return Promise.resolve({ value: undefined, done: true });
			return new Promise((resolve) => waiters.push(resolve));
		},
		return() {
			finish();
			return Promise.resolve({ value: undefined, done: true });
		},
		[Symbol.asyncIterator]() {
			return this;
		},
	};
	return {
		iterator,
		get done() { return done; },
		push(value) {
			if (done) return false;
			const w = waiters.shift();
			if (w) w({ value, done: false });
			else items.push(value);
			return true;
		},
		end: finish,
	};
}

class TerminalHttpError extends Error {
	constructor(status, code) {
		super(code);
		this.status = status;
		this.code = code;
	}
}

/** A DSH error → the phone's stable code. DSH's message may name paths: it is never passed on. */
export function hostFailure(err) {
	const code = err?.code;
	if (isEndpointUnavailable(err) || code === "terminal-unavailable") return new TerminalHttpError(503, "terminal-unavailable");
	if (code === "terminal/unavailable") return new TerminalHttpError(404, "terminal-gone");
	if (code === "terminal/limit-reached") return new TerminalHttpError(429, "terminal-limit");
	if (code === "terminal/control-unavailable") return new TerminalHttpError(409, "terminal-read-only");
	if (typeof code === "string" && /not-found$/u.test(code)) return new TerminalHttpError(404, "session-not-found");
	if (err?.name === "TimeoutError" || err?.name === "AbortError") return new TerminalHttpError(504, "terminal-timeout");
	return new TerminalHttpError(502, "terminal-failed");
}

/** What the phone sees of one terminal: no environment, no arguments. */
export function terminalView(info) {
	if (!info || typeof info !== "object" || typeof info.id !== "string") return null;
	return {
		id: info.id,
		title: typeof info.title === "string" ? info.title : "",
		shell: { name: String(info.shell?.name ?? ""), path: String(info.shell?.path ?? "") },
		cwd: typeof info.cwd === "string" ? info.cwd : "",
		cols: Number(info.cols) || 0,
		rows: Number(info.rows) || 0,
		state: info.state === "running" || info.state === "exited" ? info.state : "failed",
		exitCode: Number.isInteger(info.exitCode) ? info.exitCode : null,
		origin: info.origin === "agent" ? "agent" : "user",
		control: info.control === "agent" ? "agent" : "user",
	};
}

/** The per-computer switch: `<dir>/terminal.json` `{enabled}`; missing or unreadable means on (D52). */
export function createTerminalSetting(dir, { allowed = true } = {}) {
	const file = join(dir, "terminal.json");
	let enabled = true;
	try {
		const saved = JSON.parse(readFileSync(file, "utf8"));
		if (saved?.enabled === false) enabled = false;
	} catch { /* first run: on */ }
	return {
		get allowed() { return allowed; },
		get enabled() { return allowed && enabled; },
		status() { return { enabled: allowed && enabled, allowed }; },
		save(value) {
			enabled = value === true;
			try {
				mkdirSync(dir, { recursive: true });
				const tmp = `${file}.${process.pid}.tmp`;
				writeFileSync(tmp, JSON.stringify({ v: 1, enabled }), { mode: 0o600 });
				renameSync(tmp, file);
			} catch { /* kept in memory: the switch still holds until the next restart */ }
			return this.status();
		},
	};
}

/**
 * @param {object} deps the plugin's route deps (see routeDeps in lib/index.js): ctx, config, error, readJson,
 *   bodyError, hostGateway, relayPeerOf, relay. `stateDir` overrides the folder of the switch (tests).
 */
export function createTerminalService(deps, { stateDir, now = () => Date.now() } = {}) {
	const { ctx } = deps;
	const cfg = { ...TERMINAL_DEFAULTS, ...pickNumbers(deps.config?.terminal) };
	const setting = createTerminalSetting(stateDir ?? mobileRemoteStateDir(), { allowed: deps.config?.terminal?.allowed !== false });
	/** Terminals phones opened here: id → { device, sessionId, lastActivity }. */
	const owned = new Map();
	/** Live phone streams: attachment id → { id, device, sessionId, terminalId, uplink, abort, sequence, input, typed }. */
	const attachments = new Map();
	let hookedDevices = null;
	let unhookRevoke = null;
	let idleTimer = null;
	let disposed = false;
	const log = (m) => ctx?.logger?.warn?.(`mobile-remote: terminal: ${m}`);

	const gateway = () => deps.hostGateway?.gateway();

	const invoke = async (endpoint, args) => {
		if (!gateway()) throw new TerminalHttpError(503, "terminal-unavailable");
		let timer;
		const timeout = new Promise((_, reject) => {
			timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })), CALL_TIMEOUT_MS);
		});
		try {
			return await Promise.race([deps.hostGateway.invoke(endpoint, args), timeout]);
		} catch (err) {
			throw err instanceof TerminalHttpError ? err : hostFailure(err);
		} finally {
			clearTimeout(timer);
		}
	};

	const send = (res, status, body) => {
		if (res.headersSent || res.destroyed) return;
		res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", connection: "close" });
		res.end(JSON.stringify(body));
	};
	const fail = (res, err) => {
		const e = err instanceof TerminalHttpError ? err : hostFailure(err);
		if (e.status >= 500) log(`request failed (${e.code})`);
		send(res, e.status, { error: e.code });
	};

	const endAttachment = (att, reason) => {
		if (!attachments.has(att.id)) return;
		attachments.delete(att.id);
		att.reason = reason;
		att.uplink.end();
		att.abort.abort();
	};
	const closeOwned = async (id, why) => {
		const entry = owned.get(id);
		if (!entry) return;
		owned.delete(id);
		for (const att of [...attachments.values()]) if (att.terminalId === id) endAttachment(att, why);
		try {
			await invoke("terminal/close", { agentId: entry.sessionId, id });
		} catch (err) {
			log(`close after ${why} failed (${err?.code ?? "error"})`);
		}
	};

	const hookRevoke = () => {
		const devices = deps.relay?.devices;
		if (!devices || devices === hookedDevices || typeof devices.onRevoke !== "function") return;
		unhookRevoke?.();
		hookedDevices = devices;
		unhookRevoke = devices.onRevoke((deviceId) => {
			for (const att of [...attachments.values()]) if (att.device === deviceId) endAttachment(att, "revoked");
			for (const [id, entry] of [...owned]) if (entry.device === deviceId) void closeOwned(id, "revoked");
		});
	};

	const startIdleSweep = () => {
		if (idleTimer || disposed) return;
		idleTimer = setInterval(() => {
			const t = now();
			for (const [id, entry] of [...owned]) {
				const watched = [...attachments.values()].some((a) => a.terminalId === id);
				if (!watched && t - entry.lastActivity >= cfg.idleCloseMs) void closeOwned(id, "idle");
			}
			if (owned.size === 0) {
				clearInterval(idleTimer);
				idleTimer = null;
			}
		}, Math.min(60_000, Math.max(1_000, Math.floor(cfg.idleCloseMs / 4))));
		idleTimer.unref?.();
	};

	/** The checks every terminal request passes first. `forSetting` skips the switch itself (so it can be turned on). */
	const gate = (req, { forSetting = false } = {}) => {
		const device = deps.relayPeerOf?.(req) ?? null;
		if (device === null) throw new TerminalHttpError(403, "terminal-encrypted-only");
		hookRevoke();
		const kind = deps.relay?.devices?.kindOf?.(device) ?? null;
		if (kind !== "phone") throw new TerminalHttpError(403, "device-not-allowed");
		if (!forSetting && !setting.enabled) throw new TerminalHttpError(403, "terminal-off");
		return device;
	};

	const sessionOf = (value) => {
		const s = typeof value === "string" ? value : "";
		if (!SESSION.test(s)) throw new TerminalHttpError(400, "bad-request");
		return s;
	};
	const terminalIdOf = (value) => {
		const s = typeof value === "string" ? value : "";
		if (!ID.test(s)) throw new TerminalHttpError(400, "bad-request");
		return s;
	};
	const dims = (cols, rows) => {
		if (!Number.isSafeInteger(cols) || !Number.isSafeInteger(rows) || cols < 2 || cols > 500 || rows < 1 || rows > 200) {
			throw new TerminalHttpError(400, "bad-request");
		}
	};
	const body = async (req, res) => {
		const parsed = await deps.readJson(req, res, 32 * 1024);
		if (parsed === undefined) return undefined; // readJson answered 400 / 413
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new TerminalHttpError(400, "bad-request");
		return parsed;
	};

	const setOff = async () => {
		for (const att of [...attachments.values()]) endAttachment(att, "off");
		await Promise.all([...owned.keys()].map((id) => closeOwned(id, "off")));
	};

	async function environment(sessionId) {
		const env = await invoke("terminal/environment", { agentId: sessionId });
		let shells = [];
		try {
			const list = await invoke("terminal/shells", { agentId: sessionId });
			if (Array.isArray(list)) shells = list.filter((s) => typeof s?.path === "string").map((s) => ({ name: String(s.name ?? s.path), path: s.path }));
		} catch { /* the default shell still opens */ }
		return {
			cwd: typeof env?.cwd === "string" ? env.cwd : "",
			maxCols: Number(env?.maxCols) || 500,
			maxRows: Number(env?.maxRows) || 200,
			maxInputBytes: Number(env?.maxInputBytes) || 65_536,
			maxInputChars: cfg.maxInputChars,
			shells,
		};
	}

	async function attach(req, res, url, device) {
		const sessionId = sessionOf(url.searchParams.get("sessionId"));
		const terminalId = terminalIdOf(url.searchParams.get("id"));
		if ([...attachments.values()].filter((a) => a.device === device).length >= cfg.maxStreamsPerPhone) throw new TerminalHttpError(429, "terminal-limit");
		if (!gateway()) throw new TerminalHttpError(503, "terminal-unavailable");
		const att = {
			id: randomUUID(), device, sessionId, terminalId, uplink: createUplink(), abort: new AbortController(), sequence: 0,
			input: tokenBucket(cfg.inputPerSec, cfg.inputBurst, now), typed: false, reason: null,
		};
		let stream;
		try {
			stream = await deps.hostGateway.stream("terminal/attach", { agentId: sessionId, id: terminalId }, { uplink: att.uplink.iterator, signal: att.abort.signal });
		} catch (err) {
			att.uplink.end();
			throw hostFailure(err);
		}
		attachments.set(att.id, att);
		const entry = owned.get(terminalId);
		if (entry) entry.lastActivity = now();
		res.on("close", () => endAttachment(att, att.reason ?? "phone-left"));
		res.on("error", () => endAttachment(att, att.reason ?? "phone-left"));
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
		const write = (frame) => {
			if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(frame)}\n\n`);
		};
		write({ type: "attached", attachment: att.id, id: terminalId });
		const heartbeat = setInterval(() => {
			if (!res.destroyed && !res.writableEnded) res.write(": ping\n\n");
		}, HEARTBEAT_MS);
		heartbeat.unref?.();
		const output = tokenBucket(cfg.outputBytesPerSec, cfg.outputBurstBytes, now);
		let reason = "closed";
		try {
			for await (const raw of stream) {
				if (att.abort.signal.aborted) break;
				const frame = raw?.type === "item" && raw.value ? raw.value : raw;
				if (frame?.type === "output" && typeof frame.data === "string") {
					await output.waitFor(Buffer.byteLength(frame.data), att.abort.signal);
					if (att.abort.signal.aborted) break;
					const e = owned.get(terminalId);
					if (e) e.lastActivity = now();
					write({ type: "output", data: frame.data });
				} else if (frame?.type === "snapshot") {
					att.typed = frame.info && typeof frame.info === "object" && "origin" in frame.info; // DSH ≥ 0.2.2 knows `typed`
					write({ type: "snapshot", screen: typeof frame.screen === "string" ? frame.screen : "", info: terminalView(frame.info), writable: frame.writable === true });
				} else if (frame?.type === "state") {
					write({ type: "state", info: terminalView(frame.info), writable: frame.writable === true });
				} else if (frame?.type === "ack") {
					write({ type: "ack", sequence: Number(frame.sequence) || 0, ...(frame.refusal ? { refusal: String(frame.refusal) } : {}) });
				}
			}
		} catch (err) {
			// DSH ends a follower that fell 2 MiB behind; the phone reattaches and gets the current screen.
			reason = /buffer/iu.test(String(err?.message)) ? "overflow" : (hostFailure(err).code === "terminal-gone" ? "gone" : "error");
		} finally {
			clearInterval(heartbeat);
			const why = att.reason ?? reason;
			endAttachment(att, why);
			write({ type: "detached", reason: why });
			if (!res.writableEnded) res.end();
		}
	}

	async function input(req, res, device) {
		const b = await body(req, res);
		if (b === undefined) return;
		const att = typeof b.attachment === "string" ? attachments.get(b.attachment) : undefined;
		// Another phone's stream reads exactly like a missing one: no oracle for attachment ids.
		if (!att || att.device !== device) throw new TerminalHttpError(404, "attachment-unknown");
		let command;
		if (typeof b.data === "string") {
			if (b.data.length === 0) throw new TerminalHttpError(400, "bad-request");
			if (b.data.length > cfg.maxInputChars) throw new TerminalHttpError(413, "input-too-large");
			command = { type: "write", data: b.data, ...(att.typed ? { typed: true } : {}) };
		} else if (b.cols !== undefined || b.rows !== undefined) {
			dims(b.cols, b.rows);
			command = { type: "resize", cols: b.cols, rows: b.rows };
		} else {
			throw new TerminalHttpError(400, "bad-request");
		}
		if (!att.input.take(1)) throw new TerminalHttpError(429, "rate-limited");
		const sequence = ++att.sequence;
		if (!att.uplink.push({ ...command, sequence })) throw new TerminalHttpError(404, "attachment-unknown");
		const e = owned.get(att.terminalId);
		if (e) e.lastActivity = now();
		send(res, 200, { ok: true, sequence });
	}

	async function handle(req, res, url, sub, method) {
		try {
			if (disposed) throw new TerminalHttpError(503, "terminal-unavailable");
			if (sub === "/setting") {
				if (method !== "GET" && method !== "POST") throw new TerminalHttpError(405, "method-not-allowed");
				gate(req, { forSetting: true });
				if (method === "GET") return send(res, 200, { ok: true, ...setting.status(), limits: publicLimits(cfg) });
				if (!setting.allowed) throw new TerminalHttpError(403, "terminal-off");
				const b = await body(req, res);
				if (b === undefined) return;
				if (typeof b.enabled !== "boolean" || Object.keys(b).length !== 1) throw new TerminalHttpError(400, "bad-request");
				const status = setting.save(b.enabled);
				if (!status.enabled) await setOff();
				return send(res, 200, { ok: true, ...status, limits: publicLimits(cfg) });
			}
			const device = gate(req);
			const get = method === "GET" || method === "HEAD";
			if (sub === "/environment" && get) {
				const sessionId = sessionOf(url.searchParams.get("sessionId"));
				return send(res, 200, { ok: true, ...(await environment(sessionId)), limits: publicLimits(cfg) });
			}
			if (sub === "/ssh-hosts" && get) return send(res, 200, { ok: true, hosts: listSshHosts(deps.sshHome) });
			if (sub === "/list" && get) {
				const sessionId = sessionOf(url.searchParams.get("sessionId"));
				const list = await invoke("terminal/list", { sessionId });
				const items = (Array.isArray(list) ? list : []).map(terminalView).filter(Boolean)
					.map((t) => ({ ...t, mine: owned.get(t.id)?.device === device }));
				return send(res, 200, { ok: true, items });
			}
			if (sub === "/attach" && get) return await attach(req, res, url, device);
			if (method !== "POST") throw new TerminalHttpError(sub === "/input" || sub === "/create" || sub === "/rename" || sub === "/close" ? 405 : 404, sub === "/input" || sub === "/create" || sub === "/rename" || sub === "/close" ? "method-not-allowed" : "not-found");
			if (sub === "/input") return await input(req, res, device);
			const b = await body(req, res);
			if (b === undefined) return;
			const sessionId = sessionOf(b.sessionId);
			if (sub === "/create") {
				const id = terminalIdOf(b.id);
				dims(b.cols, b.rows);
				const mine = [...owned.values()].filter((e) => e.device === device).length;
				if (!owned.has(id) && mine >= cfg.maxPerPhone) throw new TerminalHttpError(429, "terminal-limit");
				const env = await invoke("terminal/environment", { agentId: sessionId });
				// The shell starts in the session's folder; never inside DSH's or this plugin's key folders (T-62).
				if (typeof env?.cwd === "string" && env.cwd !== "" && isProtectedPath(env.cwd)) throw new TerminalHttpError(403, "path-protected");
				let shellPath = typeof b.shellPath === "string" && b.shellPath !== "" ? b.shellPath.slice(0, 1024) : "";
				if (b.sshHost !== undefined) {
					// T-243: ssh to a host from the computer's own ~/.ssh/config; the phone names only the alias.
					const launcher = isSshAlias(b.sshHost) ? sshLauncher(b.sshHost, { home: deps.sshHome, stateDir: deps.sshStateDir }) : null;
					if (!launcher) throw new TerminalHttpError(400, "bad-request");
					shellPath = launcher;
				}
				const request = { id, cols: b.cols, rows: b.rows, ...(shellPath !== "" ? { shellPath } : {}) };
				const info = await invoke("terminal/create", { agentId: sessionId, request });
				if (!setting.enabled || deps.relay?.devices?.kindOf?.(device) !== "phone") {
					// Switched off or revoked while DSH was starting it.
					await invoke("terminal/close", { agentId: sessionId, id }).catch(() => {});
					throw new TerminalHttpError(403, setting.enabled ? "device-not-allowed" : "terminal-off");
				}
				owned.set(id, { device, sessionId, lastActivity: now() });
				startIdleSweep();
				return send(res, 200, { ok: true, terminal: terminalView(info) });
			}
			if (sub === "/rename") {
				const id = terminalIdOf(b.id);
				const title = typeof b.title === "string" ? b.title.trim() : "";
				if (title.length === 0 || title.length > 120) throw new TerminalHttpError(400, "bad-request");
				await invoke("terminal/rename", { agentId: sessionId, id, title });
				return send(res, 200, { ok: true });
			}
			if (sub === "/close") {
				const id = terminalIdOf(b.id);
				owned.delete(id);
				for (const att of [...attachments.values()]) if (att.terminalId === id) endAttachment(att, "closed");
				await invoke("terminal/close", { agentId: sessionId, id });
				return send(res, 200, { ok: true });
			}
			throw new TerminalHttpError(404, "not-found");
		} catch (err) {
			if (res.headersSent) return;
			fail(res, err);
		}
	}

	return {
		handle,
		setting,
		get attachments() { return attachments; },
		get owned() { return owned; },
		dispose() {
			disposed = true;
			for (const att of [...attachments.values()]) endAttachment(att, "unloaded");
			clearInterval(idleTimer);
			idleTimer = null;
			unhookRevoke?.();
			unhookRevoke = null;
		},
	};
}

function pickNumbers(raw) {
	const out = {};
	if (!raw || typeof raw !== "object") return out;
	for (const key of Object.keys(TERMINAL_DEFAULTS)) {
		const v = raw[key];
		if (Number.isFinite(v) && v > 0) out[key] = v;
	}
	return out;
}

const publicLimits = (cfg) => ({ maxPerPhone: cfg.maxPerPhone, idleCloseMs: cfg.idleCloseMs, outputBytesPerSec: cfg.outputBytesPerSec, maxInputChars: cfg.maxInputChars });
