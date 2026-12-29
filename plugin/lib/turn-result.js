/**
 * Result card at the end of a turn (T-104, plan §5.18).
 *
 * When a turn ends the phone gets one `turn/result` frame:
 *
 *   { type: "turn/result", sessionId, turn, reason, at,
 *     files: [{ path, status: "A"|"M"|"D"|"R", from?, added?, removed? }], filesSource: "git"|"tools",
 *     base,                            // the folder `path` is relative to: the repo root, or the session's folder
 *     filesMore,                       // files left out past MAX_FILES
 *     checks: [{ command, exitCode, ok, timedOut?, unknown?, inferred? }],   // unknown: the shell hid its exit status
 *                                      // (`| tail`); inferred: no exit status, `ok` read from the output's summary
 *     open,                            // the agent's last reply of the turn, as written (clamped), or ""
 *     replay? }                        // true on the copy sent again when an app connects (not a turn that just ended)
 *
 * Files: a snapshot of the working tree at turn start is compared with the tree at turn end. In a Git repo that is
 * `git status` plus the stat signature of every dirty file (and HEAD, for commits made during the turn); a file
 * changed in the turn is one whose status or signature differs. Outside a repo it is the files the agent's file
 * tools wrote (write, edit, str_replace_editor, apply_patch), since nothing else is cheap to compare.
 * T-122: when every shell command of the turn only read or ran checks, the Git list keeps just the files the turn's
 * file tools (and its subagents') wrote, so another process editing the same folder meanwhile is not mixed in. Files
 * the tools wrote outside the repo are listed by absolute path (D46).
 * Checks: shell tool calls whose command looks like a test, build, lint or type check, with the exit status the
 * shell tool reported. `open`: the agent's last non-empty reply, verbatim (the card labels it "The agent's last
 * reply"; we never guess which part is unfinished).
 *
 * The tracker (`createTurnTracker`) takes host-neutral inputs (start, toolCall, toolResult, reply, end), so a
 * session driven over ACP (T-90) can feed the same card; `dshEventAdapter` maps DSH session events onto it.
 *
 * Privacy: results live in memory only (last result per session, MAX_SESSIONS sessions) and are never logged.
 * Switch: `turnResult.enabled` in the plugin config (lib/config.js). Off → no snapshot, no frame, no feature name:
 * behaviour equals 3.5.x. Old apps ignore the unknown frame type.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { FILTER_CONFIG_RE, GIT_SAFE_ARGS, filterOverrides, gitEnv, resolveGit } from "./git-safe.js";
import { isProtectedPath } from "./protected-paths.js";
import { resultFileScope } from "./acp/result-files.js";
import { inferCheckOutcome } from "./check-output.js";
import { turnCheckpoints } from "./checkpoints.js"; // T-311

export const FRAME_TYPE = "turn/result";
export const MAX_FILES = 200;
export const MAX_CHECKS = 30;
export const MAX_OPEN_CHARS = 4000;
export const MAX_SESSIONS = 50;
/** A connect replays the newest cards only: it is written at once, past the slow-stream check (256 KiB unsent). */
export const MAX_REPLAY = 10;
export const MAX_REPLAY_BYTES = 128 * 1024;
const GIT_TIMEOUT_MS = 10_000;

/** File tools of DSH (packages/fs/tool-fs, tool-str-replace-editor) and common ACP agents. */
export const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "write_file", "edit_file", "create_file", "str_replace_editor", "str_replace_based_edit_tool"]);
export const PATCH_TOOLS = new Set(["apply_patch", "patch"]);
export const SHELL_TOOLS = new Set(["bash", "pwsh", "bash_persistent", "pwsh_persistent", "shell", "terminal", "run_terminal_cmd", "exec", "execute"]);

/**
 * A command counts as a check when one of its pipeline parts starts with a known test / build / lint tool.
 * Plain `ls`, `cat`, `git` are not checks.
 */
const CHECK_RE = new RegExp(
	[
		String.raw`(npm|pnpm|yarn|bun)\s+(run\s+)?(test|build|lint|check|typecheck|type-check|gate|ci|verify|e2e)\b`,
		String.raw`npm\s+t(\s|$)`,
		String.raw`(npx\s+)?(jest|vitest|mocha|ava|tap|playwright\s+test|eslint|tsc|biome|prettier\s+--check)\b`,
		String.raw`node\s+--test\b`,
		String.raw`(python3?\s+-m\s+)?(pytest|unittest|mypy|ruff|flake8|tox|nox)\b`,
		String.raw`go\s+(test|build|vet)\b`,
		String.raw`cargo\s+(test|build|check|clippy|nextest)\b`,
		String.raw`(flutter|dart)\s+(test|analyze|build)\b`,
		String.raw`(\./)?gradlew?\s+\S*(test|build|assemble|check|lint)\w*`,
		String.raw`mvn\s+\S*(test|package|verify|install)\b`,
		String.raw`(make|ninja)(\s|$)`,
		String.raw`cmake\s+--build\b`,
		String.raw`ctest\b`,
		String.raw`xcodebuild\b`,
		String.raw`swift\s+(test|build)\b`,
		String.raw`dotnet\s+(test|build)\b`,
		String.raw`(bundle\s+exec\s+)?(rspec|rake\s+test)\b`,
		String.raw`phpunit\b`,
		String.raw`deno\s+(test|check|lint)\b`,
	].map((p) => `(?:${p})`).join("|"),
);

