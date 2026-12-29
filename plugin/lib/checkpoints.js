/**
 * T-311 (D113, after T3 Code's turn checkpoints; ideas only): the workspace as it was after each turn, kept in the
 * repository's own object store under hidden refs, so the phone can put the files back to before a given turn.
 *
 * What a checkpoint is
 *   - `refs/dsh/checkpoints/<session key>/<turn>`: a parentless commit whose tree is the working tree after turn
 *     `<turn>` (tracked files with their current content, untracked files that are not ignored). `<session key>` is
 *     the first 24 hex digits of sha256(session id): Hub ids hold `:`, which a ref name may not. The commit message
 *     carries `{v, session, turn, at, endSeq?}` (no paths, no text of the conversation).
 *   - Written with plumbing only: a temporary index (seeded from a copy of the user's index, for its stat cache),
 *     `read-tree`, `add -A` of exactly the listed paths, `write-tree`, `commit-tree`, `update-ref`. Never a commit on
 *     the user's branch; HEAD, the user's index and the stash are never written. Hooks, fsmonitor and filters are off
 *     (lib/git-safe.js through lib/acp/parallel.js `git`); the identity is fixed, signing off.
 *   - Taken at the end of every turn (DSH sessions through lib/turn-result.js `dshEventAdapter`, Agent Hub sessions
 *     in lib/acp/hub.js `runTurn`), plus a baseline `<turn - 1>` at the start of the first turn this computer sees of
 *     a session. "Back to before turn N" is checkpoint N - 1. Turns run one at a time per session; snapshots run one
 *     at a time per repository.
 *   - Bounded: the newest MAX_PER_SESSION per session, the MAX_SESSIONS_PER_REPO most recently used sessions per
 *     repository; older refs are deleted after each snapshot (their objects go with Git's own gc). Parentless, so a
 *     pruned checkpoint keeps nothing alive.
 *   - Left out of every snapshot, and never written or removed by a restore: ignored files, secret files (the T-209
 *     names and lib/git-changes.js SECRET_NAME: never read), protected paths (lib/protected-paths.js, D55), nested
 *     repositories, untracked files over MAX_FILE_BYTES, anything that is not a file or a symlink. Submodules are not
 *     restored.
 *
 * Restore (from the phone, two steps, like a push)
 *   1. preview {sessionId, beforeTurn} (or {undo: true}): what would change, against the files as they are now:
 *      `restore` (a file the turn deleted comes back), `change` (content or type goes back), `remove` (a file created
 *      after the checkpoint, tracked or untracked, is deleted). A one-time id, valid PREVIEW_MS.
 *   2. restore {previewId, confirm: true, newSession: true}. Refused before any file is touched when
 *      - the session's agent cannot roll its own conversation back and the user did not accept continuing in a new
 *        session (`conversation-rollback-unsupported`). Today no agent can: DSH has no rewind (only a fork at a
 *        message, lib/reply-versions.js) and ACP has no method for it. So the files go back, the old chat stays as it
 *        was, and the next turn goes to a new session that carries the history before the turn: a DSH fork at the
 *        checkpoint's `endSeq`, or for an Agent Hub session `POST /agents/handoff {beforeTurn}` (T-310's
 *        lib/acp/handoff-context.js, cut at the turn). The answer's `continueWith` says which.
 *      - a turn of the session is running (`turn-running`), or the files changed since the preview (`checkpoint-stale`).
 *   Before writing, the files as they are are saved as the session's `undo` checkpoint, so a restore (and the files it
 *   removes) can itself be undone: nothing is deleted for good (D51).
 *
 * Outside a Git repository there are no checkpoints: the list says `available: false, reason: "not-git"`.
 * `DSH_MOBILE_CHECKPOINTS=off` turns the snapshots off on this computer.
 */
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, rename, rm, rmdir, stat, symlink, unlink, writeFile, copyFile, utimes, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { git, gitLocation } from "./acp/parallel.js";
import { FILTER_CONFIG_RE, filterOverrides } from "./git-safe.js";
import { SECRET_NAME } from "./git-changes.js";
import { isProtectedPath } from "./protected-paths.js";
import { hasSecretPart } from "./secret-paths.js";

