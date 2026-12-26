/**
 * 协同 (T-390): what each seat may do, chosen per seat by the user when the group is made and changeable later; the
 * default is the most conservative (design §7.1, D34, D43). Enforced here on the computer by the folder a seat's
 * session opens in and the mode it gets; the phone only shows the names.
 *
 *   level           cwd                       Claude    Codex             Antigravity   DSH
 *   read-only       an empty scratch folder   plan      read-only         plan          its asking approvals, scratch folder
 *   project-read    the group's folder        plan      not offered (*)   plan          not offered
 *   project-write   the group's folder        default   workspace-write   default       its asking approvals
 *   branch-write    (H2) talks like project-read (Codex and DSH: like read-only); its TASKS run in their own git
 *                   worktree on their own branch (./branches.js) in the project-write mode. Any number of seats may
 *                   have it: no two of them write in the same folder.
 *
 * (*) Codex's read-only sandbox reads the whole disk (lib/acp/roundtable.js audit 2026-12-02), so "may read only the
 * project" is not a boundary it keeps. Every mode here is one that asks the phone (lib/acp/hub.js PHONE_MODES); the
 * full-auto modes (T-241) are never offered in a group. "project-write" goes to at most one seat at a time in H1: two
 * seats writing in one folder step on each other. Another ACP agent (no measured modes) gets read-only only, in a
 * scratch folder, and keeps its own mode (every approval it asks for goes to the phone).
 *
 * DSH has no per-conversation tool switch the plugin can set, so a DSH seat at read-only is a DSH conversation in the
 * scratch folder with DSH's own approvals (writes ask the phone); its Team mode is off (owner Q4).
 */
import { mkdtempSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isProtectedPath } from "../../protected-paths.js";
import { DSH_AGENT_ID } from "../switches.js";

export const SAFEST = "read-only";
export const LEVEL_NAMES = Object.freeze(["read-only", "project-read", "branch-write", "project-write"]);
const LEVELS = Object.freeze({
	[DSH_AGENT_ID]: ["read-only", "branch-write", "project-write"],
	"claude-acp": ["read-only", "project-read", "branch-write", "project-write"],
	"codex-acp": ["read-only", "branch-write", "project-write"],
	"antigravity-acp": ["read-only", "project-read", "branch-write", "project-write"],
});
const MODES = Object.freeze({
	"claude-acp": { "read-only": "plan", "project-read": "plan", "project-write": "default" },
	"codex-acp": { "read-only": "read-only", "project-write": "workspace-write" },
	"antigravity-acp": { "read-only": "plan", "project-read": "plan", "project-write": "default" },
});

/** The levels [agentId] may take in a group, safest first. */
export const levelsOf = (agentId) => (Object.hasOwn(LEVELS, agentId) ? LEVELS[agentId] : [SAFEST]);
/**
 * The level a seat TALKS at: branch-write discusses read-only (in the project where the agent can be kept to reading
 * it, else in a scratch folder); its writing happens only in its tasks' worktrees.
 */
export const talkLevel = (agentId, level) => (level !== "branch-write" ? level : levelsOf(agentId).includes("project-read") ? "project-read" : "read-only");
/** The asking mode a seat's discussion session gets, or undefined (the agent keeps its own: DSH, an unmeasured agent). */
export const modeFor = (agentId, level) => (Object.hasOwn(MODES, agentId) ? MODES[agentId][talkLevel(agentId, level)] : undefined);
/** The asking mode of a task's session (in its own worktree). */
export const taskModeFor = (agentId) => (Object.hasOwn(MODES, agentId) ? MODES[agentId]["project-write"] : undefined);
export const usesFolder = (level) => level === "project-read" || level === "project-write" || level === "branch-write";

const problem = (code, status = 400) => Object.assign(new Error(code), { code, status });

/** An absolute, existing, unprotected folder (its real path); anything else is `folder-invalid`. */
export function projectFolder(cwd) {
	try {
		if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0") || isProtectedPath(cwd)) throw 0;
		const real = realpathSync(cwd);
		if (!statSync(real).isDirectory() || isProtectedPath(real)) throw 0;
		return real;
	} catch {
		throw problem("folder-invalid");
	}
}

/** What the phone asked for one seat: nothing is the safest level; a level the agent does not take is refused. */
export function levelOf(agentId, permission) {
	if (permission == null) return SAFEST;
	const level = typeof permission === "string" ? permission : permission?.level;
	if (!LEVEL_NAMES.includes(level) || !levelsOf(agentId).includes(level)) throw problem("level-not-offered");
	return level;
}

/** A fresh empty folder for a read-only seat (nothing of the user's is in it). */
export const scratchFolder = () => realpathSync(mkdtempSync(join(tmpdir(), "dsh-collab-")));

/** Checks one whole seat list: at most one seat writes, and a folder exists when a seat needs it. */
export function checkSeats(seats, folder) {
	if (seats.filter((s) => s.permission.level === "project-write").length > 1) throw problem("one-writer-only", 409);
	if (seats.some((s) => usesFolder(s.permission.level)) && !folder) throw problem("folder-required");
}
