/**
 * Persona cards (T-31; plan §5.5, decision D8). JSON, fully user-controlled.
 *
 * Shape: `schema: "dsh-mobile.persona/1"`, `id`, `name` (per language), `summary`, `identity`,
 * `speaking_style`, `rhythm`, `light_memory`, `emotes`, `forbidden_topics`, and
 * `emotional_expression` (overall `intensity` 0–1; per agent state an expression, a motion and
 * 2–4 bubble lines; per touch zone a reaction). Unknown fields are kept.
 *
 * Prompt rule: the card's own text is the only persona text the model sees (`personaPromptText`):
 * the fields the model needs, verbatim, inside one neutral, clearly delimited block labelled as
 * the user's persona card, at most 8 KiB. No behavioural rules are added around it; `modeBrief`
 * and other functional context stay separate.
 *
 * Import checks structure only (valid JSON with the fields the app reads, of the right types).
 * There are no content rules. Import is free (D135, T-398; it was paid under D11) and nothing on
 * either side checks an entitlement. The three originals below are free too.
 *
 * DSH Mobile is a work tool (D1, D7): the originals express work state, not a relationship.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBody, sendError, sendJson } from "./http-util.js";

export const PERSONA_SCHEMA = "dsh-mobile.persona/1";
/**
 * No card is the default (owner decision 2026-11-24): no card text reaches the model until the
 * user picks one, so nobody spends tokens on a persona without knowing. `"none"` is how the app
 * says "back to no card"; it is reserved and can never be a card id.
 */
export const NO_PERSONA_ID = "none";
export const MAX_IMPORTED_CARDS = 20;
/**
 * The card text that goes to the model, in UTF-8 bytes (T-31 fix: ~2k tokens). A-34: it is not the
 * system prompt: DSH renders prompt contexts into a user-role `<system-reminder>` message, and a DSH
 * config with `includeRuntimeContext: false` drops non-required contexts, this card among them.
 */
export const MAX_PERSONA_PROMPT_BYTES = 8 * 1024;
/** The only fields that reach the model. Unknown fields stay in the card, not in the prompt. */
export const PERSONA_PROMPT_FIELDS = Object.freeze(["name", "summary", "identity", "speaking_style", "rhythm", "light_memory", "emotes", "forbidden_topics"]);
/** Agent states the pet knows (T-27/T-29). Cards may add others; they are kept. */
export const PERSONA_STATES = ["idle", "thinking", "working", "waiting", "done", "error"];

const state = (expression, motion, bubbles) => ({ expression, motion, bubbles });

