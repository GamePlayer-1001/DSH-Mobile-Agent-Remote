/**
 * Delegation between agents (T-93, plan §5.13 "委派"): the `dsh-team` MCP server the Hub injects into each of its
 * sessions, the task board, and the loopback bridge the MCP server talks to.
 *
 *   agent ──stdio MCP──► lib/acp/team-mcp.js ──loopback TCP, per-session token──► this file (in the plugin)
 *
 * Tools (named and described so that Codex's `tool_search` finds them: findings §3.2):
 *   team_agents        the coding agents on this computer allowed into the team (switch "roundtable", D23)
 *   team_delegate      start a sub-session with one of them and return its answer. Only one level deep: a delegated
 *                      session never gets this tool, and its token is refused if it calls it anyway. Every delegation
 *                      is approved on the phone (no "always allow" in this version); at most `maxDelegations` run at
 *                      once; per parent session at most MAX_PENDING_DELEGATIONS cards wait on the phone and at most
 *                      MAX_DELEGATIONS_PER_HOUR are asked in an hour (lib/acp/hub.js); one call (`POST /agents/stop-tree`)
 *                      ends the whole tree.
 *                      The call returns within DELEGATE_WAIT_MS (lib/acp/hub.js) even when the user has not answered
 *                      yet or the sub-session is still working: Codex ends an MCP call after 300 s and progress
 *                      notifications do not extend it (docs/research/acp/delegation-timeout-2026-12-04.md). The reply
 *                      then names the task, and the agent fetches the answer with
 *   team_wait          wait for a delegated task's answer (again at most DELEGATE_WAIT_MS per call). Read-only
 *                      (`readOnlyHint`): Codex asks the phone for each MCP call unless the tool says it is read-only.
 *   team_board_read    the shared task board
 *   team_board_post    add a task or change its status
 *   team_history_read  T-310: the earlier turns of the session this one took over from (a hand-off, or the parent of
 *                      a delegated task), whole, a page at a time; the hand-off block names how many it left out
 *                      (lib/acp/handoff-context.js). Read-only; a session that took over nothing gets an error.
 *
 *   notify_phone       T-356 (T-315): a notification on the user's phone, under this agent's name (lib/notify-phone.js has
 *                      the limits). Not in a read-only session, nor in one an outside connection opened (lib/acp/hub.js).
 *
 * T-373, T-375 (lib/acp/briefs.js): a delegated task reaches the sub-session as a four-block brief, and its answer, the
 * board and the earlier turns reach the asking session with a `[dsh-source]` line saying which session and agent wrote
 * them; markers an agent writes itself are escaped.
 *
 * Everything is decided here, on the computer: the token names the session (and its depth) and nothing the agent
 * sends can change that. A token dies with its session.
 *
 * The board (`~/.dsh/acp/board.json`, mode 0600) holds only a short title, a status, the agent, the session ids and
 * when it changed: never a prompt, an answer or a file. A delegated task's answer goes from one agent process to the
 * other through this process, in memory; it is never logged or written.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { socketFromTree } from "./peer-process.js";

const TEAM_SERVER_NAME = "dsh-team";
const TEAM_MCP_SCRIPT = fileURLToPath(new URL("./team-mcp.js", import.meta.url));
const BOARD_STATUSES = Object.freeze(["open", "in_progress", "done", "failed", "stopped", "reassign"]);
const MAX_TASKS = 200;
const MAX_TITLE = 120;
const MAX_LINE = 256 * 1024;
const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, n);

/** A board title: only what the agent gave as a title, never the task text (nothing said goes to disk). */
export const titleOf = (title) => clean(String(title ?? "").split("\n").find((l) => l.trim() !== "") ?? "", MAX_TITLE);

