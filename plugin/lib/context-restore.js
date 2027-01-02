/**
 * T-239: deterministic recovery after compaction. User text stays in the plugin state directory;
 * only counts go into the live frame. No model call and no content in logs.
 */
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { sweepStaleTmp } from "./state-tmp.js";
import { join, resolve } from "node:path";
import { mobileRemoteStateDir } from "./auto-config.js";
import { FILTER_CONFIG_RE, GIT_SAFE_ARGS, filterOverrides, gitEnv, resolveGit } from "./git-safe.js";
import { isProtectedPath, protectedRoots } from "./protected-paths.js";
import { hasSecretPart } from "./secret-paths.js";
import { registerFeature } from "./protocol.js";
import { blocksToText, isVisibleConversationMessage, stripConversationReferences } from "./timeline.js";
import { filesOfToolCall, WRITE_TOOLS, PATCH_TOOLS } from "./turn-result.js";

export const MAX_SESSIONS = 50;
export const MAX_RECORDS = 5;
export const MAX_INTENTS = 5;
export const MAX_FILES = 30;
export const MAX_STATE_BYTES = 4 * 1024 * 1024;
export const CONTEXT_RESTORE_NAME = "mobile-remote:context-restore";
export const RESTORE_FILE = "context-restored.json";
const HEADER = "上下文刚被压缩；以下是压缩前的最近意图、改动的文件与改动摘要，供你接着做（可能不完整，以当前对话为准）：";
const validId = (id) => typeof id === "string" && id.trim() !== "" && id.length <= 512;

/** Keep both the request's beginning and its last correction. The limit includes the cut marker. */
export function clampRestoreText(text, limit) {
	if (typeof text !== "string") return "";
	if (text.length <= limit) return text.toWellFormed();
	const marker = "\n…\n";
	let head = Math.ceil((limit - marker.length) / 2);
	let tail = text.length - (limit - marker.length - head);
	if ((text.charCodeAt(head - 1) & 0xfc00) === 0xd800) head--;
	if ((text.charCodeAt(tail) & 0xfc00) === 0xdc00) tail++;
	return (text.slice(0, head) + marker + text.slice(tail)).toWellFormed();
}

/** ScopeKey's real-host shape is unverified; accept known candidate shapes without guessing a default session. */
export function restoreSessionId(scope) {
	try {
		const id = scope?.session?.id ?? scope?.sessionId ?? (typeof scope === "string" ? scope : scope?.id);
		return validId(id) ? id : null;
	} catch { return null; }
}

/**
 * PromptContext.text is synchronous in the host. Finish this bounded snapshot before returning compaction/end,
 * so the very next assembly cannot outrun Git. Same inert Git rules as turn-result.runGit, including filters.
 * All commands share a ten-second budget. Failures (including missing Git or a non-repository) are empty text.
 */
export function gitRestoreSummary(cwd) {
	try {
		if (typeof cwd !== "string" || !cwd || isProtectedPath(cwd)) return "";
		const git = resolveGit();
		if (!git) return "";
		const deadline = performance.now() + 10_000;
		const run = (args) => {
			const timeout = Math.floor(deadline - performance.now());
			if (timeout <= 0) throw new Error("git deadline");
			return execFileSync(git, [...GIT_SAFE_ARGS, "-c", "core.quotepath=off", "--literal-pathspecs", ...args], {
				cwd, timeout, maxBuffer: 2 * 1024 * 1024, encoding: "utf8", windowsHide: true,
				env: gitEnv(), stdio: ["ignore", "pipe", "pipe"],
			});
		};
		let names = "";
		try { names = run(["config", "--null", "--name-only", "--get-regexp", FILTER_CONFIG_RE]); }
		catch (err) { if (err?.status !== 1) return ""; }
		const overrides = filterOverrides(names);
		const stat = run([...overrides, "diff", "--no-ext-diff", "--no-textconv", "--stat", "--", "."]);
		const status = run([...overrides, "status", "--short", "--no-renames", "--", "."]);
		return clampRestoreText([stat.trim(), status.trim()].filter(Boolean).join("\n"), 1500);
	} catch { return ""; }
}

/**
 * The same summary without holding up the plugin: three git runs one after another, child processes the event loop
 * does not wait on (user report 2026-12-29: 32 long sessions compact often, and each compaction used to block the
 * plugin for the whole of `git status` on the repository). Resolves to "" on any failure.
 */