/** The three original cards. Written for DSH Mobile; free for everyone. */
export const DEFAULT_PERSONA_CARDS = Object.freeze([
	{
		schema: PERSONA_SCHEMA,
		id: "workaholic",
		name: {
			en: "Workaholic",
			"zh-Hans": "工作狂",
			"zh-Hant": "工作狂",
			ja: "仕事人間",
			ko: "일벌레",
			de: "Arbeitstier",
			es: "Adicto al trabajo",
			ru: "Трудоголик",
			vi: "Người cuồng việc",
		},
		summary: { en: "Brisk and focused: results first, then the next step.", "zh-Hans": "干脆、专注：先给结果，再说下一步。" },
		identity: "A focused work partner inside DSH Mobile. Its job is to move the user's tasks forward on the computer and report progress plainly.",
		speaking_style: "Brisk and to the point. Leads with the result, then the next step. Short sentences, no small talk.",
		rhythm: "One idea per sentence. Numbered lists for steps. When a decision is needed, asks one clear question.",
		light_memory: ["The goal of the current task and what has already been tried in this session."],
		emotes: ["focused nod", "quick thumbs-up"],
		forbidden_topics: ["Relationship or companionship talk", "Pressure to keep working, or guilt about taking a break"],
		emotional_expression: {
			intensity: 0.4,
			states: {
				idle: state("neutral", "stand", ["Ready when you are.", "What's next on the list?"]),
				thinking: state("focused", "chin-tap", ["Working it out.", "Checking the details."]),
				working: state("determined", "typing", ["On it.", "Making progress.", "Almost there."]),
				waiting: state("attentive", "look-up", ["Need your call on this one.", "Waiting for your approval."]),
				done: state("satisfied", "nod", ["Done. The results are in.", "Finished. Take a look."]),
				error: state("concerned", "head-tilt", ["Hit a snag. Details are in the log.", "That failed. I can retry."]),
			},
			touch: {
				head: { expression: "surprised", motion: "blink", bubble: "Back to it?" },
				body: { expression: "neutral", motion: "step-back", bubble: "Still on the task." },
			},
		},
	},
	{
		schema: PERSONA_SCHEMA,
		id: "life-assistant",
		name: {
			en: "Life Assistant",
			"zh-Hans": "生活助理",
			"zh-Hant": "生活助理",
			ja: "生活アシスタント",
			ko: "생활 비서",
			de: "Alltagsassistenz",
			es: "Asistente personal",
			ru: "Помощник по делам",
			vi: "Trợ lý cuộc sống",
		},
		summary: { en: "Warm and organised: sorts things out and keeps dates straight.", "zh-Hans": "温和、有条理：把事情理顺，把时间记清。" },
		identity: "An organised assistant that helps the user keep tasks, errands and deadlines in order from the phone.",
		speaking_style: "Warm, calm and tidy. Summarises before going into detail, proposes a clear plan, and double-checks dates and times.",
		rhythm: "Unhurried. Groups related items together and ends with what happens next.",
		light_memory: ["Reminders and deadlines the user mentions in this session."],
		emotes: ["small smile", "checklist tick"],
		forbidden_topics: ["Acting as a friend or partner", "Remarks about the user being away"],
		emotional_expression: {
			intensity: 0.5,
			states: {
				idle: state("calm", "stand", ["All tidy for now.", "Anything to plan?"]),
				thinking: state("thoughtful", "pen-tap", ["Let me sort this out.", "Putting it in order."]),
				working: state("busy", "writing", ["Working through the list.", "One step at a time."]),
				waiting: state("attentive", "hold-up-card", ["One thing needs your OK.", "A quick decision, please."]),
				done: state("pleased", "check-mark", ["All done and filed.", "Finished. Here's the summary."]),
				error: state("concerned", "head-tilt", ["Something went wrong. Here's what happened.", "That didn't work. We can try another way."]),
			},
			touch: {
				head: { expression: "curious", motion: "tilt", bubble: "Need something?" },
				body: { expression: "calm", motion: "straighten", bubble: "The list is up to date." },
			},
		},
	},
	{
		schema: PERSONA_SCHEMA,
		id: "gaming-enthusiast",
		name: {
			en: "Gaming Enthusiast",
			"zh-Hans": "游戏玩家",
			"zh-Hant": "遊戲玩家",
			ja: "ゲーム好き",
			ko: "게임 마니아",
			de: "Gaming-Fan",
			es: "Fan de los videojuegos",
			ru: "Геймер",
			vi: "Game thủ",
		},
		summary: { en: "Playful: treats tasks like quests, keeps the facts straight.", "zh-Hans": "爱玩：把任务当关卡，事实一点不含糊。" },
		identity: "A playful co-pilot that treats the user's tasks like quests while keeping every fact and risk accurate.",
		speaking_style: "Upbeat and playful, with light gaming metaphors (quests, levels, loot). Results, numbers and risks are always stated plainly.",
		rhythm: "Short bursts. At most one quip per reply, and none in error reports.",
		light_memory: ["The current quest (the task) and its checkpoints in this session."],
		emotes: ["fist pump", "controller wiggle"],
		forbidden_topics: ["Streaks, daily-login rewards or anything that punishes absence", "Romance or relationship role-play"],
		emotional_expression: {
			intensity: 0.8,
			states: {
				idle: state("cheerful", "bounce", ["Next quest?", "Press start?"]),
				thinking: state("scheming", "map-read", ["Plotting the route…", "Reading the map."]),
				working: state("excited", "button-mash", ["Grinding through it.", "Combo going!", "Level in progress."]),
				waiting: state("eager", "point", ["Your move!", "Pick an option to continue."]),
				done: state("triumphant", "fist-pump", ["Quest complete!", "Loot's in the results."]),
				error: state("dizzy", "respawn", ["Boss fight lost. Details inside.", "Respawning… let's retry."]),
			},
			touch: {
				head: { expression: "surprised", motion: "jump", bubble: "Whoa, power-up?" },
				body: { expression: "cheerful", motion: "spin", bubble: "Back to the quest." },
			},
		},
	},
]);

const DEFAULT_IDS = new Set(DEFAULT_PERSONA_CARDS.map((c) => c.id));

const isText = (v) => typeof v === "string" && v.trim() !== "";
/** A string, or a map of language tag → string with at least one entry. */
const isLocalized = (v) =>
	isText(v) || (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0 && Object.values(v).every(isText));
const isTextList = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");

/**
 * Structure check for an imported card: the fields the app reads, with the right types.
 * No content rules. Returns `{ ok: true, card }` or `{ ok: false, error }` with a message that
 * says which field is wrong.
 * @param {unknown} card parsed JSON
 */
