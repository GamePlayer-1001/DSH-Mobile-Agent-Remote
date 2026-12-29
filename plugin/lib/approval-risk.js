/**
 * T-132: how risky an approval is, and why.
 *
 * An approval card (and its lock-screen push) used to carry only the tool's name. Here the tool call it asks about is
 * read, and the result travels as one optional field of the existing `approval/requested` frame and of the push's
 * `ask` (no new frame, no new push kind):
 *
 *   risk: { level: "high" | "medium", reasons: ["force-push", "delete", "secrets", "outside", "network"] }
 *
 *   force-push  `git push --force` / `-f` / `--force-with-lease` / `+refspec` / `--mirror`: rewrites the remote.
 *   delete      rm, rmdir, unlink, shred, del, erase, rd, Remove-Item, `git rm`, `git clean -f`, `git reset --hard`,
 *               `find -delete`, `xargs rm`, `rsync --delete`; a file tool that deletes (patch "Delete File",
 *               ACP kind `delete`).
 *   secrets     a path to keys or secrets (.env, .ssh, .aws, .gnupg, .netrc, .npmrc, *.pem, *.key, id_rsa,
 *               credentials files, the DSH home's keys through lib/protected-paths.js), or a command that dumps
 *               them (`printenv`, a bare `env`, `security find-*-password`, `gpg --export-secret-keys`).
 *   outside     a write outside the session's folder: a file tool's target, or a path in a shell command that does
 *               more than read (lib/turn-result.js isQuietCommand). Temp folders and /dev/null don't count.
 *   network     curl, wget, ssh, scp, nc, Invoke-WebRequest, package installs, git push/pull/fetch/clone, web tools.
 *
 * Level: "high" for anything but network alone ("medium"). A high-risk approval gets its own notification category
 * (DSHPush.Category.approvalHigh, PushCategory.APPROVAL_HIGH): Allow once, Deny and View. D74 (owner 2026-12-04):
 * it is allowed from the lock screen, the lock-screen card and the watches without unlocking; only a plan stays in
 * the app (lib/phone-push.js allowOnlyInApp). Network alone is not marked high: installs and fetches are routine,
 * and marking them would teach people to ignore the mark.
 *
 * This is a warning, not a sandbox. The classes are read from what the agent asked for, by spelling; a command that
 * hides its intent (a script file, `eval`, base64) is not caught, and nothing here allows or blocks anything.
 */
import { homedir, tmpdir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isDeviceOrProcPath, isProtectedPath } from "./protected-paths.js";
import { approvalExtras } from "./approval-diff.js"; // T-229 (cycle: both only call each other at run time)
import { PATCH_TOOLS, SHELL_SEP_RE, SHELL_TOOLS, WRITE_TOOLS, filesOfToolCall, isQuietCommand } from "./turn-result.js";

/** Display order: the most serious first. */
export const RISK_REASONS = Object.freeze(["force-push", "delete", "secrets", "outside", "network"]);
const HIGH = new Set(["force-push", "delete", "secrets", "outside"]);

const DELETE_CMD = new Set(["rm", "rmdir", "unlink", "shred", "srm", "trash", "del", "erase", "rd", "ri", "remove-item"]);
const NET_CMD = new Set(["curl", "wget", "ssh", "scp", "sftp", "ftp", "nc", "ncat", "netcat", "telnet", "invoke-webrequest", "iwr", "invoke-restmethod", "irm", "http", "https", "aria2c"]);
const INSTALL_CMD = { npm: /^(?:i|install|add|ci|publish|update|up)$/, pnpm: /^(?:i|install|add|publish|update|up|dlx)$/, yarn: /^(?:add|install|publish|dlx)$/, bun: /^(?:i|install|add|publish|x)$/, pip: /^install$/, pip3: /^install$/, cargo: /^(?:install|publish)$/, go: /^(?:get|install)$/, brew: /^(?:install|upgrade|reinstall)$/, gem: /^install$/, "apt-get": /^install$/, apt: /^install$/, docker: /^(?:pull|push|login)$/, gh: /^(?:api|release|pr|repo)$/ };
const GIT_NET = new Set(["push", "pull", "fetch", "clone", "ls-remote", "submodule"]);
const NET_TOOLS = new Set(["web_fetch", "webfetch", "fetch", "web_search", "websearch", "http_request", "http", "curl", "browser", "browse"]);
const DELETE_TOOLS = new Set(["delete", "delete_file", "remove_file", "rm"]);
/** Read tools whose path still matters for the secrets class. */
const PATH_KEYS = ["file_path", "path", "filePath", "target_file", "notebook_path", "abs_path"];

