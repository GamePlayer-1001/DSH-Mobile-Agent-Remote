/**
 * T-223 (D86, N-19): code search in a session's folder, from the phone.
 *
 * Engine: ripgrep (`rg --json`) when it is installed on the computer, else the built-in scan in
 * lib/code-search-scan.js (a worker thread: `.gitignore`, no hidden entries, no binaries, no large files).
 *
 * Trust boundary: the phone names a session, never a folder. The folder is the session's own (`cwd`), resolved to
 * its real path; a folder that is itself protected answers `path-protected`. The search never enters, and never
 * returns, a protected path:
 *   - D55 protected folders (DSH home, plugin state; lib/protected-paths.js) and the T-209 home-folder secrets
 *     (`~/.ssh`, `~/.aws`, ...; lib/secret-paths.js) that lie inside the session folder are excluded from the walk;
 *   - secret names (`.env`, `.env.*`, `id_*`, `*.pem`, `*.key`, `*.p12`) are excluded from the walk;
 *   - links are not followed (rg's default; the built-in scan skips them);
 *   - every file found is checked again before it is returned: inside the session folder by spelling and by real
 *     path (a folder swapped for a link on the way), a regular file and not a link, not protected by real path, and
 *     not a protected file by identity (hard links; lib/protected-paths.js `isProtectedFile`).
 *
 * Caps: query length, matches in all and per file, files, time, and bytes read from rg. Hitting one stops the search
 * and says which (`truncated`). Previews are cut to a short window around the first match.
 *
 * Routes: `GET /api/code-search?sessionId=&q=&regex=0|1&case=0|1` (DSH sessions, lib/routes/files.js) and
 * `GET /api/agents/code-search?...` (Agent Hub sessions, lib/acp/hub.js), both answering
 * `{ ok, engine, files: [{ path, matches: [{ line, text, ranges: [[start, end]] }] }], matchCount, truncated }`,
 * plus `skipped: <n>` when that many folders could not be read, so the results may be incomplete (T-326).
 */
import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { makeMatcher } from "./code-search-scan.js";
import { isProtectedFile, isProtectedPath, protectedFileIds, realPathOf } from "./protected-paths.js";
import { SECRET_NAME_GLOBS, hasSecretPart, searchProtectedRoots } from "./secret-paths.js";

export const LIMITS = Object.freeze({
	maxQuery: 200,
	maxMatches: 200,
	maxPerFile: 20,
	maxFiles: 100,
	timeMs: 5000,
	maxOutputBytes: 2 << 20,
	maxFileBytes: 1 << 20,
	preview: 200,
});

const inside = (root, abs) => {
	const rel = relative(root, abs);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
};

let rgCache;
/** The `rg` executable on PATH, or null. Looked up once per process (tests pass `rgPath`). */
export function findRipgrep(env = process.env) {
	if (rgCache !== undefined) return rgCache;
	const names = process.platform === "win32" ? ["rg.exe"] : ["rg"];
	rgCache = null;
	for (const dir of String(env.PATH ?? "").split(delimiter)) {
		if (!dir || !isAbsolute(dir)) continue;
		for (const n of names) {
			try {
				accessSync(join(dir, n), constants.X_OK);
				rgCache = join(dir, n);
				return rgCache;
			} catch {
				/* not here */
			}
		}
	}
	return rgCache;
}

/** A preview window of at most `width` characters around the first range; ranges moved to match. */
export function previewOf(text, ranges, width = LIMITS.preview) {
	// Control characters (not tabs) become spaces: one for one, so the ranges stay where they are.
	const line = String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ");
	const moved = ranges;
	if (line.length <= width) return { text: line, ranges: moved.filter(([s, e]) => e <= line.length && s < e) };
	const first = moved[0]?.[0] ?? 0;
	const start = Math.max(0, Math.min(first - Math.floor(width / 4), line.length - width));
	const end = Math.min(line.length, start + width);
	const lead = start > 0 ? "…" : "";
	const tail = end < line.length ? "…" : "";
	const out = `${lead}${line.slice(start, end)}${tail}`;
	const off = lead.length - start;
	return {
		text: out,
		ranges: moved
			.map(([s, e]) => [Math.max(s, start) + off, Math.min(e, end) + off])
			.filter(([s, e]) => s < e),
	};
}

/** Protected folders that lie inside the session folder, relative with `/` (never entered by either engine). */
function excludedInside(realRoot, roots) {
	const out = [];
	for (const r of roots) {
		if (typeof r !== "string" || r === realRoot || !inside(realRoot, r)) continue;
		out.push(relative(realRoot, r).split(sep).join("/"));
	}
	return out;
}

