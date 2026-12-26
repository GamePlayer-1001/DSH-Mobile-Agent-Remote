/**
 * Screen control (plan §5.15, D28, T-99): the agent tools and their strict argument checks.
 * The first five work with every phone; `plan`, `find`, `open_app` and `run` (T-363, T-364) need an app from 3.8.0 (66) on.
 *
 * Only the website APK built with screen control (Android flavor `site`, DSH_SCREEN_CONTROL=true) can answer them;
 * the Play build and iOS never announce it, so the agent never sees these tools for them.
 * The phone checks the same rules again (dsh-mobile-app/lib/screen_control/screen_action.dart).
 *
 * Arguments (the text to type above all) and the observed screen are user data. Nothing in this file logs them.
 */

export const SCREEN_ACTIONS = Object.freeze(["observe", "tap", "swipe", "type", "back"]);
/** Offered only while a phone that knows them is connected (its announced id starts with `v2-`). */
export const SCREEN_ACTIONS_V2 = Object.freeze(["plan", "open_app", "find", "run"]);
export const SCREEN_TOOL_NAMES = Object.freeze(Object.fromEntries([...SCREEN_ACTIONS, ...SCREEN_ACTIONS_V2].map((a) => [a, `phone_screen_${a}`])));

export const MAX_GOAL = 200;
export const MAX_TYPE_TEXT = 1000;
export const MAX_LABEL = 80;
export const MAX_PLAN_STEPS = 12;
/** T-395 (C): the ways a step of a phone task can go, in the order they are preferred. */
export const PLAN_WAYS = Object.freeze(["system", "computer", "screen"]);
/**
 * T-395 (C): the order an agent picks a way in, put where the plan is made (this description), not in a model call of
 * its own. Measured in test/phone-quiet.test.mjs: the words it adds to each request that offers the screen tools.
 */
export const PLAN_ORDER = "When a phone_* action alone does the task, use it, no plan. Give each step's way in ways, preferring: system (a phone_* action: dial, email, share, directions, settings...); computer (doable on this computer: a web page, a desktop app, a tool you have; tell the user the result); screen last.";
/** Actions in one `run`, and which ones it takes. */
export const MAX_RUN = 8;
const RUNNABLE = Object.freeze(["tap", "type", "swipe", "back", "find"]);
/** Screen coordinates are physical pixels of the phone's screen (observe reports its size). */
export const MAX_COORD = 10_000;
/** A swipe lasts at most 1 s, so a Stop never waits behind a gesture for longer than that. */
export const MIN_SWIPE_MS = 50;
export const MAX_SWIPE_MS = 1000;
export const DEFAULT_SWIPE_MS = 300;
/** Node ids are the `n<number>` labels of the latest observation. */
export const NODE_RE = /^n\d{1,4}$/;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

const exact = (args, allowed) => {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
	const extra = Object.keys(args).filter((k) => !allowed.includes(k));
	return extra.length > 0 ? `unknown argument: ${extra[0].slice(0, 40)}` : undefined;
};
const goalOf = (v) => {
	if (v === undefined) return { ok: true, value: undefined };
	if (typeof v !== "string") return { ok: false, error: "goal must be a string" };
	const g = v.trim();
	if (g.length > MAX_GOAL) return { ok: false, error: `goal is longer than ${MAX_GOAL} characters` };
	if (CONTROL.test(g)) return { ok: false, error: "goal contains control characters" };
	return { ok: true, value: g === "" ? undefined : g };
};
const coord = (v, name) => (Number.isInteger(v) && v >= 0 && v <= MAX_COORD ? undefined : `${name} must be a whole number from 0 to ${MAX_COORD}`);
const words = (v, name, max = MAX_LABEL) => {
	if (typeof v !== "string" || v.trim() === "") return { ok: false, error: `${name} must be a non-empty string` };
	const t = v.trim();
	if (t.length > max) return { ok: false, error: `${name} is longer than ${max} characters` };
	return CONTROL.test(t) ? { ok: false, error: `${name} contains control characters` } : { ok: true, value: t };
};
const withGoal = (a, value) => {
	const g = goalOf(a.goal);
	if (!g.ok) return g;
	return { ok: true, value: g.value === undefined ? value : { ...value, goal: g.value } };
};

