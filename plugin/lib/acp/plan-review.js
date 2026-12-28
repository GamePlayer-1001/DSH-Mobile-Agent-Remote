/**
 * T-133 (D65): a plan an agent wants approved, read from its ACP messages so the phone can show it as a document.
 *
 * Shapes measured on 2026-12-04 with the logged-in agents (redacted samples: test/fixtures/acp-plan/):
 * - Codex (codex-acp 2.12.1, the same on 2.16.0; `collaboration_mode` = `plan`) asks with `session/request_permission`: `toolCall.kind`
 *   is `switch_mode`, `toolCall.toolCallId` starts with `plan-review:`, the Markdown is `toolCall.rawInput.plan`, and
 *   the options are `implement_plan` (allow_once) and `revise_plan` (reject_once). Implementing leaves the
 *   permission mode as it was (only `collaboration_mode` goes back to `default`), so later edits still ask.
 *   Claude's adapter asks for ExitPlanMode the same way (`switch_mode`, `rawInput.plan`).
 * - Antigravity (`agy acp` 1.5.19, mode `plan`) never asks: it writes the plan as an artifact (a `write_file` tool
 *   call whose `rawInput.ArtifactMetadata.RequestFeedback` is true, the Markdown in `rawInput.Content`, the file
 *   `…/brain/<conversation>/implementation_plan.md`) and ends the turn asking for approval in its message. The Hub
 *   raises the approval itself once that turn has ended ({@link LOCAL_PLAN_OPTIONS}); approving puts the session
 *   back in an asking mode and sends {@link APPROVE_TEXT} (or the phone's own words) as the next message.
 *
 * Nothing here keeps or logs the plan: it travels in the approval frame only, like a command's arguments.
 */

/** The most of a plan one frame carries; a longer one is cut and marked `truncated`. */
export const MAX_PLAN_CHARS = 32_000;
/** The most of a comment ("tell the agent what to change") or an approval message the phone may send with it. */
export const MAX_PLAN_REPLY_CHARS = 2_000;

/** Options of a plan approval the Hub raises itself (Antigravity): the same ids as Codex's. */
export const LOCAL_PLAN_OPTIONS = Object.freeze([
	Object.freeze({ optionId: "implement_plan", kind: "allow_once", name: "Implement this plan" }),
	Object.freeze({ optionId: "revise_plan", kind: "reject_once", name: "Revise the plan" }),
]);

/** What an approval from the phone tells an agent that asked in its message, when the phone sends no words. */
export const APPROVE_TEXT = "The plan is approved. Implement it now.";

const planBody = (text) => {
	if (typeof text !== "string" || text.trim() === "") return null;
	return text.length > MAX_PLAN_CHARS ? { markdown: text.slice(0, MAX_PLAN_CHARS), truncated: true } : { markdown: text };
};

/** A `session/request_permission` tool call that asks to leave plan mode with a plan → `{ markdown, truncated? }`. */
export function planOfPermission(toolCall) {
	if (toolCall?.kind !== "switch_mode") return null;
	return planBody(toolCall.rawInput?.plan);
}

/** An Antigravity plan artifact written by a finished tool call → `{ markdown, truncated?, summary? }`, else null. */
export function planOfToolCall(update) {
	if (update?.status !== "completed") return null;
	const input = update.rawInput;
	if (input?.ArtifactMetadata?.RequestFeedback !== true || typeof input.Path !== "string" || !/\.md$/i.test(input.Path)) return null;
	const body = planBody(input.Content);
	if (!body) return null;
	const summary = input.ArtifactMetadata.Summary;
	return typeof summary === "string" && summary.trim() ? { ...body, summary: summary.trim().slice(0, 300) } : body;
}

/** The phone's words that go with a plan answer: trimmed and clamped, or "" when there are none. */
export function planReplyText(value) {
	return typeof value === "string" ? value.trim().slice(0, MAX_PLAN_REPLY_CHARS) : "";
}