/** The final check on one file found: see the header. */
function allowedFile(realRoot, rel, roots, ids) {
	if (typeof rel !== "string" || rel === "" || /[\u0000-\u001f\u007f]/.test(rel) || hasSecretPart(rel)) return false;
	const abs = resolve(realRoot, rel);
	if (!inside(realRoot, abs)) return false;
	let st;
	try {
		st = lstatSync(abs);
		if (st.isSymbolicLink() || !st.isFile()) return false;
		if (!inside(realRoot, realPathOf(abs))) return false;
	} catch {
		return false;
	}
	if (isProtectedPath(abs, roots)) return false;
	if (ids.has(`${st.dev}:${st.ino}`)) return false;
	return !(st.nlink > 1 && isProtectedFile(st));
}

/** Collects results within the caps; `add` returns false once a cap is hit. */
function collector(realRoot, roots, limits) {
	const ids = protectedFileIds(roots);
	const files = [];
	let matchCount = 0;
	let truncated = null;
	let skipped = 0;
	return {
		add(rawRel, matches) {
			if (truncated) return false;
			const rel = String(rawRel).replaceAll("\\", "/").replace(/^(\.\/)+/, "");
			if (!allowedFile(realRoot, rel, roots, ids)) return true;
			const room = limits.maxMatches - matchCount;
			const kept = matches.slice(0, Math.min(limits.maxPerFile, room)).map((m) => ({ line: m.line, ...previewOf(m.text, m.ranges, limits.preview) }));
			if (kept.length === 0) return true;
			const at = files.find((f) => f.path === rel);
			if (at) at.matches.push(...kept.slice(0, limits.maxPerFile - at.matches.length));
			else files.push({ path: rel, matches: kept });
			matchCount += kept.length;
			if (matchCount >= limits.maxMatches) truncated = "matches";
			else if (files.length >= limits.maxFiles) truncated = "files";
			return !truncated;
		},
		skip() {
			skipped++;
		},
		stop(reason) {
			truncated ??= reason;
		},
		result: (engine) => ({ engine, files, matchCount, truncated: truncated ?? false, ...(skipped ? { skipped } : {}) }),
	};
}

/** A line rg writes on stderr for a path it could not open or list: `rg: ./dir: Permission denied (os error 13)`. */
const RG_PATH_ERROR = /^(?:rg: )?(.*?): [^:]*\(os error \d+\)$/;

/** UTF-8 byte offset in `text` to a UTF-16 index. */
const charIndex = (buf, byte) => buf.subarray(0, byte).toString("utf8").length;

function searchWithRipgrep(rgPath, realRoot, query, opts, limits, exclude, col) {
	const args = ["--json", "--no-config", "--no-require-git", "--no-ignore-messages", "--max-filesize", String(limits.maxFileBytes), "--max-count", String(limits.maxPerFile), opts.caseSensitive ? "--case-sensitive" : "--ignore-case", ...(opts.regex ? [] : ["--fixed-strings"])];
	for (const g of SECRET_NAME_GLOBS) args.push("--iglob", `!${g}`);
	for (const rel of exclude) args.push("--glob", `!/${rel}`);
	args.push("--glob", "!node_modules/"); // as the built-in scan: package installs are not the user's code
	args.push("--regexp", query, "--", ".");
	return new Promise((done) => {
		let child;
		try {
			child = spawn(rgPath, args, { cwd: realRoot, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...process.env, RIPGREP_CONFIG_PATH: "" } });
		} catch {
			return done({ unavailable: true });
		}
		let bytes = 0;
		let pending = "";
		let stderr = ""; // without the path errors, so that a path cannot read as a regex complaint
		let errPending = "";
		let current = null;
		let finished = false;
		const timer = setTimeout(() => stopWith("time"), limits.timeMs);
		const flush = () => {
			if (current && current.matches.length && !col.add(current.rel, current.matches)) stopWith(null);
			current = null;
		};
		function stopWith(reason) {
			if (reason) col.stop(reason);
			if (!child.killed) child.kill("SIGKILL");
		}
		const onLine = (line) => {
			if (line === "") return;
			let ev;
			try {
				ev = JSON.parse(line);
			} catch {
				return;
			}
			if (ev.type === "begin") {
				flush();
				const p = ev.data?.path?.text;
				current = typeof p === "string" ? { rel: p, matches: [] } : null;
			} else if (ev.type === "match" && current) {
				const text = ev.data?.lines?.text;
				if (typeof text !== "string") return;
				const buf = Buffer.from(text, "utf8");
				const clean = text.replace(/\r?\n$/, "");
				const ranges = (ev.data.submatches ?? []).slice(0, 8).map((s) => [charIndex(buf, s.start), charIndex(buf, s.end)]).filter(([s, e]) => e <= clean.length && s < e);
				current.matches.push({ line: ev.data.line_number, text: clean, ranges });
			} else if (ev.type === "end") flush();
		};
		child.stdout.on("data", (chunk) => {
			if (finished) return;
			bytes += chunk.length;
			if (bytes > limits.maxOutputBytes) return stopWith("output");
			pending += chunk.toString("utf8");
			const lines = pending.split("\n");
			pending = lines.pop();
			for (const l of lines) onLine(l);
		});
		const onErrLine = (line) => {
			const path = RG_PATH_ERROR.exec(line.replace(/\r$/, ""))?.[1];
			if (path === undefined) {
				if (stderr.length < 4096) stderr += `${line}\n`;
				return;
			}
			try {
				if (lstatSync(resolve(realRoot, path)).isDirectory()) col.skip();
			} catch {
				/* gone since: not a folder that was left out */
			}
		};
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (c) => {
			const lines = (errPending + c).split("\n");
			errPending = lines.pop();
			for (const l of lines) onErrLine(l);
		});
		child.on("error", () => {
			clearTimeout(timer);
			if (!finished) {
				finished = true;
				done({ unavailable: true });
			}
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (finished) return;
			finished = true;
			onLine(pending);
			flush();
			if (errPending) onErrLine(errPending);
			// rg exits 2 on a pattern it cannot compile, and also when some path could not be read.
			if (code === 2 && col.result().matchCount === 0 && /regex|parse error/i.test(stderr)) return done({ error: "bad-regex" });
			done({ result: col.result("ripgrep") });
		});
	});
}

