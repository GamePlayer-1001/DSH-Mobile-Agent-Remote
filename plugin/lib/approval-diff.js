/**
 * T-229 (D86): what a file-edit approval would change, as a unified diff, and the paths a command approval names.
 *
 * Two optional fields of the existing `approval/requested` frame (feature `approval-diff`; an older app ignores them):
 *
 *   diff:  { added, removed, files: [{ path, added?, removed?, lines?, protected?, binary?, status? }], more?, truncated? }
 *          `lines` are unified-diff lines: "@@ -a,b +c,d @@" (or a bare "@@" between hunks of an edit snippet whose
 *          place in the file is unknown), then " ", "+" or "-" and the line. At most MAX_LINES lines over all files,
 *          each cut at MAX_LINE characters; a file past that keeps its counts and loses its lines (`truncated`).
 *          At most MAX_FILES files; `more` counts the rest.
 *   paths: [{ path, write? }]  what a shell command names, read from its spelling (lib/approval-risk.js commandPaths).
 *          A guess: the app says so.
 *
 * Where the diff comes from: the tool call's own arguments (an edit's old and new text, a patch, a write's content);
 * for a whole-file write, the file on disk is read to diff against when it is small and allowed. ACP agents (Codex,
 * Antigravity) send `{ type: "diff", path, oldText, newText }` in the permission request's content: used first.
 *
 * Protected paths are never previewed (D55, D88/T-209): a path the plugin refuses to serve (lib/protected-paths.js
 * isProtectedPath: the DSH home, the plugin's data, /dev and /proc) or one named like a key or secret (`.env`, `.ssh`,
 * `*.pem`, `id_rsa`, credentials: the same rules as the risk's "secrets" class) gets `{ path, protected: true }` and
 * nothing else: no lines, no counts, and its file is never read.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { commandPaths, isSecretPathName } from "./approval-risk.js";
import { isDeviceOrProcPath, isProtectedPath } from "./protected-paths.js";
import { PATCH_TOOLS, SHELL_TOOLS, WRITE_TOOLS } from "./turn-result.js";

export const MAX_FILES = 10;
export const MAX_LINES = 60;
export const MAX_LINE = 200;
/** Texts longer than this are counted, not diffed line by line. */
const MAX_TEXT = 512 * 1024;
/** The most cells of the line-matching table; past it the changed middle counts as all removed, all added. */
const MAX_CELLS = 2_000_000;
const CONTEXT = 2;
/** T-209's default list beyond the risk's "secrets" names: gcloud's folder and the macOS keychains. */
const MORE_SECRETS_RE = /(?:^|[\\/])(?:\.config[\\/]gcloud|Library[\\/]Keychains)(?:$|[\\/])/i;

const str = (v) => (typeof v === "string" ? v : null);
const pick = (o, keys) => {
	for (const k of keys) if (typeof o?.[k] === "string") return o[k];
	return null;
};
const OLD_KEYS = ["old_string", "oldString", "old_str", "old_text", "oldText"];
const NEW_KEYS = ["new_string", "newString", "new_str", "new_text", "newText"];
const CONTENT_KEYS = ["content", "file_text", "contents", "text"];
const PATH_KEYS = ["file_path", "path", "filePath", "target_file", "abs_path"];

const splitLines = (t) => {
	if (t === "") return [];
	const lines = t.replace(/\r\n/g, "\n").split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
};

