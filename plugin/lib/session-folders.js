/**
 * Session folders (T-192, D81): the user's own folders for this computer's sessions, kept on this computer.
 *
 * What is stored: `<state dir>/session-folders.json` (0600, written to a temporary file and renamed over the old
 * one, the D42 way) with each folder's id, name and creation time, and which folder each session id is in. No
 * titles, no paths, no keys or tokens. The phone stores nothing but a display cache (D79); it merges folders of
 * the same name from several computers into one and groups the sessions without a folder by project path itself.
 *
 * Names are the identity the phone merges on, so a computer never keeps two folders whose names differ only in
 * case: creating a name that exists returns that folder, and renaming onto an existing name merges the two.
 * Deleting a folder deletes only the folder; its sessions go back to their project group (no session is deleted).
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { defaultSessionView, patchSessionView } from "./session-view.js";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

/** Longest folder name, in characters. */
export const FOLDER_NAME_MAX = 60;
/** Most folders on one computer. */
export const MAX_FOLDERS = 200;
/** Most sessions with a folder on one computer (ids of sessions removed since stay until their folder goes). */
export const MAX_MEMBERS = 5000;
/** Most session ids one move may name. */
export const MAX_MOVE = 500;

const FOLDER_ID = /^f[0-9a-f]{12}$/;
// Session ids are DSH's own and the Agent Hub's (`acp:<agent>:<id>`): printable, no spaces, bounded.
const SESSION_ID = /^[\x21-\x7e]{1,300}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export class FolderError extends Error {
	constructor(status, code, message = code) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

/** A folder name as stored: trimmed, inner runs of spaces made one, NFC. Null when it is empty, too long or has control characters. */
export function cleanFolderName(name) {
	if (typeof name !== "string") return null;
	if (CONTROL.test(name)) return null;
	const clean = name.normalize("NFC").replace(/\s+/gu, " ").trim();
	if (clean.length === 0 || [...clean].length > FOLDER_NAME_MAX) return null;
	return clean;
}

/** The key two names are the same folder by (here and on the phone): case and width folded. */
export function folderNameKey(name) {
	return name.normalize("NFKC").toLocaleLowerCase("en-US");
}

/**
 * @param {object} options
 * @param {string} options.dir the plugin's state directory
 * @param {() => number} [options.now]
 * @param {{warn?: (msg: string) => void}} [options.logger]
 */
export function createSessionFolders({ dir, now = Date.now, logger } = {}) {
	const file = join(dir, "session-folders.json");
	let state = null;

	function load() {
		if (state) return state;
		const folders = [];
		const members = new Map();
		let raw = null;
		try {
			raw = JSON.parse(readFileSync(file, "utf8"));
		} catch (err) {
			if (err?.code !== "ENOENT") logger?.warn?.(`mobile-remote: session folders not read, starting empty: ${err?.message ?? err}`);
		}
		const seen = new Set();
		for (const f of Array.isArray(raw?.folders) ? raw.folders : []) {
			const name = cleanFolderName(f?.name);
			if (!FOLDER_ID.test(f?.id ?? "") || name === null || seen.has(folderNameKey(name)) || folders.length >= MAX_FOLDERS) continue;
			if (folders.some((o) => o.id === f.id)) continue;
			seen.add(folderNameKey(name));
			folders.push({ id: f.id, name, createdAt: Number.isFinite(f.createdAt) ? f.createdAt : 0 });
		}
		const ids = new Set(folders.map((f) => f.id));
		const m = raw?.members && typeof raw.members === "object" && !Array.isArray(raw.members) ? raw.members : {};
		for (const [sid, fid] of Object.entries(m)) {
			if (members.size >= MAX_MEMBERS) break;
			if (SESSION_ID.test(sid) && ids.has(fid)) members.set(sid, fid);
		}
		const view = raw?.view ? patchSessionView(defaultSessionView(), raw.view) : null;
		state = { folders, members, ...(view ? { view } : {}) };
		return state;
	}

	function save() {
		const s = load();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		writeFileSync(tmp, JSON.stringify({ v: 1, folders: s.folders, members: Object.fromEntries(s.members), ...(s.view ? { view: structuredClone(s.view) } : {}) }), { mode: 0o600 });
		renameSync(tmp, file);
		try { chmodSync(file, 0o600); } catch { /* not every file system has modes */ }
	}

	/** Runs [change] on the state and writes it; a failed write leaves the state as it was on disk. */
	function commit(change) {
		const s = load();
		const before = { ...s, folders: s.folders.map((f) => ({ ...f })), members: new Map(s.members) };
		let result;
		try {
			result = change(s);
		} catch (err) {
			state = before;
			throw err;
		}
		try {
			save();
		} catch (err) {
			state = before;
			logger?.warn?.(`mobile-remote: session folders not saved: ${err?.message ?? err}`);
			throw new FolderError(500, "folders-save-failed");
		}
		return result;
	}

	const byName = (s, name) => s.folders.find((f) => folderNameKey(f.name) === folderNameKey(name)) ?? null;
	const byId = (s, id) => s.folders.find((f) => f.id === id) ?? null;
	function nameOrThrow(name) {
		const clean = cleanFolderName(name);
		if (clean === null) throw new FolderError(400, "bad-folder-name", `a name is 1-${FOLDER_NAME_MAX} characters without control characters`);
		return clean;
	}
	function folderOrThrow(s, id) {
		const f = typeof id === "string" ? byId(s, id) : null;
		if (!f) throw new FolderError(404, "folder-not-found");
		return f;
	}
	function addFolder(s, name) {
		const found = byName(s, name);
		if (found) return found;
		if (s.folders.length >= MAX_FOLDERS) throw new FolderError(409, "too-many-folders");
		let id;
		do id = `f${randomBytes(6).toString("hex")}`; while (byId(s, id));
		const f = { id, name, createdAt: now() };
		s.folders.push(f);
		return f;
	}

	return {
		file,
		/** What the phone reads: every folder and which folder each session is in. */
		snapshot() {
			const s = load();
			return { v: 1, folders: s.folders.map((f) => ({ ...f })), members: Object.fromEntries(s.members), ...(s.view ? { view: structuredClone(s.view) } : {}) };
		},
		/** Patches display preferences without replacing folders or other phones' unrelated settings. */
		setView(patch) {
			return commit((s) => {
				const view = patchSessionView(s.view ?? defaultSessionView(), patch);
				if (!view) throw new FolderError(400, "bad-session-view");
				s.view = view;
			});
		},
		/** A new folder, or the folder that already has this name. */
		create(name) {
			const clean = nameOrThrow(name);
			return { ...commit((s) => addFolder(s, clean)) };
		},
		/** Renames a folder; onto the name of another folder, the two become one (the other keeps its id). */
		rename(id, name) {
			const clean = nameOrThrow(name);
			return { ...commit((s) => {
				const f = folderOrThrow(s, id);
				const other = byName(s, clean);
				if (!other || other.id === f.id) {
					f.name = clean;
					return f;
				}
				for (const [sid, fid] of s.members) if (fid === f.id) s.members.set(sid, other.id);
				s.folders = s.folders.filter((o) => o.id !== f.id);
				return other;
			}) };
		},
		/** Deletes a folder only; its sessions have no folder afterwards. */
		remove(id) {
			commit((s) => {
				const f = folderOrThrow(s, id);
				s.folders = s.folders.filter((o) => o.id !== f.id);
				for (const [sid, fid] of s.members) if (fid === f.id) s.members.delete(sid);
			});
		},
		/**
		 * Puts [sessionIds] into the folder [id], or into the folder named [name] (made when missing), or (neither)
		 * out of any folder.
		 */
		move(sessionIds, { id, name } = {}) {
			if (!Array.isArray(sessionIds) || sessionIds.length === 0 || sessionIds.length > MAX_MOVE || !sessionIds.every((x) => typeof x === "string" && SESSION_ID.test(x))) {
				throw new FolderError(400, "bad-session-ids", `1-${MAX_MOVE} session ids`);
			}
			const clean = name === undefined || name === null ? null : nameOrThrow(name);
			return commit((s) => {
				const target = id !== undefined && id !== null ? folderOrThrow(s, id) : clean !== null ? addFolder(s, clean) : null;
				if (target === null) {
					for (const sid of sessionIds) s.members.delete(sid);
					return null;
				}
				const adding = sessionIds.filter((sid) => !s.members.has(sid)).length;
				if (s.members.size + adding > MAX_MEMBERS) throw new FolderError(409, "too-many-sessions-in-folders");
				for (const sid of sessionIds) s.members.set(sid, target.id);
				return { ...target };
			});
		},
	};
}
