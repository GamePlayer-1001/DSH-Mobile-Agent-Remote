/**
 * Custom ACP agents (T-405): an agent the user adds on this computer by its own command, next to the registry's
 * (lib/acp/registry.js) and the built-in ones.
 *
 * The command is a command line on this computer, so it is entered only here: `dsh-mobile-agents custom add`
 * (lib/acp/custom-agents-cli.js), which asks on the computer's own terminal. The phone sees a custom agent and turns
 * its "connect" switch on or off (lib/acp/switches.js, off by default, D23); no route, no paired device and no agent
 * the Hub started can add one or change its command:
 *   - the plugin only reads `~/.dsh/acp/custom-agents.json`; the writer (custom-agents-write.js) is imported by the
 *     command line alone (test/acp-custom-agents.test.mjs checks the imports), and the DSH home is a protected
 *     folder for the phone's file routes (lib/protected-paths.js);
 *   - the command line refuses to write without a yes typed on a terminal, and when it runs under an agent the Hub
 *     started (`HUB_AGENT_ENV`, set on every agent it starts: lib/acp/agents.js);
 *   - the file is used only when it is a plain file (not a link) owned by this user, and neither it nor its folder
 *     can be written by anyone else (POSIX); otherwise there is no custom agent at all;
 *   - each entry: an id `custom-…` (never a registry id or DSH's), an absolute path to an executable file whose name,
 *     before and after resolving links, is not a shell or an interpreter (the registry's rule, `isRefusedCommand`),
 *     and plain string arguments. Nothing else is taken: no environment, no working folder.
 * A new or changed command starts with "connect" off again (the command line turns it off).
 */
import { accessSync, constants as fsConstants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isRefusedCommand } from "./registry.js";

export const CUSTOM_FILE = "custom-agents.json";
export const customAgentsFile = (dir) => join(dir, CUSTOM_FILE);
/** A custom agent's id: always `custom-` and a short slug, so it can never take a registry id or DSH's. */
export const CUSTOM_ID = /^custom-[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
/** Set in the environment of every agent the Hub starts; the command line refuses to write when it sees it. */
export const HUB_AGENT_ENV = "DSH_MOBILE_AGENT_HUB";
export const MAX_CUSTOM_AGENTS = 20;
const MAX_ARGS = 32;
const MAX_ARG = 400;
const MAX_NAME = 60;
const MAX_FILE_BYTES = 64 * 1024;

/** The shown name: printable, trimmed, at most 60 characters; null when nothing is left. */
export function cleanName(name) {
	if (typeof name !== "string") return null;
	const s = name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
	return s === "" ? null : s;
}

const baseOf = (p) => String(p).split(/[\\/]/).pop();

/**
 * Is `command` something we may start as a custom agent? `null` when it is, else the reason. Checked when the
 * command line writes it, when the plugin reads it and again just before each start.
 */
export function commandProblem(command, { platform = process.platform } = {}) {
	if (typeof command !== "string" || command === "" || command.length > 1024 || command.includes("\u0000")) return "bad-command";
	if (!isAbsolute(command)) return "not-absolute";
	if (isRefusedCommand(baseOf(command))) return "refused-command";
	let real;
	try {
		real = realpathSync(command);
	} catch {
		return "not-found";
	}
	if (isRefusedCommand(baseOf(real))) return "refused-command";
	try {
		if (!statSync(real).isFile()) return "not-a-file";
		if (platform !== "win32") accessSync(real, fsConstants.X_OK);
	} catch {
		return "not-executable";
	}
	return null;
}

/** The arguments, or null when they are not a short list of plain strings. */
export function cleanArgs(args) {
	if (args === undefined) return [];
	if (!Array.isArray(args) || args.length > MAX_ARGS) return null;
	return args.every((a) => typeof a === "string" && a.length <= MAX_ARG && !a.includes("\u0000")) ? [...args] : null;
}

/** One stored entry checked; `{ agent }` or `{ reason }`. */
export function checkEntry(raw, opts = {}) {
	const id = typeof raw?.id === "string" ? raw.id : "";
	if (!CUSTOM_ID.test(id)) return { id, reason: "bad-id" };
	const name = cleanName(raw.name) ?? id;
	const args = cleanArgs(raw.args);
	if (!args) return { id, reason: "bad-args" };
	const problem = commandProblem(raw.command, opts);
	if (problem) return { id, reason: problem };
	return { id, agent: { id, name, command: raw.command, args } };
}

/** Why the file must not be used (someone else could have written it), or null. POSIX only. */
function fileProblem(file, dir, uid) {
	let st;
	try {
		st = lstatSync(file);
	} catch {
		return "missing";
	}
	if (!st.isFile()) return "not-a-file"; // a link is not followed
	if (process.platform === "win32") return null;
	if (st.size > MAX_FILE_BYTES) return "too-big";
	if (st.uid !== uid) return "not-owned";
	if (st.mode & 0o022) return "file-writable-by-others";
	try {
		const d = statSync(dir);
		if (d.uid !== uid) return "not-owned";
		if (d.mode & 0o022) return "folder-writable-by-others";
	} catch {
		return "missing";
	}
	return null;
}

/**
 * The custom agents in `dir` (`~/.dsh/acp`). Never throws. `problem`: why the whole file was not used (null when it
 * was, or when there is none); `refused`: entries left out, with the reason.
 * @returns {{ agents: {id:string, name:string, command:string, args:string[]}[], refused: {id:string, reason:string}[], problem: string|null }}
 */
export function readCustomAgents({ dir, uid = process.getuid?.() ?? -1, platform = process.platform } = {}) {
	const file = customAgentsFile(dir);
	const problem = fileProblem(file, dir, uid);
	if (problem === "missing") return { agents: [], refused: [], problem: null };
	if (problem) return { agents: [], refused: [], problem };
	let doc;
	try {
		doc = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return { agents: [], refused: [], problem: "unreadable" };
	}
	if (doc?.v !== 1 || !Array.isArray(doc.agents)) return { agents: [], refused: [], problem: "unreadable" };
	const agents = [];
	const refused = [];
	const seen = new Set();
	for (const raw of doc.agents.slice(0, MAX_CUSTOM_AGENTS)) {
		const r = checkEntry(raw, { platform });
		if (r.agent && seen.has(r.id)) refused.push({ id: r.id, reason: "duplicate" });
		else if (r.agent) {
			seen.add(r.id);
			agents.push(r.agent);
		} else refused.push({ id: r.id, reason: r.reason });
	}
	return { agents, refused, problem: null };
}

/** The file's change stamp (0 when there is none): the catalog re-reads the agents when it moves. */
export function customAgentsStamp(dir) {
	try {
		const st = lstatSync(customAgentsFile(dir));
		return `${st.mtimeMs}:${st.size}:${st.ino}`;
	} catch {
		return "0";
	}
}

/** A custom agent in the catalog's shape (lib/acp/registry.js `matchInstalled`). */
export function asCatalogEntry(a) {
	return {
		id: a.id, name: a.name, version: "", description: "", adapter: false, custom: true,
		commandName: baseOf(a.command), commandPath: a.command, launch: { args: [...a.args], env: {} },
	};
}