export const REF_ROOT = "refs/dsh/checkpoints";
export const MAX_PER_SESSION = 30;
export const MAX_SESSIONS_PER_REPO = 40;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_PATHS = 200_000;
export const MAX_PREVIEW_FILES = 300;
export const PREVIEW_MS = 5 * 60_000;
const MAX_PREVIEWS = 32;
const MAX_KNOWN_SESSIONS = 500;
const LIST_LIMIT = 64 * 1024 * 1024;
const BLOB_LIMIT = 1024 * 1024 * 1024;
const START_WAIT_MS = 15_000;
const IDENTITY = {
	GIT_AUTHOR_NAME: "DSH Mobile", GIT_AUTHOR_EMAIL: "checkpoints@dsh.invalid",
	GIT_COMMITTER_NAME: "DSH Mobile", GIT_COMMITTER_EMAIL: "checkpoints@dsh.invalid",
};

/**
 * Whether the session's agent can take its own conversation back to before a turn, in place. No host can today (see
 * the file header); an agent that gains it gets `true` here and the phone may then roll back without a new session.
 */
export const conversationRollback = (_sessionId) => false;

export const fail = (status, code) => Object.assign(new Error(code), { status, code });
export const sessionKey = (sessionId) => createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 24);
export const refFor = (sessionId, turn) => `${REF_ROOT}/${sessionKey(sessionId)}/${turn}`;
const fields = (out) => out.toString().split("\0").filter(Boolean);
const trimmed = (out) => out.toString().trim();
const inside = (dir, path) => {
	const part = relative(dir, path);
	return part !== "" && part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
};

/** A path no checkpoint reads, keeps or writes: secrets (never read), protected paths, anything outside the root. */
export function leftOut(root, rel) {
	if (typeof rel !== "string" || rel === "" || rel.includes("\0")) return true;
	if (SECRET_NAME.test(rel) || hasSecretPart(rel)) return true;
	const full = join(root, rel);
	return !inside(root, full) || isProtectedPath(full);
}

async function filters(root) {
	try {
		return filterOverrides(await git(root, ["config", "--null", "--name-only", "--get-regexp", FILTER_CONFIG_RE]));
	} catch (err) {
		if (err.code === 1) return [];
		throw err;
	}
}

async function headOf(root) {
	try {
		return trimmed(await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]));
	} catch {
		return null;
	}
}

async function seedIndex(from, to) {
	try {
		const st = await stat(from);
		if (!st.isFile()) return false;
		await copyFile(from, to);
		await utimes(to, st.atime, st.mtime);
		return true;
	} catch {
		await rm(to, { force: true });
		return false;
	}
}

/** Untracked files worth keeping: regular files and symlinks up to MAX_FILE_BYTES, not nested repositories. */
async function keptUntracked(root, paths) {
	const out = [];
	for (const rel of paths) {
		if (rel.endsWith("/") || leftOut(root, rel)) continue;
		try {
			const st = await lstat(join(root, rel));
			if (st.isSymbolicLink() || (st.isFile() && st.size <= MAX_FILE_BYTES)) out.push(rel);
		} catch {
			/* gone meanwhile */
		}
	}
	return out;
}

/**
 * The tree of the working tree as it is now, by the rules above. `temporary`: objects go to a throw-away folder
 * (the repository's own objects read through alternates), for a preview that keeps nothing.
 */
