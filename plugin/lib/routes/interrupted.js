/**
 * T-333: what a restart of the computer's DSH cut off. The token / paired-phone gates run in handleApi first.
 *
 * GET  /api/interrupted          → { ok, items: [{ sessionId, kind, agent, title, step, at }] }
 * POST /api/interrupted/resume   { sessionId, text } → sends `text` (the phone's "continue" in the user's language)
 *                                  through the conversation's own send path, once. Never sent without this request.
 * POST /api/interrupted/dismiss  { sessionId }
 */
import { basename } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { requireGet, requirePost, sendJson } from "../http-util.js";
import { NOT_HANDLED } from "./route-groups.js";

export const MAX_RESUME_CHARS = 500;

export async function handleInterruptedRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/interrupted" && rest !== "/interrupted/resume" && rest !== "/interrupted/dismiss") {
		miss.now = true;
		return NOT_HANDLED;
	}
	const { interrupted, ctx, error } = deps;
	if (!interrupted) return error(res, 404, "not-found");
	if (deps.isComputerDevice?.(req)) return error(res, 403, "device-not-allowed");
	const running = (id) => ctx.get("agents")?.get(id)?.status === "running";
	const hub = deps.agentHub?.enabled ? deps.agentHub : null;

	if (rest === "/interrupted") {
		if (requireGet(method, res)) return;
		const items = await interrupted.list({
			running: (id) => running(id) || hub?.sessions?.get(id)?.turnRunning === true,
			readEvents: async (id) => {
				const query = ctx.get("sessionQuery");
				if (!query?.readSession) throw new Error("session-query-unavailable");
				const loaded = await deps.loadDormantSession(query, id);
				if (loaded.notFound) return null;
				if (!loaded.ok) throw new Error("session-read-failed");
				return deps.eventsOf(loaded.snapshot);
			},
		});
		// An agent this phone may no longer use is not offered (the Hub's own gate).
		const visible = items.filter((i) => i.kind !== "agent" || hub?.maySend?.(req, i.sessionId) === true);
		// The folder stays here; an agent session, of which nothing is kept, is named by its folder's last part.
		return sendJson(res, 200, { ok: true, items: visible.map(({ cwd, ...item }) => (item.kind === "agent" ? { ...item, title: basename(cwd) } : item)) });
	}

	if (requirePost(method, res)) return;
	const body = await deps.readJson(req, res);
	if (body === undefined) return;
	const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
	if (!sessionId || sessionId.length > 512) return error(res, 400, "missing-sessionId");
	if (rest === "/interrupted/dismiss") {
		interrupted.dismiss(sessionId);
		return sendJson(res, 200, { ok: true });
	}
	const text = typeof body?.text === "string" ? body.text.trim() : "";
	if (!text || text.length > MAX_RESUME_CHARS) return error(res, 400, "bad-request", "text");
	const claim = interrupted.claim(sessionId);
	// Already resumed from another phone, dismissed, or running again: nothing is sent.
	if (!claim) return sendJson(res, 200, { ok: true, resumed: false });
	try {
		if (claim.entry.kind === "agent") {
			if (!hub) {
				claim.release();
				return error(res, 409, "agent-not-available");
			}
			await hub.resumeTurn(req, sessionId, claim.entry.cwd, text);
		} else {
			const agents = ctx.get("agents");
			if (!agents) {
				claim.release();
				return error(res, 503, "agents-unavailable");
			}
			const agent = agents.get(sessionId) ?? (await deps.resumeDormantAgent(sessionId))?.agent;
			if (!agent) {
				claim.release();
				return error(res, 404, "session-not-found");
			}
			if (agent.status !== "running") agent.followup(createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }));
		}
	} catch (err) {
		claim.release();
		ctx.logger.warn?.(`mobile-remote: resume of an interrupted turn failed: ${err?.code ?? "error"}`);
		return error(res, Number.isInteger(err?.status) ? err.status : 500, typeof err?.code === "string" && err.status ? err.code : "resume-failed");
	}
	claim.done();
	return sendJson(res, 200, { ok: true, resumed: true });
}
