/**
 * T-374 (D130): "Nudge it", the first of the two actions the phone offers on a "seems stuck" notification
 * (lib/stall-watch.js). Only ever on the user's tap; the token / paired-phone gates run in handleApi first.
 *
 * POST /api/stall/nudge { sessionId, text } → { ok, mode: "steer" | "followup" | "restarted" | "sent" }
 *   `text` is the phone's nudge, in the user's language. A DSH session takes it into the running turn (steer) or as
 *   the next message; an Agent Hub session cannot take a message while its turn runs, so that turn is stopped first
 *   and the nudge starts the next one ("restarted"). A computer device is refused, and so is an agent this phone may
 *   not use (the Hub's own gate).
 *
 * The other action, another agent taking a read-only look, is POST /api/agents/handoff with `peek: true`
 * (lib/acp/parallel.js).
 */
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { requirePost, sendJson } from "../http-util.js";
import { NOT_HANDLED } from "./route-groups.js";

export const MAX_NUDGE_CHARS = 500;
/** How long a stopped Hub turn may take to end before the nudge gives up. */
export const NUDGE_STOP_WAIT_MS = 15_000;

export async function handleStallRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/stall/nudge") {
		miss.now = true;
		return NOT_HANDLED;
	}
	const { ctx, error } = deps;
	if (requirePost(method, res)) return;
	if (deps.isComputerDevice?.(req)) return error(res, 403, "device-not-allowed");
	const body = await deps.readJson(req, res);
	if (body === undefined) return;
	const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
	if (!sessionId || sessionId.length > 512) return error(res, 400, "missing-sessionId");
	const text = typeof body?.text === "string" ? body.text.trim() : "";
	if (!text || text.length > MAX_NUDGE_CHARS) return error(res, 400, "bad-request", "text");

	const hub = deps.agentHub?.enabled ? deps.agentHub : null;
	const s = hub?.sessions?.get?.(sessionId);
	if (s) {
		if (hub.maySend?.(req, sessionId) !== true) return error(res, 404, "session-not-found");
		let mode = "sent";
		if (s.turnRunning) {
			hub.stopFromPush?.(sessionId, s.turn);
			const wait = deps.stallStopWaitMs ?? NUDGE_STOP_WAIT_MS;
			for (let waited = 0; s.turnRunning && waited < wait; waited += 100) await new Promise((r) => setTimeout(r, 100));
			if (s.turnRunning) return error(res, 409, "turn-running");
			mode = "restarted";
		}
		if (!hub.sendFromPush?.(sessionId, text)) return error(res, 404, "session-not-found");
		return sendJson(res, 200, { ok: true, mode });
	}
	const agent = ctx.get("agents")?.get?.(sessionId);
	if (!agent) return error(res, 404, "session-not-found");
	try {
		const message = createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });
		if (agent.status !== "idle" && typeof agent.steer === "function") {
			agent.steer(message);
			return sendJson(res, 200, { ok: true, mode: "steer" });
		}
		agent.followup(message);
		return sendJson(res, 200, { ok: true, mode: "followup" });
	} catch (err) {
		ctx.logger?.warn?.(`mobile-remote: nudge failed: ${err?.code ?? err?.name ?? "error"}`);
		return error(res, 500, "nudge-failed");
	}
}
