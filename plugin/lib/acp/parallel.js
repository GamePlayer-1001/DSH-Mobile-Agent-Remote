import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, rmdir, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { FILTER_CONFIG_RE, filterOverrides, GIT_SAFE_ARGS, gitEnv, resolveGit } from "../git-safe.js";
import { readBody, sendJson } from "../http-util.js";
import { isProtectedFile, isProtectedPath, realPathOf } from "../protected-paths.js";
import { READ_ONLY_MODES } from "./permission-levels.js"; // T-299: one table, also sent in /bootstrap
import { doingOf, FINDING_FORMAT, parseFindings, pendingOf, resultOf } from "./run-results.js";
import { AGENT_ID, DSH_AGENT_ID } from "./switches.js";
import { fromAgent } from "./briefs.js"; // T-375
import { bringBack, claimLook, LOOK_NOTE } from "./look-again.js"; // T-390 H2

/** T-374: the first message of a read-only look at a session that seems stuck (the hand-off context follows it). */
export const PEEK_NOTE = "Another agent's session in this folder seems stuck, and the user asked you to take a look. You are read-only here: change no files and run nothing that changes anything. From the conversation and the working changes below, say in a few sentences what it was doing, why it may be stuck, and what should happen next.";

const MAX_GROUPS = 32;
const MAX_AGENTS = 8;
const MAX_TEXT = 100_000;
const MAX_NOTE = 1000;
const MAX_DIFF = 32_000;
const MAX_PATCH = 16 * 1024 * 1024;
const DIFF_ARGS = ["--no-ext-diff", "--no-textconv", "--no-renames"];
const ROLES = ["write", "review", "fix"];
const ROLE_PROMPTS = {
	write: "Implement the task.",
	review: "Review the changes for correctness. Report concrete findings and leave the files untouched.",
	fix: "Use the review to fix the implementation and verify the result.",
};
/** D73 "review together": how many reviewers, the most careful mode each agent has, and what each step is asked. */
const MAX_REVIEWERS = 4;
const TOGETHER_PROMPTS = {
	review: `Review the code this task is about: correctness, security, performance and readability. Report concrete findings with file and line. ${FINDING_FORMAT} Read only: leave every file untouched.`,
	summary: `Several agents reviewed the task below. Merge their reviews into one list: drop duplicates, order by severity, and say where they disagree. ${FINDING_FORMAT} Read only: leave every file untouched.`,
};
const fail = (status, code) => Object.assign(new Error(code), { status, code });
const token = () => randomBytes(6).toString("hex");
const FILE_LIST_LIMIT = 64 * 1024 * 1024;
const isText = (text) => typeof text === "string" && text.length <= MAX_TEXT && text.trim() !== "";
const withoutNewline = (out) => out.toString().replace(/\r?\n$/, "");
const fields = (out) => out.toString().split("\0").filter(Boolean);
const identity = (path) => {
	const st = lstatSync(path);
	return `${st.dev}:${st.ino}`;
};
const inside = (dir, path) => {
	const part = relative(dir, path);
	return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
};