async function treeOfWorktree(loc, { temporary, fn } = {}) {
	const folder = await mkdtemp(join(tmpdir(), "dsh-checkpoint-"));
	try {
		const extraEnv = { GIT_INDEX_FILE: join(folder, "index") };
		if (temporary) {
			await mkdir(join(folder, "objects"));
			Object.assign(extraEnv, { GIT_OBJECT_DIRECTORY: join(folder, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(loc.common, "objects")) });
		}
		const off = await filters(loc.root);
		const run = (args, opts) => git(loc.root, [...off, ...args], { timeout: 120_000, ...opts, extraEnv });
		const head = await headOf(loc.root);
		const fill = async (seeded) => {
			if (head) await run(["read-tree", ...(seeded ? ["-m"] : []), head]);
			else await run(["read-tree", "--empty"]);
			const cached = fields(await run(["ls-files", "-z", "--cached"], { limit: LIST_LIMIT }));
			const others = fields(await run(["ls-files", "-z", "--others", "--exclude-standard"], { limit: LIST_LIMIT }));
			const drop = cached.filter((rel) => leftOut(loc.root, rel));
			const keep = [...new Set([...cached.filter((rel) => !leftOut(loc.root, rel)), ...await keptUntracked(loc.root, others)])];
			if (keep.length > MAX_PATHS) throw fail(413, "checkpoint-too-large");
			// A secret or protected file that is tracked stays out of the tree: never read, never written back.
			if (drop.length) await run(["update-index", "-z", "--force-remove", "--stdin"], { input: `${drop.join("\0")}\0` });
			if (keep.length) await run(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: `${keep.join("\0")}\0` });
			return trimmed(await run(["write-tree"]));
		};
		const seeded = await seedIndex(join(loc.gitDir, "index"), extraEnv.GIT_INDEX_FILE);
		let tree;
		try {
			tree = await fill(seeded);
		} catch (err) {
			if (!seeded || err.code === "checkpoint-too-large") throw err;
			await rm(extraEnv.GIT_INDEX_FILE, { force: true });
			tree = await fill(false);
		}
		return fn ? await fn(tree, run) : tree;
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
}

/** `diff-tree --raw -z` from the files now to the checkpoint: [{ path, status, mode, oid }] (mode/oid of the checkpoint). */
function parseRaw(out) {
	const parts = out.toString().split("\0");
	const rows = [];
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([AMDT])/.exec(parts[i]);
		if (!m) continue;
		rows.push({ path: parts[i + 1], status: m[5], mode: m[2], oid: m[4] });
	}
	return rows;
}
const kindOf = (status) => (status === "A" ? "restore" : status === "D" ? "remove" : "change");

