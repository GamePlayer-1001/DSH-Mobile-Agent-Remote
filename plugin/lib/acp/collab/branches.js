/**
 * 协同 (T-390, H2): the git side of the work phase (design §10.3, §10.4, §10.6). Every git call goes through the same
 * guarded `git` as the old parallel run (lib/acp/parallel.js: no hooks, no fsmonitor, no filters, no submodules,
 * literal pathspecs) and every folder is checked against the protected paths.
 *
 *   start      the user's repository, the branch it has checked out and its commit ("main"); a merge worktree on
 *              `dsh-collab/<run>/main` from that commit, in `.dsh-collab-<run>/main` next to the repository.
 *   task       a branch `dsh-collab/<run>/<task>-<agent>` from the merge worktree's current commit, and its worktree
 *              `.dsh-collab-<run>/<task>`. The member's session works there; nothing else writes there.
 *   hand back  the computer commits what the member left (`git add -A`), and counts files and lines between the commit
 *              the task started from and its branch: these numbers are the computer's, never a model's.
 *   merge      into the merge worktree with `--no-ff`. A conflict is aborted there; the merge worktree's commit is merged
 *              into the task's own worktree instead (conflict markers left for its owner, who resolves and hands back).
 *   main       fast-forward only (`merge --ff-only`), only while the user's checkout is on the recorded branch, is not
 *              in a merge, rebase, cherry-pick or revert, and has no uncommitted change in a path the merge touches.
 *              A main that moved meanwhile is merged into the merge worktree first.
 *   undo       `reset --keep` to the commit before the first merge while main is still where the run left it, else
 *              one revert of each task merge (newest first).
 *   cleanup    worktrees removed; a branch is deleted only when main contains it or it holds no commit of its own.
 */
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isProtectedPath } from "../../protected-paths.js";
import { branchOf, git, repository } from "../parallel.js";

const STATE_FILES = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"];
const fail = (code, status = 409, extra = {}) => Object.assign(new Error(code), { code, status, ...extra });
const text = (out) => out.toString().replace(/\r?\n$/, "");
const lines = (out) => out.toString().split("\n").filter(Boolean);
const slug = (s) => String(s ?? "").toLowerCase().replace(/-acp$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "agent";
const safe = (path) => {
	if (isProtectedPath(path)) throw fail("path-protected", 403);
	return path;
};
const head = async (cwd) => text(await git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]));

/** The author the computer's commits carry: the repository's own, or a plain fallback when it has none. */
async function who(cwd) {
	try {
		const name = text(await git(cwd, ["config", "user.name"]));
		const email = text(await git(cwd, ["config", "user.email"]));
		if (name && email) return [];
	} catch {
		/* not set */
	}
	return ["-c", "user.name=DSH Mobile", "-c", "user.email=collab@dsh-mobile.invalid"];
}