/** T-221: shared with lib/git-write-service.js (separate-branch sessions, commit, push, switch). */
export function git(cwd, args, { extraEnv, input, limit = 2 * 1024 * 1024, prefix = false, refresh = false, timeout = 30_000 } = {}) {
	const binary = resolveGit();
	if (!binary) throw fail(503, "git-unavailable");
	return new Promise((resolve, reject) => {
		const child = execFile(binary, [
			...GIT_SAFE_ARGS.filter((arg) => !refresh || arg !== "--no-optional-locks"),
			"-c", "submodule.recurse=false", "-c", "core.splitIndex=false",
			"-c", "core.sparseCheckout=false", "-c", "core.untrackedCache=false", "--literal-pathspecs", ...args,
		], { cwd, env: { ...gitEnv(), GIT_OPTIONAL_LOCKS: refresh ? "1" : "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", ...extraEnv }, encoding: "buffer", maxBuffer: limit, timeout, windowsHide: true }, (err, out, errOut) => {
			if (!err || (prefix && err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")) resolve(out);
			else reject(Object.assign(err, { stderrText: errOut?.toString?.() ?? "", stdoutText: out?.toString?.() ?? "" }));
		});
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}

async function filters(cwd) {
	try {
		return filterOverrides(await git(cwd, ["config", "--null", "--name-only", "--get-regexp", FILTER_CONFIG_RE]));
	} catch (err) {
		if (err.code !== 1) throw err;
		return [];
	}
}

function safePath(path) {
	if (isProtectedPath(path)) throw fail(403, "path-protected");
	return path;
}

export async function gitLocation(cwd) {
	if (typeof cwd !== "string" || !isAbsolute(cwd)) throw fail(400, "bad-request");
	safePath(cwd);
	let path;
	let root;
	try {
		path = realpathSync(cwd);
		root = withoutNewline(await git(path, ["rev-parse", "--show-toplevel"]));
	} catch (err) {
		if (err.status) throw err;
		throw fail(400, "parallel-not-git");
	}
	root = safePath(realpathSync(root));
	if (!inside(root, path)) throw fail(400, "parallel-not-git");
	const [common, gitDir] = await Promise.all(["--git-common-dir", "--git-dir"].map(async (flag) =>
		safePath(realpathSync(withoutNewline(await git(root, ["rev-parse", "--path-format=absolute", flag]))))));
	safePath(join(common, "objects"));
	return { root, path, common, gitDir };
}

export async function repository(cwd) {
	const location = await gitLocation(cwd);
	let base;
	try {
		base = withoutNewline(await git(location.root, ["rev-parse", "--verify", "HEAD^{commit}"]));
	} catch {
		throw fail(400, "parallel-no-commit");
	}
	return { ...location, base };
}

async function optionalRepository(cwd) {
	try {
		return await repository(cwd);
	} catch (err) {
		if (!["parallel-not-git", "parallel-no-commit"].includes(err.code)) throw err;
		return null;
	}
}

function safePaths(root, paths) {
	for (const name of paths) {
		const file = join(root, name);
		if (name.includes("\uFFFD") || file === root || !inside(root, file)) throw fail(409, "parallel-invalid-path");
		safePath(file);
		try {
			const st = lstatSync(file);
			if (st.isFile() && st.nlink > 1 && isProtectedFile(st)) throw fail(403, "path-protected");
		} catch (err) {
			if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
		}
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

async function withSnapshot(repo, fn) {
	const { root, common } = repo;
	const temporary = await mkdtemp(join(tmpdir(), "dsh-acp-index-"));
	try {
		const objects = join(temporary, "objects");
		await mkdir(objects);
		const extraEnv = {
			GIT_INDEX_FILE: join(temporary, "index"),
			GIT_OBJECT_DIRECTORY: objects,
			GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(common, "objects")),
		};
		const overrides = await filters(root);
		const run = (args, opts) => git(root, [...overrides, ...args], { ...opts, extraEnv });
		// Start from the worktree's own index, for its stat cache: `read-tree -m` keeps the stat data of every entry
		// that matches the base, so `add` below hashes only the files that changed. From an empty stat cache it hashed
		// every file and compare / finish ran into the 30 s limit on big repositories (audit 12-02). The copy keeps the
		// index's time stamp, which Git's racy-clean check compares entries against. Any trouble (no index yet, a split
		// or conflicted index): the plain read, as before.
		const seeded = await seedIndex(join(repo.gitDir, "index"), extraEnv.GIT_INDEX_FILE);
		try {
			await run(["read-tree", ...(seeded ? ["-m"] : []), repo.base]);
		} catch (err) {
			if (!seeded) throw err;
			await rm(extraEnv.GIT_INDEX_FILE, { force: true });
			await run(["read-tree", repo.base]);
		}
		// Every path of the repository: 2 MiB (the default) is about 24,000 long names, after which compare and keep failed.
		const candidates = await run(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { limit: FILE_LIST_LIMIT });
		safePaths(root, fields(candidates));
		if (candidates.length) await run(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: candidates });
		const diff = (args, opts) => run(["diff", "--cached", ...DIFF_ARGS, ...args, repo.against ?? repo.base, "--"], opts);
		return await fn(diff);
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}

const preview = async (diff, args, limit) => {
	const out = await diff(args, { limit: limit + 4, prefix: true });
	return { text: out.subarray(0, limit).toString().replace(/\uFFFD$/, ""), truncated: out.length > limit };
};

async function refreshTouchedPaths(root, paths, overrides) {
	let batch = [];
	let size = 0;
	const check = async () => {
		const status = await git(root, [...overrides, "status", "--porcelain=v1", "-z", "-uno", "--no-renames", "--", ...batch], { refresh: true });
		if (status.length) throw fail(409, "parallel-original-dirty");
	};
	for (const path of paths) {
		if (batch.length && size + Buffer.byteLength(path) > 8192) {
			await check();
			batch = [];
			size = 0;
		}
		batch.push(path);
		size += Buffer.byteLength(path) + 1;
	}
	if (batch.length) await check();
}

async function applyChosen(group, repo, authorize, requireActive) {
	return withSnapshot(repo, async (diff) => {
		const paths = fields(await diff(["--name-only", "-z"]));
		if (!paths.length) return;
		const original = await repository(group.root);
		if (original.root !== group.root || original.gitDir !== group.gitDir || original.common !== group.common ||
			!group.ref || group.ref !== await branchOf(original.root) ||
			["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"].some((name) => existsSync(join(original.gitDir, name)))) {
			throw fail(409, "parallel-original-changed");
		}
		safePaths(original.root, paths);
		const raw = await diff(["--raw", "-z"]);
		const metadata = fields(raw).filter((_, i) => i % 2 === 0);
		if (metadata.some((entry) => /^:(160000 \d+|\d+ 160000) /.test(entry))) throw fail(409, "parallel-submodule-change");
		let patch;
		try {
			patch = await diff(["--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/"], { limit: MAX_PATCH });
		} catch (err) {
			if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw fail(413, "parallel-patch-too-large");
			throw err;
		}
		const overrides = await filters(original.root);
		await authorize();
		const changed = new Set(fields(await git(original.root, ["diff", "--cached", ...DIFF_ARGS, "--name-only", "-z", group.base, "--"])));
		if (paths.some((name) => changed.has(name))) throw fail(409, "parallel-original-dirty");
		// Git apply --index can reject a restored file if its index stat cache is stale.
		await refreshTouchedPaths(original.root, paths, overrides);
		requireActive();
		try {
			await git(original.root, [...overrides, "apply", "--index", "--whitespace=nowarn", "-"], { input: patch });
		} catch (err) {
			if (err.code === 1 || err.code === 128) throw fail(409, "parallel-original-dirty");
			throw err;
		}
	});
}

export async function branchOf(root) {
	try {
		return withoutNewline(await git(root, ["symbolic-ref", "-q", "HEAD"]));
	} catch (err) {
		if (err.code !== 1) throw err;
		return null;
	}
}

const sessionRow = ({ agentId, branch, worktree, sessionId }) => ({ agentId, branch, worktree, sessionId });

// ── leftovers (audit 12-02): groups live in memory only, so a restart, a revoke or a cleanup that failed half-way leaves
// their worktrees and `dsh-acp-<agent>-<id>` branches on disk. A sweep removes those that hold nothing: ──
/** A group's folder (`mkdtemp` next to the repository), its worktrees' branches, and the mark keep-all leaves in it. */
const GROUP_FOLDER = /^\.dsh-acp-[A-Za-z0-9]{6}$/;
const GROUP_BRANCH = /^refs\/heads\/dsh-acp-([a-z0-9][a-z0-9._-]{0,79})-([a-f\d]{12})$/i;
const KEPT_MARK = ".dsh-acp-kept";
/** A leftover younger than this is left alone: it may belong to a group another plugin process is still starting. */
const SWEEP_MIN_AGE_MS = 10 * 60_000;
const MAX_REMEMBERED = 64;

/**
 * Remove this plugin's leftover worktrees and branches in the repository at `root`, except those of a live group
 * (`liveIds`). Only what matches our names (folder `.dsh-acp-XXXXXX/<agent>` on branch `dsh-acp-<agent>-<id>`) and holds
 * no work: a worktree with any change or untracked file, a locked one, one kept with keep-all, and a branch with a
 * commit no other branch or tag has are all left. `git worktree remove` without `--force` refuses a dirty worktree
 * again by itself. Returns how many of ours are left.
 */
async function sweepRepository(root, liveIds, now = Date.now()) {
	const location = await gitLocation(root);
	const listed = (await git(location.root, ["worktree", "list", "--porcelain", "-z"])).toString().split("\0\0").map(fields).filter((row) => row.length);
	const checkedOut = new Set();
	let left = 0;
	// A commit only this branch has (checked right before each removal, so the last branch holding a commit stays).
	const uniqueCommits = async (ref) => (await git(location.root, ["rev-list", "-n", "1", ref, "--not", `--exclude=${ref.slice("refs/heads/".length)}`, "--branches", "--tags", "--remotes"])).length > 0;
	for (const row of listed) {
		const path = row[0].replace(/^worktree /, "");
		const ref = row.find((line) => line.startsWith("branch "))?.slice(7);
		if (ref) checkedOut.add(ref);
		const m = ref && GROUP_BRANCH.exec(ref);
		const folder = dirname(path);
		if (!m || !GROUP_FOLDER.test(basename(folder)) || basename(path) !== m[1]) continue; // not ours
		if (liveIds.has(m[2].toLowerCase())) continue;
		try {
			safePath(path);
			const gone = !existsSync(path);
			if (!gone && (row.some((line) => line === "locked" || line.startsWith("locked ")) || existsSync(join(folder, KEPT_MARK)) ||
				now - lstatSync(folder).mtimeMs < SWEEP_MIN_AGE_MS)) throw new Error("keep");
			if (!gone && (await git(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"])).length) throw new Error("keep");
			if (await uniqueCommits(ref)) throw new Error("keep");
			await git(location.root, ["worktree", "remove", "--", path]);
			checkedOut.delete(ref);
			await git(location.root, ["branch", "-D", "--", ref.slice("refs/heads/".length)]);
			await rmdir(folder).catch(() => {}); // only once empty
		} catch {
			left++;
		}
	}
	// Branches of ours with no worktree (a start that failed between the branch and the worktree, or a removed folder).
	const refs = fields(await git(location.root, ["for-each-ref", "-z", "--format=%(refname)", "refs/heads/dsh-acp-"]));
	for (const ref of refs) {
		const m = GROUP_BRANCH.exec(ref);
		if (!m || checkedOut.has(ref) || liveIds.has(m[2].toLowerCase())) continue; // not ours, or counted above
		try {
			if (await uniqueCommits(ref)) throw new Error("keep");
			await git(location.root, ["branch", "-D", "--", ref.slice("refs/heads/".length)]);
		} catch {
			left++;
		}
	}
	return left;
}

/** The repositories that had groups, so a sweep after a restart knows where to look (paths only, mode 0600). */
function rememberedRoots(dir) {
	const file = dir && join(dir, "parallel-repos.json");
	const read = () => {
		try {
			const raw = JSON.parse(readFileSync(file, "utf8"));
			return Array.isArray(raw?.roots) ? raw.roots.filter((r) => typeof r === "string" && isAbsolute(r)).slice(-MAX_REMEMBERED) : [];
		} catch {
			return [];
		}
	};
	const write = (roots) => {
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, `${JSON.stringify({ v: 1, roots: roots.slice(-MAX_REMEMBERED) })}\n`, { mode: 0o600 });
			renameSync(tmp, file);
			chmodSync(file, 0o600);
		} catch {
			/* best effort: the next start in that repository sweeps it anyway */
		}
	};
	return {
		list: () => (file ? read() : []),
		add(root) {
			if (!file) return;
			const roots = read();
			if (!roots.includes(root)) write([...roots, root]);
		},
		remove(root) {
			if (!file) return;
			const roots = read();
			if (roots.includes(root)) write(roots.filter((r) => r !== root));
		},
	};
}

export function createParallelRoutes({ hub, catalog, canSee, isPaired, error, dir = null }) {
	const groups = new Map();
	const workflows = new Map();
	const applying = new Set();
	const requestDevices = new Set();
	let disposed = false;
	const paired = (device) => !device.revoked && isPaired(device);
	const active = (device) => {
		if (disposed || !paired(device)) throw fail(404, "not-found");
	};
	const visible = (device, id) => typeof id === "string" && AGENT_ID.test(id) && canSee(device.kind, id);
	async function allowed(device, ids) {
		active(device);
		for (const id of ids) {
			if (!visible(device, id) || !(await catalog.has(id))) throw fail(404, "agent-not-found");
		}
		active(device);
	}
	const owned = (row, device) => row && row.deviceId === (device.id ?? null);
	const remembered = rememberedRoots(dir);
	/** Sweep one repository's leftovers; never fails a request. A repository that is gone, or clean now, is forgotten. */
	async function sweep(root) {
		try {
			if (!(await sweepRepository(root, new Set(groups.keys())))) remembered.remove(root);
		} catch {
			if (!existsSync(root)) remembered.remove(root);
		}
	}
	// After a restart no group is live: sweep the repositories that had groups (in the background, after start-up).
	const swept = new Promise((resolve) => setImmediate(resolve)).then(async () => {
		for (const root of remembered.list()) {
			if (disposed) return;
			await sweep(root);
		}
	});
	const groupFor = (cwd) => [...groups.values()].find((group) => inside(group.folder, cwd));

	function retire(group) {
		// Keep the folder locked until the current operation settles. Leave its worktrees and refs on disk.
		group.revoked = true;
		if (!group.busy) groups.delete(group.id);
	}

	function release(group) {
		group.busy = false;
		if (group.revoked) groups.delete(group.id);
	}

	function revoke(id) {
		if (!id) return;
		for (const device of requestDevices) if (device.id === id) device.revoked = true;
		for (const group of groups.values()) if (group.deviceId === id) retire(group);
	}

	async function memberRepo(group, member) {
		const repo = await repository(member.worktree);
		if (repo.root !== member.worktree || repo.common !== group.common || identity(repo.gitDir) !== member.identity) {
			throw fail(409, "parallel-worktree-changed");
		}
		return { ...repo, against: group.base };
	}

	async function cleanup(group, requireActive) {
		const original = await gitLocation(group.root);
		if (original.root !== group.root || original.common !== group.common) throw fail(409, "parallel-original-changed");
		const registered = new Map((await git(group.root, ["worktree", "list", "--porcelain", "-z"])).toString()
			.split("\0\0").map((row) => {
				const [path, ...info] = fields(row);
				return [path, info.find((line) => line.startsWith("branch "))];
			}));
		let failed = false;
		for (const item of group.members) {
			try {
				const key = `worktree ${item.worktree}`;
				if (registered.has(key)) {
					safePath(item.worktree);
					if (item.identity && existsSync(item.worktree)) {
						const existing = await gitLocation(item.worktree);
						if (existing.root !== item.worktree || existing.common !== group.common || identity(existing.gitDir) !== item.identity) {
							throw fail(409, "parallel-worktree-changed");
						}
					} else if (registered.get(key) !== `branch refs/heads/${item.branch}`) throw fail(409, "parallel-worktree-changed");
					requireActive();
					await git(group.root, ["worktree", "remove", "--force", "--", item.worktree]);
				}
				if (item.ownsBranch) {
					requireActive();
					await git(group.root, ["branch", "-D", "--", item.branch]);
					item.ownsBranch = false;
				}
			} catch {
				requireActive();
				failed = true;
			}
		}
		requireActive();
		if (failed) throw fail(409, "parallel-cleanup-failed");
		try {
			await rmdir(group.folder);
		} catch (err) {
			if (err.code !== "ENOENT") throw fail(409, "parallel-cleanup-failed");
		}
		groups.delete(group.id);
	}

	async function start(body, device) {
		const { cwd, text, agentIds } = body ?? {};
		if (!isText(text) || !Array.isArray(agentIds) || agentIds.length < 2 || agentIds.length > MAX_AGENTS ||
			new Set(agentIds).size !== agentIds.length) throw fail(400, "bad-request");
		await allowed(device, agentIds);
		const original = await repository(cwd);
		for (const group of groups.values()) {
			if (group.deviceId && !isPaired({ kind: "phone", id: group.deviceId })) revoke(group.deviceId);
		}
		if (groupFor(original.root)) throw fail(409, "parallel-group-busy");
		remembered.add(original.root);
		await sweep(original.root); // what a revoke or a failed cleanup left here before
		const ref = await branchOf(original.root);
		const overrides = await filters(original.root);
		active(device);
		if (groups.size >= MAX_GROUPS) throw fail(429, "parallel-group-limit");
		const folder = await mkdtemp(safePath(join(dirname(original.root), ".dsh-acp-")));
		try {
			active(device);
			if (groups.size >= MAX_GROUPS) throw fail(429, "parallel-group-limit");
		} catch (err) {
			await rmdir(folder).catch(() => {});
			throw err;
		}
		const id = token();
		const group = { ...original, id, ref, folder, deviceId: device.id ?? null, members: [], finishing: false, busy: true };
		groups.set(id, group);
		try {
			for (const agentId of agentIds) {
				active(device);
				const branch = `dsh-acp-${agentId}-${id}`;
				const worktree = join(folder, agentId);
				const item = { agentId, branch, worktree };
				group.members.push(item);
				await git(original.root, ["update-ref", `refs/heads/${branch}`, original.base, ""]);
				item.ownsBranch = true;
				active(device);
				await git(original.root, [...overrides, "worktree", "add", "--", worktree, branch]);
				const created = await repository(worktree);
				if (created.root !== worktree || created.common !== original.common) throw fail(409, "parallel-worktree-changed");
				item.identity = identity(created.gitDir);
			}
			const sessions = [];
			for (const item of group.members) {
				await allowed(device, [item.agentId]);
				const target = safePath(realpathSync(join(item.worktree, relative(original.root, original.path))));
				if (!inside(item.worktree, target)) throw fail(403, "path-protected");
				const s = await hub.create(item.agentId, target, device);
				item.sessionId = s.id;
				sessions.push(s);
			}
			await allowed(device, agentIds);
			for (const s of sessions) {
				if (s.client.exited || s.endReason || s.turnRunning) throw fail(409, "agent-failed");
			}
			for (const s of sessions) void hub.sendText(s, text);
			return { groupId: id, baseCommit: original.base, sessions: group.members.map(sessionRow) };
		} catch (err) {
			const requirePaired = () => {
				if (paired(device)) return;
				retire(group);
				throw fail(404, "not-found");
			};
			requirePaired();
			group.finishing = true;
			await hub.endIn(group.folder, "parallel-start-failed");
			try {
				await cleanup(group, requirePaired);
			} catch {
				requirePaired();
				throw Object.assign(fail(409, "parallel-cleanup-failed"), { groupId: id });
			}
			throw err;
		} finally {
			release(group);
		}
	}

	async function withGroup(id, device, fn) {
		const group = groups.get(id);
		if (!owned(group, device) || group.revoked) throw fail(404, "parallel-group-not-found");
		if (group.busy) throw fail(409, "parallel-group-busy");
		group.busy = true;
		try {
			return await fn(group);
		} finally {
			release(group);
		}
	}

	async function compare(group, device) {
		if (group.finishing) throw fail(409, "parallel-group-busy");
		await allowed(device, group.members.map((item) => item.agentId));
		const sessions = [];
		for (const item of group.members) {
			const repo = await memberRepo(group, item);
			const stat = await withSnapshot(repo, (diff) => preview(diff, ["--stat=120,80"], 8192));
			sessions.push({ ...sessionRow(item), diffStat: stat.text, truncated: stat.truncated });
		}
		await allowed(device, group.members.map((item) => item.agentId));
		return { groupId: group.id, baseCommit: group.base, sessions };
	}

	async function finish(group, device, body) {
		const { choice, sessionId } = body ?? {};
		if (!["keep-one", "keep-all", "discard"].includes(choice)) throw fail(400, "bad-request");
		const item = group.members.find((s) => s.sessionId === sessionId);
		if (choice === "keep-one" && (!sessionId || !item)) throw fail(404, "session-not-found");
		if (group.cleanupChoice && choice !== "discard" && (choice !== group.cleanupChoice || sessionId !== group.applied)) {
			throw fail(409, "parallel-group-busy");
		}
		const authorize = () => allowed(device, group.members.map((s) => s.agentId));
		const requireActive = () => active(device);
		if (!group.cleanupChoice && choice !== "discard") await authorize();
		requireActive();
		group.finishing = true;
		try {
			await hub.endIn(group.folder, "parallel-finished");
			requireActive();
			if (choice === "keep-one" && !group.applied) {
				if (applying.has(group.gitDir)) throw fail(409, "parallel-original-busy");
				applying.add(group.gitDir);
				try {
					await applyChosen(group, await memberRepo(group, item), authorize, requireActive);
					group.applied = sessionId;
				} finally {
					applying.delete(group.gitDir);
				}
			}
			requireActive();
			if (choice === "keep-all") {
				try {
					writeFileSync(join(group.folder, KEPT_MARK), ""); // the sweep leaves what the user chose to keep
				} catch {
					/* the sweep still leaves a worktree with changes or commits */
				}
				groups.delete(group.id);
			}
			else {
				group.cleanupChoice = choice;
				await cleanup(group, requireActive);
			}
		} finally {
			group.finishing = Boolean(group.cleanupChoice);
		}
		return { groupId: group.id, choice, sessions: group.members.map(sessionRow) };
	}

	/**
	 * T-310: the earlier session's request, latest turns and command results within the computer's budget
	 * (lib/acp/handoff-context.js; the last reply alone when its history cannot be read), then the working changes.
	 */
	async function handoffContext(source, repo, history, { cut = false } = {}) {
		const patch = repo && await withSnapshot(repo, (diff) => preview(diff, ["--patch"], MAX_DIFF));
		return [
			history || (cut ? "" : fromAgent({ sessionId: source.id, agent: source.agentId, what: "its last reply" }, `Previous assistant reply:\n${source.reply}`)), // T-311: a cut has no "last reply"; T-375
			`Working changes:\n${patch?.text ?? ""}${patch?.truncated ? "\n[Diff truncated]" : ""}`,
		].filter(Boolean).join("\n\n");
	}

	/**
	 * With a `note` the new agent starts at once. Without one (T-316's "Continue with X", T-311) nothing runs: the new
	 * session waits, and the context goes with the user's first message there (`waiting` in the answer).
	 * `beforeTurn` (T-311): after a checkpoint rollback, only the history before that turn goes over.
	 */
	async function contextOf(sourceId, source, device, { beforeTurn, repo }) {
		const block = await hub.handoffBlock(sourceId, device, { beforeTurn }).catch(() => ({ text: "", turns: 0, omitted: 0 }));
		return { text: await handoffContext({ ...source, id: sourceId }, repo, block.text, { cut: Boolean(beforeTurn) }), turns: block.turns + block.omitted };
	}
	/** T-356: the same context once more, for a waiting session whose process ended (lib/acp/handoff-store.js). */
	hub.setContextAgain?.(async (row, device) => {
		const source = await hub.source(row.from, device);
		return source && visible(device, source.agentId) ? (await contextOf(row.from, source, device, { beforeTurn: row.beforeTurn, repo: await optionalRepository(source.cwd) })).text : null;
	});
	/**
	 * `peek: true` (T-374): another agent takes a read-only look at a session that seems stuck, while it may still run.
	 * The new session is in the agent's mode that changes nothing (READ_ONLY_MODES; an agent without one is refused),
	 * gets PEEK_NOTE with the same context as a hand-off, and starts at once. Only on the user's tap on the phone.
	 */
	async function handoff(body, device) {
		const { agentId, sourceSessionId, note = "", beforeTurn, look = false } = body ?? {};
		const peek = body?.peek ?? look; // T-390 H2: a look is a read-only peek whose answer comes back to the chat
		if (typeof sourceSessionId !== "string" || typeof note !== "string" || typeof peek !== "boolean" || typeof look !== "boolean" || (look && !peek)) throw fail(400, "bad-request");
		if (note.trim().length > MAX_NOTE) throw fail(413, "payload-too-large"); // never cut: the user would not know what was lost
		if (beforeTurn !== undefined && (!Number.isSafeInteger(beforeTurn) || beforeTurn < 1 || peek)) throw fail(400, "bad-request");
		if (peek && !Object.hasOwn(READ_ONLY_MODES, agentId)) throw fail(409, "no-read-only-mode");
		await allowed(device, [agentId]);
		const source = await hub.source(sourceSessionId, device);
		if (!source || !visible(device, source.agentId)) throw fail(404, "session-not-found");
		if (look && source.agentId === agentId) throw fail(409, "look-same-agent"); // ONE other agent
		if (source.running && !peek) throw fail(409, "turn-running");
		if (source.remote) throw fail(409, "handoff-remote-folder"); // T-336: its folder is not on this computer
		const startFrom = async (group) => {
			if (group?.finishing) throw fail(409, "parallel-group-busy");
			const item = group?.members.find(({ worktree }) => inside(worktree, realPathOf(source.cwd)));
			if (group && !item) throw fail(409, "parallel-worktree-changed");
			const repo = group ? await memberRepo(group, item) : await optionalRepository(source.cwd);
			const context = await contextOf(sourceSessionId, source, device, { beforeTurn, repo });
			await allowed(device, [agentId, source.agentId].filter((id) => id !== DSH_AGENT_ID)); // DSH is no catalog agent
			const release = look ? claimLook(sourceSessionId) : null;
			let s;
			try {
				s = await hub.create(agentId, source.cwd, device, peek ? READ_ONLY_MODES[agentId] : undefined, { handoffFrom: sourceSessionId });
			} catch (err) {
				release?.();
				throw err;
			}
			const first = peek ? `${look ? LOOK_NOTE : PEEK_NOTE}${note.trim() ? `\n\n${note.trim()}` : ""}` : note.trim();
			const waiting = !first;
			hub.tookOver(s, { from: sourceSessionId, agent: source.agentId, turns: context.turns, beforeTurn, held: waiting ? context.text : "" });
			if (look) {
				void hub.sendText(s, first, context.text).then((reason) => bringBack({ hub, device, reviewer: s, sourceId: sourceSessionId, reason }), () => false).finally(release);
			} else if (!waiting) void hub.sendText(s, first, context.text);
			return { sessionId: s.id, agentId, ...(waiting ? { waiting } : {}), ...(peek ? { peek } : {}), ...(look ? { look } : {}) };
		};
		const group = groupFor(realPathOf(source.cwd));
		return group ? withGroup(group.id, device, startFrom) : startFrom();
	}

	/** A preset's folder: a real directory outside a parallel group's copies. */
	async function workflowFolder(cwd) {
		const original = await optionalRepository(cwd);
		const target = realpathSync(safePath(cwd));
		if (!lstatSync(target).isDirectory()) throw fail(400, "bad-request");
		if (groupFor(target)) throw fail(409, "parallel-group-busy");
		return { original, target };
	}

	function newWorkflow(device, agentIds, preset) {
		if (workflows.size >= MAX_GROUPS) {
			const completed = [...workflows.values()].find((row) => row.status !== "running");
			if (!completed) throw fail(429, "handoff-workflow-limit");
			workflows.delete(completed.workflowId);
		}
		const row = { workflowId: token(), preset, status: "running", sessions: [], deviceId: device.id ?? null, agentIds, live: new Map(), stopped: false, startedAt: Date.now() };
		workflows.set(row.workflowId, row);
		return row;
	}

	/** A step's session is listed (and can be stopped with the run) from the moment it exists. */
	async function track(row, role, agentId, s) {
		const step = { role, agentId, sessionId: s.id, state: "running" };
		row.sessions.push(step);
		row.live.set(s.id, s);
		if (row.stopped) {
			await settle(row, step, false);
			throw fail(409, "workflow-stopped");
		}
		return step;
	}

	async function settle(row, step, ok) {
		const s = row.live.get(step.sessionId);
		row.live.delete(step.sessionId);
		step.state = ok ? "done" : "failed";
		if (s && !s.endReason) await hub.stop(s, "handoff-step-ended");
	}

	function failed(row, err) {
		row.status = "failed";
		row.endedAt = Date.now();
		row.error = row.stopped ? "workflow-stopped" : err.status ? err.code : "handoff-failed";
	}

	/** "Stop all": every session of the run ends; what they changed stays in the folder. */
	async function stopWorkflow(row) {
		if (row.status !== "running") return;
		row.stopped = true;
		await Promise.all([...row.live.values()].map((s) => hub.stop(s, "workflow-stopped")));
	}

	async function workflow(body, device) {
		const { cwd, text, roles } = body;
		if (!isText(text) || !ROLES.every((role) => typeof roles?.[role] === "string")) throw fail(400, "bad-request");
		const agentIds = ROLES.map((role) => roles[role]);
		await allowed(device, agentIds);
		const { original, target } = await workflowFolder(cwd);
		const row = newWorkflow(device, agentIds, "write-review-fix");
		let s;
		try {
			s = await hub.create(roles.write, target, device);
		} catch (err) {
			workflows.delete(row.workflowId);
			throw err;
		}
		void (async () => {
			let context = ROLE_PROMPTS.write;
			try {
				for (const role of ROLES) {
					const agentId = roles[role];
					const step = await track(row, role, agentId, s);
					let reason;
					let source;
					let history = "";
					try {
						await allowed(device, [agentId]);
						reason = await hub.sendText(s, text, context);
						source = await hub.source(s.id, device);
						history = await hub.handoffContext(s.id, device).catch(() => ""); // T-310, while the session is still open
					} finally {
						await settle(row, step, reason === "end_turn");
					}
					if (reason !== "end_turn") throw fail(409, "handoff-step-incomplete");
					if (role === "fix") break;
					const next = ROLES[ROLES.indexOf(role) + 1];
					await allowed(device, [agentId, roles[next]]);
					const repo = await optionalRepository(target);
					const snapshot = await handoffContext(source && { ...source, id: s.id }, repo && { ...repo, against: original?.base }, history);
					context = `${ROLE_PROMPTS[next]}\n\n${snapshot}`;
					await allowed(device, [agentId, roles[next]]);
					if (row.stopped) throw fail(409, "workflow-stopped");
					s = await hub.create(roles[next], target, device, undefined, { handoffFrom: s.id });
				}
				row.status = "completed";
				row.endedAt = Date.now();
			} catch (err) {
				failed(row, err);
			}
		})();
		return { workflowId: row.workflowId };
	}

	/**
	 * D73 "review together": 2-4 agents review the same task at once, each in its most careful phone mode (read-only
	 * where the agent has one, otherwise every command and edit asks the phone); then one agent merges what the
	 * reviewers who finished said. The reviews run in the session's folder and change nothing on purpose.
	 */
	async function reviewTogether(body, device) {
		const { cwd, text, reviewers, summarizer } = body;
		if (!isText(text) || !Array.isArray(reviewers) || reviewers.length < 2 || reviewers.length > MAX_REVIEWERS
			|| !reviewers.every((id) => typeof id === "string") || typeof summarizer !== "string") throw fail(400, "bad-request");
		const agentIds = [...reviewers, summarizer];
		await allowed(device, agentIds);
		const { target } = await workflowFolder(cwd);
		const row = newWorkflow(device, agentIds, "review-together");
		const started = [];
		try {
			for (const agentId of reviewers) {
				const s = await hub.create(agentId, target, device, READ_ONLY_MODES[agentId]);
				started.push({ s, step: await track(row, "review", agentId, s) });
			}
		} catch (err) {
			await Promise.all(started.map(({ step }) => settle(row, step, false)));
			workflows.delete(row.workflowId);
			throw err;
		}
		void (async () => {
			try {
				const replies = await Promise.all(started.map(async ({ s, step }) => {
					let reason;
					let source;
					try {
						await allowed(device, [step.agentId]);
						reason = await hub.sendText(s, text, TOGETHER_PROMPTS.review);
						source = await hub.source(s.id, device);
					} catch {
						reason = null;
					} finally {
						await settle(row, step, reason === "end_turn");
					}
					if (reason === "end_turn") step.issues = parseFindings(source?.reply).total; // D78
					return reason === "end_turn" ? { agentId: step.agentId, sessionId: s.id, reply: source?.reply ?? "" } : null;
				}));
				if (row.stopped) throw fail(409, "workflow-stopped");
				const done = replies.filter(Boolean);
				if (!done.length) throw fail(409, "handoff-step-incomplete");
				await allowed(device, [summarizer]);
				const share = Math.floor(MAX_DIFF / done.length);
				const context = [TOGETHER_PROMPTS.summary, ...done.map(({ agentId, sessionId, reply }) => fromAgent({ sessionId, agent: agentId, what: "its review" }, // T-375
					`Review by ${agentId}:\n${reply.length > share ? `${reply.slice(0, share)}\n[Review truncated]` : reply}`))].join("\n\n");
				const s = await hub.create(summarizer, target, device, READ_ONLY_MODES[summarizer]);
				const step = await track(row, "summary", summarizer, s);
				let reason;
				let source;
				try {
					await allowed(device, [summarizer]);
					reason = await hub.sendText(s, text, context);
					source = await hub.source(s.id, device);
				} finally {
					await settle(row, step, reason === "end_turn");
				}
				if (reason !== "end_turn") throw fail(409, "handoff-step-incomplete");
				row.result = resultOf(source?.reply); // D78: the run page's result card
				row.status = "completed";
				row.endedAt = Date.now();
			} catch (err) {
				failed(row, err);
			}
		})();
		return { workflowId: row.workflowId };
	}

	/**
	 * `GET /agents/parallel/check?cwd=<absolute folder>` (phone only, T-92): can a parallel run start here? Reads only;
	 * starts nothing. `{ ok, supported, reason? }`: `reason` is what `POST /agents/parallel` would refuse with
	 * (`parallel-not-git`, `parallel-no-commit`, `path-protected`, `git-unavailable`, `parallel-group-busy`).
	 */
	async function check(cwd) {
		if (typeof cwd !== "string" || !isAbsolute(cwd)) throw fail(400, "bad-request");
		let original;
		try {
			original = await repository(cwd);
		} catch (err) {
			if (!err.status || err.code === "bad-request") throw err;
			return { supported: false, reason: err.code };
		}
		if (groupFor(original.root)) return { supported: false, reason: "parallel-group-busy" };
		return { supported: true };
	}

	const match = (sub) => /^\/(parallel|handoff)(?:\/([a-f\d]{12})(\/finish)?)?$/.exec(sub);
	return {
		matches(sub) {
			if (sub === "/parallel/check") return true;
			const route = match(sub);
			return Boolean(route && (route[1] === "parallel" || !route[2]));
		},
		busy: () => groups.size > 0 || [...workflows.values()].some((row) => row.status === "running"),
		canOpen(cwd) {
			return !cwd || ![...groups.values()].some((group) => (group.finishing || group.revoked) && inside(group.folder, realPathOf(cwd)));
		},
		revoke,
		/** The start-up sweep of leftovers (tests wait for it). */
		swept,
		dispose() { disposed = true; },
		async handle(req, res, url, sub, method, device) {
			const read = method === "GET" || method === "HEAD";
			if (device.kind !== "phone") {
				if (!read) req.resume?.();
				return error(res, 403, "device-not-allowed");
			}
			if (sub === "/parallel/check") {
				if (!read) {
					req.resume?.();
					return error(res, 405, "method-not-allowed");
				}
				try {
					active(device);
					const result = await check(url.searchParams.get("cwd"));
					active(device);
					return sendJson(res, 200, { ok: true, ...result });
				} catch (err) {
					if (!paired(device)) return error(res, 404, "not-found");
					if (err.status) return error(res, err.status, err.code);
					return error(res, 502, "parallel-git-failed");
				}
			}
			const [, route, id, end] = match(sub);
			const post = route === "parallel" ? !id || Boolean(end) : !read;
			if (post ? method !== "POST" : !read) return error(res, 405, "method-not-allowed");
			if (route === "parallel" && device.id) {
				device = { ...device };
				requestDevices.add(device);
			}
			let body;
			try {
				if (post) {
					try {
						body = JSON.parse(await readBody(req)) ?? {};
					} catch (err) {
						return err.status === 413 ? error(res, 413, "payload-too-large") : error(res, 400, "bad-request");
					}
				}
				active(device);
				let result;
				if (route === "parallel") {
					if (!id) result = await start(body, device);
					else result = await withGroup(id, device, (group) => end ? finish(group, device, body) : compare(group, device));
				} else if (post) {
					if (typeof body?.stop === "string") {
						const row = workflows.get(body.stop);
						if (!owned(row, device)) throw fail(404, "handoff-workflow-not-found");
						await stopWorkflow(row);
						result = { workflowId: row.workflowId };
					} else if (body?.preset === undefined) result = await handoff(body, device);
					else if (body.preset === "write-review-fix") result = await workflow(body, device);
					else if (body.preset === "review-together") result = await reviewTogether(body, device);
					else throw fail(400, "bad-request");
				} else {
					const row = workflows.get(url.searchParams.get("workflowId"));
					if (!owned(row, device)) throw fail(404, "handoff-workflow-not-found");
					await allowed(device, row.agentIds);
					const { workflowId, preset, status, error, startedAt, endedAt } = row;
					const sessions = row.sessions.map((step) => {
						const live = row.live.get(step.sessionId);
						const pending = pendingOf(live);
						const doing = doingOf(live); // D78 (`agent-run-results`): the one line the run page shows
						return { ...step, ...(pending && { pending }), ...(doing && { doing }) };
					});
					result = { workflowId, preset, status, sessions, startedAt, ...(endedAt && { endedAt }), ...(row.result && { result: row.result }), ...(error && { error }) };
				}
				active(device);
				return sendJson(res, post && !end ? 202 : 200, { ok: true, ...result });
			} catch (err) {
				if (!paired(device)) return error(res, 404, "not-found");
				if (err.groupId) return sendJson(res, err.status, { error: err.code, groupId: err.groupId });
				if (err.status) return error(res, err.status, err.code);
				if (route === "handoff" && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return hub.failure(res, err, body?.agentId ?? body?.roles?.write ?? body?.reviewers?.[0]);
				// An agent that stopped or did not answer while it was being started is not a Git failure.
				if (err.code === "exited" || err.code === "timeout") return error(res, 502, "agent-failed", err.code);
				return error(res, 502, "parallel-git-failed");
			} finally {
				requestDevices.delete(device);
			}
		},
	};
}
