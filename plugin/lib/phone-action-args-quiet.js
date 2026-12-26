/**
 * T-395 (A): system actions that get a thing done without the screen, so neither the user nor an agent needs screen
 * control for it. Each opens a pre-filled system or app screen where the user taps the last button (Call, Send, the
 * app to share to, Go, the setting itself), or runs one of the user's own iOS Shortcuts. Same rules as the first
 * five (lib/phone-action-args.js): closed, length-bounded arguments, no free-form intent, URL scheme or package
 * action; the phone checks everything again (dsh-mobile-app/lib/phone_actions/phone_action_quiet.dart) and shows its
 * own confirmation card for each one before anything happens.
 *
 * Two are for one platform only, and say so: `open_settings` (Android: iOS has no public way into a Settings page)
 * and `run_shortcut` (iPhone: Shortcuts is Apple's). The other phone answers `unsupported` at once, without asking.
 *
 * Arguments are user data. Nothing in this file logs them.
 */

export const QUIET_ACTIONS = Object.freeze(["dial", "compose_email", "share_text", "navigate", "open_settings", "run_shortcut"]);

export const MAX_PHONE = 32;
export const MAX_EMAIL_BODY = 4000;
export const MAX_SHARE = 4000;
export const MAX_SHORTCUT_NAME = 100;
export const MAX_SHORTCUT_INPUT = 1000;
export const MAX_RECIPIENTS = 10;
export const SETTINGS_PAGES = Object.freeze(["wifi", "bluetooth", "do_not_disturb", "location", "sound", "display", "battery", "app"]);
export const TRAVEL_MODES = Object.freeze(["drive", "walk", "transit"]);

const PHONE = /^\+?[0-9][0-9 ()-]{0,30}$/;
const EMAIL = /^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{1,63}$/;
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

const exact = (args, allowed) => {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
	const extra = Object.keys(args).filter((k) => !allowed.includes(k));
	return extra.length > 0 ? `unknown argument: ${extra[0].slice(0, 40)}` : undefined;
};
const text = (value, name, max, { required = false, multiline = false } = {}) => {
	if (value === undefined && !required) return { ok: true, value: undefined };
	if (typeof value !== "string") return { ok: false, error: `${name} must be a string` };
	const v = value.trim();
	if (required && v === "") return { ok: false, error: `${name} must not be empty` };
	if (v.length > max) return { ok: false, error: `${name} is longer than ${max} characters` };
	if (CONTROL.test(multiline ? v.replace(/[\n\t]/g, "") : v)) return { ok: false, error: `${name} contains control characters` };
	return { ok: true, value: v === "" ? undefined : v };
};
const pick = (value, name, allowed) => (value === undefined ? { ok: true, value: undefined } : allowed.includes(value) ? { ok: true, value } : { ok: false, error: `${name} must be one of ${allowed.join(", ")}` });
const collect = (parts) => {
	const out = {};
	for (const [key, r] of Object.entries(parts)) {
		if (!r.ok) return r;
		if (r.value !== undefined) out[key] = r.value;
	}
	return { ok: true, value: out };
};
const closed = (allowed, fn) => (a) => {
	const bad = exact(a, allowed);
	return bad ? { ok: false, error: bad } : fn(a);
};

/** A phone number as people write it ("138 0013 8000", "+1 (555) 010-0000"). */
export const phoneNumber = (value, name = "number") => {
	if (typeof value !== "string") return { ok: false, error: `${name} must be a string` };
	const v = value.trim();
	return v.length <= MAX_PHONE && PHONE.test(v) ? { ok: true, value: v } : { ok: false, error: `${name} is not a phone number` };
};

