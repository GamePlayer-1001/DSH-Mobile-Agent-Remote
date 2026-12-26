/**
 * T-107: a text reply from a watch or a lock-screen notification (a sealed `{type:"message"}` answer over the relay,
 * lib/phone-push.js) → an ordinary follow-up in that session, the same as a phone `/send` without images: held while
 * the agent runs, released when it idles (lib/index.js releaseHeld), marked "from watch" in the timeline. When the
 * session has ended, the phone gets a push saying the text was not sent. The text is never logged or written
 * anywhere but the held queue that every phone message already uses.
 *
 * One reply can arrive twice: the phone tries the live link first (`/api/send` with `via:"wrist"`, the native
 * message id as `requestId`) and, when that is slow or seems to fail, sends the sealed relay answer with the same
 * id. `createWristSeen` is the one set of ids both paths check, so the session gets the text once.
 */
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { validateQuestionAnswers } from "./api-helpers.js";
import { markWristMessage } from "./timeline.js";
import { wristCopy } from "./push-copy.js";

/** Push copy when the session has ended, for a caller without `copy` (T-183: each phone gets its own language). */
export const NOT_SENT_TITLE = "Watch message not sent · 手表上的消息没有发出";
export const NOT_SENT_BODY = "The session has ended, so this message was not sent. 这个会话已经结束，这句话没有发送。";
/** The relay already told the sender it was accepted, so a failed delivery has to be said here. */
export const FAILED_BODY = "This message could not be delivered (the session may be busy). Open the app to send it again. 这句话没有送达（会话可能正忙），请打开应用重新发送。";
/** T-107 rest: the agent waits on several questions at once. */
export const SEVERAL_BODY = "This question has several parts, which one reply can't answer. Open the app to answer it. 这个问题有好几部分，一句回复答不了。请打开应用作答。";

/**
 * Wrist message ids already taken by either path (live `/api/send` or the relay answer), bounded and timed.
 * A claim is "in flight" until [done] or [release]: the other path then waits ([settled]) instead of taking the
 * reply as delivered, so a live delivery that fails after its claim does not lose the text (audit F7).
 */
export function createWristSeen({ max = 512, ttlMs = 15 * 60_000, waitMs = 20_000, now = () => Date.now() } = {}) {
	const seen = new Map(); // id -> at
	const inFlight = new Map(); // id -> { promise, resolve }
	const finish = (id) => {
		const f = inFlight.get(id);
		inFlight.delete(id);
		f?.resolve();
	};
	const prune = () => {
		const cut = now() - ttlMs;
		for (const [id, at] of seen) {
			if (at >= cut && seen.size < max) break; // oldest first: the rest are newer
			seen.delete(id);
			finish(id);
		}
	};
	return {
		/** True the first time an id is seen (the caller delivers it), false for a repeat. Empty ids always pass. */
		claim(id) {
			if (typeof id !== "string" || id === "") return true;
			prune();
			if (seen.has(id)) return false;
			seen.set(id, now());
			let resolve;
			const promise = new Promise((r) => { resolve = r; });
			inFlight.set(id, { promise, resolve });
			return true;
		},
		/** The claimed delivery went through. */
		done(id) {
			if (typeof id === "string") finish(id);
		},
		/** The delivery failed: let the other path try the same id. */
		release(id) {
			if (typeof id !== "string") return;
			seen.delete(id);
			finish(id);
		},
		/** Resolves once a claim of [id] is done or released (at once if none is in flight; at most [waitMs]). */
		settled(id) {
			const f = inFlight.get(id);
			if (!f) return Promise.resolve();
			return new Promise((resolve) => {
				const timer = setTimeout(resolve, waitMs);
				timer.unref?.();
				f.promise.then(() => { clearTimeout(timer); resolve(); });
			});
		},
		/** A claim of [id] is still being delivered. */
		pending: (id) => inFlight.has(id),
		get size() {
			return seen.size;
		},
	};
}

