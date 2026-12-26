/**
 * 协同 H3 (T-390, design H3.zh-CN.md §3, §5): the git bundles that carry a task between two computers.
 *
 *   make    `git bundle create` of named commits minus what the other side already has, through temporary refs
 *           (`refs/dsh-collab-xfer/<id>/<name>`, removed at once). Nothing to send → null.
 *   take    a bundle that arrived. Its header is read here first (refs and prerequisites, at most 64 KiB) and must
 *           name exactly the refs the caller expects. Then it is fetched into a throw-away bare repository whose
 *           `objects/info/alternates` points at the receiving one, with `fetch.fsckObjects` (git itself refuses `.git`,
 *           `..` and `.gitmodules` tricks), and checked there: the new head descends from the given start, at most
 *           `maxCommits` commits and `maxFiles` changed files, no path whose component is `.git`, no `.gitmodules`,
 *           nothing under `.githooks/` or `.husky/`, no symbolic link leading outside the repository. Only a bundle that
 *           passes is fetched into the real repository, under one private ref. A refused bundle leaves no object there.
 *
 * Hooks and configuration never come from a bundle: a bundle only has objects and refs, and every call goes through
 * the guarded `git` (lib/git-safe.js: no hooks, no fsmonitor, no filters, no submodules).
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { git } from "../../parallel.js";

export const BUNDLE_LIMITS = Object.freeze({ maxBytes: 64 * 1024 ** 2, relayMaxBytes: 8 * 1024 ** 2, maxCommits: 200, maxFiles: 2000, headerBytes: 64 * 1024 });
const SHA = /^[0-9a-f]{40}$/;
const fail = (code, status = 422) => Object.assign(new Error(code), { code, status });
const FILE = { GIT_ALLOW_PROTOCOL: "file" }; // a bundle is read through git's "file" transport; the path is ours
const text = (out) => out.toString().replace(/\r?\n$/, "");

export function sha256File(path) {
	const h = createHash("sha256");
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(1 << 20);
		for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n));
	} finally {
		closeSync(fd);
	}
	return h.digest("hex");
}

/** The bundle's header: `{ refs: [{sha, ref}], prereqs: [sha] }`, or `bundle-bad`. */
export function readHeader(path, max = BUNDLE_LIMITS.headerBytes) {
	const fd = openSync(path, "r");
	let raw;
	try {
		const buf = Buffer.alloc(max);
		raw = buf.subarray(0, readSync(fd, buf, 0, max, 0));
	} finally {
		closeSync(fd);
	}
	const end = raw.indexOf("\n\n");
	if (end < 0) throw fail("bundle-bad");
	const lines = raw.subarray(0, end).toString("utf8").split("\n");
	if (lines[0] !== "# v2 git bundle" && lines[0] !== "# v3 git bundle") throw fail("bundle-bad");
	const refs = [];
	const prereqs = [];
	for (const line of lines.slice(1)) {
		if (line.startsWith("@")) {
			if (line !== "@object-format=sha1") throw fail("bundle-bad"); // no filter, no other hash
			continue;
		}
		if (line.startsWith("-")) {
			const sha = line.slice(1, 41);
			if (!SHA.test(sha)) throw fail("bundle-bad");
			prereqs.push(sha);
			continue;
		}
		const m = /^([0-9a-f]{40}) (refs\/[^\s]+)$/.exec(line);
		if (!m) throw fail("bundle-bad");
		refs.push({ sha: m[1], ref: m[2] });
	}
	return { refs, prereqs };
}

/**
 * Bundles `tips` ({ name: commit }) minus `haves` from repository [root] into a new file in [dir].
 * `{ path, size, sha256, refs }`, or null when the other side already has everything.
 */
export async function makeBundle(root, tips, haves, dir) {
	const id = randomBytes(8).toString("hex");
	const names = Object.entries(tips).filter(([, c]) => SHA.test(String(c)));
	const refs = names.map(([n]) => `refs/dsh-collab-xfer/${id}/${n}`);
	const not = [...new Set(haves.filter((c) => SHA.test(String(c))))];
	const path = join(dir, `${id}.bundle`);
	try {
		for (const [i, [, c]] of names.entries()) await git(root, ["update-ref", refs[i], c, ""]);
		try {
			await git(root, ["bundle", "create", "-q", path, ...refs, ...(not.length ? ["--not", ...not] : [])], { timeout: 120_000 });
		} catch (err) {
			if (/empty bundle/i.test(err.stderrText ?? "")) return null;
			throw err;
		}
	} finally {
		for (const r of refs) await git(root, ["update-ref", "-d", r]).catch(() => {});
	}
	const size = statSync(path).size;
	return { path, size, sha256: sha256File(path), refs: Object.fromEntries(names.map(([n], i) => [n, refs[i]])) };
}

const bad = (p) => {
	const parts = p.split("/");
	return parts.some((c) => c.toLowerCase() === ".git" || /^git~\d$/i.test(c)) || p.toLowerCase() === ".gitmodules" || /^\.(githooks|husky)(\/|$)/i.test(p);
};

