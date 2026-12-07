/**
 * A dependency-free ACP client (Agent Client Protocol v1, stdio transport): newline-delimited JSON-RPC 2.0 over a
 * child process's stdin/stdout (T-88, plan §5.13).
 *
 * Promoted from the prototype that measured the Claude and Codex adapters (docs/research/acp/findings.zh-CN.md,
 * test/acp/). Differences from it: it spawns any command (not only `node <file>`), every request has a timeout,
 * agent → client requests go to handlers by method (unknown ones answer -32601), notifications go to listeners, and
 * nothing is recorded: no message, prompt or reply is kept or logged here (rule 5 of docs/archive/EXECUTION-R5.md §0).
 * stderr keeps only its last 4 KB in memory (`stderrTail`, read by the test/acp/verify harness); it is never written out
 * or logged.
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

const ACP_PROTOCOL_VERSION = 1;
const STDERR_KEEP = 4096;
/** One line from an agent may carry a replayed image; refuse anything larger than this (a runaway agent). */
const MAX_LINE = 32 * 1024 * 1024;

class AcpError extends Error {
	constructor(message, { code, data, method } = {}) {
		super(message);
		this.name = "AcpError";
		this.code = code;
		this.data = data;
		this.method = method;
	}
}

/** ACP / JSON-RPC errors that mean "log in first" (findings §其他: both adapters answer -32000 "Authentication required"). */
export const isAuthError = (err) => {
	if (!err) return false;
	if (err.code === -32000) return true;
	return /auth(entication)? required|not logged in|login required|unauthori[sz]ed/i.test(String(err.message ?? ""));
};

/**
 * How to spawn a command without a shell interpreting anything. A Windows `.cmd`/`.bat` shim (npm's `claude.cmd`)
 * can only run through cmd.exe, which would read `&`, `|`, `%VAR%`, `^` … in its arguments: so for a shim every
 * argument (and the path) must be plain, else this throws (`code: "unsafe-args"`). Everything else runs directly.
 * @returns {{ command:string, args:string[], shell:boolean }}
 */
export function spawnPlan(command, args = [], platform = process.platform) {
	const list = Array.isArray(args) ? args.map(String) : [];
	if (platform !== "win32" || !/\.(cmd|bat)$/i.test(String(command))) return { command, args: list, shell: false };
	const SAFE = /^[A-Za-z0-9_.,:=+@\/\\-]*$/;
	// The path is always quoted (inside quotes cmd.exe takes `&`, `|`, `(` literally); `%`, `!`, `^` and `"` it would not.
	if (!list.every((a) => SAFE.test(a)) || /["%^!\r\n]/.test(String(command))) {
		throw new AcpError("refusing shell-interpreted arguments for a .cmd/.bat agent", { code: "unsafe-args" });
	}
	return { command: `"${command}"`, args: list, shell: true };
}

/**
 * End the adapter and everything it started. On POSIX the adapter leads its own process group, and the group is
 * ended even when the adapter has exited already: the agent binary it started stays in the group and would otherwise
 * run on with no one to end it (audit 12-02). After the adapter exited this is done once only: a group's id is not
 * reused while a member is left, but once the group is empty the id may be, and a later call must not hit that.
 */
const endedGroups = new WeakSet();
export function killProcessTree(child) {
	if (!child.pid) return;
	const leaderGone = child.exitCode !== null || child.signalCode !== null;
	if (leaderGone) {
		if (endedGroups.has(child)) return;
		endedGroups.add(child);
	}
	if (process.platform !== "win32") {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			/* the group is gone already */
		}
	} else if (!leaderGone) {
		// taskkill /T walks the tree from a live parent; Windows has no group to end after the adapter exited.
		spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
	}
	if (leaderGone) return;
	try {
		child.kill("SIGKILL");
	} catch {
		/* already gone */
	}
}

/**
 * @typedef {{ command:string, args?:string[], env?:Record<string,string>, cwd?:string }} LaunchSpec
 */
