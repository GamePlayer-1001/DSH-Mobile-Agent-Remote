/**
 * T-221: Git requests from the phone, run on this computer with its own Git and credentials (D79: the phone never
 * commits by itself and stores no token).
 *
 *   isolate   "Work on a separate branch": a worktree and branch next to the repository, for a new session; at the
 *             end the phone merges it into the branch the repository had checked out, or drops it.
 *   switch    Switch the session's repository to another branch. Uncommitted changes are never discarded: the phone
 *             is told first (`switch-dirty`), and with `carryChanges` Git carries them over or refuses by itself.
 *   commit    Commit the staged changes, or all of them, with the user's message (a normal request).
 *   push      High risk, in two steps: `push/preview` answers what would go where with a one-time approval id
 *             (`risk: {level: "high"}`), and only `push` with that id and `allow: true` runs it. The current branch
 *             goes to its upstream, or to a branch of the same name on a remote the repository already has (origin,
 *             or its only remote); never `--force`, never a `+` refspec, never a URL or a remote it does not have.
 *   pr        T-312: a pull request for the pushed branch, with the computer's own `gh` (lib/git-pr.js).
 *
 * Hooks stay off for these too (GIT_SAFE_ARGS): a repository is user content, and a phone request must not run its
 * scripts. T-379: nor a program its own config names. Every call blanks the clean / smudge / process filters (as
 * lib/git-changes.js and lib/checkpoints.js do), and commit, merge and push are refused (409
 * `repo-config-runs-commands`) while the repository's own config (`.git/config`, its includes, the worktree's) names
 * a signing program, a merge driver, an SSH command, a proxy, an askpass or a credential helper by path. The same
 * settings in the user's global or system config are the user's own and stay in force. Credentials are the computer's own (credential helper, SSH agent); with prompts off, Git fails instead of
 * waiting for a password, and the phone gets `push-auth-failed`.
 *
 * Every request is a paired phone's (lib/peer/computer-access.js refuses computers everything under /git), and every
 * folder goes through the Git browser's checks (lib/git-read-service.js): inside a registered workspace, never a
 * protected path (lib/protected-paths.js). Git runs through lib/acp/parallel.js's `git`: the absolute `git` from PATH,
 * no hooks, no fsmonitor, no ambient GIT_* variables, no prompts (lib/git-safe.js).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { branchOf, git as gitRaw, gitLocation, repository } from "./acp/parallel.js";
import { FILTER_CONFIG_RE, filterOverrides } from "./git-safe.js";
import { findGh } from "./gh-cli.js";
import { allowedPath, changesAgainst, diffAgainst } from "./git-changes.js";
import { createPrActions } from "./git-pr.js";
import { isProtectedPath } from "./protected-paths.js";
import { redactUrlSecrets } from "./url-secrets.js";

const MAX_ISOLATIONS = 64;
const ISOLATION_FOLDER = /^\.dsh-work-[A-Za-z0-9]{6}$/;
const ISOLATION_BRANCH = /^dsh-work-[a-f\d]{12}$/;
const ISOLATION_ID = /^[a-f\d]{12}$/;
/** A branch the phone may name: a local or remote-tracking ref, no component Git or a shell could misread. */
const BRANCH_REF = /^refs\/(heads|remotes)\/((?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*[A-Za-z0-9_][A-Za-z0-9._-]*)$/;
const IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge"];
const MAX_MESSAGE = 10_000;
const PUSH_APPROVAL_MS = 5 * 60_000;
const MAX_PUSH_APPROVALS = 64;
/** Flags no request may carry (the routes take none of Git's own options; these are refused by name). */
const FORCE_KEYS = ["force", "forceWithLease", "discardChanges", "noVerify", "amend", "mirror"];

/** A remote's address without user names, passwords or tokens: `https://host/path`, `host:path`, or a folder name. */
export function displayRemote(url) {
	const text = String(url ?? "").trim();
	let shown;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
		try {
			const u = new URL(text);
			shown = `${u.protocol}//${u.host}${u.pathname}`;
		} catch {
			shown = "";
		}
	} else if (/^[^/\\:@]+@[^/\\:]+:/.test(text)) shown = text.replace(/^[^@]+@/, "");
	else shown = basename(text);
	return redactUrlSecrets(shown).slice(0, 300);
}