const TOOLS = [
	{
		name: "team_agents",
		description: "dsh-team: list the other coding agents (for example Claude, Codex, Gemini) on this computer that you may delegate a task or subtask to. Team, agents, delegate, hand off, who can help.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true },
	},
	{
		name: "team_delegate",
		description: "dsh-team: delegate a task or subtask to another coding agent on this computer (for example Claude or Codex; see team_agents) and get its answer back. Hand off work to a sub-agent, ask another agent for a review. The user approves each delegation on their phone. If the answer is not ready within a few minutes, you get a taskId: call team_wait with it.",
		inputSchema: {
			type: "object",
			properties: {
				agent: { type: "string", description: "agent id from team_agents" },
				task: { type: "string", description: "what the other agent should do, with all the context it needs" },
				title: { type: "string", description: "optional short title for the task board" },
				cwd: { type: "string", description: "optional absolute folder, inside this session's folder" },
				// T-373: the brief's blocks 2 to 4 (the user's own words go into block 1 by themselves). Left out: empty.
				confirmed: { type: "string", description: "optional: what the user already confirmed for this task. Leave out what was not said" },
				constraints: { type: "string", description: "optional: limits the user set (files or folders to keep to, what not to touch, how to check the work). Leave out what was not said" },
				questions: { type: "string", description: "optional: what is still open and has to be asked. Leave out what was not said" },
			},
			required: ["agent", "task"],
		},
	},
	{
		name: "team_wait",
		description: "dsh-team: wait for the answer of a task you delegated with team_delegate (give its taskId). Returns the answer, or says it is still waiting for the user's approval or still running: then call team_wait again.",
		inputSchema: { type: "object", properties: { taskId: { type: "string", description: "the taskId team_delegate returned" } }, required: ["taskId"] },
		annotations: { readOnlyHint: true },
	},
	{
		name: "team_history_read",
		description: "dsh-team: read the earlier conversation of the session you took over from (handed over, or the session that delegated your task): the user's requests, command results and replies, whole turns, oldest first. Use it when the handed-over context says turns were left out. History, previous turns, earlier context.",
		inputSchema: {
			type: "object",
			properties: {
				from: { type: "integer", description: "first turn to read, 1-based (default 1)" },
				limit: { type: "integer", description: "how many turns, at most 10 (default 10)" },
			},
		},
		annotations: { readOnlyHint: true },
	},
	{
		name: "team_board_read",
		description: "dsh-team: read the shared team task board.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true },
	},
	{
		name: "team_board_post",
		description: "dsh-team: add a task to the shared team task board, or change its status.",
		inputSchema: {
			type: "object",
			properties: {
				title: { type: "string", description: "short task title (new task)" },
				taskId: { type: "string", description: "id of an existing task to update" },
				status: { type: "string", enum: BOARD_STATUSES },
			},
		},
	},
];
/** The tools a session at this depth gets: a delegated session (depth 1) cannot delegate (nor wait for a delegation). */
const DELEGATING = new Set(["team_delegate", "team_wait"]);
/** [extra]: tools of other parts this session may use too (T-356: `notify_phone`, lib/notify-phone.js). */
export const toolsFor = (depth, extra = []) => [...TOOLS.filter((t) => depth === 0 || !DELEGATING.has(t.name)), ...extra];

/**
 * One short line after a session's first prompt (Codex hides MCP tools behind `tool_search`). After, not before: an
 * agent names a session after the start of its first message.
 */
export const hintFor = (depth, extra = []) => `\n\n[dsh-team] This session has the dsh-team tools (${toolsFor(depth, extra).map((t) => t.name).join(", ")}): the other coding agents on this computer${depth === 0 ? ", to delegate a subtask to" : ""}, and a shared task board${extra.some((t) => t.name === "notify_phone") ? "; notify_phone sends the user a notification" : ""}${extra.some((t) => t.name.startsWith("phone_")) ? "; the phone_* tools act on the user's phone, and the user approves each there" : ""}${extra.some((t) => t.name === "group_read") ? "; group_read reads earlier messages of your 协同 group" : ""}.`;
/** The hint as it comes back in a replayed user message. */
export const stripHint = (text) => String(text).replace(/\n*\[dsh-team\] This session has the dsh-team tools[^\n]*\n*$/, "");

