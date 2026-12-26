/**
 * What the plugin adds to every turn's system prompt for the user's assistant settings (moved out of lib/index.js,
 * 2026-12-13). It reaches every DSH chat on this computer, including ones started on the computer itself, so it
 * stays as small as the settings allow:
 *
 *   - the persona card, verbatim, only when the user picked one (T-31, D8; none by default);
 *   - the work/life note, only when memory is on: the mode only decides which memories are read, so with memory off
 *     (the default) it would be a line that changes nothing;
 *   - the card-format note (T-342, D119), only in a session started from the phone, while its switch is on
 *     (lib/card-note.js);
 *   - T-357 (D127): the phone's camp companion, once the user switched it on for her: in her own session her persona
 *     takes the card's place (lib/companion-sessions.js), and the work/life note comes only when she may read the
 *     computer's memories;
 *   - nothing at all for a delegated subagent (it works for its parent).
 *
 * So a default install adds nothing. 2026-12-13 (owner): a fixed "work mode" line and a "do not reply just to say
 * you are there" rule went to every turn of every user; both are gone.
 */
import { modeBrief } from "./assistant-prefs.js";
import { personaPromptText } from "./persona-cards.js";
import { cardNoteText } from "./card-note.js";
import { companionPromptText } from "./companion-sessions.js";

export const ASSISTANT_CONTEXT_NAME = "mobile-remote:assistant";

const isSubagent = (assembly) =>
	[assembly?.scope?.session?.header, assembly?.scope?.header, assembly?.header].some((h) => h?.origin === "subagent");

/** The text for one assembly; "" adds nothing. */
export function assistantContextText(assembly, { getPrefs, getCard, memoryOn, marks, companionOf = () => null }) {
	try {
		if (isSubagent(assembly)) return "";
		const her = companionOf(assembly?.scope);
		const card = !her ? personaPromptText(getCard()) : [her.card ? personaPromptText(getCard()) : "", companionPromptText(her)].filter((t) => t !== "").join("\n");
		const brief = memoryOn() && (!her || her.others) ? modeBrief(getPrefs().mode) : "";
		const cards = cardNoteText(assembly, { enabled: () => getPrefs().cardNote !== false, ...(marks ? { marks } : {}) });
		return [card, brief, cards].filter((t) => t !== "").join("\n");
	} catch {
		return "";
	}
}

/**
 * @param {object} ctx the plugin context
 * @param {() => {mode: string}} getPrefs read at every assembly
 * @param {() => object|null} getCard the active persona card
 * @param {() => boolean} memoryOn memory switched on in the config
 * @param {(scope: object) => object|null} companionOf whose session it is (lib/companion-sessions.js `of`)
 * @returns {boolean} whether it was registered (false when the host has no systemPrompt service)
 */
export function installAssistantContext(ctx, getPrefs, getCard, memoryOn = () => false, companionOf = () => null) {
	const systemPrompt = ctx.get?.("systemPrompt");
	if (!systemPrompt || typeof systemPrompt.context !== "function") return false;
	systemPrompt.context({
		name: ASSISTANT_CONTEXT_NAME,
		// After the memories (order 60): first what is remembered, then how to speak.
		order: 70,
		// T-31 fix: the card is user text; the host must not interpolate {{variables}} in it.
		interpolate: false,
		text: (assembly) => assistantContextText(assembly, { getPrefs, getCard, memoryOn, companionOf }),
	});
	return true;
}
