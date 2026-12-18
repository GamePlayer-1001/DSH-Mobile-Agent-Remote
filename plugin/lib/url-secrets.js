/**
 * T-182: secrets inside a URL path. Push services and webhooks put their key in the address itself
 * (`https://api.day.app/<key>`, `…/bot<id>:<token>/sendMessage`), and an error can quote that address.
 * The app has the same rules in `NotifyDiag.scrub` (dsh-mobile-app/lib/notify_diag.dart): change both together.
 *
 * Only http(s) and ws(s) URLs are looked at, and only segments that are known keys or look random: API routes, file
 * names, slugs, session UUIDs and version numbers stay readable.
 */
const URL_WITH_PATH = /\b((?:https?|wss?):\/\/[^\s/?#"'`<>]+)(\/[^\s?#"'`<>]*)/gi;
/** Hosts whose first path segment is the key (Bark, ServerChan) or the topic that acts as one (ntfy). */
const KEY_FIRST_HOSTS = new Set(["api.day.app", "sctapi.ftqq.com", "sc.ftqq.com", "ntfy.sh"]);
const HOOK_SEGMENT = /^(?:web)?hooks?$/i;

/** Whether a run of letters, digits, `-` and `_` looks like a generated key rather than words. */
function looksRandom(run) {
	const plain = run.replace(/[-_]/g, "");
	if (plain.length < 16) return false;
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(run)) return false; // a UUID: usually a record id
	const digit = /\d/.test(plain);
	const mixed = /[a-z]/.test(plain) && /[A-Z]/.test(plain);
	if (plain !== run && !(digit && mixed)) return false; // kebab and snake slugs
	if (!/[a-z]/i.test(plain)) return false;
	if (plain.length >= 24 && /^[0-9a-f]+$/i.test(plain)) return digit;
	// how often neighbouring characters change class (lower, upper, digit): high in random text, low in words
	const classes = [...plain].map((c) => (c <= "9" ? 0 : c <= "Z" ? 1 : 2));
	const changes = classes.filter((c, i) => i > 0 && c !== classes[i - 1]).length;
	const rate = changes / (plain.length - 1);
	if (!digit) return mixed && plain.length >= 20 && rate >= 0.4;
	return changes >= 4 && rate >= (mixed ? 0.35 : 0.25);
}

function scrubPath(origin, path, mark) {
	const host = origin.slice(origin.indexOf("//") + 2).replace(/^.*@/, "").replace(/:\d+$/, "").toLowerCase();
	let afterHook = false;
	return path
		.split("/")
		.map((segment, index) => {
			if (segment === "") return segment;
			if (KEY_FIRST_HOSTS.has(host) && index === 1 && segment.length >= 8) return segment.replace(/^[^.]+/, mark);
			if (host === "hooks.slack.com" && index > 1) return mark;
			if (/^bot\d+:[\w-]{20,}/.test(segment)) return `bot${mark}`;
			if (afterHook && segment.length >= 16 && /^[\w-]*\d[\w-]*$/.test(segment)) return mark;
			afterHook ||= HOOK_SEGMENT.test(segment);
			return segment.replace(/[\w-]{16,}/g, (run) => (looksRandom(run) ? mark : run));
		})
		.join("/");
}

export function redactUrlSecrets(value, mark = "<redacted>") {
	return String(value ?? "").replace(URL_WITH_PATH, (_, origin, path) => origin + scrubPath(origin, path, mark));
}