/**
 * The one `git push` the plugin runs: the current branch to `target` on `remote`, fast-forward only. Exported so a
 * test can see there is no way to add `--force`, `--force-with-lease`, `--mirror` or a `+` refspec.
 */
export function pushArgs({ remote, local, target, setUpstream }) {
	if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(remote) || !BRANCH_REF.test(`refs/heads/${local}`) || !BRANCH_REF.test(target) || !target.startsWith("refs/heads/")) {
		throw fail(400, "push-invalid");
	}
	return [
		"-c", "push.recurseSubmodules=no", "-c", "push.followTags=false", "-c", "push.gpgSign=false",
		"push", "--porcelain", "--no-follow-tags", ...(setUpstream ? ["--set-upstream"] : []), remote, `refs/heads/${local}:${target}`,
	];
}

export const fail = (status, code) => Object.assign(new Error(code), { status, code });

/** T-379: settings whose value is a program Git runs during commit, merge or push. */
const COMMAND_CONFIG_RE = String.raw`^(gpg\.program|gpg\.[^.]+\.program|gpg\.ssh\.defaultkeycommand|core\.sshcommand|core\.gitproxy|core\.askpass|credential\.helper|credential\..+\.helper|merge\.[^.]+\.driver|remote\.[^.]+\.(receivepack|uploadpack))$`;
const RUNS_PROGRAMS = new Set(["commit", "merge", "push"]);
/** The Git command of an argument list that may start with `-c name=value` pairs (pushArgs). */
const subcommandOf = (args) => {
	let i = 0;
	while (args[i] === "-c") i += 2;
	return args[i];
};
/** A credential helper given by name runs `git-credential-<name>` from Git's own folder; `!…` or a path is a program. */
const helperRunsProgram = (value) => value.startsWith("!") || /[/\\]/.test(value);

/**
 * The repository-side Git settings for one call (T-379): `-c` overrides that blank its filters, and the names of the
 * program settings its own config scopes hold. One `git config` read per call, so a setting added between two calls
 * is seen by the next one.
 */
export async function repoConfigGuard(cwd) {
	let out;
	try {
		out = (await gitRaw(cwd, ["config", "--show-scope", "--includes", "--null", "--get-regexp", `(${FILTER_CONFIG_RE})|(${COMMAND_CONFIG_RE})`])).toString();
	} catch (err) {
		if (err.code === 1) return { overrides: [], commands: [] }; // none set
		throw err;
	}
	const parts = out.split("\0");
	const filters = [];
	const commands = [];
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const scope = parts[i];
		const nl = parts[i + 1].indexOf("\n");
		const name = nl < 0 ? parts[i + 1] : parts[i + 1].slice(0, nl);
		const value = nl < 0 ? "" : parts[i + 1].slice(nl + 1);
		if (new RegExp(FILTER_CONFIG_RE).test(name)) filters.push(name);
		else if ((scope === "local" || scope === "worktree") && value !== "" && (!/^credential\./.test(name) || helperRunsProgram(value))) commands.push(name);
	}
	return { overrides: filterOverrides(filters.join("\0")), commands };
}

/** Every Git call of this service: the repository's filters blanked; commit, merge and push refused while it names a program. */
async function git(cwd, args, opts) {
	const guard = await repoConfigGuard(cwd);
	if (RUNS_PROGRAMS.has(subcommandOf(args)) && guard.commands.length) throw Object.assign(fail(409, "repo-config-runs-commands"), { settings: guard.commands });
	return gitRaw(cwd, [...guard.overrides, ...args], opts);
}
const lines = (out) => out.toString().replace(/\r?\n$/, "");
const inside = (dir, path) => {
	const part = relative(dir, path);
	return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part));
};
/** What Git said about a failure (`push --porcelain` reports a rejected ref on stdout). */
const stderrOf = (err) => `${err?.stderrText ?? ""}\n${err?.stdoutText ?? ""}\n${err?.message ?? ""}`;
const protectedRoot = (path) => {
	if (isProtectedPath(path)) throw fail(403, "path-protected");
	return path;
};