export class AcpClient extends EventEmitter {
	/**
	 * @param {LaunchSpec} spec
	 * @param {{ requestTimeoutMs?:number, spawnImpl?:typeof spawn, clientInfo?:{name:string,version:string} }} [opts]
	 */
	constructor(spec, { requestTimeoutMs = 60_000, spawnImpl = spawn, clientInfo = { name: "dsh-mobile-remote", version: "0" } } = {}) {
		super();
		this.spec = spec;
		this.requestTimeoutMs = requestTimeoutMs;
		this.clientInfo = clientInfo;
		this.pending = new Map();
		this.handlers = new Map();
		this.nextId = 1;
		this.stderrTail = "";
		this.exited = false;
		this.exitCode = null;
		this.info = null;
		const plan = spawnPlan(spec.command, spec.args ?? []);
		this.child = spawnImpl(plan.command, plan.args, {
			env: spec.env ?? process.env,
			cwd: spec.cwd,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			// Own process group on POSIX, so kill() also ends what the adapter started (the agent binary under it).
			detached: process.platform !== "win32",
			// A .cmd/.bat shim on Windows (npm's `claude.cmd`) needs a shell, with plain arguments only (spawnPlan).
			shell: plan.shell,
		});
		this.pid = this.child.pid;
		this.exitedPromise = new Promise((resolve) => {
			const done = (code, signal) => {
				if (this.exited) return;
				this.exited = true;
				if (process.platform !== "win32") killProcessTree(this.child); // what the adapter left in its group (audit 12-02)
				this.exitCode = code ?? signal ?? null;
				const err = new AcpError(`agent exited (${this.exitCode})`, { code: "exited" });
				for (const p of this.pending.values()) p.reject(err);
				this.pending.clear();
				this.emit("exit", this.exitCode);
				resolve(this.exitCode);
			};
			this.child.once("exit", done);
			this.child.once("error", (e) => done(e.code ?? "spawn-failed"));
		});
		this.child.stderr?.setEncoding("utf8");
		this.child.stderr?.on("data", (d) => {
			this.stderrTail = (this.stderrTail + d).slice(-STDERR_KEEP);
		});
		this.child.stdin?.on("error", () => {}); // EPIPE after the agent died: the exit handler reports it
		// The unfinished line, in pieces: each chunk is searched once for its newline (audit F10: searching the whole
		// buffer on every chunk was quadratic for a long line, such as a replayed image).
		let parts = [];
		let partBytes = 0;
		let lineRefused = false;
		const refuseLine = () => {
			parts = [];
			partBytes = 0;
			lineRefused = true;
			this.kill();
		};
		this.child.stdout?.setEncoding("utf8");
		this.child.stdout?.on("data", (d) => {
			if (lineRefused) return;
			let from = 0;
			let i;
			while ((i = d.indexOf("\n", from)) >= 0) {
				const piece = d.slice(from, i);
				// Check before joining or parsing, including the piece that ends the line. UTF-8 bytes,
				// rather than JS characters, keep non-ASCII output within the same memory budget.
				if (partBytes + Buffer.byteLength(piece, "utf8") > MAX_LINE) {
					refuseLine();
					return;
				}
				const line = (partBytes ? parts.join("") + piece : piece).trim();
				parts = [];
				partBytes = 0;
				from = i + 1;
				if (line === "") continue;
				let msg;
				try {
					msg = JSON.parse(line);
				} catch {
					continue; // not JSON-RPC (a stray console.log): ignored, never echoed anywhere
				}
				this.#dispatch(msg);
			}
			if (from < d.length) {
				const piece = from === 0 ? d : d.slice(from);
				partBytes += Buffer.byteLength(piece, "utf8");
				if (partBytes > MAX_LINE) {
					refuseLine();
					return;
				}
				parts.push(piece);
			}
		});
	}

