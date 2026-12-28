/**
 * T-223: the built-in code search, used when ripgrep is not installed (lib/code-search.js).
 *
 * It walks the session folder the way `rg` does by default, in a smaller form: `.gitignore` files are honoured (at
 * every level), hidden entries and `node_modules` are skipped, links are never followed, files larger than the
 * limit and binary files (a NUL byte in the first 8 KiB) are skipped, and secret names (lib/secret-paths.js) are
 * never opened. Every file found goes through the caller's protected-path checks again before it reaches the phone.
 *
 * The walk runs in a worker thread (this same file), so a slow regular expression or a huge folder is cut off by
 * terminating the worker at the time limit; the files found by then are kept.
 */
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { isSecretName } from "./secret-paths.js";

const SKIP_DIRS = new Set(["node_modules", ".git"]);
const BINARY_PROBE = 8192;

function globToRegex(glob) {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*") {
			if (glob[i + 1] === "*") {
				const before = i === 0 || glob[i - 1] === "/";
				const after = glob[i + 2] === "/" || i + 2 === glob.length;
				if (before && after) {
					if (glob[i + 2] === "/") {
						out += "(?:.*/)?";
						i += 2;
					} else {
						out += ".*";
						i += 1;
					}
					continue;
				}
				out += "[^/]*";
				i += 1;
				continue;
			}
			out += "[^/]*";
		} else if (c === "?") out += "[^/]";
		else if (c === "[") {
			const end = glob.indexOf("]", i + 1);
			if (end < 0) out += "\\[";
			else {
				const body = glob.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\");
				out += `[${body}]`;
				i = end;
			}
		} else if (c === "\\" && i + 1 < glob.length) {
			out += glob[i + 1].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
			i += 1;
		} else out += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
	}
	return out;
}

