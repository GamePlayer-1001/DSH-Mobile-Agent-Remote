/**
 * T-212 (2): side questions. While the main turn runs, the person asks one question in a temporary fork; the main
 * chat is neither entered nor interrupted. Afterwards the phone inserts the answer into its composer as a quoted note
 * (never sent by itself) or drops it.
 *
 * - DSH sessions: `session.fork` at the newest event (an open cut gets synthetic closers, so the fork sees what the
 *   running turn has done so far), then the question goes to the fork as a follow-up.
 * - Agent Hub sessions: ACP's fork has no cut point and would share the busy session, so the Hub starts a parallel
 *   session of the same agent in the same folder, in its read-only mode, with the main chat's last messages as a
 *   marked reference (lib/conversation-mentions.js). `GET /side-question/support` says when that cannot run (the
 *   process limit, an agent no longer there, a session the Hub does not hold) with a reason the phone shows.
 *
 * Temporary forks are remembered in `side-questions.json` (ids only) and left out of the session lists. Dropping
 * one archives it (DSH) or ends its process (Hub); nothing is deleted (D51).
 *
 * Routes (under /api):
 *   GET  /side-question/support?sessionId=  → { ok, available, reason? }
 *   POST /side-question {sessionId, text}   → { ok, sessionId }  (the fork)
 *   GET  /side-question/answer?sessionId=   → { ok, done, text }  (the fork's reply so far)
 *   POST /side-question/drop {sessionId}    → { ok }              (archive / end; only a fork made here)
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { mobileRemoteStateDir } from "./auto-config.js";
import { messagesOfDshEvents } from "./conversation-mentions.js";
import { rpcError } from "./rpc-adapter.js";
import { NOT_HANDLED } from "./routes/route-groups.js";

export const MAX_QUESTION_CHARS = 4000;
export const MAX_FORKS = 500;
export const MAX_ANSWER_CHARS = 20_000;

/** Sent with the question, after it: what kind of turn this is. The phone shows the person's text only. */
export const SIDE_QUESTION_NOTE =
	"(This is a side question, asked while the main task keeps running in another conversation. Answer it briefly from what you already know. Do not change files, run commands that change anything, or continue the main task here.)";

const stores = new Map();

/** The temporary forks of this computer (ids, oldest first), kept across restarts. */
export function sideQuestionForks(dir = mobileRemoteStateDir()) {
	let store = stores.get(dir);
	if (store) return store;
	const file = join(dir, "side-questions.json");
	let rows = [];
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (Array.isArray(parsed?.forks)) rows = parsed.forks.filter((r) => typeof r?.id === "string").slice(-MAX_FORKS);
	} catch {
		rows = [];
	}
	const ids = new Set(rows.map((r) => r.id));
	const save = () => {
		try {
			if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify({ forks: rows }), { mode: 0o600 });
			renameSync(tmp, file);
		} catch {
			// Hiding is best effort: a fork that shows up in the list is still archived when dropped.
		}
	};
	store = {
		has: (id) => ids.has(id),
		parentOf: (id) => rows.find((r) => r.id === id)?.parent ?? null,
		add(id, parent) {
			if (ids.has(id)) return;
			rows.push({ id, parent, at: Date.now() });
			ids.add(id);
			while (rows.length > MAX_FORKS) ids.delete(rows.shift().id);
			save();
		},
		get size() {
			return rows.length;
		},
	};
	stores.set(dir, store);
	return store;
}