export class TeamBoard {
	constructor({ dir, now = Date.now }) {
		this.dir = dir;
		this.file = join(dir, "board.json");
		this.now = now;
		this.tasks = [];
		this.discussions = new Map();
		this.seq = 0;
		try {
			const raw = JSON.parse(readFileSync(this.file, "utf8"));
			if (raw?.v === 1 && Array.isArray(raw.tasks)) {
				for (const entry of raw.tasks) {
					const row = this.#shape(entry);
					if (!row.id) continue;
					const run = [row.parentSessionId, row.sessionId].find((id) => /^acp:dsh:discussion-[0-9a-f-]{36}$/.test(id ?? ""));
					if (run) {
						if (!this.discussions.has(run)) this.discussions.set(run, []);
						this.discussions.get(run).push(row);
					} else this.tasks.push(row);
				}
				this.tasks = this.tasks.slice(-MAX_TASKS);
			}
		} catch {
			/* none yet, or damaged: an empty board */
		}
	}
	#shape(t) {
		return {
			id: clean(t?.id, 40), title: clean(t?.title, MAX_TITLE), status: BOARD_STATUSES.includes(t?.status) ? t.status : "open",
			agent: clean(t?.agent, 80) || null, sessionId: clean(t?.sessionId, 400) || null, parentSessionId: clean(t?.parentSessionId, 400) || null,
			updatedAt: Number(t?.updatedAt) || 0,
		};
	}
	list() {
		return this.tasks.map((t) => ({ ...t }));
	}
	discussionRows() {
		return [...this.discussions.values()].map((rows) => rows.map((row) => ({ ...row })));
	}
	/** Forget finished discussions (their rows leave `board.json` too). */
	dropDiscussions(ids) {
		let any = false;
		for (const id of ids) any = this.discussions.delete(id) || any;
		return any ? this.#save() : true;
	}
	saveDiscussion(id, rows) {
		const previous = this.discussions.get(id);
		this.discussions.set(id, rows.map((row, index) => this.#shape({
			...row, id: `d${id.slice(-36).replaceAll("-", "")}${index.toString(36)}`, updatedAt: this.now(),
		})));
		if (this.#save()) return true;
		if (previous) this.discussions.set(id, previous);
		else this.discussions.delete(id);
		return false;
	}
	get(id) {
		return this.tasks.find((t) => t.id === id) ?? null;
	}
	add(task) {
		const t = this.#shape({ ...task, id: `t${this.now().toString(36)}${(++this.seq).toString(36)}`, updatedAt: this.now() });
		this.tasks.push(t);
		while (this.tasks.length > MAX_TASKS) this.tasks.splice(Math.max(0, this.tasks.findIndex((x) => x.status !== "in_progress")), 1);
		this.#save();
		return { ...t };
	}
	update(id, change) {
		const t = this.get(id);
		if (!t) return null;
		if (BOARD_STATUSES.includes(change.status)) t.status = change.status;
		if (typeof change.title === "string" && change.title.trim()) t.title = clean(change.title, MAX_TITLE);
		if (typeof change.sessionId === "string") t.sessionId = clean(change.sessionId, 400);
		t.updatedAt = this.now();
		this.#save();
		return { ...t };
	}
	#save() {
		try {
			mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			const tmp = `${this.file}.${process.pid}.tmp`;
			writeFileSync(tmp, `${JSON.stringify({ v: 1, tasks: [...this.tasks, ...[...this.discussions.values()].flat()] })}\n`, { mode: 0o600 });
			renameSync(tmp, this.file);
			try {
				chmodSync(this.file, 0o600);
			} catch {
				/* Windows */
			}
			return true;
		} catch {
			try { rmSync(`${this.file}.${process.pid}.tmp`, { force: true }); } catch {}
			return false;
		}
	}
}

/**
 * The loopback bridge: newline-delimited JSON `{id, token, method, params}` → `{id, result}` | `{id, error}`.
 * `onCall(session, method, params)` answers; `session` is what `register` was given for that token.
 *
 * A token is answered only on a connection from the process tree of the agent it was made for (T-123): `rootPid` is
 * the agent process the plugin spawned, and the operating system names the process at the other end of the
 * connection (lib/acp/peer-process.js), which must be that process or a descendant (the MCP server the agent started).
 * Another process of the same user that reads the token file gets `unknown-session`, as for a forged token.
 * `fromTree(sock, rootPid)` is that check (tests may replace it).
 */