/** Edit script of two line lists: [["=", line] | ["-", line] | ["+", line]]. Bounded: see MAX_CELLS. */
export function lineDiff(a, b) {
	let pre = 0;
	while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
	let suf = 0;
	while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
	const x = a.slice(pre, a.length - suf);
	const y = b.slice(pre, b.length - suf);
	const mid = [];
	if (x.length * y.length > MAX_CELLS) {
		for (const l of x) mid.push(["-", l]);
		for (const l of y) mid.push(["+", l]);
	} else {
		const n = x.length;
		const m = y.length;
		const w = m + 1;
		const t = new Uint32Array((n + 1) * w);
		for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
		let i = 0;
		let j = 0;
		while (i < n && j < m) {
			if (x[i] === y[j]) {
				mid.push(["=", x[i++]]);
				j++;
			} else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) mid.push(["-", x[i++]]);
			else mid.push(["+", y[j++]]);
		}
		while (i < n) mid.push(["-", x[i++]]);
		while (j < m) mid.push(["+", y[j++]]);
	}
	return [...a.slice(0, pre).map((l) => ["=", l]), ...mid, ...b.slice(b.length - suf).map((l) => ["=", l])];
}

const cut = (l) => {
	// eslint-disable-next-line no-control-regex
	const s = l.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/g, " ").replace(/\t/g, "  ");
	return s.length > MAX_LINE ? `${s.slice(0, MAX_LINE - 1)}\u2026` : s;
};

/** Hunks of an edit script, `CONTEXT` lines around each change. `numbered`: real line numbers in the headers. */
function hunks(ops, numbered) {
	const out = [];
	const changed = ops.map((o) => o[0] !== "=");
	let i = 0;
	let oldNo = 1;
	let newNo = 1;
	const pos = ops.map((o) => {
		const p = [oldNo, newNo];
		if (o[0] !== "+") oldNo++;
		if (o[0] !== "-") newNo++;
		return p;
	});
	while (i < ops.length) {
		if (!changed[i]) {
			i++;
			continue;
		}
		let start = Math.max(0, i - CONTEXT);
		let end = i;
		for (;;) {
			while (end < ops.length && changed[end]) end++;
			let next = end;
			while (next < ops.length && !changed[next]) next++;
			if (next < ops.length && next - end <= CONTEXT * 2) end = next;
			else break;
		}
		end = Math.min(ops.length, end + CONTEXT);
		const body = ops.slice(start, end);
		if (numbered) {
			const oldLen = body.filter((o) => o[0] !== "+").length;
			const newLen = body.filter((o) => o[0] !== "-").length;
			out.push(`@@ -${pos[start][0]},${oldLen} +${pos[start][1]},${newLen} @@`);
		} else out.push("@@");
		for (const [k, l] of body) out.push(`${k === "=" ? " " : k}${cut(l)}`);
		i = end;
		start = end;
	}
	return out;
}

function fileOfTexts(path, before, after, { numbered = true, status } = {}) {
	const counts = (t) => splitLines(t).length;
	if (before.length + after.length > MAX_TEXT) return { path, added: counts(after), removed: counts(before), ...(status ? { status } : {}), lines: [] };
	const ops = lineDiff(splitLines(before), splitLines(after));
	return { path, added: ops.filter((o) => o[0] === "+").length, removed: ops.filter((o) => o[0] === "-").length, ...(status ? { status } : {}), lines: hunks(ops, numbered) };
}

