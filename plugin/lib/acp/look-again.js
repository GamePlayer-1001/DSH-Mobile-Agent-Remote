/**
 * T-390 H2 (design §11): "叫别的 Agent 看看", ask ONE other agent to look at what a single chat just did. It starts
 * like T-374's read-only peek (lib/acp/parallel.js `handoff` with `look: true`): a new session of the chosen agent in
 * the same folder, in that agent's mode that changes nothing (READ_ONLY_MODES), with the chat's latest turns and its
 * working changes as context (the hand-off budget). Only one reviewer, never several (D136: several agents doing the
 * same thing is wasted tokens): a second look while one runs is refused.
 *
 * When its turn ends its answer comes back to the chat: a `look/result` event (the phone shows it as a card with a link
 * to the reviewer's session) and, under a T-375 source line, context the chat's own agent receives with the user's
 * next message there. Nothing is sent to that agent by itself.
 */
import { fromAgent } from "./briefs.js";

export const LOOK_NOTE = "The user asked you to look at what another agent just did in this folder. You are read-only here: change no files and run nothing that changes anything. From its latest turn and the working changes below, say briefly what is right, what is wrong or risky (with file and line where you can), and what you would change. Do not redo the work.";
const MAX_LOOK = 6000;
const running = new Set(); // source session ids with a look under way

/** Refuses a second look at [sourceId] while one runs (409 `look-running`). */
export function claimLook(sourceId) {
	if (running.has(sourceId)) throw Object.assign(new Error("look-running"), { status: 409, code: "look-running" });
	running.add(sourceId);
	return () => running.delete(sourceId);
}

/**
 * After the reviewer's turn [reason]: its reply goes back to the source session (when it is still open on this
 * computer). Returns whether it arrived.
 */
export async function bringBack({ hub, device, reviewer, sourceId, reason }) {
	if (reason !== "end_turn") return false;
	const seen = await hub.source(reviewer.id, device).catch(() => null);
	const text = String(seen?.reply ?? "").trim();
	const live = hub.sessions?.get?.(sourceId);
	if (!text || !live || typeof hub.lookBack !== "function") return false;
	const cut = text.length > MAX_LOOK ? `${text.slice(0, MAX_LOOK)} [cut]` : text;
	const row = { agent: reviewer.agentId, sessionId: reviewer.id, text: cut, at: Date.now() };
	const context = fromAgent({ sessionId: reviewer.id, agent: reviewer.agentId, what: "its read-only look at your latest work, which the user asked for" }, cut);
	return hub.lookBack(live, row, context);
}