/**
 * Shell list and pipeline operators, captured: `&&`, `||`, `|` / `|&`, `;`, a newline, and a lone `&` (background),
 * but not the `&` of a redirection such as `2>&1` or `&>`.
 */
export const SHELL_SEP_RE = /(&&|\|\||\|&?|;|\n|(?<![<>&])&(?![>&]))/;

/** What runs a command without changing whose exit status it is: dropped before the tool is looked for. */
export const WRAPPER_RE = /^(?:(?:sudo|time|nice|env)\s+(?:-\S+\s+)*|timeout\s+(?:-\S+\s+)*\d+(?:\.\d+)?[smhd]?\s+|(?:uv|poetry|pipenv)\s+run\s+|(?:ba|z)?sh\s+-l?c\s+["']|\w+=\S*\s+)+/;
/** A package manager's own flags and workspace choice, between its name and the script. */
const PM_FLAGS_RE = /^(npm|pnpm|yarn|bun)\s+(?:(?:-r|--recursive|-s|--silent|workspaces|(?:--prefix|--filter|-F|-C|--dir|--workspace|-w|workspace)(?:=|\s+)\S+)\s+)+/;

const isCheckSegment = (raw) => {
	const part = raw.trim().replace(WRAPPER_RE, "").replace(/["']$/, "").replace(PM_FLAGS_RE, "$1 ").replace(/^npx\s+(?:-y|--yes)\s+/, "npx ").replace(/^(?:cd\s+\S+\s*)$/, "");
	if (part === "") return false;
	const m = CHECK_RE.exec(part);
	return Boolean(m && m.index === 0);
};

/** Whether a shell command is a test, build, lint or type check. */
export function isCheckCommand(command) {
	if (typeof command !== "string") return false;
	return command.split(SHELL_SEP_RE).some((seg, i) => i % 2 === 0 && isCheckSegment(seg));
}

/**
 * Whether the exit status of the whole command is the checks' own (audit F2). It is when every check is followed only
 * by `&&` (a failing check stops the list there), or by pipes under `set -o pipefail`. After `|`, `||`, `;`, a newline
 * or `&` the status is another command's: `npm test | tail` exits 0 when the tests fail.
 */
export function checkStatusReadable(command) {
	if (typeof command !== "string") return false;
	const parts = command.split(SHELL_SEP_RE);
	while (parts.length > 1 && parts[parts.length - 1].trim() === "") parts.splice(-2, 2); // "npm test;" ends with nothing
	const pipefail = /\bpipefail\b/.test(command);
	for (let i = 0; i < parts.length; i += 2) {
		if (!isCheckSegment(parts[i])) continue;
		for (let j = i + 1; j < parts.length; j += 2) {
			const sep = parts[j];
			if (sep === "&&" || (pipefail && (sep === "|" || sep === "|&"))) continue;
			return false;
		}
	}
	return true;
}

/** Commands that only read (T-122): a turn that ran nothing else changed only the files its file tools named. */
const READ_RE = /^(?:ls|ll|cat|head|tail|less|wc|grep|egrep|fgrep|rg|ag|find|fd|tree|pwd|echo|printf|which|whereis|type|file|stat|du|df|date|whoami|uname|printenv|true|false|cd|pushd|popd|sleep|diff|cmp|sort|uniq|cut|tr|jq|nl|basename|dirname|realpath|readlink|ps|id|hostname|sed|awk|git\s+(?:status|diff|log|show|blame|rev-parse|ls-files|ls-tree|grep|describe|shortlog|cat-file))(?=\s|$)/;
/** Flags that make one of those write (`sed -i`, `find -delete`, `sort -o`). */
const WRITE_FLAG_RE = { sed: /\s(?:-[a-zA-Z]*i|--in-place)/, find: /\s-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/, sort: /\s(?:-o|--output)/ };
/** Redirections that write nothing: `2>&1`, `>/dev/null`. */
const HARMLESS_REDIRECT_RE = /\d*>&\d+|&>\s*\/dev\/null|\d*>>?\s*\/dev\/null/g;

/** Whether a shell command only reads or runs checks: no redirection into a file, no substitution, no other program. */
export function isQuietCommand(command) {
	if (typeof command !== "string") return false;
	if (/`|\$\(/.test(command) || command.replace(HARMLESS_REDIRECT_RE, "").includes(">")) return false;
	return command.split(SHELL_SEP_RE).every((seg, i) => {
		if (i % 2 === 1) return true;
		const part = seg.trim().replace(WRAPPER_RE, "").replace(/["']$/, "").trim();
		if (part === "" || isCheckSegment(seg)) return true;
		const m = READ_RE.exec(part);
		return Boolean(m) && !WRITE_FLAG_RE[m[0]]?.test(part);
	});
}

/** Checks whose result is known (finished, not hidden by the shell): `{ known, failed, unknown }` counts. */
export function checkCounts(checks) {
	const known = checks.filter((c) => !c.unknown && (Number.isInteger(c.exitCode) || c.timedOut === true || c.inferred === true));
	return { known: known.length, failed: known.filter((c) => !c.ok).length, unknown: checks.length - known.length };
}

/**
 * The exit status a shell tool reported in its result text. DSH's bash/pwsh tools end a non-zero exit with
 * `[exit code: N]` and print nothing for 0; the persistent shells end with `[Command finished with exit code N]`.
 * @returns {{exitCode: number|null, timedOut: boolean}}
 */
export function exitStatusOf(text, { isError = false, exitCode } = {}) {
	if (Number.isInteger(exitCode)) return { exitCode, timedOut: false };
	const t = typeof text === "string" ? text : "";
	const timedOut = /\[(?:timed out|timeout)\b/i.test(t);
	// The tool puts its marker at the end: the same words further up are the command's own output.
	let found = null;
	for (const m of t.trimEnd().split("\n").slice(-2).join("\n").matchAll(/\[(?:exit code:|Command finished with exit code|shell exited: code)\s*(-?\d+)\]/g)) found = Number(m[1]);
	if (found !== null) return { exitCode: found, timedOut };
	if (timedOut) return { exitCode: null, timedOut };
	return { exitCode: isError ? null : 0, timedOut: false };
}

/** Files a file tool call touches: [{ path, status?, from? }] (absolute or relative as given). */
export function filesOfToolCall(name, args) {
	const n = String(name ?? "").toLowerCase();
	let a = args;
	if (typeof a === "string") {
		try { a = JSON.parse(a); } catch { a = { patch: a }; }
	}
	if (!a || typeof a !== "object") return [];
	if (WRITE_TOOLS.has(n)) {
		if (n.startsWith("str_replace") && a.command === "view") return [];
		const p = a.file_path ?? a.path ?? a.filePath ?? a.target_file;
		if (typeof p !== "string" || p === "") return [];
		return [{ path: p, ...(n.startsWith("str_replace") && a.command === "create" ? { status: "A" } : {}) }];
	}
	if (PATCH_TOOLS.has(n)) {
		const text = [a.patch, a.input, a.diff, a.content].find((v) => typeof v === "string") ?? "";
		const out = [];
		let last = null;
		for (const line of text.split("\n")) {
			let m;
			if ((m = /^\*\*\* Add File:\s*(.+)$/.exec(line))) out.push((last = { path: m[1].trim(), status: "A" }));
			else if ((m = /^\*\*\* Update File:\s*(.+)$/.exec(line))) out.push((last = { path: m[1].trim(), status: "M" }));
			else if ((m = /^\*\*\* Delete File:\s*(.+)$/.exec(line))) out.push((last = { path: m[1].trim(), status: "D" }));
			else if ((m = /^\*\*\* Move to:\s*(.+)$/.exec(line)) && last) {
				last.from = last.path;
				last.path = m[1].trim();
				last.status = "R";
			}
		}
		return out;
	}
	return [];
}

export { gitEnv, GIT_SAFE_ARGS } from "./git-safe.js";

/** Card-only options: unquoted paths, and paths taken literally (a file named `:x` or `*.js` is that file). */
const CARD_ARGS = ["-c", "core.quotepath=off", "--literal-pathspecs"];

function execGit(cwd, args) {
	return new Promise((res, rej) => {
		const git = resolveGit(); // absolute: never a `git` inside the repository (audit F4)
		if (!git) return rej(Object.assign(new Error("git not found on PATH"), { code: "ENOENT" }));
		execFile(git, [...GIT_SAFE_ARGS, ...CARD_ARGS, ...args], { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", windowsHide: true, env: gitEnv() }, (err, stdout) => {
			if (err) rej(err);
			else res(stdout);
		});
	});
}

/**
 * Default Git runner: read-only and inert. A repo's own config cannot run anything: core.fsmonitor and hooks are
 * off for every call, and the commands that read worktree files (`status`, `diff`) get every configured
 * filter blanked out (and not required); `hash-object` runs with `--no-filters`. Bounded time and output.
 * The shared rules are in lib/git-safe.js.
 */
export async function runGit(cwd, args) {
	const sub = args[0];
	if (sub === "status" || sub === "diff") {
		let names = "";
		try {
			names = await execGit(cwd, ["config", "--null", "--name-only", "--get-regexp", FILTER_CONFIG_RE]);
		} catch (err) {
			if (err?.code !== 1) throw err; // 1: no filter configured
		}
		return execGit(cwd, [...filterOverrides(names), ...args]);
	}
	if (sub === "hash-object") return execGit(cwd, ["hash-object", "--no-filters", ...args.slice(1)]);
	return execGit(cwd, args);
}

/** `git status --porcelain=v1 -z` → Map path → { x, y, from? }. */
export function parsePorcelainZ(out) {
	const map = new Map();
	const parts = out.split("\0");
	for (let i = 0; i < parts.length; i++) {
		const e = parts[i];
		if (e.length < 4) continue;
		const x = e[0];
		const y = e[1];
		const path = e.slice(3);
		const row = { x, y };
		if (x === "R" || x === "C") row.from = parts[++i];
		map.set(path, row);
	}
	return map;
}

/** Past this many dirty entries a snapshot gives up and the card lists the files the agent's tools wrote. */
export const MAX_ENTRIES = 3000;
const STAT_CONCURRENCY = 32;

/** Runs `fn` over `items`, at most `limit` at a time. */
async function eachLimited(items, limit, fn) {
	let i = 0;
	const worker = async () => {
		while (i < items.length) await fn(items[i++]);
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

const insideDir = (child, parent) => {
	const r = relative(resolve(parent), resolve(child));
	return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
};

/**
 * A check that a folder is inside one of the registered workspaces (canonical paths, as the Git provider does).
 * `list()` gives the workspace paths; null when the registry is missing, and then nothing is allowed.
 */
export function workspaceGuard(list) {
	return async (path) => {
		const roots = list();
		if (!Array.isArray(roots) || roots.length === 0 || typeof path !== "string" || path === "") return false;
		let canonical;
		try { canonical = await realpath(path); } catch { return false; }
		const real = await Promise.all(roots.filter((r) => typeof r === "string" && r !== "").map((r) => realpath(r).catch(() => null)));
		return real.some((r) => r && insideDir(canonical, r));
	};
}

async function statMtime(path) {
	try {
		return (await lstat(path)).mtimeMs;
	} catch {
		return Infinity;
	}
}

async function statSig(path) {
	try {
		const s = await lstat(path);
		return `${s.size}:${s.mtimeMs}:${s.ino}`;
	} catch {
		return "missing";
	}
}

/**
 * Git snapshot of a working folder: { root, head, entries: Map path → {x,y,from?,sig} } or null when not a repo.
 * Paths are relative to the repo root (Git's own form, forward slashes).
 */
export async function gitSnapshot(cwd, git = runGit, { allowed = null } = {}) {
	if (allowed && !(await allowed(cwd))) return null;
	let root;
	try {
		root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
	} catch {
		return null;
	}
	if (!root) return null;
	if (allowed && !(await allowed(root))) return null;
	let head = null;
	try {
		head = (await git(root, ["rev-parse", "--verify", "-q", "HEAD"])).trim() || null;
	} catch {
		head = null; // no commit yet
	}
	const at = Date.now() - 2000; // file clocks are coarse; a little early lists a file rather than missing it
	// `normal`: an untracked folder is one entry ("dir/"), not every file under it (node_modules, build output).
	const entries = parsePorcelainZ(await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--no-renames"]));
	if (entries.size > MAX_ENTRIES) return { root, head, at, entries: null, tooMany: true };
	await eachLimited([...entries], STAT_CONCURRENCY, async ([p, row]) => {
		row.sig = await statSig(join(root, p));
	});
	return { root, head, at, entries };
}

const statusOfRow = (row) => {
	if (row.x === "?" || row.x === "A" || row.y === "A") return "A";
	if (row.x === "D" || row.y === "D") return "D";
	return "M";
};

/** Files changed between two Git snapshots of the same repo, with renames paired and line counts. */
export async function gitChanges(before, after, git = runGit) {
	const root = after.root;
	const changed = new Map(); // path -> status
	for (const [p, row] of after.entries) {
		const old = before.entries.get(p);
		if (!old || old.x !== row.x || old.y !== row.y || old.sig !== row.sig) changed.set(p, statusOfRow(row));
	}
	// Dirty at start, clean now: reverted or committed in the turn. It changed either way.
	for (const [p, row] of before.entries) {
		if (!after.entries.has(p)) changed.set(p, "M");
	}
	if (before.head && after.head && before.head !== after.head) {
		try {
			const out = await git(root, ["diff", "--name-status", "-z", "--no-renames", before.head, after.head]);
			const parts = out.split("\0").filter((x) => x !== "");
			for (let i = 0; i + 1 < parts.length; i += 2) {
				const st = parts[i][0];
				const p = parts[i + 1];
				if (!changed.has(p)) changed.set(p, st === "A" ? "A" : st === "D" ? "D" : "M");
			}
		} catch {
			/* history rewritten or object missing: the working-tree part still stands */
		}
	}
	// Re-check files that only lost their dirty mark: if the path is gone now it is a deletion.
	for (const [p, st] of changed) {
		if (st === "M" && !after.entries.has(p) && (await statSig(join(root, p))) === "missing") changed.set(p, "D");
	}
	// An untracked folder that is new or changed: list the files in it (bounded), not the folder.
	const dirs = [...changed.keys()].filter((p) => p.endsWith("/") && after.entries.get(p)?.x === "?");
	for (const d of dirs.slice(0, 20)) {
		try {
			const inner = parsePorcelainZ(await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--", d]));
			if (inner.size === 0 || inner.size > MAX_FILES) continue;
			changed.delete(d);
			const old = before.entries.get(d);
			for (const [p, row] of inner) {
				// The folder was there at start: only files whose stat is newer than the start snapshot are new.
				if (old && row.x === "?" && before.at && (await statMtime(join(root, p))) < before.at) continue;
				changed.set(p, statusOfRow(row));
			}
		} catch {
			/* keep the folder entry */
		}
	}
	const files = [...changed].map(([path, status]) => ({ path, status }));
	await pairRenames(files, root, before.head ?? after.head, git); // the deleted file is in the tree the turn started from
	await addLineCounts(files, root, before.head ?? after.head, git);
	return files;
}

/** A deleted tracked file and an added file with the same content are one rename. */
async function pairRenames(files, root, head, git) {
	const deleted = files.filter((f) => f.status === "D");
	const added = files.filter((f) => f.status === "A");
	if (!head || deleted.length === 0 || added.length === 0 || deleted.length * added.length > 400) return;
	const blobOf = async (spec) => {
		try { return (await git(root, ["rev-parse", "--verify", "-q", spec])).trim(); } catch { return ""; }
	};
	const hashOf = async (p) => {
		try { return (await git(root, ["hash-object", "--", p])).trim(); } catch { return ""; }
	};
	const addedHash = new Map();
	for (const a of added) addedHash.set(a, await hashOf(a.path));
	for (const d of deleted) {
		const blob = await blobOf(`${head}:${d.path}`);
		if (!blob) continue;
		for (const a of added) {
			if (a.status === "A" && addedHash.get(a) === blob) {
				a.status = "R";
				a.from = d.path;
				d.status = "_";
				break;
			}
		}
	}
	for (let i = files.length - 1; i >= 0; i--) if (files[i].status === "_") files.splice(i, 1);
}

async function addLineCounts(files, root, base, git) {
	if (!base || files.length === 0) return;
	const paths = files.filter((f) => f.status === "M" || f.status === "D").map((f) => f.path);
	if (paths.length === 0 || paths.length > MAX_FILES) return;
	try {
		const out = await git(root, ["diff", "--numstat", "-z", "--no-renames", base, "--", ...paths]);
		const counts = new Map();
		for (const rec of out.split("\0")) {
			const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(rec);
			if (m && m[1] !== "-") counts.set(m[3], [Number(m[1]), Number(m[2])]);
		}
		for (const f of files) {
			const c = counts.get(f.path);
			if (c) {
				f.added = c[0];
				f.removed = c[1];
			}
		}
	} catch {
		/* counts are a nicety */
	}
}

const relPath = (base, p) => {
	if (typeof p !== "string" || p === "") return "";
	const abs = isAbsolute(p) ? p : resolve(base, p);
	const r = relative(base, abs);
	if (r === "" || r.startsWith("..") || isAbsolute(r)) return abs; // outside the folder: keep it absolute
	return sep === "\\" ? r.split(sep).join("/") : r;
};

/** A tool's file path relative to the repo root Git printed (resolved), or null when outside it. */
async function relToRoot(root, abs) {
	let r = relPath(root, abs);
	if (r && !isAbsolute(r)) return r;
	try {
		r = relPath(root, join(await realpath(dirname(abs)), basename(abs)));
	} catch {
		return null;
	}
	return r && !isAbsolute(r) ? r : null;
}

/**
 * T-122: whether everything that could have written in this turn is known by name. Then the Git card keeps only the
 * files the turn's own tools wrote, and a change another process made in the same folder during the turn is left
 * out. A shell command that may write (anything but reads and checks), or a write that named no file, can change
 * files we cannot name: the card then stays the whole working-tree comparison, as before.
 */
const ownWritesOnly = (st) => !st.unattributed && [...st.shells.values()].every(isQuietCommand);

/** Git rows a tool of this turn wrote (by path, or as the source of a rename). Untracked-folder rows go: the files follow. */
async function onlyOwnWrites(files, st, root) {
	const own = new Set();
	for (const w of st.written.values()) {
		for (const p of [w.abs, w.from]) {
			const rel = p ? await relToRoot(root, p) : null;
			if (rel) own.add(rel);
		}
	}
	return files.filter((f) => own.has(f.path) || (f.from && own.has(f.from)));
}

/** A tool write's status at turn end; "?" (existence unknown when the tool ran) is settled by what is there now. */
const writtenStatus = async (w) => (w.status === "?" ? ((await statSig(w.abs)) === "missing" ? "D" : "M") : w.status);

const clampText = (s, n) => (typeof s === "string" && s.length > n ? `${s.slice(0, n)}…` : typeof s === "string" ? s : "");

/**
 * Git prints the repo root resolved (/private/var/… on macOS, a drive-letter form on Windows). The phone's file
 * view checks paths against the session folder as the host spells it, so express the root the same way.
 */
async function rootAsSpelled(cwd, root) {
	try {
		const real = await realpath(cwd);
		const up = relative(root, real);
		if (up === "" || (!up.startsWith("..") && !isAbsolute(up))) return up === "" ? cwd : resolve(cwd, ...up.split(sep).map(() => ".."));
	} catch {
		/* fall through */
	}
	return root;
}

/**
 * Host-neutral turn tracker. Keys are session ids. All methods are safe to call in any order; unknown keys are
 * ignored.
 * @param {object} deps
 * @param {(msg: object) => void} deps.broadcast
 * @param {() => boolean} [deps.enabled]
 * @param {typeof runGit} [deps.git]
 * @param {{warn: Function}} [deps.logger]
 * @param {() => number} [deps.now]
 */
export function createTurnTracker({ broadcast, enabled = () => true, active = () => true, workspaces = null, git = runGit, logger, now = () => Date.now() }) {
	const allowed = typeof workspaces === "function" ? workspaceGuard(workspaces) : null;
	const turns = new Map(); // key -> state
	const latest = new Map(); // key -> last result frame (memory only)
	const resultFiles = new Map(); // recent ACP cards, including earlier turns of a live session

	/** Turn start. Resolves when the snapshot is taken (callers need not wait; `end` does). */
	const start = ({ key, cwd, turn, sessionWorkspace = false }) => {
		if (!key || !enabled()) return Promise.resolve();
		const inSession = sessionWorkspace ? workspaceGuard(() => [cwd]) : null;
		const scope = inSession ? async (path) => !isProtectedPath(path) && (await inSession(path) || await allowed?.(path)) : allowed;
		const st = { cwd: typeof cwd === "string" && cwd !== "" ? cwd : null, turn, scope, sessionWorkspace, calls: new Map(), written: new Map(), shells: new Map(), unattributed: false, checks: [], reply: "", snapshot: null };
		// A Hub turn can finish before the requesting phone opens its event stream.
		st.snapshot = st.cwd && (sessionWorkspace || active()) ? gitSnapshot(st.cwd, git, { allowed: scope }).catch(() => null) : Promise.resolve(null);
		turns.set(key, st);
		const last = latest.get(key);
		if (last) last.stale = true; // a new turn: the old summary must not word this turn's notification
		return st.snapshot.then(() => {});
	};

	/** `delegated`: a subagent's call on behalf of this turn: its writes count, its checks are not this card's. */
	const toolCall = ({ key, callId, name, args, delegated = false }) => {
		const st = turns.get(key);
		if (!st) return;
		const n = String(name ?? "").toLowerCase();
		let a = args;
		if (typeof a === "string") {
			try { a = JSON.parse(a); } catch { /* keep the string */ }
		}
		if (SHELL_TOOLS.has(n)) {
			const command = typeof a === "object" && a ? a.command ?? a.cmd : typeof a === "string" ? a : "";
			const cmd = Array.isArray(command) ? command.join(" ") : command;
			// The latest command per call (an ACP call may name it in a later update) decides who wrote what.
			st.shells.set(callId && !delegated ? callId : `#${st.shells.size}`, typeof cmd === "string" ? cmd : "");
			if (delegated) return false;
			if (isCheckCommand(cmd) && st.checks.length < MAX_CHECKS) {
				const row = { command: clampText(String(cmd).trim(), 300), exitCode: null, ok: false, pending: true };
				if (!checkStatusReadable(cmd)) row.unknown = true; // its exit status is another command's (audit F2)
				st.checks.push(row);
				if (callId) st.calls.set(callId, row);
				return true;
			}
			return false;
		}
		prepareFileWrites({ key, files: filesOfToolCall(n, a) })?.();
	};

	// The ACP caller can check file existence at the call and register writes only if it succeeds.
	const prepareFileWrites = ({ key, files }) => {
		const st = turns.get(key);
		if (!st || files.length === 0) return;
		const base = st.cwd ?? "";
		const writes = files.map((f) => {
			const abs = isAbsolute(f.path) || !base ? f.path : resolve(base, f.path);
			const prev = st.written.get(abs);
			const row = { abs, status: f.status ?? prev?.status ?? null, from: f.from ? (isAbsolute(f.from) || !base ? f.from : resolve(base, f.from)) : prev?.from };
			if (!row.status) {
				// Existence before the tool runs decides added vs modified; tool/call arrives before execution.
				row.status = "?";
				lstat(abs).then(() => { if (row.status === "?") row.status = "M"; }, () => { if (row.status === "?") row.status = "A"; });
			}
			return row;
		});
		return () => {
			for (const row of writes) st.written.set(row.abs, row);
		};
	};

	/**
	 * `fromOutput`: the adapter has no exit-status convention of its own (ACP), so `text` holds no trusted marker and
	 * only a numeric `exitCode` counts. With no exit status, the output's own summary may still tell (T-122).
	 */
	const toolResult = ({ key, callId, text, isError, exitCode, fromOutput = false }) => {
		const st = turns.get(key);
		const row = st && callId ? st.calls.get(callId) : null;
		if (!row) return;
		delete row.pending;
		if (row.unknown) return;
		const s = fromOutput ? { exitCode: Number.isInteger(exitCode) ? exitCode : null, timedOut: false } : exitStatusOf(text, { isError, exitCode });
		row.exitCode = s.exitCode;
		row.ok = s.exitCode === 0 && !s.timedOut;
		if (s.timedOut) row.timedOut = true;
		const inferred = s.exitCode === null && !s.timedOut ? inferCheckOutcome(text) : null;
		if (inferred !== null) Object.assign(row, { ok: inferred, inferred: true }); // exitCode stays null: an older app shows it as unknown
		else delete row.inferred;
	};

	const reply = ({ key, text }) => {
		const st = turns.get(key);
		if (st && typeof text === "string" && text.trim() !== "") st.reply = text;
	};

	const cancel = ({ key }) => turns.delete(key);

	/** A call that changed files without naming them (an ACP edit with no path): the card cannot be narrowed to the tools' files. */
	const unattributedWrite = ({ key }) => {
		const st = turns.get(key);
		if (st) st.unattributed = true;
	};

	/** Turn end: compute and send. Resolves to the frame (or null). Never throws. */
	const end = async ({ key, turn, reason, publish = () => true }) => {
		const st = turns.get(key);
		if (!st) return null;
		turns.delete(key);
		if (!enabled()) return null;
		try {
			let files = [];
			let filesSource = "tools";
			let base = st.cwd ?? "";
			const before = await st.snapshot;
			if (before && !before.tooMany) {
				const after = await gitSnapshot(st.cwd, git, { allowed: st.scope }).catch(() => null);
				if (after && !after.tooMany && after.root === before.root) {
					files = await gitChanges(before, after, git);
					filesSource = "git";
					base = await rootAsSpelled(st.cwd, after.root);
					if (ownWritesOnly(st)) files = await onlyOwnWrites(files, st, after.root);
					// A file a tool wrote that Git now shows dirty but the snapshots missed (the start snapshot ran
					// after the first write, or the file sits in an untracked folder that was already there).
					const listed = new Set(files.map((f) => f.path));
					for (const w of st.written.values()) {
						const rel = await relToRoot(after.root, w.abs);
						if (!rel && isAbsolute(w.abs) && !listed.has(w.abs) && !insideDir(w.abs, after.root) && !insideDir(w.abs, base)) {
							// D46: a file the tools wrote outside the repo is listed by its absolute path, as in a card from tools.
							files.push({ path: w.abs, status: await writtenStatus(w) });
							listed.add(w.abs);
						}
						if (!rel || listed.has(rel)) continue;
						const row = after.entries.get(rel) ?? [...after.entries].find(([p, r]) => p.endsWith("/") && r.x === "?" && rel.startsWith(p))?.[1];
						if (!row) continue;
						files.push({ path: rel, status: row.x === "?" ? "A" : statusOfRow(row) });
						listed.add(rel);
					}
				}
			}
			if (filesSource === "tools") {
				const base = st.cwd ?? "";
				for (const w of st.written.values()) {
					const status = await writtenStatus(w);
					files.push({ path: base ? relPath(base, w.abs) : w.abs, status, ...(w.from ? { from: base ? relPath(base, w.from) : w.from } : {}) });
				}
			}
			files.sort((x, y) => x.path.localeCompare(y.path));
			const filesMore = Math.max(0, files.length - MAX_FILES);
			const frame = {
				type: FRAME_TYPE,
				sessionId: key,
				turn: turn ?? st.turn ?? null,
				reason: typeof reason === "string" ? reason : null,
				at: now(),
				files: files.slice(0, MAX_FILES),
				filesSource,
				filesMore,
				base,
				checks: st.checks.map(({ pending, ...c }) => (pending ? { ...c, exitCode: null, ok: false } : c)),
				open: clampText(st.reply, MAX_OPEN_CHARS),
			};
			const scope = st.sessionWorkspace && frame.files.length ? await resultFileScope(
				key, filesSource === "git" ? before.root : st.cwd, frame.files, filesSource === "git", before?.head, git,
			) : null;
			if (!enabled() || !publish()) return null;
			if (scope) {
				frame.resultId = randomUUID();
				resultFiles.set(frame.resultId, scope);
				if (resultFiles.size > MAX_SESSIONS) resultFiles.delete(resultFiles.keys().next().value);
			}
			latest.delete(key);
			latest.set(key, frame);
			while (latest.size > MAX_SESSIONS) latest.delete(latest.keys().next().value);
			broadcast(frame);
			return frame;
		} catch (err) {
			logger?.warn?.(`mobile-remote: turn result failed: ${err?.code ?? err?.name ?? "error"}`);
			return null;
		}
	};

	/** Last result of each session, to replay when an app connects; `replay: true` tells it from a turn that just ended. */
	const frames = (visible = () => true) => {
		const out = [];
		let bytes = 0;
		for (const { stale, ...f } of enabled() ? [...latest.values()].reverse() : []) {
			if (!visible(f)) continue;
			const frame = { ...f, replay: true };
			bytes += Buffer.byteLength(JSON.stringify(frame));
			if (out.length >= MAX_REPLAY || (out.length > 0 && bytes > MAX_REPLAY_BYTES)) break;
			out.unshift(frame);
		}
		return out;
	};

	/** Short machine-neutral summary for the turn-end notification (the app words it in its own language). */
	const summaryOf = (key) => {
		const f = latest.get(key);
		if (!f || f.stale) return null;
		// `checks` counts finished checks only (what an older app reads as "passed" when `failed` is 0); a check still
		// running at the end, or one whose status the shell hid, is `unknown`: neither passed nor failed.
		const { known, failed, unknown } = checkCounts(f.checks);
		return { files: f.files.length + f.filesMore, checks: known, failed, ...(unknown > 0 ? { unknown } : {}), turn: f.turn };
	};

	const fileScope = (sessionId, resultId) => {
		const scope = enabled() && resultFiles.get(resultId);
		return scope?.sessionId === sessionId ? scope : null;
	};
	return { start, toolCall, toolResult, prepareFileWrites, unattributedWrite, reply, end, cancel, frames, summaryOf, fileScope, has: (key) => turns.has(key), _turns: turns };
}

/** Chinese text appended to the plugin's own (Chinese) notification detail: "3 个文件改动，检查通过". */
export function summaryText(s) {
	if (!s) return "";
	const parts = [];
	if (s.files > 0) parts.push(`${s.files} 个文件改动`);
	// "Passed" only when every check has a readable result (audit F2): a hidden or unfinished one is "unknown".
	if (s.failed > 0) parts.push(`${s.failed} 项检查未通过`);
	else if (s.unknown > 0) parts.push(`${s.unknown} 项检查结果不明`);
	else if (s.checks > 0) parts.push("检查通过");
	return parts.join("，");
}

/**
 * DSH session events → tracker. `blocksToText` turns message content into text (lib/timeline.js).
 * Subagent sessions are part of their parent's turn and get no card.
 */
export function dshEventAdapter(tracker, { blocksToText, onToolCall, checkpoints = turnCheckpoints }) {
	const owners = new Map(); // subagent session id -> the top-level turn it works for (T-122)
	return (session, event) => {
		const key = session?.id;
		if (!key || !event) return;
		const d = event.data ?? {};
		const cwd = session.header?.cwd;
		const subagent = session.header?.origin === "subagent";
		// Risk classification still runs on a remote host, without a local diff.
		if (event.type === "tool/call") onToolCall?.({ callId: d.callId, name: d.name, args: d.arguments, cwd });
		const invalidLocation = !cwd || event.type === "workspace-root/change";
		if (!subagent) {
			// Observe both boundaries even when tool events lack a local directory.
			if (event.type === "turn/start") void checkpoints?.turnStart({ sessionId: key, cwd, turn: d.turn });
			else if (event.type === "turn/end") void checkpoints?.turnEnd({ sessionId: key, cwd, turn: d.turn, endSeq: event.seq });
			else if (invalidLocation) checkpoints?.invalidateTurn?.(key);
		}
		if (invalidLocation) {
			tracker.cancel?.({ key });
			return;
		}
		if (subagent) {
			// A subagent's files are its parent turn's: they must survive the card's narrowing to the turn's own writes.
			const parent = session.header.parentSession;
			const owner = tracker.has?.(parent) ? parent : owners.get(parent);
			if (!owner) return;
			owners.delete(key);
			owners.set(key, owner);
			if (owners.size > 200) owners.delete(owners.keys().next().value);
			if (event.type === "tool/call") tracker.toolCall({ key: owner, name: d.name, args: d.arguments, delegated: true });
			return;
		}
		switch (event.type) {
			case "turn/start":
				tracker.start({ key, cwd, turn: d.turn });
				break;
			case "tool/call":
				tracker.toolCall({ key, callId: d.callId, name: d.name, args: d.arguments });
				break;
			case "tool/result": {
				const blocks = Array.isArray(d.message?.content) ? d.message.content : [];
				let callId = typeof d.callId === "string" ? d.callId : typeof d.toolCallId === "string" ? d.toolCallId : "";
				let isError = d.error !== undefined || d.isError === true;
				let text = typeof d.text === "string" ? d.text : "";
				let exitCode;
				for (const b of blocks) {
					if (!b || typeof b !== "object") continue;
					if (!callId && typeof b.toolCallId === "string") callId = b.toolCallId;
					if (b.isError === true) isError = true;
					if (Number.isInteger(b.value?.exitCode)) exitCode = b.value.exitCode;
					try { text += blocksToText(Array.isArray(b.content) ? b.content : [b]); } catch { /* text is optional */ }
				}
				if (Number.isInteger(d.value?.exitCode)) exitCode = d.value.exitCode;
				tracker.toolResult({ key, callId, text, isError, exitCode });
				break;
			}
			case "assistant/message": {
				let text = "";
				try { text = blocksToText(d.message?.content); } catch { text = ""; }
				tracker.reply({ key, text });
				break;
			}
			case "turn/end":
				void tracker.end({ key, turn: d.turn, reason: d.reason?.kind });
				break;
			default:
				break;
		}
	};
}