function searchBuiltIn(realRoot, query, opts, limits, exclude, col) {
	return new Promise((done) => {
		let finished = false;
		const worker = new Worker(new URL("./code-search-scan.js", import.meta.url), {
			workerData: { codeSearchScan: { root: realRoot, query, opts: { regex: opts.regex, caseSensitive: opts.caseSensitive, maxFileBytes: limits.maxFileBytes, maxPerFile: limits.maxPerFile, exclude } } },
			resourceLimits: { maxOldGenerationSizeMb: 256 },
		});
		const end = (value) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			void worker.terminate();
			done(value);
		};
		const timer = setTimeout(() => {
			col.stop("time");
			end({ result: col.result("builtin") });
		}, limits.timeMs);
		worker.on("message", (m) => {
			if (finished) return;
			if (m?.type === "file") {
				if (!col.add(m.rel, m.matches)) end({ result: col.result("builtin") });
			} else if (m?.type === "skipped") col.skip();
			else if (m?.type === "done") end({ result: col.result("builtin") });
			else if (m?.type === "error") end(m.error === "bad-regex" ? { error: "bad-regex" } : { result: col.result("builtin") });
		});
		worker.on("error", () => end({ result: col.result("builtin") }));
		worker.on("exit", () => end({ result: col.result("builtin") }));
	});
}

/** The phone's query parameters: `q`, `regex`, `case`. */
export function searchParamsOf(params) {
	const flag = (v) => v === "1" || v === "true";
	return { query: params.get("q") ?? "", regex: flag(params.get("regex")), caseSensitive: flag(params.get("case")) };
}

/**
 * Search the folder `cwd` (a session's folder). Answers `{ result }` or `{ status, error }`.
 * Options for tests: `rgPath` (`null` forces the built-in scan), `limits`, `roots`.
 */
export async function searchCode(cwd, { query, regex = false, caseSensitive = false } = {}, { rgPath, limits: overrides, roots = searchProtectedRoots() } = {}) {
	const limits = { ...LIMITS, ...overrides };
	if (typeof cwd !== "string" || !isAbsolute(cwd)) return { status: 404, error: "workspace-not-found" };
	const q = typeof query === "string" ? query : "";
	if (q.trim() === "" || q.length > limits.maxQuery || /[\u0000\n\r]/.test(q)) return { status: 400, error: "bad-query" };
	let realRoot;
	try {
		realRoot = realPathOf(cwd);
	} catch {
		return { status: 403, error: "path-protected" };
	}
	if (isProtectedPath(realRoot, roots)) return { status: 403, error: "path-protected" };
	try {
		if (!lstatSync(realRoot).isDirectory()) return { status: 404, error: "workspace-not-found" };
	} catch {
		return { status: 404, error: "workspace-not-found" };
	}
	if (regex) {
		try {
			makeMatcher(q, { regex: true, caseSensitive });
		} catch {
			return { status: 400, error: "bad-regex" };
		}
	}
	const opts = { regex, caseSensitive };
	const exclude = excludedInside(realRoot, roots);
	const rg = rgPath === undefined ? findRipgrep() : rgPath;
	if (rg) {
		const r = await searchWithRipgrep(rg, realRoot, q, opts, limits, exclude, collector(realRoot, roots, limits));
		if (r.error) return { status: 400, error: r.error };
		if (!r.unavailable) return { result: r.result };
	}
	const r = await searchBuiltIn(realRoot, q, opts, limits, exclude, collector(realRoot, roots, limits));
	return r.error ? { status: 400, error: r.error } : { result: r.result };
}
