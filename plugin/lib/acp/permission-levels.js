/**
 * The three permission levels (T-241, D88): "Ask every step / Auto in project / Full auto", and what each one is on
 * each agent. The phone shows the names; the computer enforces the modes (lib/acp/hub.js).
 *
 *                  Ask every step          Auto in project              Full auto
 *   DSH            read-only               workspace-write              danger-full-access (confirmDanger)
 *   Codex          read-only               workspace-write              agent-full-access
 *   Claude         default (plan too)      none offered                 bypassPermissions (documented id, never run live: D65)
 *   Antigravity    default (plan too)      none offered                 auto
 *
 * Measured 2026-12-08 against the real mode lists (`session/new`, no turn run): codex-acp 2.12.1 over codex-cli
 * 0.172.0 offers read-only, workspace-write, agent ("Auto review": asks only for what it thinks unsafe) and
 * agent-full-access; Antigravity `agy acp` 1.5.25 offers default, accept-edits, auto ("approve edits and safe
 * commands; ask before irreversible actions") and plan, with no mode above auto. Claude's list is the 2026-11-27
 * record (docs/research/acp/verify/results/claude.json). "Auto in project" for Claude and Antigravity would be
 * `acceptEdits` / `accept-edits`, which edit without asking but still ask before commands: not offered here, so the
 * phone has no in-between level for them (Codex's `agent` likewise).
 *
 * Measured again 2026-12-15 with codex-acp 2.16.0 (T-358): the same modes, and a reopened session keeps its mode.
 *
 * Full auto (D87) may be set from the phone, never as a default: only on a live session, only when the request says
 * `confirmFullAuto: true` (the app's one confirmation), never on a new session, never remembered for the next one or
 * for a reopened session, and an agent switching itself into it is switched back unless the phone asked for it.
 */
export const FULL_AUTO_MODES = Object.freeze({ "claude-acp": "bypassPermissions", "codex-acp": "agent-full-access", "antigravity-acp": "auto" });

/** The mode that changes nothing, per agent: D73 reviews run in it, and the phone's "read-only, this message" sets it. */
export const READ_ONLY_MODES = Object.freeze({ "claude-acp": "plan", "codex-acp": "read-only", "antigravity-acp": "plan" });

/** Whether [mode] is [agentId]'s full-auto mode. */
export const isFullAutoMode = (agentId, mode) => typeof mode === "string" && Object.hasOwn(FULL_AUTO_MODES, agentId) && FULL_AUTO_MODES[agentId] === mode;
