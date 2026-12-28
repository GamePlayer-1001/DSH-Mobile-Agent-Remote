/**
 * T-200: a summary of this plugin's own log for the phone's one-step diagnostic report.
 *
 * The plugin logs through the host's `ctx.logger`; `wrap` returns a logger that forwards every call unchanged and also
 * counts lines by level and keeps the last warnings and errors here, in memory only. `summary()` is what
 * `GET /api/log-summary` returns. Every kept line is scrubbed when it is written, on this computer, before it can leave:
 * tokens, Bearer values, keys in URL paths, `key=value` secrets, long hex keys, the last two parts of IPv4 addresses,
 * the local part of e-mail addresses, the user name in home paths and multi-part absolute paths. Each line is also cut
 * to [LINE_CAP] characters, so a log line that quoted a file cannot carry its contents. The app scrubs once more
 * (NotifyDiag.scrub): change both together.
 *
 * Journal (owner 2026-12-11: the bug report carries the plugin log): once [attachJournal] names the plugin's state folder,
 * every line of every level is also appended, scrubbed the same way and cut to [JOURNAL_LINE_CAP], to
 * `plugin-log.jsonl` there (0600), rotated to `plugin-log.1.jsonl` past [JOURNAL_MAX_BYTES], so the lines from before a
 * crash or restart survive. Nothing unscrubbed is ever written. `tail(n)` (`GET /api/log-tail`) reads the last lines of
 * both files; each start writes a `start` line so the report shows where a run began.
 */
import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { redactPathText, redactSecretText } from "./api-helpers.js";

/** Lines kept (warnings and errors only). */
export const LOG_SUMMARY_CAP = 60;
/** Lines returned by `summary()`. */
export const LOG_SUMMARY_RECENT = 30;
/** Characters kept from one line. */
export const LINE_CAP = 240;
/** Characters kept from one journal line. */
export const JOURNAL_LINE_CAP = 500;
/** Size at which the journal rotates (two files are kept, so at most about twice this). */
export const JOURNAL_MAX_BYTES = 512 * 1024;
/** Most lines `tail()` returns. */
export const LOG_TAIL_MAX = 1000;
/** How long lines wait in memory before they are appended (errors are appended at once). */
const FLUSH_MS = 500;
export const JOURNAL_FILE = "plugin-log.jsonl";
export const JOURNAL_OLD_FILE = "plugin-log.1.jsonl";

const LEVELS = new Set(["error", "warn", "info", "debug"]);
const KEPT = new Set(["error", "warn"]);

/** Scrubs one log line for the phone. Exported for tests. */
export function scrubLogLine(value) {
	return scrubTo(value, LINE_CAP);
}

