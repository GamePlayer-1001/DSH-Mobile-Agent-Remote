/**
 * T-365: the phone tools for the Agent Hub's sessions (Codex, Antigravity and the other ACP agents).
 *
 *   agent ──stdio MCP──► lib/acp/team-mcp.js (the dsh-team server it already has) ──► lib/acp/hub.js teamCall ──► here
 *     ──► lib/phone-actions.js / lib/screen-control.js: the very requests DSH's own agent makes (`phone_*`,
 *         `phone_screen_*`), so the phone asks the user the same way (Allow once / this turn / Cancel; a screen task
 *         starts with its plan) and the same limits and timeouts hold.
 *
 * - Listed only while DSH's own agent would see them (a phone that announced it can answer is connected, or the grace
 *   runs), and only for a session that may have them (lib/acp/hub.js: not one an outside connection opened, not a
 *   read-only one).
 * - The tools say they are read-only (`readOnlyHint`): they change nothing on the computer, and Codex would otherwise
 *   ask the phone about the MCP call first, so the user would be asked twice for one action. The phone's own card is the
 *   approval, as it is for DSH.
 * - "Allow this turn" and the screen plan are kept per turn: `onTurn` gets the Hub's `turn/start` and `turn/end`. A turn
 *   that ends (finished, stopped) also ends its calls still waiting on the phone, as DSH's abort signal does.
 * - Arguments, the screen text and results are user data: nothing here logs them.
 */

const asText = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

/** @param {Array<{agentTools?: {names(): string[], specs(): object[], call(name: string, args: object, exec: object): Promise<object>, turn(sessionId: string, type: string): void}}>} parts */
export function createAgentPhoneTools(parts) {
	const faces = parts.map((p) => p?.agentTools).filter((f) => f && typeof f.specs === "function");
	const waiting = new Map(); // hub session id -> Set<AbortController>
	const owner = (name) => faces.find((f) => f.names().includes(name));
	const stopCalls = (sessionId, why) => {
		for (const c of waiting.get(sessionId) ?? []) c.abort(why);
		waiting.delete(sessionId);
	};
	return {
		/** The MCP tool entries offered right now. */
		list: () => faces.flatMap((f) => f.specs()).map((t) => ({ ...t, annotations: { readOnlyHint: true } })),
		has: (name) => owner(name) !== undefined,
		/** One call from a Hub session: the MCP result. An error becomes the tool's error text (the bridge does that). */
		async call(name, args, { sessionId }) {
			const face = owner(name);
			if (!face) throw new Error(`unknown tool: ${String(name).slice(0, 60)}`);
			// Listed at the session's start, called maybe much later: only while DSH's own agent would have the tool too (a
			// phone that announced it can answer is here, or just left: then the part may still reach its lock screen).
			if (!face.specs().some((t) => t.name === name)) return { content: [{ type: "text", text: "phone not connected: no DSH Mobile app that can do this is connected to this computer right now, so this action cannot be done. Tell the user." }], isError: true };
			const controller = new AbortController();
			if (!waiting.has(sessionId)) waiting.set(sessionId, new Set());
			waiting.get(sessionId).add(controller);
			try {
				return asText(await face.call(name, args && typeof args === "object" ? args : {}, { agent: { session: { id: sessionId } }, signal: controller.signal }));
			} finally {
				waiting.get(sessionId)?.delete(controller);
				if (waiting.get(sessionId)?.size === 0) waiting.delete(sessionId);
			}
		},
		/** The Hub's session events (lib/acp/wire.js passes every one). */
		onTurn(session, event) {
			const type = event?.type;
			if (type !== "turn/start" && type !== "turn/end") return;
			if (type === "turn/end") stopCalls(session?.id, "turn ended");
			for (const f of faces) {
				try { f.turn(session?.id, type); } catch { /* never break the hub */ }
			}
		},
		/** For the first prompt's hint (lib/acp/team.js hintFor). */
		offered: () => faces.some((f) => f.specs().length > 0),
	};
}
