/**
 * T-161: `@` file references from the phone's composer.
 *
 * What the phone types is DSH's own `@file` grammar (@deepseek-ai/dsh-file-reference): `@path`, or `@"path with
 * spaces"`, a trailing `/` for a folder, relative paths from the session's folder. DSH's web composer inserts exactly
 * that text, and DSH's system prompt (FILE_REFERENCE_PROMPT) tells the model to read such a path before talking
 * about it. Nothing is attached: a reference is a path, never the file's content.
 *
 * Candidates:
 *   - DSH session: the host's own `ctx.fileReferences.list(agent, query, signal)` (dsh-file-reference-local, the
 *     service behind the web composer's `@` menu: bounded index per folder, refreshed after tool results).
 *   - Agent Hub session, or a DSH without that service: `searchFolder` below, the same rules in a smaller form
 *     (a folder query lists that folder live; a bare query ranks one bounded walk, cached for a short while).
 *   - Either way every candidate passes `keepUnprotected`: the protected-path rules of `GET /files`
 *     (lib/protected-paths.js) by real path and, for a file with several names, by identity. A protected path
 *     never reaches the phone, whatever the search found.
 *
 * ACP agents get the same text plus one `resource_link` block per referenced file (`resourceLinksFor`): the
 * prompt content every ACP agent must accept, which agents such as Claude Code turn into their own file mention.
 *
 * Routes: `GET /api/file-mentions?sessionId=&q=` (DSH, lib/routes/files.js) and
 * `GET /api/agents/file-mentions?sessionId=&q=[&cwd=]` (lib/acp/hub.js), both answering
 * `{ ok, items: [{ path, kind: "file" | "directory" }] }`, plus `skipped: <n>` when that many folders could not be
 * read, so the list may be incomplete (T-326's field). DSH's service leaves such folders out without saying so; the
 * count then comes from this module's own look at the folder (T-356).
 */
import { lstatSync, statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isProtectedFile, isProtectedPath, protectedFileIds, protectedRoots } from "./protected-paths.js";
import { localSessionDirectory } from "./workspace-compat.js";

