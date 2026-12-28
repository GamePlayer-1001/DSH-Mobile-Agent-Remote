/**
 * Phone actions (plan §5.6, T-41): the agent tools and their strict argument checks (the first five here; T-395's six
 * that work without the screen in lib/phone-action-args-quiet.js).
 *
 * The agent is untrusted input: every field is length- and shape-bounded, unknown fields are
 * rejected, and there is no free-form intent extra, shell string or URL scheme other than http(s).
 * The phone checks the same rules again (dsh-mobile-app/lib/phone_actions/phone_action.dart): the
 * plugin is not the only line of defence, and the confirmation sheet shows exactly what is validated here.
 *
 * Arguments are user data. Nothing in this file logs them.
 */

import { QUIET_ACTIONS, QUIET_SPECS, QUIET_VALIDATORS } from "./phone-action-args-quiet.js";

export const ACTIONS = Object.freeze(["add_reminder", "add_event", "set_alarm", "set_timer", "open_link", ...QUIET_ACTIONS]);
export const TOOL_NAMES = Object.freeze(Object.fromEntries(ACTIONS.map((a) => [a, `phone_${a}`])));

export const MAX_TITLE = 200;
export const MAX_NOTES = 1000;
export const MAX_URL = 2048;
export const MAX_TIMER_SECONDS = 24 * 3600;
export const MAX_EVENT_MS = 7 * 24 * 3600 * 1000;
const DAYS = Object.freeze(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);

const ISO_WITH_OFFSET = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Parses an ISO-8601 date-time that carries an offset ("2026-11-24T09:00:00+08:00" or "...Z"). Returns epoch ms or undefined. */
export const parseIsoWithOffset = (value) => {
	if (typeof value !== "string" || value.length > 40) return undefined;
	const m = ISO_WITH_OFFSET.exec(value);
	if (!m) return undefined;
	const [, y, mo, d, h, mi, s = "0", off] = m.map((x, i) => (i === 0 || i === 7 ? x : x === undefined ? x : Number(x)));
	if (mo < 1 || mo > 12 || h > 23 || mi > 59 || s > 59 || y < 2000 || y > 2100) return undefined;
	const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
	if (d < 1 || d > daysInMonth) return undefined;
	if (off !== "Z") {
		const oh = Number(off.slice(1, 3));
		const om = Number(off.slice(4, 6));
		if (oh > 14 || om > 59) return undefined;
	}
	const t = Date.parse(value);
	return Number.isFinite(t) ? t : undefined;
};

const text = (value, name, { max = MAX_TITLE, required = false } = {}) => {
	if (value === undefined && !required) return { ok: true, value: undefined };
	if (typeof value !== "string") return { ok: false, error: `${name} must be a string` };
	const v = value.trim();
	if (required && v === "") return { ok: false, error: `${name} must not be empty` };
	if (v.length > max) return { ok: false, error: `${name} is longer than ${max} characters` };
	const allowedWhitespace = name === "notes" ? v.replace(/[\n\t]/g, "") : v; // only notes may span lines
	if (CONTROL.test(allowedWhitespace)) return { ok: false, error: `${name} contains control characters` };
	return { ok: true, value: v === "" ? undefined : v };
};

/** http(s) only, no credentials, bounded, no control characters or whitespace. */
export const validateLink = (value) => {
	if (typeof value !== "string") return { ok: false, error: "url must be a string" };
	if (value.length > MAX_URL) return { ok: false, error: `url is longer than ${MAX_URL} characters` };
	if (value !== value.trim() || /[\s\u0000-\u001f\u007f]/.test(value)) return { ok: false, error: "url must not contain spaces or control characters" };
	let u;
	try { u = new URL(value); } catch { return { ok: false, error: "url is not a valid URL" }; }
	if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, error: "only http and https links are allowed" };
	if (u.username !== "" || u.password !== "") return { ok: false, error: "links with a user name or password are not allowed" };
	if (u.hostname === "") return { ok: false, error: "url has no host" };
	return { ok: true, value };
};

const exact = (args, allowed) => {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
	const extra = Object.keys(args).filter((k) => !allowed.includes(k));
	return extra.length > 0 ? `unknown argument: ${extra[0].slice(0, 40)}` : undefined;
};
const collect = (parts) => {
	const out = {};
	for (const [key, r] of Object.entries(parts)) {
		if (!r.ok) return r;
		if (r.value !== undefined) out[key] = r.value;
	}
	return { ok: true, value: out };
};
const time = (value, name, required = true) => {
	if (value === undefined && !required) return { ok: true, value: undefined };
	return parseIsoWithOffset(value) === undefined
		? { ok: false, error: `${name} must be an ISO-8601 time with an offset, like 2026-11-24T09:00:00+08:00` }
		: { ok: true, value };
};

