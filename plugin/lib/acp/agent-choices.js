/**
 * What the user chose for each agent, kept across a restart of the plugin and of the app (T-95 (b), owner D79,
 * 2026-12-06). This computer is the source of truth; the phone keeps only a cache. Stored the D42 way: one file,
 * `<acp dir>/agent-choices.json`, folder 0700, file 0600, written atomically. Permission names and folder paths only:
 * never a key, a token, a prompt or anything from a conversation.
 *
 *   hub        agent -> { mode, cwd }: the permission mode and project folder of the agent's last new session
 *   sessions   Hub session id -> mode: the mode the phone last set for that session, applied again when it reopens
 *              (before this a Codex session set to `read-only` came back in `workspace-write`)
 *   discussion { level, cwd }: the last team discussion's mode and this computer's folder for it
 *   grants     `${host computer}:${agent}` -> { level, cwd, expires }: what the phone let an agent here do for a
 *              discussion hosted elsewhere (lib/acp/roundtable.js), until it expires
 *
 * Never raise: everything read back is checked again by its user (`phoneMayUseMode`, the agent's levels, the folder
 * rules), and a folder that is gone or now protected is dropped with `folderGone`, so the caller falls back to the
 * most cautious default and the phone says why. A damaged or foreign file reads as empty.
 */
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isProtectedPath } from "../protected-paths.js";
import { AGENT_ID } from "./switches.js";

const MAX_BYTES = 256 * 1024;
const MAX_AGENTS = 64;
const MAX_SESSIONS = 200;
const MAX_GRANTS = 64;
const LEVELS = new Set(["read-only", "project-read", "project-write"]);
const MODE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SESSION = /^acp:[a-z0-9][a-z0-9._-]{0,79}:[^\s]{1,300}$/i;
const GRANT = /^[0-9a-f]{16}:[a-z0-9][a-z0-9._-]{0,79}$/i;
const isPath = (v) => typeof v === "string" && v.length <= 4096 && isAbsolute(v) && !v.includes("\0");

/** [cwd] as an existing, unprotected folder (its real path), or null. */
export function usableFolder(cwd) {
	try {
		if (!isPath(cwd) || isProtectedPath(cwd)) return null;
		const real = realpathSync(cwd);
		return statSync(real).isDirectory() && !isProtectedPath(real) ? real : null;
	} catch {
		return null;
	}
}

function clean(raw) {
	const out = { hub: {}, sessions: {}, discussion: null, grants: {} };
	if (raw?.v !== 1) return out;
	for (const [id, c] of Object.entries(raw.hub ?? {}).slice(-MAX_AGENTS)) {
		if (!AGENT_ID.test(id) || !c || typeof c !== "object") continue;
		const v = { ...MODE.test(c.mode ?? "") ? { mode: c.mode } : {}, ...isPath(c.cwd) ? { cwd: c.cwd } : {} };
		if (v.mode || v.cwd) out.hub[id] = v;
	}
	for (const [id, mode] of Object.entries(raw.sessions ?? {}).slice(-MAX_SESSIONS)) if (SESSION.test(id) && MODE.test(mode ?? "")) out.sessions[id] = mode;
	const d = raw.discussion;
	if (d && LEVELS.has(d.level)) out.discussion = { level: d.level, ...isPath(d.cwd) ? { cwd: d.cwd } : {} };
	for (const [key, g] of Object.entries(raw.grants ?? {}).slice(-MAX_GRANTS)) {
		if (GRANT.test(key) && LEVELS.has(g?.level) && g.level !== "read-only" && isPath(g.cwd) && Number.isFinite(g.expires)) out.grants[key] = { level: g.level, cwd: g.cwd, expires: g.expires };
	}
	return out;
}

/** Keeps [map] within [max] entries, the newest last (a re-set entry moves to the end). */
function put(map, key, value, max) {
	delete map[key];
	if (value !== undefined) map[key] = value;
	const keys = Object.keys(map);
	for (const k of keys.slice(0, Math.max(0, keys.length - max))) delete map[k];
}