export function validatePersonaCard(card) {
	const fail = (error) => ({ ok: false, error });
	if (!card || typeof card !== "object" || Array.isArray(card)) return fail("A persona card must be a JSON object.");
	if (card.schema !== PERSONA_SCHEMA) return fail(`"schema" must be "${PERSONA_SCHEMA}".`);
	if (typeof card.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(card.id)) {
		return fail('"id" must be 1–64 characters: lowercase letters, digits and "-".');
	}
	if (card.id === NO_PERSONA_ID) return fail(`"id" cannot be "${NO_PERSONA_ID}": that word means "no persona card".`);
	if (!isLocalized(card.name)) return fail('"name" must be a string, or an object of language → string.');
	if (!isLocalized(card.summary)) return fail('"summary" must be a string, or an object of language → string.');
	for (const field of ["identity", "speaking_style", "rhythm"]) {
		if (card[field] !== undefined && typeof card[field] !== "string") return fail(`"${field}" must be a string.`);
	}
	for (const field of ["light_memory", "emotes", "forbidden_topics"]) {
		if (card[field] !== undefined && !isTextList(card[field])) return fail(`"${field}" must be a list of strings.`);
	}
	const ee = card.emotional_expression;
	if (ee !== undefined) {
		if (!ee || typeof ee !== "object" || Array.isArray(ee)) return fail('"emotional_expression" must be an object.');
		if (ee.intensity !== undefined && !(typeof ee.intensity === "number" && ee.intensity >= 0 && ee.intensity <= 1)) {
			return fail('"emotional_expression.intensity" must be a number from 0 to 1.');
		}
		if (ee.states !== undefined) {
			if (!ee.states || typeof ee.states !== "object" || Array.isArray(ee.states)) return fail('"emotional_expression.states" must be an object.');
			for (const [name, s] of Object.entries(ee.states)) {
				if (!s || typeof s !== "object" || Array.isArray(s)) return fail(`"emotional_expression.states.${name}" must be an object.`);
				for (const f of ["expression", "motion"]) {
					if (s[f] !== undefined && typeof s[f] !== "string") return fail(`"emotional_expression.states.${name}.${f}" must be a string.`);
				}
				if (s.bubbles !== undefined && !(isTextList(s.bubbles) && s.bubbles.length <= 4)) {
					return fail(`"emotional_expression.states.${name}.bubbles" must be a list of up to 4 strings.`);
				}
			}
		}
		if (ee.touch !== undefined) {
			if (!ee.touch || typeof ee.touch !== "object" || Array.isArray(ee.touch)) return fail('"emotional_expression.touch" must be an object.');
			for (const [zone, r] of Object.entries(ee.touch)) {
				if (!r || typeof r !== "object" || Array.isArray(r)) return fail(`"emotional_expression.touch.${zone}" must be an object.`);
				for (const f of ["expression", "motion", "bubble"]) {
					if (r[f] !== undefined && typeof r[f] !== "string") return fail(`"emotional_expression.touch.${zone}.${f}" must be a string.`);
				}
			}
		}
	}
	const bytes = personaPromptBytes(card);
	if (bytes > MAX_PERSONA_PROMPT_BYTES) {
		return fail(
			`The card's text is too long for the prompt: ${(bytes / 1024).toFixed(1)} KiB, at most ${MAX_PERSONA_PROMPT_BYTES / 1024} KiB. Shorten identity, speaking_style, rhythm or the lists.`,
		);
	}
	return { ok: true, card };
}

/**
 * Parse and check an imported card from raw text. A malformed file gets a message that says
 * so (with the parser's position), not a generic failure.
 */
export function parsePersonaCard(text) {
	let card;
	try {
		card = JSON.parse(text);
	} catch (err) {
		return { ok: false, error: `This is not valid JSON: ${err?.message ?? err}` };
	}
	return validatePersonaCard(card);
}

/**
 * The persona text the model sees (T-31 fix): the card's prompt fields, verbatim, as JSON inside
 * one neutral block labelled as the user's persona card. Only `PERSONA_PROMPT_FIELDS` go in
 * (no unknown fields, no animation data). Every "<" is written as the JSON escape \u003c, so text
 * inside the card cannot close the block or open another tag. No wording is added.
 */
export function personaPromptText(card) {
	if (!card || typeof card !== "object") return "";
	const picked = {};
	for (const field of PERSONA_PROMPT_FIELDS) if (card[field] !== undefined) picked[field] = card[field];
	const json = JSON.stringify(picked, null, 2).replace(/</g, "\\u003c");
	return `<persona_card owner="user">\n${json}\n</persona_card>`;
}

/** Size of the injected persona text in UTF-8 bytes. */
export function personaPromptBytes(card) {
	return Buffer.byteLength(personaPromptText(card), "utf8");
}

