/**
 * T-167: the skills a person may invoke in a session, as the phone's skill list shows them.
 *
 * DSH: the host's session skill catalog (`ctx.sessionSkillCatalog.list({ sessionId })`, the service behind
 * the web composer's `/` skill list). It already applies the user-invocation policy and the session's preset
 * and folder, without waking a dormant session. A DSH without it lists nothing (no entry on the phone).
 * Using a skill is plain text: the message starts with `/name`, and DSH's skill tool loads that skill
 * before the turn, the same as the web composer. Nothing new is executed here.
 *
 * ACP agents: their own `available_commands_update` list (see `cleanAgentCommands`, kept by lib/acp/hub.js);
 * for agents such as Claude Code it holds their slash commands and skills. Used the same way: `/name` text.
 */

const MAX_ENTRIES = 500;
/** The names DSH and ACP agents address as `/name` (DSH's own token rule: word characters and hyphens). */
const NAME = /^[\w-]{1,80}$/u;

const text = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** DSH skill entries → `{ name, description, whenToUse? }`, invalid ones dropped. */
export function cleanSkills(list) {
	const out = [];
	const seen = new Set();
	for (const s of Array.isArray(list) ? list : []) {
		const name = typeof s?.name === "string" ? s.name : "";
		if (!NAME.test(name) || seen.has(name)) continue;
		seen.add(name);
		const whenToUse = text(s.whenToUse, 300);
		out.push({ name, description: text(s.description, 300), ...(whenToUse ? { whenToUse } : {}) });
		if (out.length >= MAX_ENTRIES) break;
	}
	return out;
}

/** ACP `availableCommands` → `{ name, description, hint? }` (the agent's `input.hint`, e.g. "<file>"). */
export function cleanAgentCommands(list) {
	const out = [];
	const seen = new Set();
	for (const c of Array.isArray(list) ? list : []) {
		const name = typeof c?.name === "string" ? c.name.replace(/^\//, "") : "";
		if (!NAME.test(name) || seen.has(name)) continue;
		seen.add(name);
		const hint = text(c.input?.hint, 120);
		out.push({ name, description: text(c.description, 300), ...(hint ? { hint } : {}) });
		if (out.length >= MAX_ENTRIES) break;
	}
	return out;
}

/** The DSH session's user-invocable skills; [] when this DSH has no catalog or it fails. */
export async function listSessionSkills(ctx, sessionId, { timeoutMs = 10_000 } = {}) {
	const catalog = ctx.get("sessionSkillCatalog");
	if (!sessionId || typeof catalog?.list !== "function") return [];
	try {
		const r = await catalog.list({ sessionId }, AbortSignal.timeout(timeoutMs));
		return cleanSkills(r?.skills);
	} catch (err) {
		ctx.logger?.warn?.(`mobile-remote: skill list failed: ${err?.message ?? err}`);
		return [];
	}
}
