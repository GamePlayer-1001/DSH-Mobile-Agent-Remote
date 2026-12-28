/**
 * T-342 (D119): the one prompt note the owner allowed beyond the user's own settings. A session started from the
 * phone (POST /api/sessions, lib/routes/sessions.js) is remembered here; its turns get a short note on the seven
 * `dsh-card` formats the app draws (dsh-mobile-app/lib/cards/). Never for a session started on the computer, never
 * for a subagent, and not at all when the user turned the switch off (`cardNote` in the assistant prefs, from the
 * phone; default from `cardNote.enabled` in the config, on).
 *
 * The marks are only ids, kept in `<state dir>/phone-sessions.json` so a session resumed after a restart keeps its
 * note; the newest MAX_MARKS are kept.
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { mobileRemoteStateDir } from "./auto-config.js";
import { restoreSessionId } from "./context-restore.js";

export const MAX_MARKS = 2000;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** The note: kept short on purpose (it is in every turn of such a session). */
export const CARD_NOTE = [
	"The user reads this chat in the DSH Mobile phone app, which draws interactive cards. Only when a card clearly helps,",
	"write a fenced code block with the language dsh-card holding one JSON object with \"type\" and \"title\":",
	"calculator {\"inputs\":[{\"id\",\"label\",\"value\",\"unit\"}],\"outputs\":[{\"label\",\"formula\",\"unit\"}]} (formulas use the input ids, + - * / ^, sqrt, ln, exp, sin...);",
	"plot {\"expr\":\"sin(x)\",\"xMin\":0,\"xMax\":10}; quiz {\"questions\":[{\"q\",\"options\":[...],\"answer\":0,\"explain\"}]};",
	"form {\"fields\":[{\"id\",\"label\",\"kind\":\"text|number|date|time|toggle|choice\",\"options\"}]} (the answers arrive as the user's next message);",
	"timer {\"seconds\":1500}; checklist {\"items\":[\"...\"]}; chart {\"kind\":\"bar|line|pie\",\"labels\":[...],\"values\":[...],\"unit\"}.",
	"Cards run no scripts and cannot reach the network. A html code block is previewed with scripts off.",
].join("\n");

/** Session ids started from the phone, persisted under [dir]. */
export function createPhoneSessionMarks({ dir = mobileRemoteStateDir() } = {}) {
	const file = join(dir, "phone-sessions.json");
	let ids = null;
	function load() {
		if (ids) return ids;
		try {
			const raw = JSON.parse(readFileSync(file, "utf8"));
			ids = Array.isArray(raw?.ids) ? raw.ids.filter((id) => typeof id === "string" && ID.test(id)) : [];
		} catch {
			ids = [];
		}
		return ids;
	}
	return {
		file,
		add(id) {
			if (typeof id !== "string" || !ID.test(id)) return false;
			const list = load().filter((x) => x !== id);
			list.push(id);
			ids = list.slice(-MAX_MARKS);
			try {
				mkdirSync(dir, { recursive: true });
				const tmp = `${file}.tmp`;
				writeFileSync(tmp, JSON.stringify({ v: 1, ids }), "utf8");
				renameSync(tmp, file);
			} catch { /* kept in memory for this run */ }
			return true;
		},
		has: (id) => typeof id === "string" && load().includes(id),
	};
}

let shared = null;
/** The plugin's one set of marks (lazy, so a test that moves HOME first gets its own folder). */
export function phoneSessionMarks() {
	shared ??= createPhoneSessionMarks();
	return shared;
}

/** Called by POST /sessions once the session exists. Never throws. */
export function markPhoneSession(sessionId) {
	try { return phoneSessionMarks().add(sessionId); } catch { return false; }
}

const isSubagent = (assembly) =>
	[assembly?.scope?.session?.header, assembly?.scope?.header, assembly?.header].some((h) => h?.origin === "subagent");

/** The note for one assembly, or "". */
export function cardNoteText(assembly, { enabled, marks = phoneSessionMarks() }) {
	try {
		if (enabled() === false || isSubagent(assembly)) return "";
		const scope = assembly?.scope;
		const id = restoreSessionId(scope) ?? restoreSessionId(scope?.session?.header ?? scope?.header);
		return id && marks.has(id) ? CARD_NOTE : "";
	} catch {
		return "";
	}
}