/** A Codex-style patch (`*** Begin Patch`, `*** Update File:`) or a plain unified diff (`--- a/x`, `+++ b/x`). */
function filesOfPatch(text) {
	const out = [];
	let cur = null;
	const add = (path, status) => {
		cur = { path, status, added: 0, removed: 0, lines: [] };
		out.push(cur);
	};
	const keep = (l) => {
		if (cur.lines.length < MAX_LINES * 2) cur.lines.push(l);
	};
	const rows = text.replace(/\r\n/g, "\n").split("\n");
	let m;
	for (let i = 0; i < rows.length; i++) {
		const raw = rows[i];
		if ((m = /^\*\*\* (Add|Update|Delete) File:\s*(.+)$/.exec(raw))) add(m[2].trim(), { Add: "A", Update: "M", Delete: "D" }[m[1]]);
		else if ((m = /^\*\*\* Move to:\s*(.+)$/.exec(raw)) && cur) {
			cur.from = cur.path;
			cur.path = m[1].trim();
			cur.status = "R";
		} else if ((m = /^--- (?:a\/)?(.+?)\s*$/.exec(raw)) && /^\+\+\+ /.test(rows[i + 1] ?? "")) {
			// A unified diff's header pair; the new name wins unless the file is deleted.
			const to = /^\+\+\+ (?:b\/)?(.+?)\s*$/.exec(rows[++i])[1];
			if (m[1] === "/dev/null") add(to, "A");
			else if (to === "/dev/null") add(m[1], "D");
			else add(to, "M");
		} else if (raw.startsWith("*** ") || !cur) continue;
		else if (raw.startsWith("@@")) keep(cut(raw));
		else if (raw.startsWith("+")) {
			cur.added++;
			keep(`+${cut(raw.slice(1))}`);
		} else if (raw.startsWith("-")) {
			cur.removed++;
			keep(`-${cut(raw.slice(1))}`);
		} else if (raw.startsWith(" ")) keep(` ${cut(raw.slice(1))}`);
	}
	return out.filter((f) => f.path !== "");
}

/** The file on disk, as text, when it is small, a regular file and not binary; null otherwise (never throws). */
function readSmallText(abs) {
	let fd;
	try {
		fd = openSync(abs, "r");
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > MAX_TEXT) return null;
		const buf = Buffer.alloc(st.size);
		let off = 0;
		while (off < st.size) {
			const n = readSync(fd, buf, off, st.size - off, off);
			if (n <= 0) break;
			off += n;
		}
		if (buf.subarray(0, off).includes(0)) return null;
		return buf.toString("utf8", 0, off);
	} catch {
		return null;
	} finally {
		if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
	}
}

/**
 * The `diff` field for one tool call, or null when it changes no file this can show.
 * `toolName`: the tool (DSH name or ACP kind); `args`: its arguments (object or JSON string); `cwd`: the session's
 * folder (relative paths resolve against it); `content`: an ACP tool call's content (its `diff` items are used first).
 */
