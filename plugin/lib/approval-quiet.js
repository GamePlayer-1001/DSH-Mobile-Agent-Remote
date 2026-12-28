/**
 * T-277 (1): "Ask only about the risky ones" for the pushes this computer sends (ntfy, Bark and the other
 * channels, and the lock-screen relay push). The phone keeps a per-agent switch (off by default) and sends the
 * agents it is on for in `PATCH /api/assistant { quietApprovalAgents }`. For those agents only, a *routine*
 * approval makes no push from here; it stays in the app's inbox, on the waiting bar and in the conversation.
 *
 * This only decides whether a notification is sent. It never answers or allows anything, and it never holds a
 * risky approval: anything that carries a risk flag, is a plan, offers its own choices, is a delegation, looks
 * destructive, is long, or is the first use of a tool since this plugin started is "not routine" and is pushed as
 * before. The rule mirrors the phone's `approval_triage.dart` (kept deliberately cautious: when in doubt, push).
 */

/** Agent id the phone uses for DSH's own sessions (`dshAgentId`). */
export const DSH_AGENT_ID = "dsh";

const INLINE_REASON_MAX = 160;
const SEEN_MAX = 300;

const RISKY =
	/\brm\s+-[a-z]*[rf]|\brm\s+--(recursive|force)|\brmdir\b|\bdel\s+\/|remove-item|\bsudo\b|\bmkfs|\bdd\s+if=|\bshutdown\b|\breboot\b|\bkill(all)?\b|git\s+push\b.*(--force|\s-f\b)|git\s+reset\s+--hard|git\s+clean\s+-|\bdrop\s+(table|database|schema)\b|\btruncate\b|\bdelete\s+from\b|\b(chmod|chown)\s+-r|\b(curl|wget)\b.*\|\s*(ba|z)?sh\b|\bpublish\b|>\s*\/dev\/|删除|清空|格式化/i;
const SHELL_TOOL = /bash|shell|exec|terminal|command|cmd/i;

/** Agent ids from the phone: a short list of plain ids; anything else is dropped. */
export function normalizeQuietAgents(value) {
	if (!Array.isArray(value)) return [];
	const out = [];
	for (const v of value) {
		if (typeof v !== "string") continue;
		const id = v.trim().toLowerCase();
		if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) || out.includes(id)) continue;
		out.push(id);
		if (out.length >= 64) break;
	}
	return out;
}

/** Whether the approval has to be read (not routine) whatever the tool is. */
function needsReview({ toolName, risk, plan, preview, hasOptions, delegation }) {
	if (risk || plan || hasOptions || delegation) return true;
	const reason = String(preview ?? "").trim();
	if (reason === "") return SHELL_TOOL.test(String(toolName ?? ""));
	if (reason.length > INLINE_REASON_MAX) return true;
	if ((reason.match(/\n/g) ?? []).length >= 3) return true;
	return RISKY.test(`${toolName ?? ""} ${reason}`);
}

/**
 * @param {{ agents: () => string[] }} options `agents` returns the agent ids the phone has the switch on for
 */
export function createApprovalQuiet({ agents }) {
	const seen = [];
	return {
		/**
		 * True when this approval's push is held. Always records the tool as seen, so the next one of the same tool
		 * from the same agent can be routine.
		 */
		holds(a) {
			const agent = (typeof a?.agent === "string" && a.agent !== "" ? a.agent : DSH_AGENT_ID).toLowerCase();
			const id = `${agent}|${String(a?.toolName ?? "").trim().toLowerCase()}`;
			const known = seen.includes(id);
			if (!known) {
				seen.push(id);
				if (seen.length > SEEN_MAX) seen.shift();
			}
			let on;
			try {
				on = agents().includes(agent);
			} catch {
				on = false;
			}
			if (!on || !known) return false;
			return !needsReview(a);
		},
	};
}
