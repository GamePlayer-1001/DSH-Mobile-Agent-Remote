/**
 * T-228: the Android lock-screen progress card, kept current by push, without the keep-alive service.
 *
 *   Android phone registers for notifications (lib/phone-push.js) with `caps: ["progress"]` and its card words
 *   (`labels`) → while this computer works, every change of the card goes to that phone as a sealed `kind: "progress"`
 *   notification → the app's messaging service (PushMessaging.kt, ProgressCard.kt) posts or updates one ongoing
 *   notification with a progress bar: Android 16's progress style (a segment per step) where it exists, an ordinary
 *   progress notification below that. The end replaces it with the result, removed a minute later.
 *
 * The content is the Live Activity's (lib/live-activity.js contentState: D72, D76, T-228 steps). Sealed end to end like
 * every notification: the Worker and Google see only the box.
 *
 * T-320: while exactly one approval and nothing else waits, the card also names it (`answer`: its id, `view` for what is
 * read in the app first) with the address a sealed answer goes to (`reply`), so the phone can draw the approval
 * notification's Allow and Decline on the card (D74). Several waiting items, a question, or "Hide everything" (T-247)
 * give no `answer`, and neither does a computer without remote access: there is nowhere to send one.
 *
 * T-131: while one turn runs and nothing waits, `stop` names that turn (with `session` and `reply`), so the card can have
 * the iPhone card's Stop. The computer stops it only while that same turn runs (lib/live-activity.js answer). A phone
 * with "Confirm before stop" on opens the chat instead; it knows its own switch. None under "Hide everything".
 *
 * T-320 (D116): with more than the counts to say, the card lists one row per agent (`rows`, lines already in the phone's
 * words; `since` seconds for the ones still going), a heading (`head`) and "N more" (`moreLine`).
 *
 * T-247: the phone's lock-screen level rides along (`privacy`): `locked` makes the card private with a status-only
 * public version on the phone (the details are sealed, so they still travel); `none` sends the status and counts only.
 *
 * Budget: the Live Activity's own rule (decidePush). A high-priority FCM message only when the waiting count rises
 * and for the end; every other change is a normal-priority one (the Worker's `silent`, `{v:"2"}`), coalesced to one
 * a minute. Only phones that declared `progress` get one: an older app would show a generic notification for it.
 */
import { applyPrivacy, contentState, decidePush, isActive, shortenText } from "./live-activity.js";

export const PROGRESS_CAP = "progress";
/** The most a card's plaintext may be, so its sealed box fits the Worker (lib/phone-push.js MAX_PLAINTEXT_BYTES). */
export const CARD_MAX_BYTES = 2048;
const HOUR = 3600_000;

const fill = (words, ...v) => v.reduce((s, x, i) => s.replace(`{${i}}`, String(x)), words);
const KIND_LABEL = { command: "kindCommand", edit: "kindEdit", network: "kindNetwork", plan: "kindPlan", other: "kindOther" };
const RISK_LABEL = { high: "riskHigh", medium: "riskMedium", low: "riskLow" };
const KIND_WORDS = { command: "Run a command", edit: "Edit files", network: "Network", plan: "Plan", other: "Other action" };
const RISK_WORDS = { high: "High risk", medium: "Medium risk", low: "Low risk" };

/** T-320: one agent's row as the Android card draws it: "Codex · Step 3/5", "Claude Agent · Run a command · Waiting for you". */
function rowOf(r, labels, first) {
	const kind = r.kind ? labels[KIND_LABEL[r.kind]] ?? KIND_WORDS[r.kind] : undefined;
	const step = r.n ? fill(labels.step ?? "Step {0}/{1}", r.n, r.of) : undefined;
	const state =
		r.state === "waiting" ? labels.rowWaiting ?? "Waiting for you"
		: r.state === "done" ? labels.done ?? "Completed"
		: r.state === "failed" ? labels.failed ?? "Failed"
		: undefined;
	const line = [r.agent, r.title ?? (r.state === "waiting" ? kind : undefined), r.state === "running" ? step : undefined, state].filter(Boolean).join(" · ");
	// Under the first waiting row: its risk and command, as the iPhone's card shows them.
	const detail = first && r.state === "waiting" && r.risk ? [labels[RISK_LABEL[r.risk]] ?? RISK_WORDS[r.risk], r.text].filter(Boolean).join(" · ") : undefined;
	return { line, ...(detail ? { detail } : {}), ...(r.state === "running" && r.since ? { since: r.since } : {}) };
}