/** One `.gitignore` file's rules: `{ negate, dirOnly, re }`, where `re` tests a path relative to that file's folder. */
export function parseGitignore(text) {
	const rules = [];
	for (let line of String(text).split(/\r?\n/)) {
		if (line === "" || line.startsWith("#")) continue;
		line = line.replace(/(?<!\\)\s+$/, "");
		if (line === "") continue;
		let negate = false;
		if (line.startsWith("!")) {
			negate = true;
			line = line.slice(1);
		} else if (line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
		const dirOnly = line.endsWith("/");
		if (dirOnly) line = line.replace(/\/+$/, "");
		if (line === "") continue;
		const anchored = line.includes("/");
		line = line.replace(/^\/+/, "");
		let re;
		try {
			re = new RegExp(anchored ? `^${globToRegex(line)}$` : `(?:^|/)${globToRegex(line)}$`);
		} catch {
			continue;
		}
		rules.push({ negate, dirOnly, re });
	}
	return rules;
}

/** Ignored by the `.gitignore` sets in force (outermost first; within a set the last match wins, as git does). */
export function isIgnored(sets, rel, isDir) {
	let ignored = false;
	for (const { base, rules } of sets) {
		if (base !== "" && !rel.startsWith(`${base}/`)) continue;
		const sub = base === "" ? rel : rel.slice(base.length + 1);
		for (const r of rules) {
			if (r.dirOnly && !isDir) continue;
			if (r.re.test(sub)) ignored = !r.negate;
		}
	}
	return ignored;
}

/** A line matcher: `(line) => [[start, end], ...]` in UTF-16 units, at most `max` ranges; throws on a bad regex. */
export function makeMatcher(query, { regex = false, caseSensitive = false, max = 8 } = {}) {
	if (!regex) {
		const q = caseSensitive ? query : query.toLowerCase();
		return (line) => {
			const hay = caseSensitive ? line : line.toLowerCase();
			const out = [];
			for (let at = hay.indexOf(q); at >= 0 && out.length < max; at = hay.indexOf(q, at + Math.max(1, q.length))) out.push([at, at + q.length]);
			return out;
		};
	}
	const flags = caseSensitive ? "g" : "gi";
	let re;
	try {
		re = new RegExp(query, `${flags}u`);
	} catch {
		re = new RegExp(query, flags);
	}
	return (line) => {
		const out = [];
		re.lastIndex = 0;
		for (let m = re.exec(line); m && out.length < max; m = re.exec(line)) {
			if (m[0].length === 0) {
				re.lastIndex++;
				continue;
			}
			out.push([m.index, m.index + m[0].length]);
		}
		return out;
	};
}

function isBinaryFile(abs, size) {
	let fd;
	try {
		fd = openSync(abs, "r");
		const buf = Buffer.alloc(Math.min(BINARY_PROBE, size));
		const n = readSync(fd, buf, 0, buf.length, 0);
		return buf.subarray(0, n).includes(0);
	} catch {
		return true;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/**
 * Walk `root` and call `onFile(rel, matches)` for every file with a match (`rel` uses `/`). `exclude` holds relative
 * folders never entered (protected folders inside the session folder). Stops when `onFile` returns false.
 * `onSkipped` is called once for each folder that exists but could not be read (T-326).
 */
export function scanFolder(root, query, { regex = false, caseSensitive = false, maxFileBytes = 1 << 20, maxPerFile = 20, exclude = [], onFile, onSkipped }) {
	const match = makeMatcher(query, { regex, caseSensitive });
	const skip = new Set(exclude);
	const queue = [{ rel: "", sets: [] }];
	while (queue.length) {
		const { rel: dirRel, sets: parentSets } = queue.shift();
		const dirAbs = dirRel === "" ? root : join(root, dirRel);
		let entries;
		try {
			entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		} catch (err) {
			// Gone since its parent was listed is not a gap; no permission (or any other failure) is.
			if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") onSkipped?.();
			continue;
		}
		let sets = parentSets;
		if (entries.some((e) => e.name === ".gitignore" && e.isFile())) {
			try {
				sets = [...parentSets, { base: dirRel, rules: parseGitignore(readFileSync(join(dirAbs, ".gitignore"), "utf8")) }];
			} catch {
				/* unreadable: the parent's rules still apply */
			}
		}
		for (const e of entries) {
			if (e.name.startsWith(".") || isSecretName(e.name)) continue;
			const rel = dirRel === "" ? e.name : `${dirRel}/${e.name}`;
			if (e.isDirectory()) {
				if (SKIP_DIRS.has(e.name) || skip.has(rel) || isIgnored(sets, rel, true)) continue;
				queue.push({ rel, sets });
				continue;
			}
			if (!e.isFile() || isIgnored(sets, rel, false)) continue;
			const abs = join(dirAbs, e.name);
			let st;
			try {
				st = lstatSync(abs);
			} catch {
				continue;
			}
			if (!st.isFile() || st.size === 0 || st.size > maxFileBytes || isBinaryFile(abs, st.size)) continue;
			let text;
			try {
				const fd = openSync(abs, "r");
				try {
					if (fstatSync(fd).size > maxFileBytes) continue;
					text = readFileSync(fd, "utf8");
				} finally {
					closeSync(fd);
				}
			} catch {
				continue;
			}
			const matches = [];
			const lines = text.split("\n");
			for (let i = 0; i < lines.length && matches.length < maxPerFile; i++) {
				const line = lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
				const ranges = match(line);
				if (ranges.length) matches.push({ line: i + 1, text: line, ranges });
			}
			if (matches.length && onFile(rel, matches) === false) return;
		}
	}
}

if (!isMainThread && workerData?.codeSearchScan) {
	const { root, query, opts } = workerData.codeSearchScan;
	try {
		scanFolder(root, query, {
			...opts,
			onFile: (rel, matches) => parentPort.postMessage({ type: "file", rel, matches }),
			onSkipped: () => parentPort.postMessage({ type: "skipped" }),
		});
		parentPort.postMessage({ type: "done" });
	} catch (err) {
		parentPort.postMessage({ type: "error", error: err instanceof SyntaxError ? "bad-regex" : "scan-failed" });
	}
}
