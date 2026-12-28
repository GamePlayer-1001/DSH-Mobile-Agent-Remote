/**
 * Reply versions (T-195, D83): regenerating a reply or editing and resending a prompt forks the DSH session just
 * before that prompt (DSH cannot roll a turn back, see dsh-mobile-app/lib/regenerate_plan.dart); the forks made at
 * one point are "versions" of one chat, switched in place on the phone. This computer keeps which forks belong
 * together, so every phone paired with it sees the same versions.
 *
 * What is stored: `<state dir>/reply-versions.json` (0600, written to a temporary file and renamed over the old one,
 * the D42 way): groups of session ids. A group is `{id, base, atSeq, members, active, createdAt}`: `base` is the
 * session the forks were cut from, `atSeq` the inclusive cut (the history before the prompt, the same in every
 * member), `members[0]` is the base itself (version 1: what it said first) and the rest are its forks in the order
 * they were made; `active` is the member the chat shows. No titles, no text, no paths.
 *
 * Shape of a chat: the root is a session that is no group's fork; it is the only row the list shows for the chat
 * (to an app that asks with `versions=1`; older apps see every fork as before). Opening it follows `active` down
 * from the root to the session to show (the leaf), where messages go.
 *
 * Archive and delete rules (T-195):
 * - A version cannot be removed on its own, and nothing is deleted for good (D51).
 * - Archiving or restoring any session of a chat archives or restores every version of it.
 * - A fork that DSH no longer lists leaves its group; a group whose base is gone is dissolved, and its forks show
 *   in the list as chats of their own again. A group left with one member goes.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

/** Most groups on one computer; the oldest goes first past it. */
export const MAX_GROUPS = 2000;
/** Most versions of one reply. */
export const MAX_VERSIONS = 30;
/** A group changed this recently is not pruned: the list's session enumeration may be older than the fork. */
export const PRUNE_GRACE_MS = 10 * 60_000;
/** How deep versions may nest (a version of a version...). */
const MAX_DEPTH = 64;

const GROUP_ID = /^v[0-9a-f]{12}$/;
// DSH's own session ids: printable, no spaces, bounded. Agent Hub ids (`acp:`) never get versions.
const SESSION_ID = /^[\x21-\x7e]{1,300}$/;