export function createTeamBridge({ onCall, fromTree = socketFromTree }) {
	const tokens = new Map(); // token -> { info, rootPid }
	// A token reaches the MCP server as a private file, never in its env: agents may pass `mcpServers` on a command
	// line (Claude's `--mcp-config`) that every local user can read.
	const files = new Map(); // token -> its file
	let tokenDir = null;
	const sockets = new Set();
	let server = null;
	let listening = null;
	const start = () => {
		listening ??= new Promise((resolve, reject) => {
			server = createServer((sock) => {
				sockets.add(sock);
				sock.on("close", () => sockets.delete(sock));
				sock.on("error", () => {});
				sock.setEncoding("utf8");
				let buf = "";
				// Per connection: which tokens' trees it was checked against (its peer cannot change), and the lines in
				// order, so that no call overtakes the check of the one before.
				const checked = new Map(); // token -> Promise<boolean>
				let queue = Promise.resolve();
				const handle = async (m) => {
					const reply = (body) => {
						if (!sock.destroyed) sock.write(`${JSON.stringify({ id: m?.id, ...body })}\n`);
					};
					const entry = typeof m?.token === "string" ? tokens.get(m.token) : undefined;
					let allowed = false;
					if (entry) {
						if (!checked.has(m.token)) checked.set(m.token, Promise.resolve().then(() => fromTree(sock, entry.rootPid)).catch(() => false));
						allowed = (await checked.get(m.token)) === true && tokens.get(m.token) === entry;
					}
					if (!allowed) return reply({ error: "unknown-session" });
					Promise.resolve()
						.then(() => onCall(entry.info, String(m.method ?? ""), m.params && typeof m.params === "object" ? m.params : {}))
						.then((result) => reply({ result }), (err) => reply({ error: String(err?.message ?? "error").slice(0, 500) }));
				};
				sock.on("data", (d) => {
					buf += d;
					if (buf.length > MAX_LINE) return sock.destroy();
					let i;
					while ((i = buf.indexOf("\n")) >= 0) {
						const line = buf.slice(0, i);
						buf = buf.slice(i + 1);
						let m;
						try {
							m = JSON.parse(line);
						} catch {
							return sock.destroy();
						}
						queue = queue.then(() => handle(m));
					}
				});
			});
			server.on("error", reject);
			server.listen(0, "127.0.0.1", () => resolve(server.address().port));
			server.unref();
		});
		return listening;
	};
	return {
		start,
		/**
		 * A token for this session; `info` is kept by reference (its fields may be filled in later). `rootPid`: the
		 * agent process whose tree may use it (without one, no connection may).
		 */
		register(info, { rootPid } = {}) {
			const token = randomBytes(24).toString("hex");
			tokens.set(token, { info, rootPid: Number(rootPid) });
			return token;
		},
		unregister(token) {
			tokens.delete(token);
			rmSync(files.get(token) ?? "", { force: true });
			files.delete(token);
		},
		/** The ACP `mcpServers` entry for a session (stdio: every ACP agent must support it). */
		async serverFor(token) {
			const port = await start();
			let file = files.get(token);
			if (!file) {
				tokenDir ??= mkdtempSync(join(tmpdir(), "dsh-team-")); // mode 0700
				files.set(token, (file = join(tokenDir, randomBytes(8).toString("hex"))));
				writeFileSync(file, token, { mode: 0o600 });
			}
			return {
				name: TEAM_SERVER_NAME,
				command: process.execPath,
				args: [TEAM_MCP_SCRIPT],
				env: [{ name: "DSH_TEAM_PORT", value: String(port) }, { name: "DSH_TEAM_TOKEN_FILE", value: file }, { name: "ELECTRON_RUN_AS_NODE", value: "1" }],
			};
		},
		close() {
			tokens.clear();
			files.clear();
			if (tokenDir) rmSync(tokenDir, { recursive: true, force: true });
			tokenDir = null;
			for (const s of sockets) s.destroy();
			server?.close();
			server = null;
			listening = null;
		},
	};
}

/** MCP tool result shapes. */
export const toolText = (text, isError = false) => ({ content: [{ type: "text", text: String(text) }], ...(isError ? { isError: true } : {}) });