const VALIDATORS = {
	observe: (a) => {
		const bad = exact(a, ["goal"]);
		return bad ? { ok: false, error: bad } : withGoal(a, {});
	},
	tap: (a) => {
		const bad = exact(a, ["x", "y", "node", "label", "goal"]);
		if (bad) return { ok: false, error: bad };
		if (a.label !== undefined) {
			if (a.x !== undefined || a.y !== undefined || a.node !== undefined) return { ok: false, error: "give one of node, label, or x and y" };
			const l = words(a.label, "label");
			return l.ok ? withGoal(a, { label: l.value }) : l;
		}
		if (a.node !== undefined) {
			if (a.x !== undefined || a.y !== undefined) return { ok: false, error: "give either node or x and y, not both" };
			if (typeof a.node !== "string" || !NODE_RE.test(a.node)) return { ok: false, error: "node must be an id like n12 from the latest phone_screen_observe" };
			return withGoal(a, { node: a.node });
		}
		const e = coord(a.x, "x") ?? coord(a.y, "y");
		return e ? { ok: false, error: e } : withGoal(a, { x: a.x, y: a.y });
	},
	swipe: (a) => {
		const bad = exact(a, ["x1", "y1", "x2", "y2", "ms", "goal"]);
		if (bad) return { ok: false, error: bad };
		const e = coord(a.x1, "x1") ?? coord(a.y1, "y1") ?? coord(a.x2, "x2") ?? coord(a.y2, "y2");
		if (e) return { ok: false, error: e };
		if (a.x1 === a.x2 && a.y1 === a.y2) return { ok: false, error: "a swipe must move: use phone_screen_tap for a tap" };
		const ms = a.ms ?? DEFAULT_SWIPE_MS;
		if (!Number.isInteger(ms) || ms < MIN_SWIPE_MS || ms > MAX_SWIPE_MS) return { ok: false, error: `ms must be a whole number from ${MIN_SWIPE_MS} to ${MAX_SWIPE_MS}` };
		return withGoal(a, { x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, ms });
	},
	type: (a) => {
		const bad = exact(a, ["text", "node", "enter", "goal"]);
		if (bad) return { ok: false, error: bad };
		if (typeof a.text !== "string" || a.text.length === 0) return { ok: false, error: "text must be a non-empty string" };
		if (a.text.length > MAX_TYPE_TEXT) return { ok: false, error: `text is longer than ${MAX_TYPE_TEXT} characters` };
		if (CONTROL.test(a.text.replace(/\n/g, ""))) return { ok: false, error: "text contains control characters" };
		if (a.node !== undefined && (typeof a.node !== "string" || !NODE_RE.test(a.node))) return { ok: false, error: "node must be an id like n12 from the latest phone_screen_observe" };
		if (a.enter !== undefined && typeof a.enter !== "boolean") return { ok: false, error: "enter must be true or false" };
		return withGoal(a, { text: a.text, ...(a.node === undefined ? {} : { node: a.node }), ...(a.enter ? { enter: true } : {}) });
	},
	back: (a) => {
		const bad = exact(a, ["goal"]);
		return bad ? { ok: false, error: bad } : withGoal(a, {});
	},
	plan: (a) => {
		const bad = exact(a, ["title", "steps", "ways"]);
		if (bad) return { ok: false, error: bad };
		const title = words(a.title, "title");
		if (!title.ok) return title;
		if (!Array.isArray(a.steps) || a.steps.length < 1 || a.steps.length > MAX_PLAN_STEPS) return { ok: false, error: `steps must be 1 to ${MAX_PLAN_STEPS} short sentences` };
		const steps = a.steps.map((s) => words(s, "a step"));
		const wrong = steps.find((s) => !s.ok);
		if (wrong) return wrong;
		// T-395 (C): how each step gets done, shown on the plan card. Optional; one per step.
		if (a.ways !== undefined && (!Array.isArray(a.ways) || a.ways.length !== a.steps.length || a.ways.some((w) => !PLAN_WAYS.includes(w)))) {
			return { ok: false, error: `ways must give one of ${PLAN_WAYS.join(", ")} for each step` };
		}
		return { ok: true, value: { title: title.value, steps: steps.map((s) => s.value), ...(a.ways ? { ways: [...a.ways] } : {}) } };
	},
	open_app: (a) => {
		const bad = exact(a, ["app", "goal"]);
		if (bad) return { ok: false, error: bad };
		const n = words(a.app, "app");
		return n.ok ? withGoal(a, { app: n.value }) : n;
	},
	find: (a) => {
		const bad = exact(a, ["label", "up", "goal"]);
		if (bad) return { ok: false, error: bad };
		const l = words(a.label, "label");
		if (!l.ok) return l;
		if (a.up !== undefined && typeof a.up !== "boolean") return { ok: false, error: "up must be true or false" };
		return withGoal(a, { label: l.value, ...(a.up ? { up: true } : {}) });
	},
	run: (a) => {
		const bad = exact(a, ["steps", "goal"]);
		if (bad) return { ok: false, error: bad };
		if (!Array.isArray(a.steps) || a.steps.length < 2 || a.steps.length > MAX_RUN) return { ok: false, error: `steps must be 2 to ${MAX_RUN} actions` };
		const steps = [];
		for (const [i, one] of a.steps.entries()) {
			const { action, ...rest } = one !== null && typeof one === "object" && !Array.isArray(one) ? one : {};
			if (!RUNNABLE.includes(action)) return { ok: false, error: `step ${i + 1}: action must be one of ${RUNNABLE.join(", ")}` };
			if (rest.goal !== undefined) return { ok: false, error: `step ${i + 1}: goal belongs to the whole run` };
			const v = VALIDATORS[action](rest);
			if (!v.ok) return { ok: false, error: `step ${i + 1}: ${v.error}` };
			if (v.value.node !== undefined && steps.some((s) => s.action === "find")) return { ok: false, error: `step ${i + 1}: after a find, name the element by its label (node ids are from before it)` };
			steps.push({ action, ...v.value });
		}
		return withGoal(a, { steps });
	},
};

