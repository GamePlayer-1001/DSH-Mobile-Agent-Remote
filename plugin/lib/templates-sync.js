/**
 * Templates synced per computer (T-187, D79): the phone's own prompt templates and which templates are hidden, kept on
 * this computer so a second phone paired with it sees the same set. Plain text only (a title, a prompt, an icon name,
 * a read-only flag): never a key, a token or a folder path. `<state dir>/templates.json`, 0600, written atomically
 * (the D42 way, lib/acp/discussion-store.js), at most MAX_BYTES; a larger, damaged or foreign file counts as empty.
 *
 *   GET  /templates  -> { ok, templates: [{ id, title, prompt, icon, readOnly?, updatedAt }], hidden: [{ id, hidden, at }] }
 *   POST /templates  { templates, hidden } -> the same, after merging what the phone sent
 *
 * Merge: per template id the later `updatedAt` wins (a tie keeps what the computer has); per hidden id the later `at`
 * wins, so hiding and restoring sync too. Nothing is ever deleted (D78: delete became hide). Times from the future are
 * clamped to now, so one phone with a wrong clock cannot win every later edit. Phones only (computers are refused
 * before routing, D23). Off with `templateSync.enabled: false`: the route answers 404 and the feature is not listed;
 * the phone then keeps its templates to itself, as with an older plugin.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerFeature } from "./protocol.js";

export const TEMPLATES_FILE = "templates.json";
const MAX_BYTES = 768 * 1024;
/** The app's limits (dsh-mobile-app/lib/templates/prompt_templates.dart). */
export const TEMPLATE_LIMITS = Object.freeze({ count: 100, title: 60, prompt: 4000, hidden: 200, body: 640 * 1024 });
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const ICON = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const isTime = (v) => Number.isSafeInteger(v) && v >= 0;
const cut = (s, max) => {
	const chars = [...s];
	return chars.length <= max ? s : chars.slice(0, max).join("");
};

/** A template as the phone sends it, cleaned; null when it is not one. */
export function templateOf(raw, now) {
	if (!raw || typeof raw !== "object") return null;
	const { id, title, prompt, icon, readOnly, updatedAt } = raw;
	if (typeof id !== "string" || !ID.test(id) || typeof title !== "string" || typeof prompt !== "string") return null;
	if (!title.trim() || !prompt.trim() || !isTime(updatedAt)) return null;
	return {
		id,
		title: cut(title.trim(), TEMPLATE_LIMITS.title),
		prompt: cut(prompt, TEMPLATE_LIMITS.prompt),
		icon: typeof icon === "string" && ICON.test(icon) ? icon : "bookmark",
		...(readOnly === true && { readOnly: true }),
		updatedAt: Math.min(updatedAt, now),
	};
}

/** A hidden mark (`hidden: false` is a restore); null when it is not one. */
export function hiddenOf(raw, now) {
	if (!raw || typeof raw !== "object") return null;
	const { id, hidden, at } = raw;
	if (typeof id !== "string" || !ID.test(id) || typeof hidden !== "boolean" || !isTime(at)) return null;
	return { id, hidden, at: Math.min(at, now) };
}

/**
 * Merges [incoming] into [state] (both `{ templates: Map, hidden: Map }`) in place. Returns true when anything changed.
 * A new template past the count limit is left out (the phone keeps it; it shows on this phone only).
 */
export function mergeInto(state, incoming, now) {
	let changed = false;
	for (const raw of Array.isArray(incoming?.templates) ? incoming.templates : []) {
		const t = templateOf(raw, now);
		if (!t) continue;
		const old = state.templates.get(t.id);
		if (old ? t.updatedAt <= old.updatedAt : state.templates.size >= TEMPLATE_LIMITS.count) continue;
		state.templates.set(t.id, t);
		changed = true;
	}
	for (const raw of Array.isArray(incoming?.hidden) ? incoming.hidden : []) {
		const h = hiddenOf(raw, now);
		if (!h) continue;
		const old = state.hidden.get(h.id);
		if (old ? h.at <= old.at : state.hidden.size >= TEMPLATE_LIMITS.hidden) continue;
		state.hidden.set(h.id, h);
		changed = true;
	}
	return changed;
}

const emptyState = () => ({ templates: new Map(), hidden: new Map() });

function load(file, now) {
	const state = emptyState();
	try {
		if (statSync(file).size > MAX_BYTES) return state;
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (raw?.v !== 1) return state;
		mergeInto(state, raw, now);
	} catch {
		// none yet, or damaged: start empty (the phones still have theirs and send them on the next sync)
	}
	return state;
}

const view = (state) => ({
	templates: [...state.templates.values()],
	hidden: [...state.hidden.values()],
});

export function createTemplateSync({ dir, enabled = true, now = Date.now, logger } = {}) {
	const file = dir ? join(dir, TEMPLATES_FILE) : null;
	const unregister = enabled && file ? registerFeature("template-sync") : () => {};
	let state = null;
	const current = () => (state ??= load(file, now()));

	function save() {
		const text = `${JSON.stringify({ v: 1, ...view(state) })}\n`;
		if (Buffer.byteLength(text) > MAX_BYTES) throw Object.assign(new Error("templates-too-large"), { status: 413, code: "payload-too-large" });
		const tmp = `${file}.${process.pid}.tmp`;
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			writeFileSync(tmp, text, { mode: 0o600 });
			renameSync(tmp, file);
			try {
				chmodSync(file, 0o600);
			} catch {
				/* Windows */
			}
		} catch (err) {
			try { rmSync(tmp, { force: true }); } catch {}
			throw err;
		}
	}

	return {
		get enabled() { return Boolean(enabled && file); },
		file,
		/** What this computer holds. */
		list() {
			return view(current());
		},
		/** Merges what a phone sent, saves when anything changed, and returns the merged set. */
		merge(body) {
			const s = current();
			const next = { templates: new Map(s.templates), hidden: new Map(s.hidden) };
			if (mergeInto(next, body, now())) {
				const before = state;
				state = next;
				try {
					save();
				} catch (err) {
					state = before;
					logger?.warn?.(`mobile-remote: templates not saved: ${err?.message ?? err}`);
					throw err;
				}
			}
			return view(state);
		},
		dispose() {
			unregister();
		},
	};
}