export const QUIET_VALIDATORS = {
	dial: closed(["number"], (a) => collect({ number: phoneNumber(a.number) })),
	compose_email: closed(["to", "subject", "body"], (a) => {
		let to;
		if (a.to !== undefined) {
			if (!Array.isArray(a.to) || a.to.length === 0 || a.to.length > MAX_RECIPIENTS) return { ok: false, error: `to must be a list of 1 to ${MAX_RECIPIENTS} addresses` };
			to = a.to.map((x) => (typeof x === "string" ? x.trim() : x));
			if (to.some((x) => typeof x !== "string" || !EMAIL.test(x))) return { ok: false, error: "to holds something that is not an email address" };
		}
		const r = collect({ subject: text(a.subject, "subject", 200), body: text(a.body, "body", MAX_EMAIL_BODY, { multiline: true }) });
		if (!r.ok) return r;
		if (!to && r.value.subject === undefined && r.value.body === undefined) return { ok: false, error: "give at least one of to, subject, body" };
		return { ok: true, value: { ...(to ? { to } : {}), ...r.value } };
	}),
	share_text: closed(["text"], (a) => collect({ text: text(a.text, "text", MAX_SHARE, { required: true, multiline: true }) })),
	navigate: closed(["destination", "mode"], (a) => collect({ destination: text(a.destination, "destination", 200, { required: true }), mode: pick(a.mode, "mode", TRAVEL_MODES) })),
	open_settings: closed(["page", "package"], (a) => {
		const page = pick(a.page, "page", SETTINGS_PAGES);
		if (!page.ok || page.value === undefined) return page.ok ? { ok: false, error: "page is required" } : page;
		if (page.value !== "app") return a.package === undefined ? { ok: true, value: { page: page.value } } : { ok: false, error: "package is only for page app" };
		if (typeof a.package !== "string" || a.package.length > 150 || !PACKAGE.test(a.package)) return { ok: false, error: "page app needs the app's package name, like com.example.app" };
		return { ok: true, value: { page: "app", package: a.package } };
	}),
	run_shortcut: closed(["name", "input"], (a) => collect({ name: text(a.name, "name", MAX_SHORTCUT_NAME, { required: true }), input: text(a.input, "input", MAX_SHORTCUT_INPUT, { multiline: true }) })),
};

const str = (description, max) => ({ type: "string", description, maxLength: max });
const obj = (required, properties) => ({ type: "object", additionalProperties: false, required, properties });
const ASK = "The phone shows it to the user to confirm first.";

/** Model-facing definitions, kept short: every word here goes with each request that offers phone tools. */
export const QUIET_SPECS = Object.freeze({
	dial: {
		description: `Open the phone's dialer with a number filled in; the user taps Call. ${ASK}`,
		parameters: obj(["number"], { number: str("Phone number", MAX_PHONE) }),
	},
	compose_email: {
		description: `Open a new email on the phone, filled in; the user taps Send. ${ASK}`,
		parameters: obj([], { to: { type: "array", maxItems: MAX_RECIPIENTS, items: { type: "string", maxLength: 320 } }, subject: str("Subject", 200), body: str("Body", MAX_EMAIL_BODY) }),
	},
	share_text: {
		description: `Open the phone's share sheet with this text; the user picks the app and sends. ${ASK}`,
		parameters: obj(["text"], { text: str("The text", MAX_SHARE) }),
	},
	navigate: {
		description: `Open directions to a place in the phone's map app; the user starts them. ${ASK}`,
		parameters: obj(["destination"], { destination: str("Place or address", 200), mode: { type: "string", enum: [...TRAVEL_MODES] } }),
	},
	open_settings: {
		description: `Android only: open a system settings page (Do Not Disturb, Wi-Fi...) or an app's info page (page app + package); the user changes it there. ${ASK}`,
		parameters: obj(["page"], { page: { type: "string", enum: [...SETTINGS_PAGES] }, package: str("For page app: the package name", 150) }),
	},
	run_shortcut: {
		description: `iPhone only: run one of the user's own Shortcuts by its exact name, with optional text input. What it does is the shortcut's own. ${ASK}`,
		parameters: obj(["name"], { name: str("The shortcut's exact name", MAX_SHORTCUT_NAME), input: str("Text input", MAX_SHORTCUT_INPUT) }),
	},
});
