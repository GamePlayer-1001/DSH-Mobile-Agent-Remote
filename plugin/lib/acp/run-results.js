/**
 * D78: what the phone's run page shows of a preset run (lib/acp/parallel.js) besides each step's state: the one line
 * each agent is doing now, how many issues each reviewer found, and the summary's findings for the result card. The
 * agents are asked to write each finding on its own line, `- [serious] what (file:line)` or `- [normal] …`
 * (`FINDING_FORMAT`); a reply in any other shape still counts its list items and shows its text, never fails.
 * Advertised as the protocol feature `agent-run-results`; an older app ignores the extra fields.
 */

/** The instruction both the reviewers and the summary get, so the phone can count and list what they found. */
export const FINDING_FORMAT = "Write each finding on its own line as `- [serious] what is wrong (file:line)` or `- [normal] what is wrong (file:line)`, most serious first, and nothing else on those lines.";

const MAX_FINDINGS = 20;
const MAX_LINE = 300;
const MAX_TEXT = 16_000;
const MAX_DOING = 160;

const clamp = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const ITEM = /^\s*(?:[-*•]|\d{1,3}[.)])\s+(.+?)\s*$/;
const TAG = /^\[?\*{0,2}(serious|high|critical|major|normal|medium|low|minor)\*{0,2}\]?\s*[:：-]?\s*/i;
const WHERE = /\s*[(（`]*([\w./@-]+\.[\w]{1,8}:\d+(?:[-–]\d+)?)[`)）]*\s*[.。]?$/;
const SERIOUS = new Set(["serious", "high", "critical", "major"]);

/**
 * The findings of a reply: `{ findings: [{ text, where?, serious }], total, serious }`. Only list items count; a tag
 * (`[serious]`, `[normal]`, also high/low words) sets the weight, a trailing `file:line` is split off. At most 20 are
 * returned, `total` and `serious` count them all.
 */
export function parseFindings(reply) {
	const findings = [];
	let total = 0;
	let serious = 0;
	if (typeof reply !== "string") return { findings, total, serious };
	let fenced = false;
	for (const line of reply.split(/\r?\n/)) {
		if (/^\s*```/.test(line)) fenced = !fenced;
		if (fenced) continue;
		const item = ITEM.exec(line);
		if (!item) continue;
		let body = item[1].replace(/^\*\*(.+?)\*\*/, "$1");
		const tag = TAG.exec(body);
		const heavy = tag ? SERIOUS.has(tag[1].toLowerCase()) : false;
		if (tag) body = body.slice(tag[0].length);
		const where = WHERE.exec(body);
		if (where) body = body.slice(0, where.index);
		body = body.replace(/[\s—–:-]+$/, "").trim();
		if (!body) continue;
		total += 1;
		if (heavy) serious += 1;
		if (findings.length < MAX_FINDINGS) findings.push({ text: clamp(body, MAX_LINE), ...(where && { where: where[1] }), serious: heavy });
	}
	return { findings, total, serious };
}

/** The result card of a finished run: the summary's text (cut at 16 KB) and its findings. */
export function resultOf(reply) {
	const text = typeof reply === "string" ? reply : "";
	return { text: clamp(text, MAX_TEXT), ...parseFindings(text) };
}

/** What a live session is doing now: the title of the tool call it is in, else the last one it made. */
export function doingOf(s) {
	if (!s || s.endReason) return null;
	let title = null;
	for (const t of s.tools?.values?.() ?? []) title = t?.title ?? title;
	if (!title) title = s.events?.findLast?.((e) => e.type === "tool/call")?.data?.name ?? null;
	return typeof title === "string" && title.trim() ? clamp(title.replace(/\s+/g, " ").trim(), MAX_DOING) : null;
}

/** The first card a step's session waits on, shaped for the progress screen (D73; also T-367's template steps). */
export function pendingOf(s) {
	for (const { frame: f } of s?.approvals?.values() ?? []) {
		return { approvalId: f.approvalId, toolName: f.toolName, reason: f.reason, options: f.options, ...(f.risk && { risk: f.risk }), ...(f.plan && { plan: true }) };
	}
	return null;
}