const VALIDATORS = {
	add_reminder: (a) => exact(a, ["title", "at"]) ? { ok: false, error: exact(a, ["title", "at"]) }
		: collect({ title: text(a.title, "title", { required: true }), at: time(a.at, "at") }),
	add_event: (a) => {
		const bad = exact(a, ["title", "start", "end", "location", "notes"]);
		if (bad) return { ok: false, error: bad };
		const r = collect({
			title: text(a.title, "title", { required: true }),
			start: time(a.start, "start"),
			end: time(a.end, "end", false),
			location: text(a.location, "location"),
			notes: text(a.notes, "notes", { max: MAX_NOTES }),
		});
		if (!r.ok || r.value.end === undefined) return r;
		const span = parseIsoWithOffset(r.value.end) - parseIsoWithOffset(r.value.start);
		if (span <= 0) return { ok: false, error: "end must be after start" };
		if (span > MAX_EVENT_MS) return { ok: false, error: "an event can last at most 7 days" };
		return r;
	},
	set_alarm: (a) => {
		const bad = exact(a, ["time", "label", "days"]);
		if (bad) return { ok: false, error: bad };
		if (typeof a.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(a.time)) return { ok: false, error: "time must be HH:MM (24-hour)" };
		const label = text(a.label, "label");
		if (!label.ok) return label;
		let days;
		if (a.days !== undefined) {
			if (!Array.isArray(a.days) || a.days.length === 0 || a.days.length > 7 || a.days.some((d) => !DAYS.includes(d)) || new Set(a.days).size !== a.days.length) {
				return { ok: false, error: "days must be a list of distinct mon, tue, wed, thu, fri, sat, sun" };
			}
			days = DAYS.filter((d) => a.days.includes(d));
		}
		return { ok: true, value: { time: a.time, ...(label.value === undefined ? {} : { label: label.value }), ...(days ? { days } : {}) } };
	},
	set_timer: (a) => {
		const bad = exact(a, ["seconds", "label"]);
		if (bad) return { ok: false, error: bad };
		if (!Number.isInteger(a.seconds) || a.seconds < 1 || a.seconds > MAX_TIMER_SECONDS) return { ok: false, error: `seconds must be a whole number from 1 to ${MAX_TIMER_SECONDS}` };
		return collect({ seconds: { ok: true, value: a.seconds }, label: text(a.label, "label") });
	},
	open_link: (a) => {
		const bad = exact(a, ["url"]);
		if (bad) return { ok: false, error: bad };
		return collect({ url: validateLink(a.url) });
	},
	...QUIET_VALIDATORS,
};

/** @returns {{ok: true, value: object} | {ok: false, error: string}} The error never repeats the argument values. */
export const validatePhoneAction = (action, args) => {
	const v = VALIDATORS[action];
	return v ? v(args) : { ok: false, error: "unknown action" };
};

const str = (description, max) => ({ type: "string", description, maxLength: max });
const ISO = "ISO-8601 date and time WITH a UTC offset, e.g. 2026-11-24T09:00:00+08:00";

/** Model-facing tool definitions (name, description, parameters). Strictly closed objects. */
export const TOOL_SPECS = Object.freeze({
	add_reminder: {
		description: "Add a reminder on the user's phone. The phone asks the user to confirm first.",
		parameters: { type: "object", additionalProperties: false, required: ["title", "at"], properties: { title: str("What to be reminded of", MAX_TITLE), at: str(ISO, 40) } },
	},
	add_event: {
		description: "Add a calendar event on the user's phone. The phone asks the user to confirm first.",
		parameters: {
			type: "object", additionalProperties: false, required: ["title", "start"],
			properties: { title: str("Event title", MAX_TITLE), start: str(ISO, 40), end: str(`${ISO}; after start, at most 7 days later`, 40), location: str("Where", MAX_TITLE), notes: str("Notes", MAX_NOTES) },
		},
	},
	set_alarm: {
		description: "Set an alarm on the user's phone. The phone asks the user to confirm first.",
		parameters: {
			type: "object", additionalProperties: false, required: ["time"],
			properties: { time: str("Local time HH:MM, 24-hour", 5), label: str("Alarm label", MAX_TITLE), days: { type: "array", description: "Repeat on these days; omit for once", items: { type: "string", enum: [...DAYS] } } },
		},
	},
	set_timer: {
		description: "Start a countdown timer on the user's phone. The phone asks the user to confirm first.",
		parameters: {
			type: "object", additionalProperties: false, required: ["seconds"],
			properties: { seconds: { type: "integer", description: `1 to ${MAX_TIMER_SECONDS}`, minimum: 1, maximum: MAX_TIMER_SECONDS }, label: str("Timer label", MAX_TITLE) },
		},
	},
	open_link: {
		description: "Open a web link (http or https only) on the user's phone. The phone shows the full address and asks the user to confirm first.",
		parameters: { type: "object", additionalProperties: false, required: ["url"], properties: { url: str("http(s) URL without a user name or password", MAX_URL) } },
	},
	...QUIET_SPECS,
});