export const MAX_RESULTS = 20;
export const MAX_QUERY = 300;
/** The walk behind a bare query: entries and time. */
export const MAX_ENTRIES = 20_000;
export const WALK_BUDGET_MS = 1500;
/** A cached walk answers for this long; the next query after it walks again. */
const INDEX_TTL_MS = 30_000;
const MAX_INDEXES = 8;
/** References turned into `resource_link` blocks per message. */
export const MAX_LINKS = 20;
/** The same folders DSH's local provider never walks (DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES). */
const EXCLUDED = new Set([".git", "node_modules", "dist", "build", "out", "coverage", "target", ".next", ".nuxt", ".turbo", ".venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".gradle"]);

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const inside = (root, abs) => {
	const rel = relative(root, abs);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
};

/** A query from the phone: one line, at most MAX_QUERY characters, `\` read as `/`. */
export function cleanQuery(q) {
	if (typeof q !== "string") return "";
	return q.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, MAX_QUERY).replaceAll("\\", "/");
}

function score(c, query) {
	if (query === "") return 0;
	const path = c.path.toLowerCase();
	const name = path.slice(path.lastIndexOf("/") + 1);
	const q = query.toLowerCase();
	const dir = c.kind === "directory" ? 25 : 0;
	if (name === q) return 1000 + dir;
	if (name.startsWith(q)) return 900 + dir;
	if (name.includes(q)) return 700 + dir;
	if (path.includes(q)) return 500 + dir;
	let at = 0;
	let gap = 0;
	for (const ch of q) {
		const found = path.indexOf(ch, at);
		if (found < 0) return undefined;
		gap += found - at;
		at = found + 1;
	}
	return 300 + Math.max(0, 100 - gap) + dir;
}

/** DSH's ranking: name match before path match before subsequence; folders first on a tie. */
export function rank(candidates, query, limit = MAX_RESULTS) {
	const scored = [];
	for (const c of candidates) {
		const s = score(c, query);
		if (s !== undefined) scored.push([s, c]);
	}
	scored.sort(([sa, a], [sb, b]) => sb - sa || (a.kind === b.kind ? 0 : a.kind === "directory" ? -1 : 1) || (query === "" ? 0 : a.path.length - b.path.length) || cmp(a.path, b.path));
	return scored.slice(0, limit).map(([, c]) => c);
}

/** Gone (or not a folder) is not a gap in the results; no permission, or any other failure, is. */
const unreadable = (err) => err?.code !== "ENOENT" && err?.code !== "ENOTDIR";

async function entriesOf(dir, onUnreadable) {
	try {
		return (await readdir(dir, { withFileTypes: true })).sort((a, b) => cmp(a.name, b.name));
	} catch (err) {
		if (unreadable(err)) onUnreadable?.();
		return [];
	}
}

/** Folder query (`src/`, `src/ma`, or empty): that folder, live. Links are never followed or offered. */
async function listFolder(root, query, onSkipped) {
	const slash = query.lastIndexOf("/");
	const shown = slash < 0 ? "" : query.slice(0, slash + 1);
	const fragment = slash < 0 ? query : query.slice(slash + 1);
	if (shown.split("/").some((seg) => EXCLUDED.has(seg))) return [];
	const abs = resolve(root, shown === "" ? "." : shown);
	if (!inside(root, abs)) return [];
	// Every folder on the way must be a real folder, not a link (as DSH's provider checks).
	let current = root;
	for (const seg of relative(root, abs).split(sep).filter(Boolean)) {
		current = resolve(current, seg);
		try {
			const st = await lstat(current);
			if (st.isSymbolicLink() || !st.isDirectory()) return [];
		} catch (err) {
			if (unreadable(err)) onSkipped?.(shown.slice(0, -1));
			return [];
		}
	}
	const out = [];
	for (const e of await entriesOf(abs, () => onSkipped?.(shown.slice(0, -1)))) {
		if (e.name.startsWith(".") && !fragment.startsWith(".")) continue;
		if (e.isDirectory() && !EXCLUDED.has(e.name)) out.push({ path: `${shown}${e.name}`, kind: "directory" });
		else if (e.isFile()) out.push({ path: `${shown}${e.name}`, kind: "file" });
	}
	return rank(out, fragment);
}

const indexes = new Map();

/**
 * One breadth-first walk of `root`: at most `maxEntries` entries and `budgetMs`; links are not followed.
 * `onSkipped(rel)` is called for each folder that could not be read.
 */
export async function walkFolder(root, { maxEntries = MAX_ENTRIES, budgetMs = WALK_BUDGET_MS, now = Date.now, onSkipped } = {}) {
	const deadline = now() + budgetMs;
	const out = [];
	const queue = [["", root]];
	for (let i = 0; i < queue.length && out.length < maxEntries && now() < deadline; i++) {
		const [rel, abs] = queue[i];
		for (const e of await entriesOf(abs, () => onSkipped?.(rel))) {
			const path = rel === "" ? e.name : `${rel}/${e.name}`;
			if (e.isDirectory()) {
				if (EXCLUDED.has(e.name)) continue;
				out.push({ path, kind: "directory" });
				queue.push([path, resolve(abs, e.name)]);
			} else if (e.isFile()) out.push({ path, kind: "file" });
			if (out.length >= maxEntries) break;
		}
	}
	return out;
}

/** `searchFolder` plus the folders (relative to `root`) that could not be read and would have been shown. */
async function search(root, query, opts = {}) {
	const q = cleanQuery(query);
	const hidden = q.startsWith(".") || q.includes("/.");
	const shown = (rel) => hidden || !rel.split("/").some((s) => s.startsWith("."));
	if (q === "" || q.includes("/")) {
		const skipped = [];
		const items = await listFolder(root, q, (rel) => skipped.push(rel));
		return { items, skipped: skipped.filter(shown) };
	}
	let entry = indexes.get(root);
	if (!entry || Date.now() - entry.at > INDEX_TTL_MS) {
		const skipped = [];
		entry = { at: Date.now(), skipped, list: walkFolder(root, { ...opts, onSkipped: (rel) => skipped.push(rel) }) };
		indexes.delete(root);
		indexes.set(root, entry);
		while (indexes.size > MAX_INDEXES) indexes.delete(indexes.keys().next().value);
	}
	const all = await entry.list;
	return { items: rank(hidden ? all : all.filter((c) => shown(c.path)), q), skipped: entry.skipped.filter(shown) };
}

/** Candidates for `query` in the folder `root` (absolute); no protection check here (see `keepUnprotected`). */
export async function searchFolder(root, query, opts = {}) {
	return (await search(root, query, opts)).items;
}

/** Forget cached walks (tests, and a session whose folder changed). */
export function clearSearchCache() {
	indexes.clear();
}

/**
 * The candidates the phone may see: well-formed, inside `root`, and not protected by real path or (for a file with
 * several names) by identity. A root that is itself protected, or unresolvable, yields nothing.
 */
export function keepUnprotected(root, candidates, roots = protectedRoots()) {
	if (typeof root !== "string" || !isAbsolute(root) || isProtectedPath(root, roots)) return [];
	let ids;
	const out = [];
	for (const c of Array.isArray(candidates) ? candidates : []) {
		const path = typeof c?.path === "string" ? c.path.replace(/\/+$/, "") : "";
		const kind = c?.kind === "directory" ? "directory" : c?.kind === "file" ? "file" : null;
		if (!path || !kind || /[\u0000-\u001f\u007f"]/.test(path)) continue;
		const abs = resolve(root, path);
		if (!inside(root, abs) || isProtectedPath(abs, roots)) continue;
		if (kind === "file") {
			let st;
			try {
				st = lstatSync(abs);
			} catch {
				continue;
			}
			if (st.isSymbolicLink()) continue;
			ids ??= protectedFileIds(roots);
			if (ids.has(`${st.dev}:${st.ino}`) || (st.nlink > 1 && isProtectedFile(st))) continue;
		}
		out.push({ path, kind });
		if (out.length >= MAX_RESULTS) break;
	}
	return out;
}

/**
 * DSH session: the host's own `fileReferences` when it has one, else the plugin's search over the session folder.
 * @returns {Promise<{ items: {path: string, kind: string}[], skipped?: number } | { error: string, status: number }>}
 */
export async function dshFileMentions(ctx, agent, query, { timeoutMs = 4000, countWaitMs = 300 } = {}) {
	const cwd = localSessionDirectory(ctx, agent?.session);
	if (typeof cwd !== "string" || !isAbsolute(cwd)) return { status: 404, error: "workspace-not-found" };
	if (isProtectedPath(cwd)) return { status: 403, error: "path-protected" };
	const q = cleanQuery(query);
	const service = ctx.get("fileReferences");
	let found;
	let skipped = 0;
	if (typeof service?.list === "function") {
		const own = search(cwd, q).then((r) => r.skipped.length, () => 0);
		try {
			found = await service.list(agent, q, AbortSignal.timeout(timeoutMs));
			if (Array.isArray(found)) skipped = await within(own, countWaitMs, 0);
		} catch (err) {
			ctx.logger?.warn?.(`mobile-remote: @ file search failed: ${err?.message ?? err}`);
		}
	}
	if (!Array.isArray(found)) {
		const own = await search(cwd, q);
		found = own.items;
		skipped = own.skipped.length;
	}
	return { items: keepUnprotected(cwd, found), ...(skipped ? { skipped } : {}) };
}

/** `promise`, or `late` after `ms`: a big folder's count must not hold the list up (the walk is kept for the next key). */
async function within(promise, ms, late) {
	let timer;
	const timeout = new Promise((done) => { timer = setTimeout(done, ms, late); });
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** Agent Hub session folder search (no host service: the agent is not DSH's). */
export async function folderFileMentions(cwd, query) {
	if (typeof cwd !== "string" || !isAbsolute(cwd)) return { status: 400, error: "bad-request" };
	if (isProtectedPath(cwd)) return { status: 403, error: "path-protected" };
	const found = await search(cwd, query);
	const skipped = found.skipped.length;
	return { items: keepUnprotected(cwd, found.items), ...(skipped ? { skipped } : {}) };
}

/** The `@` references in a message, in DSH's grammar: `@path` or `@"path"` at the start or after whitespace. */
export function mentionsOf(text) {
	if (typeof text !== "string" || !text.includes("@")) return [];
	const out = [];
	const re = /(?:^|\s)@(?:"([^"\n]+)"?|([^\s"]+))/gu;
	for (const m of text.matchAll(re)) {
		const p = (m[1] ?? m[2] ?? "").trim();
		if (p && !out.includes(p)) out.push(p);
	}
	return out;
}

/**
 * ACP `resource_link` blocks for the files referenced in `text` (relative to `cwd`; absolute paths kept). Only
 * existing, unprotected regular files; folders stay text (an agent lists them itself). At most MAX_LINKS.
 */
export function resourceLinksFor(cwd, text, roots = protectedRoots()) {
	if (typeof cwd !== "string" || !isAbsolute(cwd)) return [];
	const links = [];
	let ids;
	for (const p of mentionsOf(text)) {
		if (p.endsWith("/")) continue;
		const abs = resolve(cwd, p);
		if (isProtectedPath(abs, roots)) continue;
		let st;
		try {
			st = statSync(abs);
		} catch {
			continue; // an email address, a handle: not a file
		}
		if (!st.isFile()) continue;
		ids ??= protectedFileIds(roots);
		if (ids.has(`${st.dev}:${st.ino}`) || (st.nlink > 1 && isProtectedFile(st))) continue;
		links.push({ type: "resource_link", uri: pathToFileURL(abs).href, name: basename(abs), size: st.size });
		if (links.length >= MAX_LINKS) break;
	}
	return links;
}