/** Changed paths of a worktree, tracked and untracked (`git status -z`); renames give both names. */
export async function changedPaths(root, { untracked = true } = {}) {
	const out = (await git(root, ["status", "--porcelain=v1", "-z", untracked ? "--untracked-files=all" : "--untracked-files=no"], { refresh: true, limit: 64 * 1024 * 1024 })).toString();
	const parts = out.split("\0");
	const rows = [];
	for (let i = 0; i < parts.length;) {
		const record = parts[i++];
		if (!record) continue;
		const code = record.slice(0, 2);
		const row = { code, path: record.slice(3) };
		if (/[RC]/.test(code)) row.oldPath = parts[i++] ?? "";
		rows.push(row);
	}
	return rows;
}

/** The record file of separate-branch sessions (paths only, mode 0600), so merge or drop still works after a restart. */
function isolationStore(dir) {
	const file = dir && join(dir, "git-isolations.json");
	const read = () => {
		if (!file) return [];
		try {
			const raw = JSON.parse(readFileSync(file, "utf8"));
			return (Array.isArray(raw?.items) ? raw.items : []).filter((row) => row && ISOLATION_ID.test(row.id) && ISOLATION_BRANCH.test(row.branch)
				&& [row.root, row.worktree, row.cwd].every((p) => typeof p === "string" && isAbsolute(p))).slice(-MAX_ISOLATIONS);
		} catch {
			return [];
		}
	};
	let memory = null;
	const write = (items) => {
		memory = items.slice(-MAX_ISOLATIONS);
		if (!file) return;
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, `${JSON.stringify({ v: 1, items: memory })}\n`, { mode: 0o600 });
			renameSync(tmp, file);
			chmodSync(file, 0o600);
		} catch {
			/* best effort: the branch and the worktree stay on disk either way */
		}
	};
	const list = () => (file ? read() : memory ?? []);
	return {
		list,
		get: (id) => list().find((row) => row.id === id) ?? null,
		add: (row) => write([...list().filter((r) => r.id !== row.id), row]),
		remove: (id) => write(list().filter((r) => r.id !== id)),
	};
}

/**
 * @param {object} deps
 * @param {object} deps.gitRead lib/git-read-service.js (authorizes folders and session bindings)
 * @param {string|null} [deps.dir] the plugin's state folder (null: records in memory only, for tests)
 * @param {(sessionId: string) => string|null} [deps.sessionCwd] a DSH session's working folder
 * @param {Function|null} [deps.gh] the GitHub CLI runner (lib/gh-cli.js); null when the computer has none
 */