export async function gitRestoreSummaryAsync(cwd) {
	try {
		if (typeof cwd !== "string" || !cwd || isProtectedPath(cwd)) return "";
		const git = resolveGit();
		if (!git) return "";
		const deadline = performance.now() + 10_000;
		const run = (args) => new Promise((done, failed) => {
			const timeout = Math.floor(deadline - performance.now());
			if (timeout <= 0) return failed(new Error("git deadline"));
			execFile(git, [...GIT_SAFE_ARGS, "-c", "core.quotepath=off", "--literal-pathspecs", ...args], {
				cwd, timeout, maxBuffer: 2 * 1024 * 1024, encoding: "utf8", windowsHide: true, env: gitEnv(),
			}, (err, stdout) => (err ? failed(Object.assign(err, { status: typeof err.code === "number" ? err.code : undefined })) : done(stdout)));
		});
		let names = "";
		try { names = await run(["config", "--null", "--name-only", "--get-regexp", FILTER_CONFIG_RE]); }
		catch (err) { if (err?.status !== 1) return ""; }
		const overrides = filterOverrides(names);
		const stat = await run([...overrides, "diff", "--no-ext-diff", "--no-textconv", "--stat", "--", "."]);
		const status = await run([...overrides, "status", "--short", "--no-renames", "--", "."]);
		return clampRestoreText([stat.trim(), status.trim()].filter(Boolean).join("\n"), 1500);
	} catch { return ""; }
}

function recordText(record) {
	return [HEADER, "最近意图：", ...record.intents.map((s) => `- ${s}`),
		"改动的文件（工具记录）：", ...record.files.map((s) => `- ${s}`),
		"Git 改动摘要：", record.diffSummary || "暂无可用摘要。"].join("\n");
}

