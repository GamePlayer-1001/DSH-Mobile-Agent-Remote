/**
 * The command line of the outside endpoint (T-317), part of `dsh-mobile-agents` (lib/acp/cli.js).
 *
 * At the computer, to turn it on and manage connections (writes <acp dir>/outside.json; a running plugin follows
 * within half a second):
 *   dsh-mobile-agents outside status
 *   dsh-mobile-agents outside on [--port N]        listen on 127.0.0.1:N (default 47317)
 *   dsh-mobile-agents outside off                  no listener at all
 *   dsh-mobile-agents outside add <name> --level read|send|start    prints the token once
 *   dsh-mobile-agents outside cut <id>             the token stops working at once
 *
 * As a client of a running plugin (after T3's `t3 thread start/send --wait`); the token comes from
 * `$DSH_AGENTS_TOKEN` (or `--token`, which other users of the computer may see in the process list), the address
 * from `$DSH_AGENTS_URL`, `--url`, or the port in outside.json:
 *   dsh-mobile-agents thread agents
 *   dsh-mobile-agents thread list <agent> [--cwd DIR]
 *   dsh-mobile-agents thread start <agent> --cwd DIR [--mode M] [--wait] <text…>
 *   dsh-mobile-agents thread send <sessionId> [--cwd DIR] [--wait] <text…>
 *   dsh-mobile-agents thread read <sessionId> [--cwd DIR]
 *   dsh-mobile-agents thread wait <sessionId>
 * With --wait (and `wait`) it waits for the turn to end and prints the agent's reply on stdout; the session id and
 * the state go to stderr. Exit codes: 0 done, 3 the agent waits for an approval or an answer (on the phone),
 * 1 failed or the session ended, 2 usage.
 */
import { LEVELS, MCP_PATH, OutsideStore } from "./outside-store.js";

export const OUTSIDE_USAGE = "usage: dsh-mobile-agents outside status | on [--port N] | off | add <name> --level read|send|start | cut <id>";
export const THREAD_USAGE = "usage: dsh-mobile-agents thread agents | list <agent> [--cwd DIR] | start <agent> --cwd DIR [--mode M] [--wait] <text…> | send <sessionId> [--cwd DIR] [--wait] <text…> | read <sessionId> [--cwd DIR] | wait <sessionId>";

/** `--name value` flags and `--wait`; `--` ends the flags. */
function parseFlags(args, valued) {
	const flags = {};
	const rest = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--") {
			rest.push(...args.slice(i + 1));
			break;
		}
		if (a === "--wait" || a === "--json") flags[a.slice(2)] = true;
		else if (a.startsWith("--") && valued.includes(a.slice(2))) {
			if (i + 1 >= args.length) return null;
			flags[a.slice(2)] = args[++i];
		} else if (a.startsWith("--")) return null;
		else rest.push(a);
	}
	return { flags, rest };
}

export function outsideCommand(argv, { dir, out, err }) {
	const store = new OutsideStore({ dir });
	const [cmd, ...more] = argv;
	const p = parseFlags(more, ["port", "level"]);
	if (!p) return err(OUTSIDE_USAGE), 2;
	const show = () => {
		out(`outside access: ${store.enabled ? "on" : "off"}, 127.0.0.1:${store.port}${MCP_PATH}`);
		for (const c of store.list()) out(`${c.id}  ${c.level.padEnd(5)}  ${c.name}`);
	};
	if (cmd === "status" && p.rest.length === 0) return show(), 0;
	if ((cmd === "on" || cmd === "off") && p.rest.length === 0) {
		const port = p.flags.port === undefined ? undefined : Number(p.flags.port);
		if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return err("--port must be 1-65535"), 2;
		store.setEnabled(cmd === "on", port);
		show();
		return 0;
	}
	if (cmd === "add" && p.rest.length === 1) {
		if (!LEVELS.includes(p.flags.level)) return err(`--level must be one of: ${LEVELS.join(", ")}`), 2;
		try {
			const { connection, token } = store.add(p.rest[0], p.flags.level);
			out(`connection ${connection.id} (${connection.level}) added: ${connection.name}`);
			out(`token (shown only now): ${token}`);
			out(`MCP: claude mcp add --transport http dsh-agents http://127.0.0.1:${store.port}${MCP_PATH} --header "Authorization: Bearer ${token}"`);
			if (!store.enabled) out("outside access is off: turn it on with `dsh-mobile-agents outside on`");
			return 0;
		} catch (e) {
			return err(e.message), 1;
		}
	}
	if (cmd === "cut" && p.rest.length === 1) {
		if (!store.cut(p.rest[0])) return err(`no connection "${p.rest[0]}"`), 1;
		out(`connection ${p.rest[0]} cut`);
		return 0;
	}
	err(OUTSIDE_USAGE);
	return 2;
}