/** The repository the work phase runs on, or `collab-not-git` / `collab-no-commit` / `collab-detached`. */
export async function workRepository(folder) {
	let repo;
	try {
		repo = await repository(folder);
	} catch (err) {
		if (err.code === "parallel-not-git") throw fail("collab-not-git", 400);
		if (err.code === "parallel-no-commit") throw fail("collab-no-commit", 400);
		throw err;
	}
	const ref = await branchOf(repo.root);
	if (!ref) throw fail("collab-detached");
	return { root: repo.root, gitDir: repo.gitDir, common: repo.common, ref, branch: ref.replace(/^refs\/heads\//, ""), base: repo.base };
}

/** Makes the merge worktree for run [short]. Returns the work's git fields. */
export async function startWork(folder, short) {
	const repo = await workRepository(folder);
	const dir = safe(join(dirname(repo.root), `.dsh-collab-${short}`));
	if (existsSync(dir)) throw fail("collab-folder-exists");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const mergeBranch = `dsh-collab/${short}/main`;
	const mergeWorktree = join(dir, "main");
	try {
		await git(repo.root, ["update-ref", `refs/heads/${mergeBranch}`, repo.base, ""]);
		await git(repo.root, ["worktree", "add", "--", mergeWorktree, mergeBranch]);
	} catch (err) {
		await git(repo.root, ["branch", "-D", "--", mergeBranch]).catch(() => {});
		await rmdir(dir).catch(() => {});
		throw err.status ? err : fail("collab-git-failed", 502, { cause: err.stderrText });
	}
	return { root: repo.root, gitDir: repo.gitDir, ref: repo.ref, branch: repo.branch, base: repo.base, dir, mergeBranch, mergeWorktree, mainBefore: repo.base, mainAfter: null };
}

/** The branch and worktree of one task, from the merge worktree's commit now (a reassigned task keeps its own). */
export async function taskWorktree(work, task, agentId) {
	if (task.worktree && existsSync(task.worktree)) return task;
	const branch = task.branch ?? `dsh-collab/${work.short}/${task.id}-${slug(agentId)}`;
	const worktree = safe(join(work.dir, task.id));
	const from = await head(work.mergeWorktree);
	const known = (await git(work.root, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`])).length > 0;
	if (!known) await git(work.root, ["update-ref", `refs/heads/${branch}`, from, ""]);
	await git(work.root, ["worktree", "add", "--", worktree, branch]);
	return Object.assign(task, { branch, worktree, from: task.from ?? from });
}

/** The files the task changed since it started, with added and deleted lines (binary files count 0 lines). */
async function statOf(task) {
	const out = await git(task.worktree, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", task.from, "HEAD", "--"]);
	const files = [];
	let add = 0;
	let del = 0;
	for (const row of out.toString().split("\0").filter(Boolean)) {
		const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(row);
		if (!m) continue;
		files.push(m[3]);
		add += m[1] === "-" ? 0 : Number(m[1]);
		del += m[2] === "-" ? 0 : Number(m[2]);
	}
	return { files: files.length, add, del, names: files.slice(0, 200) };
}

/** The computer commits what the member left in its worktree, then counts. */
export async function handBack(task, message) {
	await git(task.worktree, ["add", "-A", "--", "."]);
	const staged = (await git(task.worktree, ["diff", "--cached", "--name-only", "-z"])).length > 0;
	const merging = existsSync(join(text(await git(task.worktree, ["rev-parse", "--path-format=absolute", "--git-dir"])), "MERGE_HEAD"));
	if (staged || merging) await git(task.worktree, [...(await who(task.worktree)), "commit", "--no-verify", "-q", "-m", message]);
	const commit = await head(task.worktree);
	return { commit, ...(await statOf(task)) };
}

/** The task's change for the host, at most [maxChars] (then `truncated`). */
export async function diffOf(task, maxChars) {
	const out = await git(task.worktree, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", task.from, "HEAD", "--"], { limit: maxChars + 4, prefix: true });
	return { text: out.subarray(0, maxChars).toString().replace(/�$/, ""), truncated: out.length > maxChars };
}

const conflicts = async (cwd) => lines(await git(cwd, ["diff", "--name-only", "--diff-filter=U"]).catch(() => ""));

/**
 * Merges the task's branch into the merge worktree. `{ ok: true, commit }`, or `{ ok: false, conflict: [files] }`
 * after the merge was aborted there and the merge worktree's commit was merged into the task's worktree (its owner
 * resolves the markers there).
 */
export async function mergeTask(work, task, message) {
	const mw = work.mergeWorktree;
	try {
		await git(mw, [...(await who(mw)), "merge", "--no-ff", "--no-edit", "-m", message, task.branch]);
		return { ok: true, commit: await head(mw) };
	} catch (err) {
		const files = await conflicts(mw);
		await git(mw, ["merge", "--abort"]).catch(() => {});
		if (!files.length) throw fail("collab-merge-failed", 502, { cause: err.stderrText });
		try {
			await git(task.worktree, [...(await who(task.worktree)), "merge", "--no-ff", "--no-edit", "-m", `Merge ${work.mergeBranch} into ${task.branch}`, work.mergeBranch]);
		} catch {
			/* expected: the conflicts are now in the task's worktree */
		}
		return { ok: false, conflict: files.slice(0, 50) };
	}
}

/** Why main cannot take the merge now (or null): a check of the user's own checkout. */
async function mainBlocked(work, target) {
	const now = await repository(work.root).catch(() => null);
	if (!now || now.gitDir !== work.gitDir) return "main-changed";
	if ((await branchOf(work.root)) !== work.ref) return "main-switched";
	if (STATE_FILES.some((n) => existsSync(join(work.gitDir, n)))) return "main-busy";
	const touched = lines(await git(work.root, ["diff", "--name-only", "HEAD", target, "--"]));
	if (!touched.length) return null;
	const dirty = (await git(work.root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...touched.slice(0, 2000)], { refresh: true })).length;
	return dirty ? "main-dirty" : null;
}

/**
 * Fast-forwards the user's branch to the merge worktree. `{ ok: true, from, to }`, or `{ ok: false, reason }`:
 * main-dirty, main-switched, main-busy, main-changed, main-conflict (main moved and does not merge cleanly).
 */
export async function fastForward(work) {
	const mw = work.mergeWorktree;
	const main = await head(work.root);
	try {
		await git(work.root, ["merge-base", "--is-ancestor", main, await head(mw)]);
	} catch {
		// The user committed on main meanwhile: main goes into the merge worktree first.
		try {
			await git(mw, [...(await who(mw)), "merge", "--no-edit", "-m", `Merge ${work.branch} into ${work.mergeBranch}`, main]);
		} catch {
			await git(mw, ["merge", "--abort"]).catch(() => {});
			return { ok: false, reason: "main-conflict" };
		}
	}
	const to = await head(mw);
	const why = await mainBlocked(work, to);
	if (why) return { ok: false, reason: why };
	try {
		await git(work.root, ["merge", "--ff-only", work.mergeBranch]);
	} catch {
		return { ok: false, reason: "main-dirty" };
	}
	return { ok: true, from: main, to: await head(work.root) };
}

/** Takes the run's merges off main (design §10.6.3). `{ ok: true, how: "reset" | "revert", to }` or a refusal. */
export async function undoMerges(work) {
	if (!work.mainAfter) throw fail("nothing-merged");
	if ((await branchOf(work.root)) !== work.ref) throw fail("main-switched");
	if (STATE_FILES.some((n) => existsSync(join(work.gitDir, n)))) throw fail("main-busy");
	const now = await head(work.root);
	if (now === work.mainAfter) {
		try {
			await git(work.root, ["reset", "--keep", work.mainBefore]);
		} catch {
			throw fail("main-dirty");
		}
		return { ok: true, how: "reset", to: await head(work.root) };
	}
	const dirty = (await git(work.root, ["status", "--porcelain=v1", "-z", "-uno"], { refresh: true })).length;
	if (dirty) throw fail("main-dirty");
	try {
		await git(work.root, [...(await who(work.root)), "revert", "--no-edit", "-m", "1", ...[...work.merges].reverse()]);
	} catch {
		await git(work.root, ["revert", "--abort"]).catch(() => {});
		throw fail("undo-conflict");
	}
	return { ok: true, how: "revert", to: await head(work.root) };
}

/** Whether [ref] holds a commit that neither main nor any other branch has. */
async function ownCommits(work, branch) {
	try {
		return (await git(work.root, ["rev-list", "-n", "1", `refs/heads/${branch}`, "--not", `--exclude=${branch}`, "--branches", "--tags"])).length > 0;
	} catch {
		return false;
	}
}

/** Removes one task's worktree; its branch too when nothing would be lost. Returns whether the branch was kept. */
export async function dropTask(work, task) {
	if (task.worktree && existsSync(task.worktree) && basename(dirname(task.worktree)) === basename(work.dir)) {
		safe(task.worktree);
		await git(work.root, ["worktree", "remove", "--force", "--", task.worktree]).catch(async () => {
			await git(work.root, ["worktree", "prune"]).catch(() => {});
		});
	}
	let kept = false;
	if (task.branch) {
		const contained = await git(work.root, ["merge-base", "--is-ancestor", `refs/heads/${task.branch}`, "HEAD"]).then(() => true, () => false);
		if (contained || !(await ownCommits(work, task.branch))) await git(work.root, ["branch", "-D", "--", task.branch]).catch(() => {});
		else kept = true;
	}
	return kept;
}

/** Every worktree of the run goes; merged branches and branches without own work go. Returns the branches kept. */
export async function cleanupWork(work, tasks) {
	const kept = [];
	for (const t of tasks) if (await dropTask(work, t)) kept.push(t.branch);
	if (existsSync(work.mergeWorktree)) await git(work.root, ["worktree", "remove", "--force", "--", work.mergeWorktree]).catch(() => {});
	const contained = await git(work.root, ["merge-base", "--is-ancestor", `refs/heads/${work.mergeBranch}`, "HEAD"]).then(() => true, () => false);
	if (contained || !(await ownCommits(work, work.mergeBranch))) await git(work.root, ["branch", "-D", "--", work.mergeBranch]).catch(() => {});
	else kept.push(work.mergeBranch);
	await git(work.root, ["worktree", "prune"]).catch(() => {});
	try {
		if (existsSync(work.dir) && lstatSync(work.dir).isDirectory()) await rmdir(work.dir);
	} catch {
		/* not empty: something of the user's is in it */
	}
	return kept;
}