	#send(msg) {
		if (this.exited || !this.child.stdin?.writable) return false;
		this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
		return true;
	}

	/** Handle the agent's requests to us (`session/request_permission`, `fs/*` …). The handler's value is the result. */
	handle(method, fn) {
		this.handlers.set(method, fn);
		return this;
	}

	async #dispatch(msg) {
		if (typeof msg !== "object" || msg === null) return;
		if (typeof msg.method === "string" && msg.id !== undefined && msg.id !== null) {
			const fn = this.handlers.get(msg.method);
			if (!fn) {
				this.#send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
				return;
			}
			try {
				const result = await fn(msg.params ?? {}, msg);
				this.#send({ id: msg.id, result: result ?? null });
			} catch (err) {
				this.#send({ id: msg.id, error: { code: typeof err?.code === "number" ? err.code : -32603, message: String(err?.message ?? "error") } });
			}
			return;
		}
		if (typeof msg.method === "string") {
			// A listener that throws on a malformed update must not become an unhandled rejection: that ends the host.
			if (msg.method === "session/update") {
				try {
					this.emit("update", msg.params ?? {});
				} catch (err) {
					this.emit("bad-update", err);
				}
			}
			return;
		}
		const p = this.pending.get(msg.id);
		if (!p) return;
		this.pending.delete(msg.id);
		if (msg.error) p.reject(new AcpError(String(msg.error.message ?? "error"), { code: msg.error.code, data: msg.error.data, method: p.method }));
		else p.resolve(msg.result);
	}

	/** Send a request; rejects with AcpError on an error answer, a timeout (`code: "timeout"`) or the agent exiting. */
	request(method, params, timeoutMs = this.requestTimeoutMs) {
		if (this.exited) return Promise.reject(new AcpError(`agent exited (${this.exitCode})`, { code: "exited", method }));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = timeoutMs > 0
				? setTimeout(() => {
					this.pending.delete(id);
					reject(new AcpError(`timeout: ${method}`, { code: "timeout", method }));
				}, timeoutMs)
				: null;
			timer?.unref?.();
			this.pending.set(id, {
				method,
				resolve: (v) => {
					if (timer) clearTimeout(timer);
					resolve(v);
				},
				reject: (e) => {
					if (timer) clearTimeout(timer);
					reject(e);
				},
			});
			if (!this.#send({ id, method, params })) {
				this.pending.delete(id);
				if (timer) clearTimeout(timer);
				reject(new AcpError(`agent exited (${this.exitCode})`, { code: "exited", method }));
			}
		});
	}

	notify(method, params) {
		return this.#send({ method, params });
	}

	async initialize({ timeoutMs = 20_000, capabilities } = {}) {
		const result = await this.request("initialize", {
			protocolVersion: ACP_PROTOCOL_VERSION,
			// We read and write no files for the agent and run no terminals: the agent uses its own tools.
			clientCapabilities: capabilities ?? { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: this.clientInfo,
		}, timeoutMs);
		this.info = result ?? {};
		return this.info;
	}

	newSession(params, timeoutMs) {
		return this.request("session/new", { mcpServers: [], ...params }, timeoutMs);
	}
	loadSession(params, timeoutMs) {
		return this.request("session/load", { mcpServers: [], ...params }, timeoutMs);
	}
	listSessions(params = {}, timeoutMs) {
		return this.request("session/list", params, timeoutMs);
	}
	/** A prompt runs as long as the turn: no timeout by default (cancel ends it). */
	prompt(sessionId, prompt, timeoutMs = 0) {
		return this.request("session/prompt", { sessionId, prompt }, timeoutMs);
	}
	cancel(sessionId) {
		return this.notify("session/cancel", { sessionId });
	}
	setConfigOption(sessionId, configId, value, timeoutMs) {
		return this.request("session/set_config_option", { sessionId, configId, value }, timeoutMs);
	}

	/** Force the process down at once (switch turned off, device revoked); its group too, if the adapter exited first. */
	kill() {
		killProcessTree(this.child);
	}

	/** Close stdin and give the agent `graceMs` to exit by itself, then kill it. */
	async close(graceMs = 2_000) {
		if (this.exited) return this.exitCode;
		try {
			this.child.stdin?.end();
		} catch {
			/* gone */
		}
		const t = setTimeout(() => this.kill(), graceMs);
		t.unref?.();
		await this.exitedPromise;
		clearTimeout(t);
		return this.exitCode;
	}
}
