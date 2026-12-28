/** T-239: translations made by the phone, cached on the computer. No source text or model calls. */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { sweepStaleTmp } from "./state-tmp.js";
import { join, resolve } from "node:path";
import { mobileRemoteStateDir } from "./auto-config.js";
import { registerFeature } from "./protocol.js";

export const TRANSLATION_FILE = "translation-cache.json";
export const MAX_ENTRIES = 500;
export const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_TEXT_CHARS = 20_000;
export const isTranslationKey = (key) => typeof key === "string" && key.length === 64 && /^[0-9a-f]{64}$/.test(key);

export function translationError(key, text, lang) {
	if (!isTranslationKey(key)) return "bad-key";
	if (typeof lang !== "string" || lang.length < 1 || lang.length > 16 || /[^A-Za-z-]/.test(lang)) return "bad-lang";
	if (typeof text !== "string" || text.length > MAX_TEXT_CHARS || !text.isWellFormed()) return "bad-text";
	return null;
}

export function createTranslationCache({ enabled = true, stateDir, logger, now = Date.now } = {}) {
	const entries = new Map(); // Oldest last use first, including when timestamps tie.
	const file = enabled ? join(stateDir ?? mobileRemoteStateDir(), TRANSLATION_FILE) : null;
	const envelopeBytes = Buffer.byteLength(JSON.stringify({ v: 1, entries: [] }));
	const entryBytes = (key, value) => Buffer.byteLength(JSON.stringify([key, value]));
	let bytes = 0, disposed = false, unregister = null;
	function remove(key) {
		const value = entries.get(key);
		if (!value) return;
		bytes -= entryBytes(key, value);
		entries.delete(key);
	}
	function put(key, value) {
		remove(key);
		entries.set(key, value);
		bytes += entryBytes(key, value);
		while (entries.size > MAX_ENTRIES || envelopeBytes + bytes + Math.max(0, entries.size - 1) > MAX_BYTES) {
			remove(entries.keys().next().value);
		}
	}
	function save() {
		const tmp = `${file}.${randomUUID()}.tmp`;
		try {
			mkdirSync(resolve(file, ".."), { recursive: true, mode: 0o700 });
			writeFileSync(tmp, JSON.stringify({ v: 1, entries: [...entries] }), { mode: 0o600, flag: "wx" });
			renameSync(tmp, file);
		} catch {
			try { unlinkSync(tmp); } catch { /* absent */ }
			// Exceptions may contain user text or paths; only a fixed message is safe to log.
			try { logger?.warn?.("mobile-remote: translation cache could not be saved"); } catch { /* logger optional */ }
		}
	}
	if (enabled) {
		sweepStaleTmp(file);
		try {
			if (statSync(file).size > MAX_BYTES) throw new Error("state too large");
			const raw = JSON.parse(readFileSync(file, "utf8"));
			if (raw.v === 1 && Array.isArray(raw.entries)) {
				const rows = raw.entries.filter((row) => Array.isArray(row) && row.length === 2 &&
					row[1] && !translationError(row[0], row[1].text, row[1].lang) && Number.isFinite(row[1].at));
				rows.sort((a, b) => a[1].at - b[1].at);
				for (const [key, { text, lang, at }] of rows) put(key, { text, lang, at });
			}
		} catch { entries.clear(); bytes = 0; /* Missing, corrupt or unreadable state is an empty cache. */ }
	}
	return {
		enabled,
		get(key) {
			if (!enabled || disposed || !isTranslationKey(key)) return null;
			const value = entries.get(key);
			if (!value) return null;
			const touched = { ...value, at: now() };
			put(key, touched);
			save();
			return { ...touched };
		},
		set(key, text, lang) {
			if (!enabled || disposed || translationError(key, text, lang)) return false;
			put(key, { text, lang, at: now() });
			save();
			return true;
		},
		install() {
			if (!enabled || disposed) return false;
			unregister ??= registerFeature("translation-cache");
			return true;
		},
		dispose() { disposed = true; unregister?.(); unregister = null; entries.clear(); bytes = 0; },
	};
}