export function createAgentChoices(dir, { now = Date.now } = {}) {
	const file = join(dir, "agent-choices.json");
	let data;
	try {
		data = statSync(file).size > MAX_BYTES ? clean(null) : clean(JSON.parse(readFileSync(file, "utf8")));
	} catch {
		data = clean(null);
	}
	/** Writes the file; false when it could not be written (the copy in memory still works until a restart). */
	function save() {
		const tmp = `${file}.${process.pid}.tmp`;
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			writeFileSync(tmp, `${JSON.stringify({ v: 1, ...data })}\n`, { mode: 0o600 });
			renameSync(tmp, file);
			try {
				chmodSync(file, 0o600);
			} catch {
				/* Windows */
			}
			return true;
		} catch {
			try { rmSync(tmp, { force: true }); } catch {}
			return false;
		}
	}
	/** `{ cwd }` when [cwd] can still be used, `{ folderGone: true }` when it was stored but cannot, else `{}`. */
	const folderOf = (cwd) => {
		if (!cwd) return {};
		const real = usableFolder(cwd);
		return real ? { cwd: real } : { folderGone: true };
	};
	return {
		file,
		/** The last new-session choice for [agentId]: `{ mode?, cwd?, folderGone? }` (mode checked by [modeOk]), or null. */
		hubChoice(agentId, modeOk = () => true) {
			const c = Object.hasOwn(data.hub, agentId) ? data.hub[agentId] : null;
			if (!c) return null;
			const out = { ...c.mode && modeOk(c.mode) ? { mode: c.mode } : {}, ...folderOf(c.cwd) };
			return Object.keys(out).length ? out : null;
		},
		/** Remembers what the user chose for [agentId]'s new sessions; a missing field keeps the stored one. */
		rememberHub(agentId, { mode, cwd } = {}) {
			if (!AGENT_ID.test(String(agentId ?? ""))) return false;
			const c = { ...data.hub[agentId] ?? {} };
			if (MODE.test(mode ?? "")) c.mode = mode;
			if (isPath(cwd)) c.cwd = cwd;
			if (JSON.stringify(c) === JSON.stringify(data.hub[agentId] ?? {})) return true;
			put(data.hub, agentId, c, MAX_AGENTS);
			return save();
		},
		/** The mode the phone last set for Hub session [sessionId], or null. */
		sessionMode: (sessionId) => Object.hasOwn(data.sessions, sessionId) ? data.sessions[sessionId] : null,
		rememberSession(sessionId, mode) {
			if (!SESSION.test(String(sessionId ?? "")) || !MODE.test(mode ?? "")) return false;
			if (data.sessions[sessionId] === mode) return true;
			put(data.sessions, sessionId, mode, MAX_SESSIONS);
			return save();
		},
		/** The last discussion choice: `{ level, cwd?, folderGone? }` (`level` is read-only when the folder is gone), or null. */
		discussionChoice() {
			const d = data.discussion;
			if (!d) return null;
			const folder = folderOf(d.cwd);
			if (folder.folderGone || d.level !== "read-only" && !folder.cwd) return { level: "read-only", ...folder.folderGone ? { folderGone: true } : {} };
			return { level: d.level, ...folder };
		},
		rememberDiscussion(level, cwd) {
			if (!LEVELS.has(level)) return false;
			const prev = data.discussion;
			const next = { level, ...isPath(cwd) ? { cwd } : prev?.cwd ? { cwd: prev.cwd } : {} };
			if (JSON.stringify(prev) === JSON.stringify(next)) return true;
			data.discussion = next;
			return save();
		},
		/** The grants still in force: [key, { level, cwd }] (expired ones and those whose folder is gone are left out). */
		grants() {
			const t = now();
			return Object.entries(data.grants).filter(([, g]) => g.expires > t).map(([key, g]) => [key, { ...g, cwd: usableFolder(g.cwd) }]).filter(([, g]) => g.cwd);
		},
		/** Saves a grant ([grant] null: taken back). */
		setGrant(key, grant) {
			if (!GRANT.test(String(key ?? ""))) return false;
			if (!grant && !Object.hasOwn(data.grants, key)) return true;
			const value = grant && LEVELS.has(grant.level) && grant.level !== "read-only" && isPath(grant.cwd) && Number.isFinite(grant.expires)
				? { level: grant.level, cwd: grant.cwd, expires: grant.expires } : undefined;
			const t = now();
			for (const [k, g] of Object.entries(data.grants)) if (g.expires <= t) delete data.grants[k];
			put(data.grants, key, value, MAX_GRANTS);
			return save();
		},
	};
}