/** The sealed plaintext of one progress card. [reply]: where an answer goes ({url, room}); `end` marks the result. */
export function progressPlaintext(cs, { pc = "", at, end = false, labels = {}, privacy, reply = null } = {}) {
	const card = { state: cs.state, label: cs.label, running: cs.running, needsYou: cs.needsYou };
	for (const k of ["needsYouText", "since", "session", "task"]) if (cs[k] !== undefined) card[k] = cs[k];
	if (cs.step) {
		card.step = cs.step;
		const head = (labels.step ?? "Step {0}/{1}").replace("{0}", String(cs.step.n)).replace("{1}", String(cs.step.of));
		card.stepLine = cs.step.text ? `${head}: ${cs.step.text}` : head;
	}
	if (cs.ask) {
		card.ask = { kind: cs.ask.kind, risk: cs.ask.risk, ...(cs.ask.agent ? { agent: cs.ask.agent } : {}), ...(cs.ask.text ? { text: cs.ask.text } : {}) };
	}
	const answer = !end && cs.needsYou === 1 && cs.ask?.id && reply ? { id: cs.ask.id, ...(cs.ask.view ? { view: true } : {}) } : null;
	if (answer) card.answer = answer;
	const stop = !end && cs.running === 1 && cs.needsYou === 0 && cs.stop && cs.session && reply && privacy !== "none" ? cs.stop : null;
	if (stop) card.stop = stop;
	if (cs.agents) {
		card.head = [fill(labels.runningCount ?? "{0} running", cs.running), cs.needsYou > 0 ? cs.needsYouText : undefined].filter(Boolean).join(" · ");
		if (!cs.running && !cs.needsYou) card.head = cs.label;
		card.rows = cs.agents.map((r, i) => rowOf(r, labels, i === 0));
		if (cs.more) card.moreLine = fill(labels.moreAgents ?? "{0} more", cs.more);
	}
	const text = () => JSON.stringify({ v: 1, kind: "progress", pc: String(pc).slice(0, 60), at, ...(end ? { end: true } : {}), ...(privacy === "locked" || privacy === "none" ? { privacy } : {}), ...(answer || stop ? { reply: { url: reply.url, room: reply.room } } : {}), card });
	// Too big: the rows already say what `ask` says, then their details go, then they are cut, then they go.
	const trims = [
		() => card.rows && delete card.ask,
		() => card.rows?.forEach((r) => delete r.detail),
		() => card.rows?.forEach((r) => (r.line = shortenText(r.line, 48))),
		() => (delete card.rows, delete card.head, delete card.moreLine),
		() => (delete card.task, delete card.stepLine),
	];
	let out = text();
	for (const trim of trims) {
		if (Buffer.byteLength(out) <= CARD_MAX_BYTES) break;
		trim();
		out = text();
	}
	return out;
}

/**
 * @param {object} o
 * @param {{ progressTargets: () => Array<{keyId: string, labels: object}>, progress: (keyId: string, text: string, o: {silent: boolean}) => Promise<number> }} o.phonePush
 * @param {() => string} [o.pcName]
 * @param {() => boolean} [o.watching]  the app is in the foreground: routine updates wait
 */
export function createProgressPush({ phonePush, pcName = () => "", now = Date.now, watching = () => false, setTimer = setTimeout, clearTimer = clearTimeout, logger = {} } = {}) {
	/** keyId → { startedAt, last, lastSentAt, sent, timer } for the card on that phone. */
	const cards = new Map();
	let lastSummary = { running: 0, needsYou: 0 };
	let lastFailed = false;
	const log = (m) => logger.debug?.(`[progress-push] ${m}`);
	const targets = () => {
		try {
			return phonePush?.progressTargets?.() ?? [];
		} catch {
			return [];
		}
	};

	async function push(target) {
		let c = cards.get(target.keyId);
		const shownAt = (cs) => (target.privacy === "none" ? applyPrivacy(cs, "none") : cs);
		const next = shownAt(contentState(lastSummary, target.labels));
		if (target.privacy === "none") delete next.stop;
		if (!c) {
			if (!isActive(next)) return; // nothing to show, and no card to end
			c = { startedAt: now(), last: null, lastSentAt: null, sent: [], timer: null };
			cards.set(target.keyId, c);
		}
		if (c.timer) {
			clearTimer(c.timer);
			c.timer = null;
		}
		const t = now();
		const ending = !isActive(next) && c.last !== null && isActive(c.last);
		// The end says how the run went (Completed / Failed), still with what it was about.
		const shown = ending
			? shownAt(contentState({ running: 0, needsYou: 0, ended: lastFailed ? "failed" : "done", task: c.last.task, session: c.last.session, rows: lastSummary.rows }, target.labels))
			: next;
		if (!ending && !isActive(next)) {
			cards.delete(target.keyId);
			return;
		}
		const d = decidePush(c, shown, t, { ending });
		if (d.expired) {
			cards.delete(target.keyId);
			return;
		}
		if (!d.send) {
			if (d.retryAt) c.timer = setTimer(() => void push(target), Math.max(0, d.retryAt - t));
			return;
		}
		if (d.priority === 5 && !ending && watching()) return;
		c.last = shown;
		c.lastSentAt = t;
		c.sent = [...c.sent.filter((s) => t - s.at < HOUR), { at: t, priority: d.priority }];
		if (ending) cards.delete(target.keyId);
		try {
			const text = progressPlaintext(shown, { pc: pcName(), at: t, end: ending, labels: target.labels, privacy: target.privacy, reply: phonePush.replyTo?.() ?? null });
			const status = await phonePush.progress(target.keyId, text, { silent: d.priority === 5 });
			log(`${ending ? "end" : "update"} p${d.priority} → ${status}`);
		} catch (e) {
			log(`send failed: ${e?.name ?? "error"}`);
		}
	}

	return {
		/** Whether any phone takes progress cards (the plugin's 5 s look runs only then, or for Live Activities). */
		get active() {
			return targets().length > 0;
		},
		/** The agent summary (with `since`), as lib/live-activity.js update() gets it; [failed]: a turn of this run failed. */
		update(summary, { failed = false } = {}) {
			lastSummary = summary ?? { running: 0, needsYou: 0 };
			lastFailed = failed;
			const live = targets();
			const ids = new Set(live.map((x) => x.keyId));
			for (const [k, c] of cards) {
				if (ids.has(k)) continue;
				if (c.timer) clearTimer(c.timer);
				cards.delete(k);
			}
			for (const target of live) void push(target);
		},
		/** Tests. */
		get size() {
			return cards.size;
		},
		close() {
			for (const c of cards.values()) if (c.timer) clearTimer(c.timer);
			cards.clear();
		},
	};
}