/**
 * A reply to "needs you" while the agent asks ONE question: it is that question's answer (free text). The agent is
 * blocked in ask_user, so a queued follow-up would reach it only after the question timed out.
 *
 * T-107 rest, a design limit: when the session waits on several questions (one prompt with several, or several
 * prompts), the reply answers none of them and is not queued either (it would only reach the agent after the
 * questions time out): "several", and the sender says so ("open the app to answer it"). Asking them one at a time
 * on the wrist was weighed and left out: those prompts are forms (choices, several selections) that dictation can't
 * fill, and it would take a question-by-question push and answer state on four platforms for a rare case. The
 * watch offers no reply for such a prompt (dsh-mobile-app wristItemsFor); the phone's form answers it.
 * @returns {true | false | "several"} true: answered; false: no question waiting (queue it); "several": refuse.
 */
export function answerOnlyQuestion(pendingQuestions, finishQuestion, sessionId, text) {
	const mine = [...pendingQuestions.values()].filter((e) => e.sessionId === sessionId);
	if (mine.length === 0) return false;
	if (mine.length > 1 || mine[0].questions?.length !== 1) return "several";
	const answers = [{ id: mine[0].questions[0].id, selected: [], custom: text }];
	return validateQuestionAnswers(mine[0].questions, answers).ok && finishQuestion(mine[0], { answers });
}

/** Claim [id] for this path, waiting while the other one delivers it: false = it is delivered already. */
export async function claimWrist(seen, id) {
	for (;;) {
		if (seen.claim(id)) return true;
		if (!seen.pending?.(id)) return false;
		await seen.settled(id);
	}
}

export function createWristSender({ ctx, resumeDormantAgent, heldQueue, heldOf, persistHeld, broadcastQueue, notify, seen = null, answer = () => false, hub = () => null }) {
	// T-148: `voice` (a watch app's dictation, from the sealed answer) keeps the "from watch, voice" mark.
	return async (sessionId, text, id, { voice = false } = {}) => {
		if (seen && !(await claimWrist(seen, id))) return true; // the live link delivered this reply
		const leave = hub()?.enterWork?.();
		try {
			if (leave === null) throw new Error("update-running");
			const sent = await deliver(sessionId, text, voice === true);
			seen?.done(id);
			return sent;
		} catch (err) {
			seen?.release(id);
			void Promise.resolve(notify({ kind: "failed", title: NOT_SENT_TITLE, body: FAILED_BODY, sid: sessionId, copy: wristCopy("failed") })).catch(() => 0);
			throw err;
		} finally { leave?.(); }
	};
	function ended(sessionId, which = "ended") {
		const body = which === "several" ? SEVERAL_BODY : NOT_SENT_BODY;
		void Promise.resolve(notify({ kind: "failed", title: NOT_SENT_TITLE, body, sid: sessionId, copy: wristCopy(which) })).catch(() => 0);
		return false;
	}
	async function deliver(sessionId, text, voice) {
		if (sessionId.startsWith("acp:")) return hub()?.sendFromPush?.(sessionId, text) === true || ended(sessionId);
		const asked = answer(sessionId, text);
		if (asked === "several") return ended(sessionId, "several"); // T-107 rest: not queued behind the questions
		if (asked) return true;
		const agents = ctx.get("agents");
		let agent = agents?.get(sessionId);
		if (!agent && agents) agent = (await Promise.resolve(resumeDormantAgent(sessionId)).catch(() => null))?.agent;
		if (!agent) return ended(sessionId);
		const message = createUserMessage({ content: [{ type: "text", text }], source: { kind: "user", via: "wrist" } });
		markWristMessage(message.id, { voice });
		if (agent.status === "running") {
			heldQueue.set(agent.id, [...heldOf(agent.id), { id: message.id, text, at: Date.now(), via: "wrist", ...(voice ? { voice: true } : {}) }]);
			persistHeld();
			broadcastQueue(agent.id);
		} else agent.followup(message);
		return true;
	}
}