/** Names of keys and secrets, anywhere in a path. Example and public files are not secrets. */
const SECRET_RE = /(?:^|[\\/])(?:\.env(?:\.[\w-]+)?|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker[\\/]config\.json|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.credentials\.ya?ml|credentials(?:\.\w+)?|secrets?(?:\.\w+)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^\\/\s]+\.(?:pem|key|p12|pfx|jks|keystore|ppk))(?=$|[\\/])/i;
/** The same, for a bare word (no slash): only file names, so `grep secret src` is not a key. */
const SECRET_NAME_RE = /^(?:\.env(?:\.[\w-]+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.credentials\.ya?ml|id_(?:rsa|dsa|ecdsa|ed25519)|(?:credentials|secrets?)\.\w+|[^\\/\s]+\.(?:pem|key|p12|pfx|jks|keystore|ppk))$/i;
const NOT_SECRET_RE = /\.(?:example|sample|template|dist|pub|md)$/i;

/** Shell words, quotes removed (good enough to find paths and flags; this is not a shell). */
function words(segment) {
	const out = [];
	for (const m of segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
	return out;
}

/** A quote left open by cutting `sh -c "a; b"` at its separators, and a subshell's parentheses. */
function unwrap(seg) {
	let s = seg.trim().replace(/^[({]+\s*/, "").replace(/\s*[)}]+$/, "");
	for (const q of ['"', "'"]) {
		if ((s.split(q).length - 1) % 2 === 0) continue;
		if (s.startsWith(q)) s = s.slice(1);
		else if (s.endsWith(q)) s = s.slice(0, -1);
	}
	return s.trim();
}

/** The commands of a shell line: each list or pipeline part, `sh -c "` dropped (other wrappers: classifySegment). */
function segments(command) {
	return String(command).split(SHELL_SEP_RE).filter((_, i) => i % 2 === 0)
		.map((seg) => {
			const inner = unwrap(seg).replace(SH_C_RE, "");
			return unwrap(/^(["']).*\1$/s.test(inner) ? inner.slice(1, -1) : inner);
		}).filter(Boolean);
}

const base = (w) => String(w ?? "").replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
const isFlag = (w) => /^--?[A-Za-z]/.test(w);

function gitArgs(ws) {
	// git [-C dir] [-c k=v] [--git-dir=..] <sub> ...
	let i = 1;
	while (i < ws.length && ws[i].startsWith("-")) i += ws[i] === "-C" || ws[i] === "-c" ? 2 : 1;
	return { sub: ws[i] ?? "", rest: ws.slice(i + 1) };
}

const SH_C_RE = /^(?:(?:ba|z|da|k)?sh|pwsh|powershell)(?:\.exe)?\s+(?:-\w+\s+)*-(?:l?c|Command)\s+/i;
/** Commands that only run the next word (WRAPPER_RE in lib/turn-result.js drops the usual ones). */
const WRAP_CMD = new Set(["sudo", "doas", "nice", "ionice", "nohup", "time", "command", "exec", "builtin", "env", "timeout", "stdbuf"]);
/** Commands that write or remove the paths they name. */
const WRITE_CMD = new Set([...DELETE_CMD, "curl", "wget", "cp", "mv", "mkdir", "touch", "tee", "ln", "chmod", "chown", "chgrp", "install", "rsync", "truncate", "dd", "unzip", "tar", "scp", "copy-item", "cpi", "move-item", "mi", "new-item", "ni", "set-content", "sc", "out-file", "add-content", "ac", "copy", "move", "xcopy", "robocopy"]);

/** What one shell command (one segment) does: the reasons it carries (into [found]), and the path words it names. */
function classifySegment(seg, found) {
	const all = words(seg);
	if (all.length === 1 && base(all[0]) === "env") found.add("secrets"); // a bare `env` prints every variable
	// What only runs the next word: `X=1`, sudo / env / nice -n 5 / timeout 30 / nohup (and their flags), `uv run`.
	let k = 0;
	for (;;) {
		if (k < all.length && /^\w+=/.test(all[k])) k++;
		else if (k + 1 < all.length && /^(?:uv|poetry|pipenv)$/.test(all[k]) && all[k + 1] === "run") k += 2;
		else if (k < all.length && WRAP_CMD.has(base(all[k]))) {
			k++;
			while (k < all.length && (all[k].startsWith("-") || /^\d+(?:\.\d+)?[smhd]?$/.test(all[k]) || /^\w+=/.test(all[k]))) k += /^-[ugCDp]$|^--(?:user|group|chdir)$/.test(all[k]) ? 2 : 1;
		} else break;
	}
	const ws = all.slice(k);
	if (ws.length === 0) return { named: [], written: [] };
	const cmd = base(ws[0]);
	const rest = ws.slice(1);
	if (DELETE_CMD.has(cmd)) found.add("delete");
	if (cmd === "xargs" && rest.some((w) => DELETE_CMD.has(base(w)))) found.add("delete");
	if (cmd === "find" && rest.some((w, i) => w === "-delete" || ((w === "-exec" || w === "-execdir") && DELETE_CMD.has(base(rest[i + 1]))))) found.add("delete");
	if (cmd === "rsync" && rest.some((w) => /^--delete/.test(w))) found.add("delete");
	if (cmd === "git") {
		const { sub, rest: g } = gitArgs(ws);
		if (sub === "rm") found.add("delete");
		if (sub === "clean" && g.some((w) => /^-[a-zA-Z]*f/.test(w) || w === "--force")) found.add("delete");
		if (sub === "reset" && g.includes("--hard")) found.add("delete");
		if (sub === "push" && g.some((w) => w === "--force" || w.startsWith("--force-with-lease") || w === "--force-if-includes" || w === "--mirror" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(w) || /^\+[^\s+]/.test(w))) found.add("force-push");
		if (GIT_NET.has(sub)) found.add("network");
	}
	if (NET_CMD.has(cmd)) found.add("network");
	if (cmd === "rsync" && rest.some((w) => !isFlag(w) && /^[^/\\]*[^/\\:]:/.test(w) && !/^[A-Za-z]:[\\/]/.test(w))) found.add("network");
	if (INSTALL_CMD[cmd]?.test(rest.find((w) => !isFlag(w)) ?? "")) found.add("network");
	if ((cmd === "pip" || cmd === "pip3" || cmd === "python" || cmd === "python3") && /\bpip\s+install\b/.test(seg)) found.add("network");
	if (cmd === "printenv" || (cmd === "security" && /^find-.*password$/.test(rest[0] ?? "")) || (cmd === "gpg" && rest.some((w) => w.startsWith("--export-secret")))) found.add("secrets");
	// Path words: everything after the command that is not a flag (a `--out=/x` or `of=/x` gives its value). They are
	// written when the command is one that writes (WRITE_CMD, `sed -i`); a redirection target always is.
	const writes = WRITE_CMD.has(cmd) || (cmd === "sed" && rest.some((w) => /^-[a-zA-Z]*i|^--in-place/.test(w))) || (cmd === "git" && gitArgs(ws).sub === "clone");
	const named = [];
	const written = [];
	for (let i = 1; i < ws.length; i++) {
		const w = ws[i];
		if (/^\d*>>?$/.test(w)) {
			if (ws[i + 1] !== undefined) written.push(ws[++i]);
			continue;
		}
		const redirect = /^\d*>>?([^&].*)$/.exec(w);
		const value = redirect ? redirect[1] : w.startsWith("--") && w.includes("=") ? w.slice(w.indexOf("=") + 1) : /^(?:of|if)=/.test(w) ? w.slice(3) : isFlag(w) ? null : w;
		if (value === null || value === "") continue;
		named.push(value);
		if (redirect || writes) written.push(value);
	}
	return { named, written };
}

const expandHome = (p, home) => (p === "~" ? home : p.startsWith("~/") || p.startsWith("~\\") ? resolve(home, p.slice(2)) : p);
const looksLikePath = (w) => !/^[a-z][a-z0-9+.-]*:\/\//i.test(w) && (/^(?:~|\.\.?(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/])/.test(w) || /[\\/]/.test(w) || /^\.[\w-]/.test(w));

function isTemp(abs) {
	const roots = [tmpdir(), "/tmp", "/private/tmp", "/var/tmp", "/private/var/folders", "/var/folders"];
	return roots.some((r) => abs === r || abs.startsWith(`${r}/`)) || abs === "/dev/null" || /^\/dev\/(?:std(?:out|err|in)|fd\/\d)$/.test(abs);
}

function isSecretPath(p, abs, protectedCheck) {
	if (SECRET_RE.test(p) && !NOT_SECRET_RE.test(p)) return true;
	if (!protectedCheck || !abs || !isAbsolute(abs)) return false;
	try {
		if (isDeviceOrProcPath(abs)) return false; // /dev/null is not a key; protected-paths refuses /dev for its own reasons
	} catch {
		return false;
	}
	return protectedCheck(abs);
}

/** T-229: a path named like a key or secret (the "secrets" class by name only; lib/approval-diff.js never previews it). */
export function isSecretPathName(p) {
	return typeof p === "string" && SECRET_RE.test(p) && !NOT_SECRET_RE.test(p);
}

/** A sed or perl substitution (`s/a/b/g`), which has slashes but is no path. */
const SUBST_RE = /^s([^\w\s\\]).*\1.*\1[a-z]*$/;
const FILE_WORD_RE = /^[\w@+-][\w.@+-]*\.[A-Za-z0-9]{1,8}$/;

/**
 * T-229: the paths a shell command names, `[{ path, write? }]`, at most `max`, first seen first. Read from the
 * spelling like the risk (classifySegment): a word that looks like a path or a file name (`a.txt`), `write` when the
 * command writes or deletes it (WRITE_CMD, a redirection). A guess: a script, a variable or a glob is not resolved.
 */
export function commandPaths(command, { max = 8 } = {}) {
	if (typeof command !== "string" || command.trim() === "") return [];
	const quiet = isQuietCommand(command);
	const seen = new Map();
	const ok = (w) => typeof w === "string" && !/[\s$`*?]/.test(w) && !SUBST_RE.test(w) && w !== "/dev/null" && !/^\/dev\/(?:std|fd\/)/.test(w) && (looksLikePath(w) || FILE_WORD_RE.test(w));
	for (const seg of segments(command)) {
		const { named, written } = classifySegment(seg, new Set());
		for (const w of named) if (ok(w) && !seen.has(w)) seen.set(w, false);
		if (!quiet) for (const w of written) if (ok(w)) seen.set(w, true);
	}
	return [...seen].slice(0, max).map(([path, write]) => ({ path: path.length > 300 ? `${path.slice(0, 299)}\u2026` : path, ...(write ? { write: true } : {}) }));
}

/**
 * The risk of one tool call, or null. `toolName`: the tool (DSH name or ACP kind); `args`: its arguments (object or
 * JSON string); `reason`: the agent's own words (ACP title), read as a command when there are no arguments;
 * `cwd`: the session's folder (no "outside" without one); `locations`: ACP's `[{ path }]`.
 */
export function classifyApproval({ toolName, args, reason, cwd, locations } = {}, { home = homedir(), protectedCheck = isProtectedPath } = {}) {
	const name = String(toolName ?? "").toLowerCase();
	let a = args;
	if (typeof a === "string") {
		try { a = JSON.parse(a); } catch { /* a raw command */ }
	}
	const found = new Set();
	const written = []; // paths the call writes or deletes
	const named = []; // every path the call names
	const folder = typeof cwd === "string" && cwd !== "" ? cwd : null;

	// Shell: the command, else (ACP) the title when it is the command itself.
	let command = null;
	if (SHELL_TOOLS.has(name)) {
		const c = a && typeof a === "object" ? a.command ?? a.cmd ?? a.script : typeof a === "string" ? a : null;
		command = Array.isArray(c) ? c.join(" ") : typeof c === "string" ? c : typeof reason === "string" ? reason.replace(/^`|`$/g, "") : null;
	}
	if (command) {
		const quiet = isQuietCommand(command); // only reads: nothing it names is written
		for (const seg of segments(command)) {
			const words = classifySegment(seg, found);
			named.push(...words.named.filter((w) => looksLikePath(w) || (SECRET_NAME_RE.test(w) && !NOT_SECRET_RE.test(w))));
			if (!quiet) written.push(...words.written.filter(looksLikePath));
		}
	}

	// File tools: what they write (lib/turn-result.js), what they read, what ACP says they touch.
	if (DELETE_TOOLS.has(name)) found.add("delete");
	if (NET_TOOLS.has(name)) found.add("network");
	const acpWrite = name === "edit" || name === "delete" || name === "move"; // ACP tool kinds
	const fileTool = WRITE_TOOLS.has(name) || PATCH_TOOLS.has(name) ? name : acpWrite ? "edit" : "";
	for (const f of [...filesOfToolCall(fileTool, a), ...(acpWrite ? filesOfToolCall("apply_patch", a) : [])]) {
		written.push(f.path);
		named.push(f.path);
		if (f.status === "D") found.add("delete");
		if (f.from) written.push(f.from);
	}
	if (a && typeof a === "object" && !SHELL_TOOLS.has(name)) {
		for (const k of PATH_KEYS) if (typeof a[k] === "string" && a[k] !== "") named.push(a[k]);
		if (name === "move" || name === "delete") for (const k of PATH_KEYS) if (typeof a[k] === "string" && a[k] !== "") written.push(a[k]);
	}
	for (const l of Array.isArray(locations) ? locations : []) {
		if (typeof l?.path !== "string" || l.path === "") continue;
		named.push(l.path);
		if (acpWrite) written.push(l.path);
	}

	const absOf = (p) => {
		const e = expandHome(p, home);
		return isAbsolute(e) ? resolve(e) : folder ? resolve(folder, e) : null;
	};
	for (const p of named) if (isSecretPath(p, absOf(p), protectedCheck)) found.add("secrets");
	if (folder) {
		const root = resolve(folder);
		for (const p of written) {
			const abs = absOf(p);
			if (!abs || isTemp(abs)) continue;
			const rel = relative(root, abs);
			if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) found.add("outside");
		}
	}
	if (found.size === 0) return null;
	const reasons = RISK_REASONS.filter((r) => found.has(r));
	return { level: reasons.some((r) => HIGH.has(r)) ? "high" : "medium", reasons };
}

/** A frame's or push's `risk`, checked: `{ level, reasons }` with known values only, or null. */
export function cleanRisk(risk) {
	if (!risk || typeof risk !== "object" || (risk.level !== "high" && risk.level !== "medium")) return null;
	const reasons = RISK_REASONS.filter((r) => Array.isArray(risk.reasons) && risk.reasons.includes(r));
	return reasons.length ? { level: risk.level, reasons } : null;
}

/** D76: the most a preview keeps before the card shortens it (lib/live-activity.js cardText). */
export const PREVIEW_MAX = 400;

/**
 * D76 (owner 2026-12-05): what one call runs or changes, for the lock-screen card: the shell command, else the file it
 * writes (the first, "+N" for more), else a path or URL it names, else (ACP) its title. One line, at most PREVIEW_MAX;
 * "" when there is nothing to show. The card shortens it further and takes secrets out (cardText).
 */
export function approvalPreview({ toolName, args, reason, locations } = {}) {
	const name = String(toolName ?? "").toLowerCase();
	let a = args;
	if (typeof a === "string") {
		try { a = JSON.parse(a); } catch { /* a raw command */ }
	}
	// eslint-disable-next-line no-control-regex
	const one = (v) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, PREVIEW_MAX) : "");
	const title = typeof reason === "string" ? one(reason) : "";
	if (SHELL_TOOLS.has(name)) {
		const c = a && typeof a === "object" ? a.command ?? a.cmd ?? a.script : typeof a === "string" ? a : null;
		const cmd = one(Array.isArray(c) ? c.filter((w) => typeof w === "string").join(" ") : c);
		if (cmd) return cmd;
	}
	const acpWrite = name === "edit" || name === "delete" || name === "move";
	const fileTool = WRITE_TOOLS.has(name) || PATCH_TOOLS.has(name) ? name : acpWrite ? "edit" : "";
	const files = [...filesOfToolCall(fileTool, a), ...(acpWrite ? filesOfToolCall("apply_patch", a) : [])].map((f) => f.path);
	if (a && typeof a === "object") for (const k of PATH_KEYS) if (typeof a[k] === "string" && a[k] !== "" && !files.includes(a[k])) files.push(a[k]);
	for (const l of Array.isArray(locations) ? locations : []) if (typeof l?.path === "string" && l.path !== "" && !files.includes(l.path)) files.push(l.path);
	if (files.length) return one(files.length > 1 ? `${files[0]} +${files.length - 1}` : files[0]);
	if (a && typeof a === "object" && typeof a.url === "string") return one(a.url);
	return title;
}

/** The plugin's own (Chinese) approval detail; lib/push-copy.js and the app's notification list word it. */
export const askDetail = (toolName) => `审批请求：${typeof toolName === "string" && toolName ? toolName : "工具"} 需要授权`;

/**
 * DSH approvals: the kernel's request names only the tool and its call id, so the arguments come from the session's
 * own `tool/call` event, which arrives before the approval. `noteCall` (fed by lib/turn-result.js dshEventAdapter)
 * keeps the classification of the last MAX_CALLS calls and, D76, a one-line preview of what each runs or changes
 * (approvalPreview, not the whole arguments); `frame` builds the `approval/requested` frame with both.
 */
export function createApprovalRisk({ maxCalls = 256, classify = classifyApproval, extras = approvalExtras, maxExtras = 64 } = {}) {
	const calls = new Map(); // callId -> risk | null
	const recent = new Map(); // T-229: callId -> { name, args, cwd } of the last maxExtras calls, for the diff and paths
	const previews = new Map(); // callId -> what it runs or changes (D76), same bound
	const noteCall = ({ callId, name, args, cwd }) => {
		if (typeof callId !== "string" || callId === "") return;
		let preview = "";
		try {
			preview = approvalPreview({ toolName: name, args });
		} catch {
			preview = "";
		}
		previews.delete(callId);
		if (preview) previews.set(callId, preview);
		if (previews.size > maxCalls) previews.delete(previews.keys().next().value);
		let risk = null;
		try {
			// Unknown and remote calls still get lexical warnings and a preview.
			// Never probe a same-named local file, even for an absolute argument.
			risk = classify({ toolName: name, args, cwd }, cwd ? {} : { protectedCheck: null });
		} catch {
			risk = null; // a warning that failed is no warning; the approval itself is unchanged
		}
		calls.delete(callId);
		calls.set(callId, risk);
		if (calls.size > maxCalls) calls.delete(calls.keys().next().value);
		recent.delete(callId);
		// Even an absolute path in a remote call must never read a local file for its diff.
		if (cwd) recent.set(callId, { name, args, cwd });
		if (recent.size > maxExtras) recent.delete(recent.keys().next().value);
	};
	const riskOf = (req) => {
		const id = typeof req?.callId === "string" ? req.callId : "";
		if (id && calls.has(id)) return calls.get(id);
		try {
			return classify({ toolName: req?.toolName, reason: req?.reason }, { protectedCheck: null });
		} catch {
			return null;
		}
	};
	const frame = (rpcId, sessionId, approvalId, req) => {
		const risk = riskOf(req);
		const preview = typeof req?.callId === "string" ? previews.get(req.callId) : undefined;
		// T-229: the diff and the paths are worked out only now, for a call that is really asked about (a write may read
		// its file to diff against); the file is unchanged until the approval is answered.
		const call = typeof req?.callId === "string" ? recent.get(req.callId) : undefined;
		let more = {};
		try {
			more = call ? extras({ toolName: call.name, args: call.args, cwd: call.cwd }) ?? {} : {};
		} catch {
			more = {};
		}
		return { type: "approval/requested", rpcId, sessionId, approvalId, toolName: req?.toolName, callId: req?.callId, reason: req?.reason, ...(risk ? { risk } : {}), ...(preview ? { preview } : {}), ...(more.diff ? { diff: more.diff } : {}), ...(more.paths ? { paths: more.paths } : {}) };
	};
	return { noteCall, riskOf, frame };
}