function scrubTo(value, cap) {
	let text = String(value ?? "").replace(/\s+/g, " ").trim();
	text = redactSecretText(text);
	text = text.replace(
		/(token|secret|password|passwd|api[-_]?key|authorization|ticket|cookie|psk|key)(["']?\s*[:=]\s*["']?)([^\s,;"'&]{4,})/gi,
		(_, k) => `${k}=***`,
	);
	text = text.replace(/\b[0-9a-fA-F]{32,}\b/g, (m) => `${m.slice(0, 6)}…`);
	text = text.replace(/[A-Za-z0-9+/_-]{40,}={0,2}/g, (m) => `${m.slice(0, 4)}…`);
	text = text.replace(/\b(\d{1,3}\.\d{1,3})\.\d{1,3}\.\d{1,3}\b/g, "$1.x.x");
	text = text.replace(/\b[\w.+-]+@([\w-]+\.[\w.-]+)\b/g, "***@$1");
	text = text.replace(/(\/(?:Users|home)\/|[A-Za-z]:\\Users\\)[^/\\\s"'`]+/g, "$1~");
	text = redactPathText(text);
	return text.length > cap ? `${text.slice(0, cap)}…` : text;
}

/** One log tap per plugin instance. `now` is for tests. */
export function createLogSummary({ now = () => Date.now(), version = "", setTimer = setTimeout } = {}) {
	const startedAt = now();
	const counts = { error: 0, warn: 0, info: 0, debug: 0 };
	const lines = [];
	let dir = null;
	let pending = [];
	let timer = null;
	function flush() {
		timer = null;
		if (!dir || pending.length === 0) return;
		const out = pending.map((l) => JSON.stringify(l)).join("\n") + "\n";
		pending = [];
		try {
			const file = join(dir, JOURNAL_FILE);
			if (existsSync(file) && statSync(file).size + out.length > JOURNAL_MAX_BYTES) renameSync(file, join(dir, JOURNAL_OLD_FILE));
			appendFileSync(file, out, { mode: 0o600 });
		} catch { /* the journal never breaks logging */ }
	}
	function journal(entry) {
		if (!dir) return;
		pending.push(entry);
		if (entry.level === "error" || pending.length >= 200) return flush();
		if (!timer) {
			timer = setTimer(flush, FLUSH_MS);
			timer?.unref?.();
		}
	}
	function record(level, args) {
		if (!LEVELS.has(level)) return;
		counts[level]++;
		const raw = args.map((a) => (a instanceof Error ? a.message : typeof a === "string" ? a : safeJson(a))).join(" ");
		journal({ at: now(), level, text: scrubTo(raw, JOURNAL_LINE_CAP) });
		if (!KEPT.has(level)) return;
		lines.push({ at: now(), level, text: scrubLogLine(raw) });
		if (lines.length > LOG_SUMMARY_CAP) lines.splice(0, lines.length - LOG_SUMMARY_CAP);
	}
	function readJournal(name) {
		try {
			const out = [];
			for (const line of readFileSync(join(dir, name), "utf8").split("\n")) {
				if (!line) continue;
				try {
					const l = JSON.parse(line);
					if (l && typeof l.text === "string" && typeof l.level === "string") out.push({ at: Number(l.at) || 0, level: l.level, text: l.text });
				} catch { /* a torn last line after a crash */ }
			}
			return out;
		} catch {
			return [];
		}
	}
	return {
		record,
		/** Starts the on-disk journal in [stateDir] (the plugin's own state folder). */
		attachJournal(stateDir) {
			if (!stateDir || dir) return;
			dir = stateDir;
			try {
				const file = join(dir, JOURNAL_FILE);
				if (existsSync(file)) chmodSync(file, 0o600);
			} catch { /* left as it is */ }
			journal({ at: startedAt, level: "start", text: scrubLogLine(`plugin started${version ? ` ${version}` : ""}`) });
			flush();
		},
		/** Appends what is waiting (on unload). */
		flush,
		/** The last [n] journal lines, oldest first (both files); null without a journal. */
		tail(n = LOG_TAIL_MAX) {
			if (!dir) return null;
			flush();
			const count = Math.max(1, Math.min(LOG_TAIL_MAX, Math.floor(Number(n)) || LOG_TAIL_MAX));
			return [...readJournal(JOURNAL_OLD_FILE), ...readJournal(JOURNAL_FILE)].slice(-count);
		},
		/** A logger that behaves exactly like [logger] and records what passes through. */
		wrap(logger) {
			if (!logger || (typeof logger !== "object" && typeof logger !== "function")) return logger;
			return new Proxy(logger, {
				get(target, prop) {
					const value = Reflect.get(target, prop, target);
					if (typeof prop !== "string" || !LEVELS.has(prop) || typeof value !== "function") return value;
					return (...args) => {
						try {
							record(prop, args);
						} catch { /* recording never breaks logging */ }
						return value.apply(target, args);
					};
				},
			});
		},
		summary() {
			const at = now();
			return {
				ok: true,
				v: 1,
				version,
				startedAt,
				uptimeSec: Math.max(0, Math.round((at - startedAt) / 1000)),
				counts: { ...counts },
				recent: lines.slice(-LOG_SUMMARY_RECENT).map((l) => ({ ...l })),
			};
		},
	};
}

function safeJson(value) {
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}