/** The refs of one session in one repository: [{ turn, ref, oid, at, endSeq? }], numeric turns only, oldest first. */
async function refsOf(root, sessionId) {
	const out = await git(root, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(contents:body)%1e", `${REF_ROOT}/${sessionKey(sessionId)}/`], { limit: LIST_LIMIT });
	const rows = [];
	for (const record of out.toString().split("\x1e")) {
		const [ref, oid, body] = record.replace(/^\n/, "").split("\0");
		const name = ref?.slice(ref.lastIndexOf("/") + 1);
		if (!ref || !oid) continue;
		let meta = {};
		try {
			meta = JSON.parse(String(body ?? "").trim() || "{}");
		} catch {
			/* a checkpoint without readable notes still restores */
		}
		rows.push({ name, ref, oid, turn: /^\d+$/.test(name) ? Number(name) : null, at: Number(meta.at) || null, ...(Number.isSafeInteger(meta.endSeq) ? { endSeq: meta.endSeq } : {}) });
	}
	return rows;
}

/** Deletes a session's checkpoints past MAX_PER_SESSION and the sessions past MAX_SESSIONS_PER_REPO. */
export async function prune(root, sessionId, { perSession = MAX_PER_SESSION, sessions = MAX_SESSIONS_PER_REPO } = {}) {
	const doomed = [];
	const own = (await refsOf(root, sessionId)).filter((r) => r.turn !== null).sort((a, b) => a.turn - b.turn);
	doomed.push(...own.slice(0, Math.max(0, own.length - perSession)).map((r) => r.ref));
	const all = await git(root, ["for-each-ref", "--format=%(refname)%00%(committerdate:unix)", `${REF_ROOT}/`], { limit: LIST_LIMIT });
	const newest = new Map();
	const byKey = new Map();
	for (const line of all.toString().split("\n")) {
		const [ref, time] = line.split("\0");
		const m = ref && /^refs\/dsh\/checkpoints\/([0-9a-f]{24})\//.exec(ref);
		if (!m) continue;
		newest.set(m[1], Math.max(newest.get(m[1]) ?? 0, Number(time) || 0));
		byKey.set(m[1], [...(byKey.get(m[1]) ?? []), ref]);
	}
	const keepKey = sessionKey(sessionId);
	const order = [...newest.keys()].filter((k) => k !== keepKey).sort((a, b) => newest.get(b) - newest.get(a));
	for (const key of order.slice(Math.max(0, sessions - 1))) doomed.push(...byKey.get(key));
	if (doomed.length) await git(root, ["update-ref", "--stdin"], { input: doomed.map((ref) => `delete ${ref}\n`).join("") });
	return doomed.length;
}

/**
 * @param {object} [opts]
 * @param {() => boolean} [opts.enabled]
 * @param {() => number} [opts.now]
 * @param {object} [opts.logger]
 */
export function createCheckpoints({ enabled = () => !/^(off|0|false)$/i.test(process.env.DSH_MOBILE_CHECKPOINTS ?? ""), now = () => Date.now(), logger = null, limits = {} } = {}) {
	const cwds = new Map(); // session id -> its folder (memory; the phone sends the folder after a restart)
	const running = new Map(); // session id -> active turn, with cwd only while snapshots are eligible
	const based = new Set(); // sessions whose baseline this process has seen to
	const queues = new Map(); // repository root -> tail of its snapshot chain
	const previews = new Map();

	const remember = (sessionId, cwd) => {
		if (typeof cwd !== "string" || !isAbsolute(cwd)) return;
		cwds.delete(sessionId);
		cwds.set(sessionId, cwd);
		while (cwds.size > MAX_KNOWN_SESSIONS) cwds.delete(cwds.keys().next().value);
	};
	/** One snapshot or restore at a time per repository. */
	function serial(root, fn) {
		const tail = queues.get(root) ?? Promise.resolve();
		const run = tail.then(fn, fn);
		const next = run.catch(() => {});
		queues.set(root, next);
		next.then(() => { if (queues.get(root) === next) queues.delete(root); });
		return run;
	}
	async function locate(cwd) {
		try {
			return await gitLocation(cwd);
		} catch (err) {
			if (err.code === "parallel-not-git") throw fail(404, "not-git-repository");
			throw err;
		}
	}

	/** Snapshot of `cwd` as checkpoint `turn` of the session. Resolves to the commit, or null outside a repository. */
	async function snapshot({ sessionId, cwd, turn, endSeq, shouldCapture = () => true }) {
		if (!Number.isSafeInteger(turn) || turn < 0) return null;
		let loc;
		try {
			loc = await locate(cwd);
		} catch {
			return null;
		}
		return serial(loc.root, async () => {
			if (!shouldCapture()) return null;
			const tree = await treeOfWorktree(loc, { temporary: false });
			if (!shouldCapture()) return null;
			const meta = { v: 1, session: String(sessionId), turn, at: now(), ...(Number.isSafeInteger(endSeq) ? { endSeq } : {}) };
			const commit = trimmed(await git(loc.root, ["-c", "commit.gpgSign=false", "commit-tree", "--no-gpg-sign", tree, "-F", "-"], { input: `DSH checkpoint ${turn}\n\n${JSON.stringify(meta)}\n`, extraEnv: IDENTITY }));
			if (!shouldCapture()) return null;
			await git(loc.root, ["update-ref", refFor(sessionId, turn), commit]);
			await prune(loc.root, sessionId, limits).catch(() => {});
			return commit;
		});
	}

	/** Turn start: remember the folder; the first turn seen of a session gets its baseline (waited for, at most START_WAIT_MS). */
	async function turnStart({ sessionId, cwd, turn }) {
		if (!sessionId) return;
		const previous = running.get(sessionId);
		if (previous && previous.turn === turn) return;
		if (previous) invalidateTurn(sessionId);
		const state = { turn, cwd };
		running.set(sessionId, state);
		if (!enabled() || typeof cwd !== "string" || !isAbsolute(cwd)) {
			invalidateTurn(sessionId);
			return;
		}
		if (cwds.get(sessionId) !== cwd) based.delete(sessionId);
		remember(sessionId, cwd);
		if (based.has(sessionId) || !Number.isSafeInteger(turn) || turn < 1) return;
		based.add(sessionId);
		if (based.size > MAX_KNOWN_SESSIONS) based.delete(based.values().next().value);
		const shouldCapture = () => state.cwd === cwd;
		const work = (async () => {
			const loc = await locate(cwd).catch(() => null);
			if (!loc || !shouldCapture()) return;
			const have = await refsOf(loc.root, sessionId).catch(() => []);
			if (!shouldCapture() || have.some((r) => r.turn === turn - 1)) return;
			await snapshot({ sessionId, cwd, turn: turn - 1, shouldCapture });
		})().catch((err) => logger?.warn?.(`mobile-remote: checkpoint baseline failed: ${err?.code ?? err?.name ?? "error"}`));
		state.baseline = work;
		let timer;
		await Promise.race([work, new Promise((r) => { timer = setTimeout(r, START_WAIT_MS); timer.unref?.(); })]);
		clearTimeout(timer);
	}

	/** Turn end: the checkpoint of this turn (not waited for by the turn). `endSeq`: the DSH event that ended it. */
	function turnEnd({ sessionId, turn, cwd, endSeq }) {
		const state = running.get(sessionId);
		if (!state || state.turn !== turn) return Promise.resolve(null);
		if (!state.cwd || state.cwd !== cwd) invalidateTurn(sessionId);
		running.delete(sessionId);
		if (!state.cwd || !enabled()) return Promise.resolve(null);
		return Promise.resolve(state.baseline).then(() => snapshot({ sessionId, cwd: state.cwd, turn, endSeq })).catch((err) => {
			logger?.warn?.(`mobile-remote: checkpoint failed: ${err?.code ?? err?.name ?? "error"}`);
			return null;
		});
	}

	const cwdOf = (sessionId, fallback) => cwds.get(sessionId) ?? fallback ?? null;

	/** `GET /git/checkpoints`: the session's checkpoints in its repository, newest first. */
	async function list({ sessionId, cwd }) {
		if (typeof cwd !== "string" || !isAbsolute(cwd)) return { available: false, reason: "no-folder", checkpoints: [] };
		let loc;
		try {
			loc = await locate(cwd);
		} catch (err) {
			if (err.code === "not-git-repository") return { available: false, reason: "not-git", checkpoints: [] };
			throw err;
		}
		const all = await refsOf(loc.root, sessionId);
		const rows = all.filter((r) => r.turn !== null).sort((a, b) => b.turn - a.turn);
		const undo = all.find((r) => r.name === "undo");
		return {
			available: enabled(), conversationRollback: conversationRollback(sessionId),
			checkpoints: rows.map((r) => ({ afterTurn: r.turn, beforeTurn: r.turn + 1, at: r.at })), undo: Boolean(undo),
		};
	}

	async function target(loc, sessionId, { beforeTurn, undo }) {
		const rows = await refsOf(loc.root, sessionId);
		const row = undo === true ? rows.find((r) => r.name === "undo") : rows.find((r) => r.turn === beforeTurn - 1);
		if (!row) throw fail(404, "checkpoint-not-found");
		return row;
	}

	/** `POST /git/checkpoints/preview {sessionId, beforeTurn | undo: true}`: what a restore would change, and its one-time id. */
	async function preview({ sessionId, cwd, beforeTurn, undo }) {
		if (undo !== true && (!Number.isSafeInteger(beforeTurn) || beforeTurn < 1)) throw fail(400, "bad-request");
		const loc = await locate(cwd);
		const row = await target(loc, sessionId, { beforeTurn, undo });
		const { current, files } = await serial(loc.root, () => treeOfWorktree(loc, {
			temporary: true,
			fn: async (tree, run) => ({ current: tree, files: parseRaw(await run(["diff-tree", "-r", "-z", "--raw", "--no-renames", tree, row.oid], { limit: LIST_LIMIT })) }),
		}));
		const shown = files.filter((f) => !leftOut(loc.root, f.path) && f.mode !== "160000");
		for (const [id, p] of previews) if (p.expiresAt <= now()) previews.delete(id);
		while (previews.size >= MAX_PREVIEWS) previews.delete(previews.keys().next().value);
		const previewId = randomBytes(12).toString("base64url");
		const expiresAt = now() + PREVIEW_MS;
		previews.set(previewId, { sessionId, root: loc.root, oid: row.oid, current, undo: undo === true, turn: row.turn, endSeq: row.endSeq, expiresAt });
		const count = (k) => shown.filter((f) => kindOf(f.status) === k).length;
		return {
			previewId, expiresAt, undo: undo === true, ...(row.turn !== null ? { afterTurn: row.turn, beforeTurn: row.turn + 1 } : {}), at: row.at,
			counts: { restore: count("restore"), change: count("change"), remove: count("remove") },
			files: shown.slice(0, MAX_PREVIEW_FILES).map((f) => ({ path: f.path, kind: kindOf(f.status) })), filesMore: Math.max(0, shown.length - MAX_PREVIEW_FILES),
			conversationRollback: conversationRollback(sessionId),
		};
	}

	/** Makes sure `rel`'s folder exists as real folders inside the root (never through a symlink or a file). */
	async function folderFor(root, rel) {
		const parts = rel.split("/").slice(0, -1);
		let at = root;
		for (const part of parts) {
			at = join(at, part);
			let st = null;
			try {
				st = await lstat(at);
			} catch (err) {
				if (err.code !== "ENOENT") throw err;
			}
			if (!st) await mkdir(at);
			else if (!st.isDirectory()) throw fail(409, "checkpoint-restore-conflict");
		}
	}

	async function writeEntry(loc, f) {
		const full = join(loc.root, f.path);
		if (leftOut(loc.root, f.path)) return false;
		await folderFor(loc.root, f.path);
		const data = await git(loc.root, ["cat-file", "blob", f.oid], { limit: BLOB_LIMIT });
		const temp = join(dirname(full), `.dsh-restore-${randomBytes(6).toString("hex")}`);
		try {
			if (f.mode === "120000") await symlink(data.toString(), temp);
			else {
				await writeFile(temp, data, { flag: "wx", mode: f.mode === "100755" ? 0o755 : 0o644 });
				await chmod(temp, f.mode === "100755" ? 0o755 : 0o644);
			}
			const st = await lstat(full).catch(() => null);
			if (st?.isDirectory()) throw fail(409, "checkpoint-restore-conflict");
			await rename(temp, full);
		} finally {
			await rm(temp, { force: true }).catch(() => {});
		}
		return true;
	}

	async function removeEntry(loc, f) {
		const full = join(loc.root, f.path);
		if (leftOut(loc.root, f.path)) return false;
		const st = await lstat(full).catch(() => null);
		if (!st || st.isDirectory()) return false;
		await unlink(full);
		// Folders left empty go too, up to the root.
		for (let dir = dirname(full); inside(loc.root, dir); dir = dirname(dir)) {
			try {
				await rmdir(dir);
			} catch {
				break;
			}
		}
		return true;
	}

	/**
	 * `POST /git/checkpoints/restore {sessionId, previewId, confirm: true, newSession: true}`. The checks that refuse
	 * come first, before any file is touched (see the file header).
	 */
	async function restore({ sessionId, cwd, previewId, confirm, newSession, isSessionRunning }) {
		const isBusy = () => running.has(sessionId) || isSessionRunning?.() === true;
		if (confirm === true && isBusy()) throw fail(409, "turn-running");
		const p = typeof previewId === "string" ? previews.get(previewId) : undefined;
		if (!p || p.sessionId !== sessionId) throw fail(404, "checkpoint-preview-not-found");
		if (p.undo !== true && !conversationRollback(sessionId) && newSession !== true) throw fail(409, "conversation-rollback-unsupported");
		previews.delete(previewId); // one time
		if (p.expiresAt <= now()) throw fail(410, "checkpoint-preview-expired");
		if (confirm !== true) return { restored: false };
		const loc = await locate(cwd);
		if (loc.root !== p.root) throw fail(403, "repository-not-authorized");
		return serial(loc.root, async () => {
			if (isBusy()) throw fail(409, "turn-running");
			// The files as they are become the undo checkpoint (in the repository's objects), and must still be what the
			// phone was shown.
			const now_ = await treeOfWorktree(loc, { temporary: false });
			if (isBusy()) throw fail(409, "turn-running");
			if (now_ !== p.current) throw fail(409, "checkpoint-stale");
			const undoCommit = trimmed(await git(loc.root, ["-c", "commit.gpgSign=false", "commit-tree", "--no-gpg-sign", now_, "-F", "-"], { input: `DSH checkpoint undo\n\n${JSON.stringify({ v: 1, session: String(sessionId), undo: true, at: now() })}\n`, extraEnv: IDENTITY }));
			const files = parseRaw(await git(loc.root, ["diff-tree", "-r", "-z", "--raw", "--no-renames", now_, p.oid], { limit: LIST_LIMIT }))
				.filter((f) => !leftOut(loc.root, f.path) && f.mode !== "160000");
			if (isBusy()) throw fail(409, "turn-running");
			await git(loc.root, ["update-ref", refFor(sessionId, "undo"), undoCommit]);
			let removed = 0;
			let written = 0;
			// Removals first (deepest first), so a file can take the place of a folder that goes.
			const gone = files.filter((f) => f.status === "D").sort((a, b) => b.path.length - a.path.length);
			for (const f of gone) if (await removeEntry(loc, f)) removed++;
			for (const f of files) if (f.status !== "D" && await writeEntry(loc, f)) written++;
			const continueWith = p.undo ? null : nextSession(sessionId, p);
			return { restored: true, written, removed, undo: true, ...(continueWith ? { continueWith } : {}) };
		});
	}

	/** Where the next turn goes when the conversation cannot be rolled back in place. */
	function nextSession(sessionId, p) {
		if (conversationRollback(sessionId)) return null;
		const hub = /^acp:([^:]+):/.exec(sessionId);
		if (hub) return { kind: "handoff", agentId: hub[1], sourceSessionId: sessionId, beforeTurn: p.turn + 1 };
		return Number.isSafeInteger(p.endSeq) ? { kind: "fork", sourceSessionId: sessionId, atSeq: p.endSeq } : { kind: "new", sourceSessionId: sessionId };
	}

	function invalidateTurn(id) {
		const state = running.get(id);
		if (state) state.cwd = undefined;
		based.delete(id);
		cwds.delete(id);
	}
	function forgetSession(id) {
		invalidateTurn(id);
		running.delete(id);
	}
	return { turnStart, turnEnd, invalidateTurn, forgetSession, snapshot, list, preview, restore, cwdOf, isRunning: (id) => running.has(id), _previews: previews };
}

/** The plugin's one instance: fed by the DSH and Agent Hub turn hooks, read by the Git routes (lib/routes/git.js). */
export const turnCheckpoints = createCheckpoints();
