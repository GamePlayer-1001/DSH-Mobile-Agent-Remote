/**
 * T-357 (D127): the phone's camp companion in her own session on this computer.
 *
 * Off until the user switches it on for a companion. Then her camp session, and only that one, gets the persona the
 * user wrote for her and her own memories (lib/memory/companion-scope.js) instead of what every other session gets
 * (lib/memory/host.js, lib/assistant-context.js). One session per companion: binding another lets the first go.
 *
 * Kept in `<state dir>/companion-sessions.json` so a restart changes nothing:
 *   { v: 1, companions: { <key>: { name, callMe, persona, card, others } }, sessions: { <session id>: <key> } }
 * `key` is made by the phone: a random part of its own and the companion's id, so two phones never share one.
 * `card`: the computer's persona card applies to her too (the default companion with no persona of her own).
 * `others`: she may also read the computer's other memories (off unless the user says so).
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { restoreSessionId } from "./context-restore.js";
import { COMPANION_KEY } from "./memory/companion-scope.js";
import { sideQuestionForks } from "./side-question.js";

export const COMPANION_FILE = "companion-sessions.json";
export const MAX_COMPANIONS = 64;
/** In characters, as the phone counts them (roster.dart), with room for a longer name later. */
export const COMPANION_LIMITS = Object.freeze({ name: 100, callMe: 100, persona: 2000 });
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const bad = (message) => Object.assign(new Error(message), { status: 400, code: "bad-request" });

/** The checked companion of a request body. Too long is refused, never cut: the user would not see what is missing. */
export function readCompanion(body) {
	const text = (field) => {
		const v = body?.[field];
		if (v === undefined || v === null) return "";
		if (typeof v !== "string") throw bad(`${field} must be a string`);
		const t = v.toWellFormed().trim();
		if ([...t].length > COMPANION_LIMITS[field]) throw bad(`${field} is longer than ${COMPANION_LIMITS[field]} characters`);
		return t;
	};
	return { name: text("name"), callMe: text("callMe"), persona: text("persona"), card: body?.card === true, others: body?.others === true };
}

/**
 * Her persona for the prompt: the user's own words as JSON in one marked block, as the persona card's
 * (lib/persona-cards.js); no wording of ours. Every "<" is escaped, so the text cannot close the block.
 */
export function companionPromptText(companion) {
	const picked = {};
	if (companion?.name) picked.name = companion.name;
	if (companion?.callMe) picked.call_the_user = companion.callMe;
	if (companion?.persona) picked.persona = companion.persona;
	if (Object.keys(picked).length === 0) return "";
	return `<companion_persona owner="user">\n${JSON.stringify(picked).replace(/</g, "\\u003c")}\n</companion_persona>`;
}

export function createCompanionSessions({ dir, logger, now = Date.now, forks = () => sideQuestionForks(dir) }) {
	const file = join(dir, COMPANION_FILE);
	let state = null;
	/** Sub-agents of hers seen so far, so that their own sub-agents are known too. */
	const inner = new Set();

	function load() {
		if (state) return state;
		const empty = { companions: {}, sessions: {} };
		let text;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			return (state = empty);
		}
		try {
			const raw = JSON.parse(text);
			const companions = {};
			for (const [key, c] of Object.entries(raw.companions)) if (COMPANION_KEY.test(key)) companions[key] = readCompanion(c);
			const sessions = {};
			for (const [id, key] of Object.entries(raw.sessions)) if (SESSION_ID.test(id) && companions[key]) sessions[id] = key;
			return (state = { companions, sessions });
		} catch (err) {
			// Kept for a human, never written over; the phone binds her again with her next message.
			logger?.warn?.(`mobile-remote: ${COMPANION_FILE} could not be read and was put aside (${err?.name ?? "error"})`);
			try {
				renameSync(file, `${file}.unreadable-${now()}`);
			} catch {
				/* still there: the next save replaces it */
			}
			return (state = empty);
		}
	}

	/** On disk first, then in force: a refused write changes nothing. */
	function save(next) {
		const tmp = `${file}.${process.pid}.tmp`;
		if (Object.keys(next.companions).length === 0) rmSync(file, { force: true });
		else {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			try {
				writeFileSync(tmp, JSON.stringify({ v: 1, ...next }), { mode: 0o600 });
				renameSync(tmp, file);
			} catch (err) {
				rmSync(tmp, { force: true });
				throw err;
			}
		}
		state = next;
	}

	const entry = (id) => {
		const key = load().sessions[id];
		return key === undefined ? null : { key, ...load().companions[key] };
	};

	return {
		file,
		/** Switch her on, change her text, and with `sessionId` make that her session. Returns the sessions let go. */
		set(key, companion, sessionId) {
			if (!COMPANION_KEY.test(key)) throw bad("invalid companion key");
			if (sessionId !== undefined && !SESSION_ID.test(sessionId)) throw bad("invalid sessionId");
			const s = load();
			if (!s.companions[key] && Object.keys(s.companions).length >= MAX_COMPANIONS) throw bad(`at most ${MAX_COMPANIONS} companions`);
			const sessions = { ...s.sessions };
			const gone = [];
			if (sessionId !== undefined) {
				for (const [id, k] of Object.entries(sessions)) if (k === key && id !== sessionId) gone.push(id);
				for (const id of gone) delete sessions[id];
				sessions[sessionId] = key;
			}
			const next = { companions: { ...s.companions, [key]: companion }, sessions };
			if (JSON.stringify(next) !== JSON.stringify(s)) save(next);
			return gone;
		},
		/** Switch her off: her session is like any other again. Returns the sessions let go. */
		remove(key) {
			const s = load();
			if (!s.companions[key]) return [];
			const { [key]: _, ...companions } = s.companions;
			const gone = Object.keys(s.sessions).filter((id) => s.sessions[id] === key);
			save({ companions, sessions: Object.fromEntries(Object.entries(s.sessions).filter(([, k]) => k !== key)) });
			return gone;
		},
		get: (key) => load().companions[key] ?? null,
		list: () => Object.entries(load().companions).map(([key, c]) => ({ key, name: c.name })),
		any: () => Object.keys(load().sessions).length > 0,
		/**
		 * Whose session this is (`scope`: a prompt assembly's scope, or a session):
		 *   null                      not hers;
		 *   { key, name, … }          hers, or (`fork`) a side question of hers: the same persona and memories, and
		 *                             nothing is written down from it;
		 *   { inner: true }           a sub-agent of hers: it gets nothing, and nothing it hears is kept anywhere.
		 */
		of(scope) {
			const s = load();
			if (Object.keys(s.sessions).length === 0) return null;
			const header = scope?.session?.header ?? scope?.header;
			const id = restoreSessionId(scope) ?? restoreSessionId(header);
			if (!id) return null;
			const own = entry(id);
			if (own) return own;
			if (header?.origin === "subagent") {
				const parent = header.parentSession;
				if (inner.has(id) || (typeof parent === "string" && (s.sessions[parent] || inner.has(parent)))) {
					inner.add(id);
					return { inner: true };
				}
				return null;
			}
			const from = forks()?.parentOf?.(id);
			const hers = from ? entry(from) : null;
			return hers ? { ...hers, fork: true } : null;
		},
	};
}