/** The checks that need the objects (§5, 4 to 6), in repository [repo] (the quarantine). */
async function checkContent(repo, head, from, { maxCommits, maxFiles, paths = true }) {
	if (from) {
		try {
			await git(repo, ["merge-base", "--is-ancestor", from, head]);
		} catch {
			throw fail("bundle-not-on-base");
		}
	}
	const range = from ? [`${from}..${head}`] : [head];
	const count = Number(text(await git(repo, ["rev-list", "--count", ...range])));
	if (count > maxCommits) throw fail("bundle-too-big", 413);
	if (!paths) return { commits: count, files: 0 };
	// Every path any commit of the range touched (not only the end state): a hook added and removed again is refused too.
	const out = await git(repo, ["log", "--format=", "--raw", "--no-renames", "--no-abbrev", "-z", "-m", ...range, "--"], { limit: 32 * 1024 * 1024 });
	const fields = out.toString("utf8").split("\0");
	const files = new Set();
	const links = [];
	for (let i = 0; i < fields.length; i++) {
		const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) [A-Z]\d*$/.exec(fields[i].replace(/^\n+/, ""));
		if (!m) continue;
		const path = fields[++i];
		if (typeof path !== "string") break;
		files.add(path);
		if (bad(path)) throw fail("bundle-hooks");
		if (m[2] === "120000") links.push({ path, blob: m[4] });
	}
	if (files.size > maxFiles) throw fail("bundle-too-big", 413);
	for (const l of links) {
		const target = (await git(repo, ["cat-file", "blob", l.blob], { limit: 4096, prefix: true })).toString("utf8");
		const joined = posix.normalize(posix.join(posix.dirname(l.path), target));
		if (target.startsWith("/") || /^[a-z]:/i.test(target) || target.includes("\\") || joined === ".." || joined.startsWith("../")) throw fail("bundle-outside");
		if (bad(joined)) throw fail("bundle-hooks");
	}
	return { commits: count, files: files.size };
}

/**
 * Takes the bundle at [path] into repository [root] (§5). `expect`: the only refs allowed in it, `{ ref: name }` →
 * each lands on `refs/dsh-collab-in/<id>/<name>`. `from`: the commit every head must descend from (null: none, the
 * first base). `sha256` / `size`: what the sender said. `limits.paths: false` skips the path checks (the user's own
 * repository arriving as a base may well have a `.husky/`). Returns `{ heads: { name: commit }, commits, files, refs }`.
 */
export async function takeBundle(root, path, { expect, from = null, sha256, size, limits = {} }) {
	const lim = { ...BUNDLE_LIMITS, ...limits };
	const st = statSync(path);
	if (st.size > lim.maxBytes) throw fail("bundle-too-big", 413);
	if (typeof size === "number" && st.size !== size) throw fail("bundle-tampered");
	if (typeof sha256 === "string" && sha256File(path) !== sha256) throw fail("bundle-tampered");
	const h = readHeader(path);
	const want = Object.keys(expect);
	if (h.refs.length !== want.length || h.refs.some((r) => !want.includes(r.ref)) || new Set(h.refs.map((r) => r.ref)).size !== h.refs.length) throw fail("bundle-refs");
	const common = text(await git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
	const q = mkdtempSync(join(tmpdir(), "dsh-collab-q-"));
	const id = randomBytes(6).toString("hex");
	try {
		await git(q, ["init", "-q", "--bare", "."]);
		writeFileSync(join(q, "objects", "info", "alternates"), `${join(common, "objects")}\n`);
		const spec = (base) => h.refs.map((r) => `${r.ref}:${base}/${expect[r.ref]}`);
		try {
			await git(q, ["-c", "fetch.fsckObjects=true", "-c", "transfer.fsckObjects=true", "fetch", "-q", "--no-tags", "--no-write-fetch-head", path, ...spec("refs/q")], { extraEnv: FILE, timeout: 120_000 });
		} catch (err) {
			throw fail(/prerequisite|missing|lacks/i.test(err.stderrText ?? "") ? "bundle-not-on-base" : "bundle-bad");
		}
		let commits = 0;
		let files = 0;
		const heads = {};
		for (const r of h.refs) {
			const name = expect[r.ref];
			const head = text(await git(q, ["rev-parse", "--verify", `refs/q/${name}^{commit}`]));
			const c = await checkContent(q, head, typeof from === "object" && from ? from[name] ?? null : from, lim);
			commits += c.commits;
			files += c.files;
			heads[name] = head;
		}
		await git(root, ["-c", "fetch.fsckObjects=true", "fetch", "-q", "--no-tags", "--no-write-fetch-head", path, ...spec(`refs/dsh-collab-in/${id}`)], { extraEnv: FILE, timeout: 120_000 });
		// The caller moves the heads where they belong, then drops these refs (`dropRefs`).
		return { heads, commits, files, refs: Object.values(expect).map((name) => `refs/dsh-collab-in/${id}/${name}`) };
	} finally {
		rmSync(q, { recursive: true, force: true });
	}
}

export async function dropRefs(root, refs) {
	for (const r of refs ?? []) await git(root, ["update-ref", "-d", r]).catch(() => {});
}

/** Which of [commits] repository [root] has. */
export async function haveCommits(root, commits) {
	const out = [];
	for (const c of commits) {
		if (!SHA.test(String(c))) continue;
		try {
			await git(root, ["cat-file", "-e", `${c}^{commit}`]);
			out.push(c);
		} catch {
			/* not here */
		}
	}
	return out;
}