/**
 * T-364: which step of the plan this action belongs to, taken off the arguments before they are checked.
 * @returns {{args: object, step?: number}} */
export const planStepOf = (args) => {
	if (args === null || typeof args !== "object" || Array.isArray(args) || !("step" in args)) return { args };
	const { step, ...rest } = args;
	return { args: rest, ...(Number.isInteger(step) && step >= 1 && step <= MAX_PLAN_STEPS ? { step } : {}) };
};

/** @returns {{ok: true, value: object} | {ok: false, error: string}} The error never repeats the argument values. */
export const validateScreenAction = (action, args) => {
	const v = VALIDATORS[action];
	return v ? v(args ?? {}) : { ok: false, error: "unknown action" };
};

const GOAL = { type: "string", maxLength: MAX_GOAL, description: "What you are trying to get done on the phone, in a few words. The user sees it when asked to approve." };
const C = (d) => ({ type: "integer", minimum: 0, maximum: MAX_COORD, description: d });
const STEP = { type: "integer", minimum: 1, maximum: MAX_PLAN_STEPS, description: "Which step of phone_screen_plan this belongs to (1 is the first). The user sees the progress." };
const LABEL = (d) => ({ type: "string", minLength: 1, maxLength: MAX_LABEL, description: d });
const NODE = { type: "string", pattern: NODE_RE.source, description: "A node id (like n12) from the latest phone_screen_observe" };
const ASKS = "Every step needs the user's approval on the phone unless they allowed the whole task; a Stop or a password field on screen ends that.";