export class VersionError extends Error {
	constructor(status, code, message = code) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

/** Whether a session id can have versions: a DSH session, not an Agent Hub one. */
export const versionableSession = (id) => typeof id === "string" && SESSION_ID.test(id) && !id.startsWith("acp:");

/** A cut point: a whole number of 0 or more. */
const validSeq = (n) => typeof n === "number" && Number.isInteger(n) && n >= 0;

/** Reads stored groups, dropping anything malformed. */
export function cleanGroups(raw) {
	const out = [];
	const ids = new Set();
	const forks = new Set();
	for (const g of Array.isArray(raw) ? raw : []) {
		if (!GROUP_ID.test(g?.id ?? "") || ids.has(g.id) || !validSeq(g?.atSeq)) continue;
		const members = Array.isArray(g.members) ? g.members.filter(versionableSession) : [];
		const unique = [...new Set(members)].slice(0, MAX_VERSIONS);
		if (unique.length < 2 || unique[0] !== g.base) continue;
		// A session is a fork of one group only.
		if (unique.slice(1).some((m) => forks.has(m))) continue;
		for (const m of unique.slice(1)) forks.add(m);
		ids.add(g.id);
		const active = Number.isInteger(g.active) && g.active >= 0 && g.active < unique.length ? g.active : 0;
		out.push({ id: g.id, base: g.base, atSeq: g.atSeq, members: unique, active, createdAt: Number.isFinite(g.createdAt) ? g.createdAt : 0, updatedAt: Number.isFinite(g.updatedAt) ? g.updatedAt : 0 });
	}
	return out.slice(-MAX_GROUPS);
}

/** The group [id] is a fork in (not its base), or null. */
const forkGroupOf = (groups, id) => groups.find((g) => g.members.indexOf(id) > 0) ?? null;

/** The chat's root: the session [id] was forked from, all the way up. */
export function rootOf(groups, id) {
	let cur = id;
	for (let i = 0; i < MAX_DEPTH; i++) {
		const g = forkGroupOf(groups, cur);
		if (!g) return cur;
		cur = g.base;
	}
	return cur;
}

/** The fork edges from the root down to [id]: `[{group, index}]`, root first. */
function lineageOf(groups, id) {
	const edges = [];
	let cur = id;
	for (let i = 0; i < MAX_DEPTH; i++) {
		const g = forkGroupOf(groups, cur);
		if (!g) break;
		edges.unshift({ group: g, index: g.members.indexOf(cur) });
		cur = g.base;
	}
	return edges;
}

/**
 * What a phone shows for [target]: the version groups on the way from the chat's root to the session on screen,
 * each with the member shown. The way down to [target] is fixed. Below it, with [follow] the groups' `active`
 * members are followed (the chat opened from the list); without it [target] itself is shown (version 1 of every
 * group cut from it). Returns `{chat, leaf, path: [{group, index}], reached}`; the first `reached` path entries are
 * the ones [target] decides.
 */
export function viewOf(groups, target, follow = false) {
	const root = rootOf(groups, target);
	const lineage = lineageOf(groups, target);
	const path = [];
	let cur = root;
	let floor = -1;
	let next = 0;
	let reached = 0;
	for (let depth = 0; depth < MAX_DEPTH * 4; depth++) {
		const here = groups.filter((g) => g.base === cur && g.atSeq > floor).sort((a, b) => a.atSeq - b.atSeq);
		let moved = false;
		for (const g of here) {
			let index;
			if (next < lineage.length) {
				index = lineage[next].group === g ? lineage[next++].index : 0;
				reached = path.length + 1;
			} else if (!follow) {
				index = 0;
				reached = path.length + 1;
			} else {
				index = g.active;
			}
			path.push({ group: g, index });
			if (index !== 0) {
				cur = g.members[index];
				floor = g.atSeq;
				moved = true;
				break;
			}
		}
		if (!moved) break;
	}
	return { chat: root, leaf: cur, path, reached };
}

/** Every session of [id]'s chat: the root and every version below it. */
export function chatMembersOf(groups, id) {
	const root = rootOf(groups, id);
	const out = [root];
	const seen = new Set(out);
	for (let i = 0; i < out.length && out.length < MAX_GROUPS; i++) {
		for (const g of groups) {
			if (g.base !== out[i]) continue;
			for (const m of g.members) {
				if (!seen.has(m)) {
					seen.add(m);
					out.push(m);
				}
			}
		}
	}
	return out;
}

/** The answer a phone reads: `{chat, leaf, versions: [{group, atSeq, count, index, sessions}]}`. */
export function viewAnswer(groups, target, follow = rootOf(groups, target) === target) {
	const v = viewOf(groups, target, follow);
	return {
		chat: v.chat,
		leaf: v.leaf,
		versions: v.path.map(({ group, index }) => ({
			group: group.id,
			atSeq: group.atSeq,
			index,
			count: group.members.length,
			active: group.active,
			sessions: [...group.members],
		})),
	};
}

/**
 * The session list for an app that understands versions: forks leave the list, and a chat's row carries
 * `versions` (how many sessions it has) and the newest `lastMessageAt` / `lastActivity` of any of them.
 */
export function foldSessionList(groups, list) {
	if (groups.length === 0) return list;
	const forks = new Set();
	for (const g of groups) for (const m of g.members.slice(1)) forks.add(m);
	const byId = new Map(list.map((row) => [row.id, row]));
	const out = [];
	for (const row of list) {
		if (forks.has(row.id) && byId.has(rootOf(groups, row.id))) continue;
		const members = chatMembersOf(groups, row.id);
		if (members.length < 2 || members[0] !== row.id) {
			out.push(row);
			continue;
		}
		let lastMessageAt = row.lastMessageAt ?? null;
		let lastActivity = row.lastActivity ?? null;
		for (const id of members) {
			const m = byId.get(id);
			if (!m) continue;
			if (typeof m.lastMessageAt === "number" && (lastMessageAt === null || m.lastMessageAt > lastMessageAt)) lastMessageAt = m.lastMessageAt;
			if (typeof m.lastActivity === "number" && (lastActivity === null || m.lastActivity > lastActivity)) lastActivity = m.lastActivity;
		}
		out.push({ ...row, lastMessageAt, lastActivity, versions: members.length });
	}
	return out;
}

/**
 * @param {object} options
 * @param {string} options.dir the plugin's state directory
 * @param {() => number} [options.now]
 * @param {{warn?: (msg: string) => void}} [options.logger]
 */
export function createReplyVersions({ dir, now = Date.now, logger } = {}) {
	const file = join(dir, "reply-versions.json");
	let groups = null;

	function load() {
		if (groups) return groups;
		let raw = null;
		try {
			raw = JSON.parse(readFileSync(file, "utf8"));
		} catch (err) {
			if (err?.code !== "ENOENT") logger?.warn?.(`mobile-remote: reply versions not read, starting empty: ${err?.message ?? err}`);
		}
		groups = cleanGroups(raw?.groups);
		return groups;
	}

	function save() {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		writeFileSync(tmp, JSON.stringify({ v: 1, groups: load() }), { mode: 0o600 });
		renameSync(tmp, file);
		try { chmodSync(file, 0o600); } catch { /* not every file system has modes */ }
	}

	/** Runs [change] on a copy and keeps it only once it is written. */
	function commit(change) {
		const before = load();
		const copy = before.map((g) => ({ ...g, members: [...g.members] }));
		const result = change(copy);
		groups = copy;
		try {
			save();
		} catch (err) {
			groups = before;
			logger?.warn?.(`mobile-remote: reply versions not saved: ${err?.message ?? err}`);
			throw new VersionError(500, "versions-save-failed");
		}
		return result;
	}

	/**
	 * Makes the chat open on [target]: every group on the way shows the member that leads there, and the groups cut
	 * from [target] itself show [target] (those cut at [keepFrom] or later keep their pick).
	 */
	function activate(gs, target, keepFrom = Infinity) {
		const v = viewOf(gs, target, false);
		for (const { group, index } of v.path.slice(0, v.reached)) {
			if (group.base === target && group.atSeq >= keepFrom) continue;
			group.active = index;
		}
	}

	return {
		file,
		groups: () => load().map((g) => ({ ...g, members: [...g.members] })),
		view: (target) => viewAnswer(load(), target),
		chatMembers: (id) => chatMembersOf(load(), id),
		foldList: (list) => foldSessionList(load(), list),
		/**
		 * Where to fork for a version of the reply after [atSeq] in [sessionId]: the history up to the cut is the same
		 * in every member of a group, so a cut at or before a fork's own cut is made in the session it was forked from.
		 */
		forkPoint(sessionId, atSeq) {
			if (!versionableSession(sessionId)) throw new VersionError(400, "not-versionable", "only DSH sessions have versions");
			if (!validSeq(atSeq)) throw new VersionError(400, "bad-atSeq");
			const gs = load();
			let base = sessionId;
			for (let i = 0; i < MAX_DEPTH; i++) {
				const g = forkGroupOf(gs, base);
				if (!g || g.atSeq < atSeq) break;
				base = g.base;
			}
			const group = gs.find((g) => g.base === base && g.atSeq === atSeq);
			if (group && group.members.length >= MAX_VERSIONS) throw new VersionError(409, "too-many-versions");
			return base;
		},
		/** Records [child], forked from [base] at [atSeq], as a new version, and shows it. */
		addFork(base, atSeq, child) {
			if (!versionableSession(child) || !versionableSession(base)) throw new VersionError(400, "bad-session-id");
			return commit((gs) => {
				let g = gs.find((x) => x.base === base && x.atSeq === atSeq);
				if (!g) {
					let id;
					do id = `v${randomBytes(6).toString("hex")}`; while (gs.some((x) => x.id === id));
					g = { id, base, atSeq, members: [base], active: 0, createdAt: now(), updatedAt: 0 };
					gs.push(g);
					if (gs.length > MAX_GROUPS) gs.splice(0, gs.length - MAX_GROUPS);
				}
				if (!g.members.includes(child)) g.members.push(child);
				g.updatedAt = now();
				activate(gs, child);
				return viewAnswer(gs, child);
			});
		},
		/** Shows version [index] of [groupId]; the answer is the chat as it now opens. */
		select(groupId, index) {
			return commit((gs) => {
				const g = typeof groupId === "string" ? gs.find((x) => x.id === groupId) : null;
				if (!g) throw new VersionError(404, "group-not-found");
				if (!Number.isInteger(index) || index < 0 || index >= g.members.length) throw new VersionError(400, "bad-index");
				activate(gs, g.base, g.atSeq);
				g.active = index;
				return viewAnswer(gs, rootOf(gs, g.base));
			});
		},
		/** Makes the chat open on [sessionId] (a phone opened that version directly, from a notification say). */
		show(sessionId) {
			const gs = load();
			const v = viewOf(gs, sessionId, false);
			if (v.path.slice(0, v.reached).every(({ group, index }) => group.active === index)) return viewAnswer(gs, sessionId);
			return commit((copy) => {
				activate(copy, sessionId);
				return viewAnswer(copy, sessionId);
			});
		},
		/**
		 * Forgets sessions DSH no longer has, given every session id it lists ([existing], the whole corpus). Only
		 * call it with a full list: a partial one would dissolve groups whose sessions still exist.
		 */
		prune(existing) {
			const gs = load();
			const settled = (g) => now() - g.updatedAt >= PRUNE_GRACE_MS;
			const stale = gs.some((g) => settled(g) && g.members.some((m) => !existing.has(m)));
			if (!stale) return false;
			commit((copy) => {
				for (let i = copy.length - 1; i >= 0; i--) {
					const g = copy[i];
					if (!settled(g)) continue;
					if (!existing.has(g.base)) {
						copy.splice(i, 1);
						continue;
					}
					const shown = g.members[g.active];
					g.members = g.members.filter((m) => existing.has(m));
					g.active = Math.max(0, g.members.indexOf(shown));
					if (g.members.length < 2) copy.splice(i, 1);
				}
			});
			return true;
		},
	};
}