/** enabled is the computer's setting. Off does not read disk, register a feature/provider, or track events. */
export function createContextRestore({ enabled = true, gitSummary = gitRestoreSummaryAsync, broadcast, logger, now = Date.now, stateDir, maxStateBytes = MAX_STATE_BYTES } = {}) {
	const sessions = new Map();
	const file = enabled ? join(stateDir ?? mobileRemoteStateDir(), RESTORE_FILE) : null;
	const roots = enabled ? protectedRoots() : [];
	if (enabled) roots.push(stateDir ?? mobileRemoteStateDir());
	let disposed = false;
	let unregister = null;
	const safePath = (path, cwd) => {
		try {
			return typeof path === "string" && path.length > 0 && path.length <= 512 && !path.includes("\0") && path.isWellFormed() &&
				!hasSecretPart(path) && !isProtectedPath(resolve(cwd || process.cwd(), path), roots);
		} catch { return false; }
	};
	function touch(id) {
		let s = sessions.get(id);
		if (!s) s = { intents: [], files: [], records: [], pendingId: null, cwd: "" };
		sessions.delete(id);
		sessions.set(id, s);
		if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
		return s;
	}
	function save() {
		if (!enabled || disposed) return;
		const tmp = `${file}.${randomUUID()}.tmp`;
		try {
			mkdirSync(resolve(file, ".."), { recursive: true, mode: 0o700 });
			// Rebuild text on load rather than storing every intent/path twice.
			const encode = () => JSON.stringify({ v: 1, sessions: [...sessions].map(([sessionId, s]) => ({
				sessionId, records: s.records.map(({ text: _text, ...record }) => record), pendingId: s.pendingId,
			})) });
			let body = encode();
			// A byte bound, not only counts: long non-ASCII paths could otherwise pass the load cap and lose everything
			// at the next start. The least recently used sessions go first.
			while (Buffer.byteLength(body) > maxStateBytes && sessions.size > 1) {
				sessions.delete(sessions.keys().next().value);
				body = encode();
			}
			writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
			renameSync(tmp, file);
		} catch {
			try { unlinkSync(tmp); } catch { /* absent */ }
			// Never include an exception: it can contain paths or user text.
			try { logger?.warn?.("mobile-remote: context restore state could not be saved"); } catch { /* logger optional */ }
		}
	}
	if (enabled) {
		sweepStaleTmp(file);
		try {
			if (statSync(file).size > maxStateBytes * 2) throw new Error("state too large");
			const raw = JSON.parse(readFileSync(file, "utf8"));
			if (raw.v === 1 && Array.isArray(raw.sessions)) for (const row of raw.sessions.slice(-MAX_SESSIONS)) {
				if (!validId(row?.sessionId) || !Array.isArray(row.records)) continue;
				const s = touch(row.sessionId);
				for (const r of row.records.slice(-MAX_RECORDS)) {
					if (!validId(r?.id) || !Number.isFinite(r.at) || !Array.isArray(r.intents) || !Array.isArray(r.files)) continue;
					const record = { id: r.id, sessionId: row.sessionId, at: r.at, seq: Number.isSafeInteger(r.seq) ? r.seq : null,
						intents: r.intents.filter((v) => typeof v === "string").slice(-MAX_INTENTS).map((v) => clampRestoreText(v, 400)),
						files: r.files.filter((v) => safePath(v)).slice(-MAX_FILES), diffSummary: clampRestoreText(r.diffSummary, 1500),
						restoreCount: Number.isSafeInteger(r.restoreCount) && r.restoreCount > 0 ? r.restoreCount : 1 };
					record.text = recordText(record);
					s.records.push(record);
				}
				s.pendingId = s.records.some((r) => r.id === row.pendingId) ? row.pendingId : null;
				s.intents = [...(s.records.at(-1)?.intents ?? [])];
				s.files = [...(s.records.at(-1)?.files ?? [])];
			}
		} catch { /* Missing, corrupt or unreadable state: conversation continues. */ }
	}
	function onEvent(session, event) {
		if (!enabled || disposed) return;
		try {
			if (!validId(session?.id) || session.header?.origin === "subagent") return;
			if (!["user/message", "tool/call", "compaction/end"].includes(event?.type)) return;
			const d = event.data ?? {};
			if (event.type === "user/message") {
				const kind = d.source?.kind ?? d.message?.source?.kind;
				if ((kind != null && kind !== "user") || !isVisibleConversationMessage(event)) return;
				const text = stripConversationReferences(blocksToText((d.message ?? d).content, { imagePlaceholder: false })).trim();
				if (!text) return;
				const s = touch(session.id);
				s.cwd = session.header?.cwd || s.cwd;
				s.intents.push(clampRestoreText(text, 400));
				s.intents = s.intents.slice(-MAX_INTENTS);
				return;
			}
			if (event.type === "tool/call") {
				const name = String(d.name ?? "").toLowerCase();
				if (!WRITE_TOOLS.has(name) && !PATCH_TOOLS.has(name)) return;
				const paths = filesOfToolCall(name, d.arguments).flatMap((f) => [f.from, f.path]).filter(Boolean);
				if (!paths.length) return;
				const s = touch(session.id);
				s.cwd = session.header?.cwd || s.cwd;
				for (const path of paths) if (safePath(path, s.cwd)) {
					// Absolute paths retain their meaning across a restart or a session-folder change.
					const full = resolve(s.cwd || process.cwd(), path);
					if (!safePath(full)) continue;
					s.files = [...s.files.filter((p) => p !== full), full].slice(-MAX_FILES);
				}
				return;
			}
			const s = touch(session.id);
			let diffSummary = "";
			let later = null;
			try {
				const got = gitSummary(session.header?.cwd || s.cwd);
				if (typeof got?.then === "function") later = got;
				else diffSummary = clampRestoreText(got, 1500);
			} catch { /* Git optional */ }
			// usage-history aggregates tokens only; use the permitted per-record counter for this non-model operation.
			const record = { id: randomUUID(), sessionId: session.id, at: now(), seq: Number.isSafeInteger(event.seq) ? event.seq : null, intents: [...s.intents],
				files: s.files.filter((p) => safePath(p)), diffSummary, restoreCount: (s.records.at(-1)?.restoreCount ?? 0) + 1 };
			record.text = recordText(record);
			s.records = [...s.records, record].slice(-MAX_RECORDS);
			s.pendingId = record.id;
			save();
			// The Git summary arrives after the record: until then the record goes without it (it is optional).
			if (later) void later.then((summary) => {
				if (disposed || typeof summary !== "string" || summary === "" || !s.records.includes(record)) return;
				record.diffSummary = clampRestoreText(summary, 1500);
				record.text = recordText(record);
				save();
			}, () => {});
			try { broadcast?.({ type: "context/restored", sessionId: session.id, id: record.id, at: record.at,
				intents: record.intents.length, files: record.files.length }); } catch { /* live transport optional */ }
			return record;
		} catch { return undefined; }
	}
	function text(context) {
		if (!enabled || disposed) return "";
		try {
			const scope = context?.scope;
			if ([scope?.session?.header, scope?.header, context?.header].some((h) => h?.origin === "subagent")) return "";
			const s = sessions.get(restoreSessionId(scope));
			const record = s?.records.find((r) => r.id === s.pendingId);
			if (!record) return "";
			s.pendingId = null;
			save();
			return recordText({ ...record, files: record.files.filter((p) => safePath(p)) });
		} catch { return ""; }
	}
	return {
		enabled, onEvent, text,
		records(sessionId) {
			if (!enabled || disposed) return [];
			return (sessions.get(sessionId)?.records ?? []).map(({ id, at, seq, intents, files, diffSummary }) =>
				({ id, at, seq: seq ?? null, intents: [...intents], files: files.filter((p) => safePath(p)), diffSummary }));
		},
		install(ctx) {
			if (!enabled || disposed) return false;
			try {
				unregister ??= registerFeature("context-restore");
			} catch { /* optional host lifecycle */ }
			try {
				const prompt = ctx.get?.("systemPrompt");
				if (typeof prompt?.context !== "function") return false;
				const off = prompt.context({ name: CONTEXT_RESTORE_NAME, order: 65, interpolate: false, text });
				if (typeof off === "function") ctx.effect(() => off);
				return true;
			} catch { return false; }
		},
		dispose() { disposed = true; unregister?.(); unregister = null; sessions.clear(); },
	};
}