export function createGitWriteService({ gitRead, dir = null, sessionCwd = () => null, now = () => Date.now(), gh }) {
	const isolations = isolationStore(dir);
	const busy = new Set();
	/** One Git write at a time per repository (two phones, or a double tap). */
	async function exclusive(key, fn) {
		if (busy.has(key)) throw fail(409, "git-busy");
		busy.add(key);
		try {
			return await fn();
		} finally {
			busy.delete(key);
		}
	}

	// ── 1. separate-branch sessions ──
	async function isolate(body) {
		const cwd = body?.cwd;
		if (typeof cwd !== "string" || !isAbsolute(cwd)) throw fail(400, "bad-request");
		protectedRoot(cwd);
		const root = protectedRoot(await gitRead.authorizeFolder(cwd));
		if (isolations.list().length >= MAX_ISOLATIONS) throw fail(429, "isolation-limit");
		let original;
		try {
			original = await repository(cwd);
		} catch (err) {
			if (err.code === "parallel-no-commit") throw fail(409, "isolation-no-commit");
			if (err.code === "parallel-not-git") throw fail(404, "not-git-repository");
			throw err;
		}
		if (original.root !== root) throw fail(403, "repository-not-authorized");
		return exclusive(original.root, async () => {
			const id = randomBytes(6).toString("hex");
			const branch = `dsh-work-${id}`;
			const folder = await mkdtemp(protectedRoot(join(dirname(original.root), ".dsh-work-")));
			const worktree = join(folder, basename(original.root) || "repository");
			let ownsBranch = false;
			try {
				await git(original.root, ["update-ref", `refs/heads/${branch}`, original.base, ""]);
				ownsBranch = true;
				// Filters are left as configured: the agent works in this copy, so Git LFS files must be real files.
				await git(original.root, ["worktree", "add", "--", worktree, branch], { refresh: true, timeout: 120_000 });
				const created = await gitLocation(worktree);
				if (created.root !== realpathSync(worktree) || created.common !== original.common) throw fail(409, "isolation-changed");
				const target = protectedRoot(realpathSync(join(created.root, relative(original.root, original.path))));
				if (!inside(created.root, target)) throw fail(403, "path-protected");
				const row = { id, branch, base: original.base, root: original.root, worktree: created.root, cwd: target, into: await branchOf(original.root), createdAt: now() };
				isolations.add(row);
				return { isolationId: id, branch, base: original.base, cwd: target };
			} catch (err) {
				await git(original.root, ["worktree", "remove", "--force", "--", worktree]).catch(() => {});
				if (ownsBranch) await git(original.root, ["branch", "-D", "--", branch]).catch(() => {});
				await rm(folder, { recursive: true, force: true }).catch(() => {});
				throw err;
			}
		});
	}

	/** What the phone shows for one record: the branch, where it merges, and whether anything would be lost. */
	async function describe(row) {
		let changes = null;
		let commits = null;
		try {
			changes = (await changedPaths(row.worktree)).length;
			commits = Number(lines(await git(row.root, ["rev-list", "--count", `${row.base}..refs/heads/${row.branch}`]))) || 0;
		} catch {
			/* gone or broken: the phone can still drop the record */
		}
		return {
			isolationId: row.id, branch: row.branch, into: row.into ? row.into.replace(/^refs\/heads\//, "") : null,
			createdAt: row.createdAt, changes, commits, exists: existsSync(row.worktree),
		};
	}

	/** `GET /git/isolation?sessionId=`: the separate branch this DSH session works on, or null. */
	async function isolationOf(sessionId) {
		const cwd = sessionCwd(sessionId);
		if (typeof cwd !== "string" || !isAbsolute(cwd)) return null;
		let real;
		try {
			real = realpathSync(cwd);
		} catch {
			return null;
		}
		const row = isolations.list().find((r) => inside(r.worktree, real));
		return row ? describe(row) : null;
	}

	/** Remove the worktree and the branch (`force`: the user chose to drop uncommitted work). */
	async function removeIsolation(row, { force, branchFlag }) {
		const folder = dirname(row.worktree);
		if (!ISOLATION_FOLDER.test(basename(folder))) throw fail(409, "isolation-changed");
		protectedRoot(row.worktree);
		if (existsSync(row.worktree)) {
			try {
				await git(row.root, ["worktree", "remove", ...(force ? ["--force"] : []), "--", row.worktree], { refresh: true, timeout: 120_000 });
			} catch (err) {
				throw /untracked|modified|dirty|contains/i.test(stderrOf(err)) ? fail(409, "isolation-dirty") : err;
			}
		} else {
			await git(row.root, ["worktree", "prune"]).catch(() => {});
		}
		await git(row.root, ["branch", branchFlag, "--", row.branch]).catch(() => {});
		await rmdir(folder).catch(() => {});
		isolations.remove(row.id);
	}

	/**
	 * `POST /git/isolation/finish {isolationId, choice: "merge"|"drop", confirm?}`.
	 * merge: the branch's commits go into the branch the repository had checked out (`--no-ff`, never a rebase or a
	 * force); uncommitted work on the separate branch is refused (`isolation-dirty`: commit it first), a conflict is
	 * aborted and reported (`merge-conflict`), and the original checkout must still be on that branch.
	 * drop: the worktree and the branch are deleted; with uncommitted changes or commits only after `confirm: true`.
	 */
	async function finish(body) {
		const { isolationId, choice, confirm } = body ?? {};
		if (!ISOLATION_ID.test(String(isolationId)) || !["merge", "drop"].includes(choice)) throw fail(400, "bad-request");
		const row = isolations.get(isolationId);
		if (!row) throw fail(404, "isolation-not-found");
		return exclusive(row.root, async () => {
			if (choice === "drop") {
				const info = await describe(row);
				if (confirm !== true && ((info.changes ?? 0) > 0 || (info.commits ?? 0) > 0)) throw fail(409, "isolation-has-work");
				await removeIsolation(row, { force: true, branchFlag: "-D" });
				return { isolationId: row.id, choice, merged: 0 };
			}
			// The repository the branch goes back into must still be an authorized one.
			const root = protectedRoot(await gitRead.authorizeFolder(row.root));
			if (root !== row.root) throw fail(403, "repository-not-authorized");
			if (!existsSync(row.worktree)) throw fail(409, "isolation-changed");
			if ((await changedPaths(row.worktree)).length) throw fail(409, "isolation-dirty");
			const original = await gitLocation(row.root);
			const current = await branchOf(original.root);
			if (!current) throw fail(409, "merge-detached");
			if (row.into && current !== row.into) throw fail(409, "merge-branch-changed");
			if (IN_PROGRESS.some((name) => existsSync(join(original.gitDir, name)))) {
				throw fail(409, "merge-in-progress");
			}
			const merged = Number(lines(await git(row.root, ["rev-list", "--count", `HEAD..refs/heads/${row.branch}`]))) || 0;
			if (merged > 0) {
				try {
					await git(row.root, ["merge", "--no-ff", "--no-edit", "-m", `Merge ${row.branch}`, `refs/heads/${row.branch}`], { refresh: true, timeout: 120_000 });
				} catch (err) {
					if (err.code === "repo-config-runs-commands") throw err; // T-379: say why, not "failed"
					const text = stderrOf(err);
					if (existsSync(join(original.gitDir, "MERGE_HEAD"))) {
						await git(row.root, ["merge", "--abort"], { refresh: true }).catch(() => {});
						throw fail(409, "merge-conflict");
					}
					if (/would be overwritten|local changes|untracked working tree files/i.test(text)) throw fail(409, "original-dirty");
					if (/tell me who you are|empty ident|user\.email|user\.name/i.test(text)) throw fail(409, "commit-identity-missing");
					throw fail(409, "merge-failed");
				}
			}
			await removeIsolation(row, { force: false, branchFlag: "-d" });
			return { isolationId: row.id, choice, merged };
		});
	}

	/** The repository a session's Git page is bound to (same checks as every read), never a protected one. */
	async function boundRoot(body) {
		const { sessionId, repositoryId } = body ?? {};
		if (typeof sessionId !== "string" || !sessionId || typeof repositoryId !== "string" || !repositoryId) throw fail(400, "bad-request");
		const root = protectedRoot(await gitRead.rootFor(sessionId, repositoryId));
		return gitLocation(root);
	}

	/** A branch name from the phone: `refs/heads/<name>` or `refs/remotes/<remote>/<name>`, checked by spelling. */
	function branchRef(value) {
		const m = typeof value === "string" ? BRANCH_REF.exec(value) : null;
		if (!m || value.includes("..") || value.includes("@{") || /\.lock(?:\/|$)|\.$/.test(value)) throw fail(400, "branch-invalid");
		return { kind: m[1] === "heads" ? "local" : "remote", name: m[2] };
	}

	// ── 2. switch branch ──
	/**
	 * `POST /git/switch {sessionId, repositoryId, branch, carryChanges?}`. Tracked changes stop the switch with
	 * `switch-dirty` unless the user chose to carry them; even then Git never overwrites them (`switch-would-overwrite`).
	 * A remote branch gets a local tracking branch of the same name (or the existing local one). Never `--force` or
	 * `--discard-changes`.
	 */
	async function switchBranch(body) {
		if (body?.force !== undefined || body?.discardChanges !== undefined) throw fail(400, "force-not-allowed");
		const location = await boundRoot(body);
		const target = branchRef(body.branch);
		return exclusive(location.root, async () => {
			if (IN_PROGRESS.some((name) => existsSync(join(location.gitDir, name)))) throw fail(409, "merge-in-progress");
			const changes = (await changedPaths(location.root, { untracked: false })).length;
			if (changes > 0 && body.carryChanges !== true) throw Object.assign(fail(409, "switch-dirty"), { changes });
			let local = target.name;
			let create = null;
			if (target.kind === "remote") {
				const remotes = lines(await git(location.root, ["remote"])).split("\n").filter(Boolean);
				const remote = remotes.filter((r) => target.name.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
				if (!remote) throw fail(404, "branch-not-found");
				local = target.name.slice(remote.length + 1);
				const exists = (await git(location.root, ["for-each-ref", "--format=%(refname)", `refs/heads/${local}`])).length > 0;
				if (!exists) create = `refs/remotes/${target.name}`;
			}
			if (await branchOf(location.root) === `refs/heads/${local}`) return { branch: `refs/heads/${local}`, carried: 0, created: false };
			const args = create ? ["switch", "--no-guess", "--create", local, "--track", create] : ["switch", "--no-guess", local];
			try {
				await git(location.root, args, { refresh: true, timeout: 120_000 });
			} catch (err) {
				const text = stderrOf(err);
				if (/would be overwritten|local changes|untracked working tree files/i.test(text)) throw fail(409, "switch-would-overwrite");
				if (/already (?:checked out|used by worktree)/i.test(text)) throw fail(409, "switch-branch-in-use");
				if (/invalid reference|not a commit|did not match|no such branch/i.test(text)) throw fail(404, "branch-not-found");
				throw fail(409, "git-command-failed");
			}
			return { branch: `refs/heads/${local}`, carried: changes, created: Boolean(create) };
		});
	}

	const refuseForce = (body) => {
		if (FORCE_KEYS.some((key) => body?.[key] !== undefined)) throw fail(400, "force-not-allowed");
	};
	const conflicted = (code) => code.includes("U") || code === "AA" || code === "DD";
	/** A path from `git status` must stay inside the repository and never be one of DSH's or the plugin's keys. */
	const checkPath = (root, path) => {
		const full = resolve(root, path);
		if (!path || path.includes("\0") || !inside(root, full) || full === root) throw fail(409, "path-invalid");
		if (isProtectedPath(full)) throw fail(403, "path-protected");
	};

	// ── 3a. commit ──
	/**
	 * `POST /git/commit {sessionId, repositoryId, message, scope: "staged"|"all"}`. "all" stages exactly the changed
	 * paths it checked (tracked and untracked, .gitignore respected), never a protected one.
	 */
	async function commit(body) {
		refuseForce(body);
		const message = typeof body?.message === "string" ? body.message.replace(/\r\n?/g, "\n").trim() : "";
		if (!message || message.length > MAX_MESSAGE || message.includes("\0")) throw fail(400, "commit-message-invalid");
		if (!["staged", "all"].includes(body?.scope)) throw fail(400, "bad-request");
		const location = await boundRoot(body);
		const { root } = location;
		return exclusive(root, async () => {
			if (IN_PROGRESS.some((name) => existsSync(join(location.gitDir, name)))) throw fail(409, "merge-in-progress");
			const rows = await changedPaths(root);
			if (rows.some((row) => conflicted(row.code))) throw fail(409, "commit-conflicted");
			const chosen = body.scope === "all" ? rows : rows.filter((row) => row.code[0] !== " " && row.code !== "??");
			if (!chosen.length) throw fail(409, "nothing-to-commit");
			const paths = [...new Set(chosen.flatMap((row) => [row.path, row.oldPath].filter(Boolean)))];
			for (const path of paths) checkPath(root, path);
			// Every staged path is checked too, whatever the scope: the commit takes the whole index.
			for (const row of rows) if (row.code[0] !== " " && row.code !== "??") for (const path of [row.path, row.oldPath].filter(Boolean)) checkPath(root, path);
			if (body.scope === "all") {
				await git(root, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: `${paths.join("\0")}\0`, refresh: true, timeout: 120_000 });
			}
			try {
				await git(root, ["commit", "--quiet", "--cleanup=whitespace", "-F", "-"], { input: message, refresh: true, timeout: 120_000 });
			} catch (err) {
				if (err.code === "repo-config-runs-commands") throw err; // T-379: say why, not "failed"
				const text = stderrOf(err);
				if (/tell me who you are|empty ident|user\.email|user\.name/i.test(text)) throw fail(409, "commit-identity-missing");
				if (/nothing to commit|no changes added|empty commit message|aborting commit due to empty/i.test(text)) throw fail(409, "nothing-to-commit");
				throw fail(409, "commit-failed");
			}
			const oid = lines(await git(root, ["rev-parse", "HEAD"]));
			return { oid, branch: await branchOf(root), files: chosen.length };
		});
	}

	// ── 3b. push (high risk: preview, then an explicit allow) ──
	const approvals = new Map();
	const config = async (root, key) => {
		try {
			return lines(await git(root, ["config", "--get", key]));
		} catch (err) {
			if (err.code === 1) return null;
			throw err;
		}
	};
	async function pushPlan(location) {
		const branch = await branchOf(location.root);
		if (!branch) throw fail(409, "push-detached");
		const local = branch.slice("refs/heads/".length);
		const remotes = lines(await git(location.root, ["remote"])).split("\n").filter(Boolean);
		if (!remotes.length) throw fail(409, "push-no-remote");
		const upstreamRemote = await config(location.root, `branch.${local}.remote`);
		const upstreamMerge = await config(location.root, `branch.${local}.merge`);
		let remote;
		let target;
		let setUpstream = false;
		if (upstreamRemote) {
			// A URL, "." or a remote that is gone: never pushed to.
			if (!remotes.includes(upstreamRemote)) throw fail(409, "push-remote-unknown");
			remote = upstreamRemote;
			target = upstreamMerge && upstreamMerge.startsWith("refs/heads/") ? upstreamMerge : branch;
		} else {
			remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : null;
			if (!remote) throw fail(409, "push-no-upstream");
			target = branch;
			setUpstream = true;
		}
		const args = pushArgs({ remote, local, target, setUpstream });
		const head = lines(await git(location.root, ["rev-parse", "--verify", "HEAD^{commit}"]));
		const tracking = `refs/remotes/${remote}/${target.slice("refs/heads/".length)}`;
		const known = (await git(location.root, ["for-each-ref", "--format=%(refname)", tracking])).length > 0;
		const range = known ? [`${tracking}..HEAD`] : ["HEAD", "--not", `--remotes=${remote}`];
		const ahead = Number(lines(await git(location.root, ["rev-list", "--count", ...range]))) || 0;
		const subjects = lines(await git(location.root, ["log", "--format=%s", "-n", "10", ...range])).split("\n").filter(Boolean).map((s) => s.slice(0, 200));
		let url = "";
		try {
			url = displayRemote(lines(await git(location.root, ["remote", "get-url", "--push", remote])));
		} catch {
			/* shown without an address */
		}
		return { remote, local, target, setUpstream, args, head, ahead, subjects, url };
	}

	/** `POST /git/push/preview {sessionId, repositoryId}`: what would be pushed, and a one-time approval id. */
	async function pushPreview(body) {
		refuseForce(body);
		const location = await boundRoot(body);
		const plan = await pushPlan(location);
		for (const [id, row] of approvals) if (row.expiresAt <= now()) approvals.delete(id);
		while (approvals.size >= MAX_PUSH_APPROVALS) approvals.delete(approvals.keys().next().value);
		const approvalId = randomBytes(12).toString("base64url");
		const expiresAt = now() + PUSH_APPROVAL_MS;
		approvals.set(approvalId, { sessionId: body.sessionId, repositoryId: body.repositoryId, root: location.root, plan, expiresAt });
		return {
			approvalId, expiresAt, risk: { level: "high", reasons: ["network"] },
			remote: plan.remote, remoteUrl: plan.url, branch: plan.local, target: plan.target.slice("refs/heads/".length),
			setUpstream: plan.setUpstream, ahead: plan.ahead, commits: plan.subjects,
		};
	}

	/** `POST /git/push {sessionId, repositoryId, approvalId, allow}`: runs the previewed push once, if nothing moved. */
	async function push(body) {
		refuseForce(body);
		const id = body?.approvalId;
		const approval = typeof id === "string" ? approvals.get(id) : undefined;
		if (!approval) throw fail(404, "push-approval-not-found");
		approvals.delete(id); // one time, allowed or not
		if (approval.sessionId !== body.sessionId || approval.repositoryId !== body.repositoryId) throw fail(403, "repository-not-authorized");
		if (approval.expiresAt <= now()) throw fail(410, "push-approval-expired");
		if (body.allow !== true) return { pushed: false };
		const location = await boundRoot(body);
		if (location.root !== approval.root) throw fail(403, "repository-not-authorized");
		return exclusive(location.root, async () => {
			const plan = await pushPlan(location);
			const before = approval.plan;
			if (plan.head !== before.head || plan.remote !== before.remote || plan.target !== before.target || plan.local !== before.local) throw fail(409, "push-stale");
			try {
				// Credentials are the computer's: the user's protocol settings apply (not the read-only "none allowed").
				await git(location.root, before.args, { extraEnv: { GIT_ALLOW_PROTOCOL: undefined }, refresh: true, timeout: 180_000 });
			} catch (err) {
				if (err.code === "repo-config-runs-commands") throw err; // T-379: say why, not "failed"
				const text = stderrOf(err);
				if (/\[rejected\]|non-fast-forward|fetch first|stale info|\[remote rejected\]/i.test(text)) throw fail(409, "push-rejected");
				if (/authentication failed|permission denied|could not read (?:username|password)|terminal prompts disabled|403|access denied|publickey/i.test(text)) throw fail(409, "push-auth-failed");
				if (/could not resolve host|unable to access|connection (?:refused|timed out|reset)|network is unreachable|timed out/i.test(text) || err.killed) throw fail(409, "push-network");
				throw fail(409, "push-failed");
			}
			return { pushed: true, remote: plan.remote, branch: plan.local, target: plan.target.slice("refs/heads/".length), ahead: plan.ahead };
		});
	}

	// ── 4. change review (T-319, lib/git-changes.js): read only. ──
	/** The commit a review compares with: where the separate branch left the one it merges into, else HEAD. */
	async function reviewBase(body) {
		const location = await boundRoot(body);
		const row = isolations.list().find((r) => {
			try {
				return inside(realpathSync(r.worktree), location.root);
			} catch {
				return false;
			}
		});
		let base = row?.base ?? "HEAD";
		if (row?.into) {
			try {
				base = lines(await git(location.root, ["merge-base", "HEAD", row.into]));
			} catch {
				/* the branch is gone: compare with where the copy started */
			}
		}
		return { root: location.root, row, base };
	}

	/**
	 * `POST /git/changes {sessionId, repositoryId}`: on a separate branch everything it would merge (committed and
	 * not), otherwise what is uncommitted; with the branch itself when there is one.
	 */
	async function changes(body) {
		const { root, row, base } = await reviewBase(body);
		return { ...(await changesAgainst(root, base)), isolation: row ? await describe(row) : null };
	}

	/** `POST /git/changes/diff {sessionId, repositoryId, path}`: one of those files. */
	async function changeDiff(body) {
		const { root, base } = await reviewBase(body);
		const path = body?.path;
		if (typeof path !== "string" || !allowedPath(root, path)) throw fail(400, "path-invalid");
		const file = (await changesAgainst(root, base)).files.find((f) => f.path === path);
		if (!file) return { diff: "", truncated: false, binary: false };
		return diffAgainst(root, base, path, { oldPath: file.oldPath, untracked: file.untracked });
	}

	// ── 5. pull request (lib/git-pr.js). `gh` is looked for on each request, so installing it needs no restart. ──
	const pr = () => createPrActions({ gh: gh === undefined ? findGh() : gh, boundRoot, exclusive });

	return {
		isolate, isolationOf, finish, switchBranch, commit, pushPreview, push, changes, changeDiff, _isolations: isolations,
		prStatus: (body) => pr().prStatus(body), prContext: (body) => pr().prContext(body), prCreate: (body) => pr().prCreate(body),
	};
}