/** Model-facing tool definitions. Strictly closed objects. */
export const SCREEN_TOOL_SPECS = Object.freeze({
	observe: {
		description: `Read what is on the user's phone screen now: the foreground app, the screen size in pixels, and its visible elements as lines \`n<id> <role> "<text>" [x1,y1,x2,y2] <flags>\`. Call it before acting. With a current app every action answers with the page it led to, so look again only when that page is missing or still loading. ${ASKS}`,
		parameters: { type: "object", additionalProperties: false, properties: { goal: GOAL } },
	},
	tap: {
		description: `Tap on the user's phone screen: an element by its node id from the latest phone_screen_observe (preferred), by its name, or a point in screen pixels. ${ASKS}`,
		parameters: { type: "object", additionalProperties: false, properties: { node: NODE, label: LABEL("The element's name on the page now, exactly as shown"), x: C("Screen x in pixels"), y: C("Screen y in pixels"), step: STEP, goal: GOAL } },
	},
	swipe: {
		description: `Swipe on the user's phone screen from (x1, y1) to (x2, y2) in screen pixels, e.g. to scroll. ${ASKS}`,
		parameters: {
			type: "object", additionalProperties: false, required: ["x1", "y1", "x2", "y2"],
			properties: { x1: C("Start x"), y1: C("Start y"), x2: C("End x"), y2: C("End y"), ms: { type: "integer", minimum: MIN_SWIPE_MS, maximum: MAX_SWIPE_MS, description: `Duration in milliseconds (default ${DEFAULT_SWIPE_MS})` }, step: STEP, goal: GOAL },
		},
	},
	type: {
		description: `Type text into the focused text field on the user's phone (or the field with the given node id), replacing what it holds. Never works in a password field: the user types passwords themselves. ${ASKS}`,
		parameters: {
			type: "object", additionalProperties: false, required: ["text"],
			properties: { text: { type: "string", minLength: 1, maxLength: MAX_TYPE_TEXT, description: "The text" }, node: NODE, enter: { type: "boolean", description: "Press the keyboard's enter/search key afterwards" }, step: STEP, goal: GOAL },
		},
	},
	back: {
		description: `Press Back on the user's phone. ${ASKS}`,
		parameters: { type: "object", additionalProperties: false, properties: { step: STEP, goal: GOAL } },
	},
	plan: {
		description: `Start every phone task with this: turn what the user asked for into short steps and show them on the phone. The user taps Start once and you then do all the steps yourself; nothing acts on the phone before that. Write the steps in the user's language, as what gets done ("Save the number under Lin Xiao"), not as taps. Work out details from the conversation; ask the user first only if something you need is missing. Sending, paying, deleting and publishing are asked about again when you get there. Banking, payment, password-manager and authenticator apps are never read or touched (paused, sensitive-app): leave those steps to the user. ${PLAN_ORDER}`,
		parameters: {
			type: "object", additionalProperties: false, required: ["title", "steps"],
			properties: {
				title: LABEL("The task in a few words, in the user's language"),
				steps: { type: "array", minItems: 1, maxItems: MAX_PLAN_STEPS, items: { type: "string", minLength: 1, maxLength: MAX_LABEL } },
				ways: { type: "array", maxItems: MAX_PLAN_STEPS, items: { type: "string", enum: [...PLAN_WAYS] }, description: "The way of each step" },
			},
		},
	},
	open_app: {
		description: `Open an app on the user's phone by the name under its icon, from wherever the phone is. Answers with the page that opened. ${ASKS}`,
		parameters: { type: "object", additionalProperties: false, required: ["app"], properties: { app: LABEL("The app's name as the phone shows it, or its package name"), step: STEP, goal: GOAL } },
	},
	find: {
		description: `Wait for an element with this name, then scroll the page until it shows, and answer with the page and its node id. Use it instead of swiping through a list, and to wait for something that loads. ${ASKS}`,
		parameters: { type: "object", additionalProperties: false, required: ["label"], properties: { label: LABEL("The name to look for, or part of it"), up: { type: "boolean", description: "Scroll up instead of down" }, step: STEP, goal: GOAL } },
	},
	run: {
		description: `Do 2 to ${MAX_RUN} actions in a row in one call, such as filling a form and saving it. Node ids are those of the latest page; name an element by its label when it only appears along the way. Stops at the first action that cannot run and says how far it came. Not available while the user approves every step. ${ASKS}`,
		parameters: {
			type: "object", additionalProperties: false, required: ["steps"],
			properties: {
				steps: {
					type: "array", minItems: 2, maxItems: MAX_RUN,
					items: {
						type: "object", additionalProperties: false, required: ["action"],
						properties: {
							action: { type: "string", enum: [...RUNNABLE] }, node: NODE, label: LABEL("tap: the element's name; find: the name to look for"),
							text: { type: "string", minLength: 1, maxLength: MAX_TYPE_TEXT, description: "type: the text" }, enter: { type: "boolean", description: "type: press enter/search afterwards" },
							up: { type: "boolean", description: "find: scroll up" }, x: C("tap: x"), y: C("tap: y"), x1: C("swipe: start x"), y1: C("swipe: start y"), x2: C("swipe: end x"), y2: C("swipe: end y"),
							ms: { type: "integer", minimum: MIN_SWIPE_MS, maximum: MAX_SWIPE_MS, description: "swipe: duration" },
						},
					},
				},
				step: STEP, goal: GOAL,
			},
		},
	},
});
