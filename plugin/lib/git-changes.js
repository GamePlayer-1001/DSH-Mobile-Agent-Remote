/**
 * T-312 / T-319: what a repository's files changed against one commit, read with the computer's Git: the list with
 * counts, and one file's diff. The working tree is compared, so committed and uncommitted work both show.
 *
 * Read only. No external diff, no textconv, filters blanked (lib/git-safe.js), and a protected path is never listed
 * or read.
 */
import { resolve, relative, isAbsolute, sep } from "node:path";
import { changedPaths } from "./git-write-service.js";
import { git } from "./acp/parallel.js";
import { FILTER_CONFIG_RE, filterOverrides } from "./git-safe.js";
import { isProtectedPath } from "./protected-paths.js";

/** The most files one answer lists, and the most bytes of one file's diff. */
export const MAX_FILES = 300;
export const MAX_DIFF = 256 * 1024;
const MAX_UNTRACKED_COUNTED = 100;
const NONE = process.platform === "win32" ? "NUL" : "/dev/null";
const DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];

/** Names that hold secrets: listed by name, their content never leaves the computer through a summary. */
export const SECRET_NAME = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519).*|\.npmrc|\.netrc|\.pypirc|credentials(\.json)?)$/i;

export function allowedPath(root, path) {
	const full = resolve(root, path);
	const part = relative(root, full);
	return Boolean(path) && !path.includes("\0") && part !== "" && part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part) && !isProtectedPath(full);
}

async function filtersOff(root) {
	try {
		return filterOverrides(await git(root, ["config", "--null", "--name-only", "--get-regexp", FILTER_CONFIG_RE]));
	} catch (err) {
		if (err.code === 1) return [];
		throw err;
	}
}

/** `git diff --no-index` answers 1 when the files differ. */
async function noIndex(root, off, args) {
	try {
		return (await git(root, [...off, ...DIFF, "--no-index", ...args], { limit: MAX_DIFF * 2, prefix: true })).toString();
	} catch (err) {
		if (err.code === 1) return err.stdoutText ?? "";
		throw err;
	}
}

const count = (value) => (value === "-" ? null : Number(value) || 0);

/** `diff --numstat -z`: "a\tr\tpath\0", a rename as "a\tr\t\0old\0new\0". */
function numstat(out) {
	const parts = out.toString().split("\0");
	const rows = new Map();
	for (let i = 0; i < parts.length; i++) {
		const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(parts[i]);
		if (!m) continue;
		let path = m[3];
		let oldPath;
		if (path === "") {
			oldPath = parts[++i];
			path = parts[++i];
		}
		rows.set(path, { added: count(m[1]), removed: count(m[2]), binary: m[1] === "-", ...(oldPath ? { oldPath } : {}) });
	}
	return rows;
}

/** `diff --name-status -z`: "M\0path\0", a rename as "R100\0old\0new\0". */
function nameStatus(out) {
	const parts = out.toString().split("\0").filter(Boolean);
	const rows = new Map();
	for (let i = 0; i < parts.length;) {
		const code = parts[i++][0];
		if (code === "R" || code === "C") i++;
		rows.set(parts[i++], code);
	}
	return rows;
}

/**
 * The files of `root` that differ from commit `base` (tracked: working tree against it; untracked: all of them).
 * @returns {Promise<{files: object[], more: number, added: number, removed: number}>}
 */
export async function changesAgainst(root, base) {
	const off = await filtersOff(root);
	const limit = 16 * 1024 * 1024;
	const counts = numstat(await git(root, [...off, ...DIFF, "--find-renames", "--numstat", "-z", base, "--"], { refresh: true, limit }));
	const status = nameStatus(await git(root, [...off, ...DIFF, "--find-renames", "--name-status", "-z", base, "--"], { refresh: true, limit }));
	const untracked = (await changedPaths(root)).filter((row) => row.code === "??").map((row) => row.path);
	const files = [];
	for (const [path, row] of counts) {
		if (!allowedPath(root, path)) continue;
		const code = status.get(path);
		files.push({ path, status: ["A", "D", "R"].includes(code) ? code : "M", untracked: false, ...row });
	}
	let counted = 0;
	for (const path of untracked) {
		if (!allowedPath(root, path)) continue;
		let row = { added: null, removed: 0, binary: false };
		if (counted++ < MAX_UNTRACKED_COUNTED) {
			const found = [...numstat(await noIndex(root, off, ["--numstat", "-z", "--", NONE, path])).values()][0];
			if (found) row = { added: found.added, removed: found.removed, binary: found.binary };
		}
		files.push({ path, status: "A", untracked: true, ...row });
	}
	files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const sum = (key) => files.reduce((n, f) => n + (f[key] ?? 0), 0);
	return { files: files.slice(0, MAX_FILES), more: Math.max(0, files.length - MAX_FILES), added: sum("added"), removed: sum("removed") };
}

/** One file's diff against `base`, cut at MAX_DIFF. `oldPath` keeps a rename readable as one. */
export async function diffAgainst(root, base, path, { oldPath, untracked = false } = {}) {
	const off = await filtersOff(root);
	const text = untracked
		? await noIndex(root, off, ["--", NONE, path])
		: (await git(root, [...off, ...DIFF, "--find-renames", base, "--", ...(oldPath ? [oldPath] : []), path], { refresh: true, limit: MAX_DIFF * 2, prefix: true })).toString();
	const binary = /^Binary files .* differ$/m.test(text);
	return { diff: binary ? "" : text.slice(0, MAX_DIFF), truncated: text.length > MAX_DIFF, binary };
}