export function approvalDiff({ toolName, args, cwd, content } = {}, { home = homedir(), protectedCheck = isProtectedPath, readText = readSmallText } = {}) {
	const name = String(toolName ?? "").toLowerCase();
	let a = args;
	if (typeof a === "string") {
		try { a = JSON.parse(a); } catch { a = PATCH_TOOLS.has(name) ? { patch: a } : null; }
	}
	const folder = typeof cwd === "string" && cwd !== "" ? cwd : null;
	const absOf = (p) => {
		const e = p === "~" ? home : p.startsWith("~/") ? resolve(home, p.slice(2)) : p;
		return isAbsolute(e) ? resolve(e) : folder ? resolve(folder, e) : null;
	};
	const blocked = (p) => {
		if (isSecretPathName(p) || MORE_SECRETS_RE.test(p)) return true;
		const abs = absOf(p);
		if (!abs) return false;
		try {
			return isDeviceOrProcPath(abs) || protectedCheck(abs);
		} catch {
			return true; // fail closed
		}
	};
	const current = (p) => {
		const abs = absOf(p);
		return abs ? readText(abs) : null;
	};

	let files = [];
	const acpDiffs = (Array.isArray(content) ? content : []).filter((c) => c?.type === "diff" && typeof c.path === "string" && c.path !== "" && typeof c.newText === "string");
	if (acpDiffs.length) {
		for (const d of acpDiffs) files.push(blocked(d.path) ? { path: d.path, protected: true } : fileOfTexts(d.path, str(d.oldText) ?? "", d.newText, { status: typeof d.oldText === "string" ? undefined : "A" }));
	} else if (a && typeof a === "object") {
		const patchText = [a.patch, a.input, a.diff, ...(PATCH_TOOLS.has(name) ? [a.content] : [])].find((v) => typeof v === "string" && /^(?:\*\*\* (?:Begin Patch|Add File|Update File|Delete File)|--- )/m.test(v));
		const path = pick(a, PATH_KEYS);
		if (patchText && (PATCH_TOOLS.has(name) || name === "edit" || !path)) {
			files = filesOfPatch(patchText).map((f) => (blocked(f.path) || (f.from && blocked(f.from)) ? { path: f.path, protected: true } : f));
		} else if (path && (WRITE_TOOLS.has(name) || name === "edit" || name === "write")) {
			if (blocked(path)) files.push({ path, protected: true });
			else if (Array.isArray(a.edits)) {
				const fs = a.edits.filter((e) => pick(e, OLD_KEYS) !== null || pick(e, NEW_KEYS) !== null).map((e) => fileOfTexts(path, pick(e, OLD_KEYS) ?? "", pick(e, NEW_KEYS) ?? "", { numbered: false }));
				if (fs.length) files.push({ path, added: fs.reduce((s, f) => s + f.added, 0), removed: fs.reduce((s, f) => s + f.removed, 0), lines: fs.flatMap((f) => f.lines) });
			} else if (a.command === "insert" && typeof a.new_str === "string") files.push(fileOfTexts(path, "", a.new_str, { numbered: false }));
			else if (pick(a, OLD_KEYS) !== null || (pick(a, NEW_KEYS) !== null && a.command !== "create")) files.push(fileOfTexts(path, pick(a, OLD_KEYS) ?? "", pick(a, NEW_KEYS) ?? "", { numbered: false }));
			else if (pick(a, CONTENT_KEYS) !== null) {
				const before = current(path);
				files.push(fileOfTexts(path, before ?? "", pick(a, CONTENT_KEYS), { status: before === null ? "A" : undefined }));
			}
		}
	}
	files = files.filter((f) => f.protected || f.added || f.removed || f.status === "D");
	if (!files.length) return null;

	const shown = files.slice(0, MAX_FILES);
	let budget = MAX_LINES;
	let truncated = false;
	for (const f of shown) {
		f.path = cut(f.path);
		if (f.protected) continue;
		if (!f.lines?.length || budget <= 0) {
			if (f.lines?.length) truncated = true;
			delete f.lines;
			continue;
		}
		if (f.lines.length > budget) {
			f.lines = f.lines.slice(0, budget);
			truncated = true;
		}
		budget -= f.lines.length;
		if (f.from) f.from = cut(f.from);
	}
	const open = files.filter((f) => !f.protected);
	return {
		added: open.reduce((s, f) => s + (f.added ?? 0), 0),
		removed: open.reduce((s, f) => s + (f.removed ?? 0), 0),
		files: shown,
		...(files.length > shown.length ? { more: files.length - shown.length } : {}),
		...(truncated ? { truncated: true } : {}),
	};
}

/**
 * Both optional fields for one approval: `{ diff?, paths? }` (empty when there is nothing). A shell call gets `paths`
 * (its command, else the ACP title when that is the command); a file call gets `diff`. Never throws: a preview that
 * failed is no preview, and the approval itself is unchanged.
 */
export function approvalExtras({ toolName, args, cwd, content, reason } = {}, opts = {}) {
	const out = {};
	try {
		const name = String(toolName ?? "").toLowerCase();
		if (SHELL_TOOLS.has(name)) {
			let a = args;
			if (typeof a === "string") {
				try { a = JSON.parse(a); } catch { /* a raw command */ }
			}
			const c = a && typeof a === "object" ? a.command ?? a.cmd ?? a.script : typeof a === "string" ? a : null;
			const command = Array.isArray(c) ? c.filter((w) => typeof w === "string").join(" ") : typeof c === "string" ? c : typeof reason === "string" ? reason.replace(/^`|`$/g, "") : "";
			const paths = commandPaths(command);
			if (paths.length) out.paths = paths;
		}
		const diff = approvalDiff({ toolName, args, cwd, content }, opts);
		if (diff) out.diff = diff;
	} catch {
		return {};
	}
	return out;
}