/** One MCP tool call over HTTP; answers the tool's structured result, throws with the tool's or the server's error. */
export function mcpCaller({ url, token, fetchImpl = globalThis.fetch }) {
	let seq = 0;
	return async (name, args) => {
		let res;
		try {
			res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args } }) });
		} catch (e) {
			throw new Error(`cannot reach ${url} (is outside access on, and DSH running?): ${e?.cause?.code ?? e?.message ?? e}`);
		}
		const body = await res.json().catch(() => null);
		if (res.status === 401) throw new Error("the token was refused (cut, mistyped, or outside access is off)");
		if (res.status !== 200) throw new Error(`HTTP ${res.status}${body?.error ? ` ${typeof body.error === "string" ? body.error : body.error.message}` : ""}`);
		if (body?.error) throw new Error(body.error.message);
		const r = body?.result;
		if (r?.isError) throw new Error(r.content?.map((c) => c.text).join("") || "failed");
		return r?.structuredContent ?? JSON.parse(r?.content?.[0]?.text ?? "null");
	};
}

export async function threadCommand(argv, { dir, out, err, env = process.env, fetchImpl }) {
	const [cmd, ...more] = argv;
	const p = parseFlags(more, ["cwd", "mode", "url", "token"]);
	if (!p) return err(THREAD_USAGE), 2;
	const { flags, rest } = p;
	const token = flags.token ?? env.DSH_AGENTS_TOKEN;
	if (!token) return err("no token: set DSH_AGENTS_TOKEN (from `dsh-mobile-agents outside add`)"), 2;
	const url = flags.url ?? env.DSH_AGENTS_URL ?? `http://127.0.0.1:${new OutsideStore({ dir }).port}${MCP_PATH}`;
	const call = mcpCaller({ url, token, fetchImpl });
	const cwd = flags.cwd ? { cwd: flags.cwd } : {};
	const text = rest.slice(1).join(" ");

	/** Wait for the turn after `afterTurn`, a call at a time (each at most 240 s on the server). */
	const waitDone = async (sessionId, afterTurn) => {
		for (;;) {
			const w = await call("thread_wait", { sessionId, ...(afterTurn === undefined ? {} : { afterTurn }) });
			if (w.state === "running") continue;
			if (w.reply) out(w.reply);
			err(`state: ${w.state}${w.turn ? ` (turn ${w.turn})` : ""}`);
			for (const a of w.approvals ?? []) err(`waiting for approval on the phone: ${a.tool} ${a.reason}`.trim());
			for (const q of w.questions ?? []) err(`waiting for an answer: ${q.questionId}`);
			return w.state === "idle" ? 0 : w.state.startsWith("waiting") ? 3 : 1;
		}
	};
	try {
		if (cmd === "agents" && rest.length === 0) {
			for (const a of (await call("agents_list", {})).agents) out(`${a.id.padEnd(22)} ${a.name}${a.state ? `  (${a.state})` : ""}`);
			return 0;
		}
		if (cmd === "list" && rest.length === 1) {
			for (const s of (await call("threads_list", { agent: rest[0], ...cwd })).sessions) out(`${s.id}  ${s.title ?? ""}`.trimEnd());
			return 0;
		}
		if (cmd === "start" && rest.length >= 1 && flags.cwd) {
			const r = await call("thread_start", { agent: rest[0], cwd: flags.cwd, ...(text ? { text } : {}), ...(flags.mode ? { mode: flags.mode } : {}) });
			err(`session: ${r.sessionId}`);
			if (!flags.wait || !r.turn) return out(r.sessionId), 0;
			return await waitDone(r.sessionId, r.turn - 1);
		}
		if (cmd === "send" && rest.length >= 2) {
			const r = await call("thread_send", { sessionId: rest[0], text, ...cwd });
			if (!flags.wait) return out(`turn ${r.turn}`), 0;
			return await waitDone(rest[0], r.turn - 1);
		}
		if (cmd === "read" && rest.length === 1) {
			const r = await call("thread_read", { sessionId: rest[0], ...cwd });
			if (flags.json) return out(JSON.stringify(r)), 0;
			for (const e of r.events) {
				if (e.type === "user/message") out(`> ${e.data?.text ?? ""}`);
				else if (e.type === "assistant/message") out(e.data?.text ?? "");
				else if (e.type === "tool/call") out(`  [tool] ${e.data?.title ?? e.data?.name ?? ""}`);
			}
			err(`state: ${r.state}`);
			return 0;
		}
		if (cmd === "wait" && rest.length === 1) return await waitDone(rest[0]);
	} catch (e) {
		err(String(e?.message ?? e));
		return 1;
	}
	err(THREAD_USAGE);
	return 2;
}