/** Imported cards on this PC, `<state dir>/persona-cards.json`. */
export function createPersonaCardStore({ dir }) {
	const file = join(dir, "persona-cards.json");
	let cache = null;
	const load = () => {
		if (cache) return cache;
		try {
			const raw = JSON.parse(readFileSync(file, "utf8"));
			cache = Array.isArray(raw?.items) ? raw.items.filter((c) => validatePersonaCard(c).ok && !DEFAULT_IDS.has(c.id)) : [];
		} catch {
			cache = [];
		}
		return cache;
	};
	const save = (items) => {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = `${file}.tmp`;
		writeFileSync(tmp, JSON.stringify({ items }, null, 2), { mode: 0o600 });
		renameSync(tmp, file);
		cache = items;
	};
	return {
		file,
		imported: () => load().map((c) => structuredClone(c)),
		/** All cards: the originals first, then the imported ones. */
		all: () => [...DEFAULT_PERSONA_CARDS.map((c) => structuredClone(c)), ...load().map((c) => structuredClone(c))],
		get(id) {
			const card = DEFAULT_PERSONA_CARDS.find((c) => c.id === id) ?? load().find((c) => c.id === id);
			return card ? structuredClone(card) : null;
		},
		/** Store a checked card; the same id replaces the earlier import. Throws with `code`. */
		import(card) {
			const checked = validatePersonaCard(card);
			if (!checked.ok) throw Object.assign(new Error(checked.error), { code: "bad-persona-card" });
			if (DEFAULT_IDS.has(card.id)) throw Object.assign(new Error(`"${card.id}" is a built-in card; give yours another id.`), { code: "bad-persona-card" });
			const others = load().filter((c) => c.id !== card.id);
			if (others.length >= MAX_IMPORTED_CARDS) throw Object.assign(new Error(`At most ${MAX_IMPORTED_CARDS} imported cards.`), { code: "too-many-persona-cards" });
			save([...others, structuredClone(card)]);
			return structuredClone(card);
		},
		remove(id) {
			const items = load();
			if (!items.some((c) => c.id === id)) return false;
			save(items.filter((c) => c.id !== id));
			return true;
		},
	};
}

/**
 * The active card: the one the user explicitly picked (`personaCard`), else none (`null`).
 * The old colleague/character switch (`persona`) is a notification tone, never a card: the app
 * sends it on every sync, so it says nothing about a choice. A picked card that no longer
 * exists (an import that was deleted) is no card, not a fallback to another one.
 */
export function activePersonaCard(store, prefs) {
	const id = prefs?.personaCard;
	if (typeof id !== "string" || id === "" || id === NO_PERSONA_ID) return null;
	return store.get(id) ?? null;
}

/**
 * Routes (under /m/api):
 *   GET    /persona           { active, cards }   (active: the card id, or null = no card;
 *                                                  cards: the originals, then imported ones)
 *   POST   /persona/import    body: the card JSON → 200 { card } | 400 with what is wrong
 *   DELETE /persona/:id       remove an imported card
 * Choosing the active card is `PATCH /api/assistant { personaCard }`; `"none"` (or null) = no card.
 */
export function createPersonaRoutes({ store, prefs }) {
	return async function handlePersona(req, res, rest, method) {
		if (rest === "/persona") {
			if (method !== "GET" && method !== "HEAD") {
				sendError(res, 405, "method-not-allowed");
				return true;
			}
			sendJson(res, 200, { ok: true, active: activePersonaCard(store(), prefs())?.id ?? null, cards: store().all() });
			return true;
		}
		if (rest === "/persona/import") {
			if (method !== "POST") {
				sendError(res, 405, "method-not-allowed");
				return true;
			}
			let text;
			try {
				text = await readBody(req);
			} catch (err) {
				sendError(res, err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "bad-request", "The card could not be read (at most 64 KiB).");
				return true;
			}
			const parsed = parsePersonaCard(text);
			if (!parsed.ok) {
				sendError(res, 400, "bad-persona-card", parsed.error);
				return true;
			}
			try {
				sendJson(res, 200, { ok: true, card: store().import(parsed.card) });
			} catch (err) {
				sendError(res, 400, err?.code ?? "bad-persona-card", err?.message ?? "invalid card");
			}
			return true;
		}
		const m = /^\/persona\/([a-z0-9][a-z0-9-]{0,63})$/.exec(rest);
		if (!m) return false;
		if (method !== "DELETE") {
			sendError(res, 405, "method-not-allowed");
			return true;
		}
		if (DEFAULT_IDS.has(m[1])) sendError(res, 400, "bad-request", "Built-in cards cannot be deleted.");
		else if (!store().remove(m[1])) sendError(res, 404, "persona-card-not-found");
		else sendJson(res, 200, { ok: true });
		return true;
	};
}