/** The reply to the newest question in `messages` (`[{role, text}]`, oldest first): the assistant texts after it. */
export function answerAfterQuestion(messages) {
	let at = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user") {
			at = i;
			break;
		}
	}
	const text = messages
		.slice(at + 1)
		.filter((m) => m.role === "assistant")
		.map((m) => m.text)
		.join("\n\n");
	return text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS - 1)}…` : text;
}

const isHub = (id) => typeof id === "string" && id.startsWith("acp:");
const sendJson = (res, status, body) => {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(body));
};

export async function handleSideQuestionRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/side-question" && !rest.startsWith("/side-question/")) {
		miss.now = true;
		return NOT_HANDLED;
	}
	const { ctx, error, readJson, apiRpc, resumeDormantAgent, eventsOf, loadDormantSession } = deps;
	const forks = deps.sideQuestionForks ?? sideQuestionForks();
	const hub = deps.agentHub?.enabled === true ? deps.agentHub : null;

	if (rest === "/side-question/support") {
		if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
		const sessionId = url.searchParams.get("sessionId") ?? "";
		if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
		if (forks.has(sessionId)) return sendJson(res, 200, { ok: true, available: false, reason: "side-question" });
		if (isHub(sessionId)) {
			if (!hub?.sideQuestionSupport) return sendJson(res, 200, { ok: true, available: false, reason: "agent-hub-off" });
			return sendJson(res, 200, { ok: true, ...(await hub.sideQuestionSupport(req, sessionId)) });
		}
		return sendJson(res, 200, { ok: true, available: Boolean(ctx.get("agents")), ...(ctx.get("agents") ? {} : { reason: "agents-unavailable" }) });
	}

	if (rest === "/side-question/answer") {
		if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
		const sessionId = url.searchParams.get("sessionId") ?? "";
		if (!forks.has(sessionId)) return error(res, 404, "side-question-not-found");
		if (isHub(sessionId)) {
			const a = hub?.sideQuestionAnswer?.(req, sessionId);
			return a ? sendJson(res, 200, { ok: true, ...a }) : error(res, 404, "side-question-not-found");
		}
		const live = ctx.get("agents")?.get?.(sessionId);
		let messages;
		if (live) messages = messagesOfDshEvents(eventsOf(live));
		else {
			const svc = ctx.get("sessionQuery");
			const loaded = svc?.readSession ? await loadDormantSession(svc, sessionId) : null;
			if (!loaded?.ok) return error(res, 404, "side-question-not-found");
			messages = messagesOfDshEvents(loaded.snapshot?.events ?? []);
		}
		const text = answerAfterQuestion(messages);
		const done = !live || (live.status !== "running" && text !== "");
		return sendJson(res, 200, { ok: true, done, text });
	}

	if (method !== "POST") return error(res, 405, "method-not-allowed");
	const body = await readJson(req, res);
	if (body === undefined) return;
	const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
	if (!sessionId) return error(res, 400, "missing-sessionId");

	if (rest === "/side-question/drop") {
		if (!forks.has(sessionId)) return error(res, 404, "side-question-not-found");
		if (isHub(sessionId)) {
			hub?.sideQuestionDrop?.(req, sessionId);
			return sendJson(res, 200, { ok: true });
		}
		const live = ctx.get("agents")?.get?.(sessionId);
		if (live?.status === "running") await apiRpc("session.cancel", { sessionId }).catch(() => {});
		try {
			await apiRpc("workspace.archiveSession", { sessionId });
		} catch (err) {
			return error(res, ...rpcError(err, "archive-failed"));
		}
		return sendJson(res, 200, { ok: true, archived: true });
	}

	if (rest !== "/side-question") return error(res, 404, "not-found");
	const text = typeof body?.text === "string" ? body.text.trim() : "";
	if (!text) return error(res, 400, "empty-text");
	if (text.length > MAX_QUESTION_CHARS) return error(res, 400, "text-too-long");
	if (forks.has(sessionId)) return error(res, 409, "side-question-in-side-question");

	if (isHub(sessionId)) {
		if (!hub?.sideQuestion) return error(res, 503, "agent-hub-off");
		try {
			const child = await hub.sideQuestion(req, sessionId, text);
			forks.add(child, sessionId);
			return sendJson(res, 200, { ok: true, sessionId: child });
		} catch (err) {
			return error(res, err?.status ?? 500, err?.code ?? "side-question-failed", err?.message);
		}
	}

	const agents = ctx.get("agents");
	if (!agents) return error(res, 503, "agents-unavailable");
	const parent = agents.get(sessionId);
	const events = parent ? eventsOf(parent) : [];
	const lastSeq = events.reduce((m, e) => (Number.isSafeInteger(e?.seq) && e.seq > m ? e.seq : m), -1);
	let child;
	try {
		const r = await apiRpc("session.fork", { sessionId, ...(lastSeq >= 0 ? { atSeq: lastSeq } : {}) });
		child = r?.sessionId;
	} catch (err) {
		return error(res, ...rpcError(err, "fork-failed"));
	}
	if (typeof child !== "string" || !child) return error(res, 500, "fork-failed");
	forks.add(child, sessionId);
	try {
		const target = agents.get(child) ?? (await resumeDormantAgent(child))?.agent;
		if (!target) return error(res, 500, "side-question-failed", "the fork could not be started");
		target.followup(createUserMessage({ content: [{ type: "text", text }, { type: "text", text: `\n\n${SIDE_QUESTION_NOTE}` }], source: { kind: "user" } }));
	} catch (err) {
		ctx.logger?.warn?.(`mobile-remote: side question: ${err?.message ?? err}`);
		return error(res, 500, "side-question-failed");
	}
	return sendJson(res, 200, { ok: true, sessionId: child });
}
