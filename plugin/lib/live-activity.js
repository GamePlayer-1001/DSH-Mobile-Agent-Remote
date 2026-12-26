/**
 * Live Activity pushes from the plugin (T-36, plan §5.2).
 *
 *   phone starts a Live Activity while the app is open → iOS gives it a push token →
 *   the app sends `POST /m/api/live-activity/token` → this module keeps it → on every change of the
 *   agent's state it decides whether to push, with which priority → the Worker's
 *   `POST /api/push/live-activity` (relay/cloudflare/src/apns.js) forwards it to APNs.
 *
 * Through https://dsh.claud.ing unless configured otherwise (liveActivityEndpoint in config.js;
 * `liveActivityPush.endpoint: ""` = off: the sender answers `skipped`). Nothing is sent before a phone has
 * registered a token. The Worker answers 503 while it has no APNs key. The content is not end-to-end
 * encrypted: the Worker and Apple can read it.
 * The token answer says which (`push`): without it the app lets the activity go stale soon after it
 * leaves the foreground instead of showing a state nobody updates.
 *
 * The end: when the computer goes quiet, one `end` push with the result ("Completed", or "Failed" when a
 * turn of this run ended in an error, an interruption or a cancel), dismissed END_DISMISS_AFTER_MS
 * later. On the wire the result is state `idle` / `error` with those words, which every deployed
 * Worker accepts; an activity never shows either state while its task runs.
 *
 * Budget (§5.2 "mix priority 5 and 10 so the hourly budget lasts"; Apple publishes no numbers):
 *   - priority 10 only when something new needs the user (needs-you count rose) and for the end,
 *     at most P10_PER_HOUR per activity; beyond that the same push goes out at priority 5;
 *   - everything else at priority 5, coalesced to one push per MIN_GAP_MS (the latest state wins);
 *   - at most ALL_PER_HOUR pushes per activity per rolling hour;
 *   - while a task runs with nothing new, one refresh every KEEPALIVE_MS so the Lock Screen does not
 *     mark it stale;
 *   - nothing after MAX_ACTIVITY_MS (iOS ends an activity after 8 h; 12 h on the Lock Screen).
 * Over an 8-hour run that is at most 8 × (P10_PER_HOUR + ALL_PER_HOUR) pushes, under the Worker's
 * own per-token ceiling. Every payload stays under 4 KB (MAX_PAYLOAD_BYTES).
 *
 * The token, the content (conversation titles) and the labels are user data: never logged.
 *
 * T-131: the computer can also START the card (push-to-start, iOS 17.2+), with the app killed:
 *   the app sends its push-to-start token (`{startToken, pcId, ...}` on the same route) → when this computer becomes
 *   busy and that phone has no card of this run, a record "started" goes to disk FIRST (`live-activity.json`, 0600),
 *   then one `event: start` push → iOS shows the card and hands the app (woken in the background) the card's own
 *   update token, which comes back over the sealed answer channel (lib/phone-push.js `type: "activity"`) or this
 *   route. A restart reads the record and the cards back, so one run never starts two cards. What the card shows is
 *   D72: app and computer name, status, running / waiting counts, elapsed time, and for ONE waiting approval the
 *   agent, the kind of action (command / edit / network / plan / other) and the risk level; D76 (owner 2026-12-05)
 *   adds its command or the file it changes, shortened to one line (`ask.text`, cardText), which travels in plain
 *   text through the Worker and Apple like the computer name; never the conversation; the title only with
 *   `liveActivityPush.titles`. Buttons (iOS App Intents, Android
 *   notification actions) answer over the sealed channel: Allow / Deny on that approval id (a newer approval has a
 *   new id, so a stale Allow finds nothing pending), Stop on the one running turn (`stop` names that turn; another
 *   turn refuses it). Plan, delegate and discussion approvals carry `view`: View / Deny only, and this computer
 *   refuses an Allow for them from outside the app (phonePush.markAllowOnlyInApp). D74: high risk keeps Allow. Questions and forms
 *   never get buttons. While the app is in the foreground it draws the card itself: routine priority-5 pushes wait.
 *   The phone keeps at most 3 cards (LiveActivities.swift `overCap`).
 *
 * T-228: the steps. When exactly one turn runs and its agent keeps a plan or todo list (DSH's `todo/write` projection,
 * an ACP agent's `plan` update: Codex, Antigravity), the card carries `step: { n, of, done, text? }` ("Step 3/7: running
 * tests", a progress bar of done/of). `text` is the current step's words, one line, secrets masked like D76's command,
 * at most STEP_TEXT_MAX. Step changes are routine priority-5 updates: the budget above is unchanged.
 *
 * T-247: the phone's lock-screen privacy level (`privacy` with a card's or a start token's registration; absent = all).
 * `locked` (Hide details when locked): iOS cannot tell a card whether the phone is unlocked and an update travels in
 * clear, so the card goes without the title, the step's words and the approval's agent and command (status, counts,
 * the step bar, kind and risk stay). `none` (Hide everything): the status, the counts and "N waiting" only; no step,
 * no approval and so no Allow / Deny (applyPrivacy).
 *
 * T-217 follow-up: a phone with "Confirm before stop" on sends `confirmStop: true` with its registrations. Its card's Stop
 * runs without opening the app and cannot ask, so that phone's cards go without `stop` (no Stop button).
 *
 * T-320 (D116): one row per agent. `agents` (at most MAX_ROWS: waiting for the user, then running, then finished) and
 * `more` (how many did not fit). A row is the agent's name, its state and, per D72 / D76: for a waiting one the kind of
 * action, the risk and one line of command or file; the time it started; "step n of m"; the conversation's title only with
 * `liveActivityPush.titles`. Finished rows stay until the card ends (lib/live-activity-rows.js). The card's buttons act
 * on the first approval that waits, however many things wait. A phone that hides details (T-247) gets no rows.
 *
 * Wiring: lib/index.js creates it next to the phone actions, feeds `update()` on every agent status change and
 * every 5 s while a token is registered (approvals and questions), and closes it on shutdown; the route is in
 * lib/routes/app-state.js. Config: `liveActivityPush.endpoint` (lib/config.js).
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanRisk } from "./approval-risk.js";
import { redactSecretText } from "./api-helpers.js";
import { liveActivityEndpoint } from "./config.js";
import { readBody, sendError, sendJson } from "./http-util.js";
import { trimTrailingSlashes } from "./trim-slashes.js";
import { agentName, createRowTracker } from "./live-activity-rows.js";
import { PATCH_TOOLS, SHELL_TOOLS, WRITE_TOOLS } from "./turn-result.js";
import { createProgressPush } from "./progress-push.js";

export const MIN_GAP_MS = 60_000;
export const KEEPALIVE_MS = 25 * 60_000;
export const STALE_AFTER_MS = 30 * 60_000;
export const END_DISMISS_AFTER_MS = 60_000;
export const P10_PER_HOUR = 12;
export const ALL_PER_HOUR = 60;
export const MAX_ACTIVITY_MS = 8 * 3600_000;
export const MAX_PAYLOAD_BYTES = 4096;
export const MAX_REGISTRATIONS = 4;
/** T-131: phones (push-to-start tokens) this computer may start a card on. */
export const MAX_START_TOKENS = 4;
/** T-131: cards on one phone, enforced by the phone, which sees every computer's (LiveActivities.swift). */
export const MAX_CARDS = 3;
/** T-320: agent rows one card lists; the rest count in `more`. */
export const MAX_ROWS = 3;
export const STATE_FILE = "live-activity.json";
const HOUR = 3600_000;

const TOKEN_RE = /^[0-9a-f]{64,200}$/;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
/** T-131: what may travel on a card for its buttons: ids only (the Worker checks the same). */
export const ASK_ID_RE = /^[A-Za-z0-9:_.@-]{1,160}$/;
export const STEP_RE = /^[A-Za-z0-9:_.@#-]{1,80}$/;
const AGENT_RE = /^[A-Za-z0-9 ._-]{1,40}$/;
const PC_ID_RE = /^[A-Za-z0-9:_.@-]{1,128}$/;
export const ACTION_KINDS = Object.freeze(["command", "edit", "network", "plan", "other"]);
const NET_TOOL_NAMES = new Set(["fetch", "web_fetch", "webfetch", "web_search", "websearch", "http_request", "browser", "browse"]);
const STATES = ["idle", "thinking", "working", "needsYou", "error", "offline"];
const FRAMES = { idle: "idle", thinking: "thinking", working: "focus", needsYou: "worried", error: "error", offline: "sleepy" };
const DEFAULT_LABELS = {
	idle: "Idle",
	thinking: "Thinking",
	working: "Working",
	needsYou: "Needs you",
	error: "Something failed",
	offline: "Not connected",
	needsYouCount: "{0} waiting for you",
	step: "Step {0}/{1}", // T-228: the Android progress card's step line (the iPhone's card has its own words)
	done: "Completed",
	failed: "Failed",
	// T-320: the Android progress card's rows (the iPhone's card has its own words).
	runningCount: "{0} running",
	rowWaiting: "Waiting for you",
	moreAgents: "{0} more",
	kindCommand: "Run a command",
	kindEdit: "Edit files",
	kindNetwork: "Network",
	kindPlan: "Plan",
	kindOther: "Other action",
	riskHigh: "High risk",
	riskMedium: "Medium risk",
	riskLow: "Low risk",
};
/** Turn end reasons (the same split as the completed / failed notifications in lib/index.js). */
const DONE_REASONS = new Set(["completed", "max-tokens"]);
const FAILED_REASONS = new Set(["error", "interrupted", "aborted"]);
// eslint-disable-next-line no-control-regex
const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");

/** The phone's labels (its own language), checked; unknown keys dropped, missing ones in English. */
export function checkLabels(raw) {
	const out = { ...DEFAULT_LABELS };
	if (raw && typeof raw === "object") {
		for (const k of Object.keys(DEFAULT_LABELS)) {
			const v = clean(raw[k], 60);
			if (v) out[k] = v;
		}
	}
	return out;
}

const ROW_RANK = { waiting: 0, running: 1, done: 2, failed: 2 };
const wholeSeconds = (v) => (Number.isInteger(v) && v > 0 ? v : undefined);

/** T-320: one row, checked: only what D72 / D76 allow for its state (and the title, when the summary carries one). */
function checkRow(r) {
	const row = { state: r.state, agent: typeof r.agent === "string" && AGENT_RE.test(r.agent) ? r.agent : "Agent" };
	const title = clean(r.title, 80);
	if (title) row.title = title;
	if (r.state === "waiting" && ACTION_KINDS.includes(r.kind)) {
		row.kind = r.kind;
		row.risk = r.risk === "high" || r.risk === "medium" ? r.risk : "low";
		const text = cardText(r.text, r.kind);
		if (text) row.text = text;
	}
	if (r.state === "waiting" || r.state === "running") {
		const since = wholeSeconds(r.since);
		if (since) row.since = since;
		const step = checkStep(r.step && { ...r.step, done: r.step.done ?? 0 });
		if (step) Object.assign(row, { n: step.n, of: step.of });
	}
	return row;
}

/**
 * T-320: `{ agents, more }` from the summary's rows: waiting first (the one the buttons act on leads), then running, then
 * finished; at most MAX_ROWS, the rest counted. Empty without rows.
 */
export function cardRows(rows) {
	const all = (Array.isArray(rows) ? rows : []).filter((r) => r && Object.hasOwn(ROW_RANK, r.state));
	if (all.length === 0) return {};
	const sorted = all.slice().sort((a, b) => ROW_RANK[a.state] - ROW_RANK[b.state] || Number(Boolean(b.first)) - Number(Boolean(a.first)));
	const more = sorted.length - MAX_ROWS;
	return { agents: sorted.slice(0, MAX_ROWS).map(checkRow), ...(more > 0 ? { more } : {}) };
}

/**
 * What the Live Activity shows, from the plugin's summary of the agent:
 * `{ running, needsYou, failed?, thinking?, task?, session?, connected?, ended?, ask?, stop?, step?, rows? }`; `ended`
 * (`"done"` | `"failed"`) is the last content of a run.
 * Field names are the app's `DSHActivityAttributes.ContentState` (ios/Shared/DSHWidgetShared.swift).
 */
export function contentState(summary, labels = DEFAULT_LABELS) {
	const running = Math.max(0, Math.trunc(Number(summary?.running) || 0));
	const needsYou = Math.max(0, Math.trunc(Number(summary?.needsYou) || 0));
	const state =
		summary?.connected === false ? "offline"
		: needsYou > 0 ? "needsYou"
		: summary?.failed ? "error"
		: running > 0 ? (summary?.thinking ? "thinking" : "working")
		: "idle";
	const ended = summary?.ended === "failed" ? "failed" : summary?.ended === "done" ? "done" : null;
	const shown = ended === "failed" ? "error" : ended ? "idle" : state;
	const cs = { state: shown, label: labels[ended ?? state], frame: FRAMES[shown], running, needsYou };
	const task = clean(summary?.task, 80);
	if (task) cs.task = task;
	const session = clean(summary?.session, 120);
	if (session) cs.session = session;
	if (needsYou > 0) cs.needsYouText = labels.needsYouCount.replace("{0}", String(needsYou));
	// T-131: when this run began (the card counts the elapsed time itself), and what its buttons act on.
	if (Number.isFinite(summary?.since) && summary.since > 0) cs.since = Math.floor(summary.since / 1000);
	if (!ended && needsYou >= 1 && summary?.ask && ASK_ID_RE.test(summary.ask.id ?? "")) {
		const a = summary.ask;
		cs.ask = { id: a.id, kind: ACTION_KINDS.includes(a.kind) ? a.kind : "other", risk: a.risk === "high" || a.risk === "medium" ? a.risk : "low" };
		if (typeof a.agent === "string" && AGENT_RE.test(a.agent)) cs.ask.agent = a.agent;
		if (a.view === true || cs.ask.kind === "plan") cs.ask.view = true;
		const text = cs.ask.view ? undefined : cardText(a.text, cs.ask.kind); // D76: checked again, one line, short
		if (text) cs.ask.text = text;
	}
	if (!ended && needsYou === 0 && running === 1 && cs.session && typeof summary?.stop === "string" && STEP_RE.test(summary.stop)) cs.stop = summary.stop;
	const step = ended || running !== 1 ? undefined : checkStep(summary?.step);
	if (step) cs.step = step;
	Object.assign(cs, cardRows(summary?.rows));
	return cs;
}

/** T-228: the most a card's step line carries (UTF-16 units; the Worker's LA_TEXT_MAX.step). */
export const STEP_TEXT_MAX = 80;
/** T-228: the most steps a card counts (a plan is cut at 50 anyway: lib/acp/hub.js, lib/index.js todosView). */
export const MAX_STEPS = 99;

/**
 * T-228: the card's step from an agent's plan or todo list (`[{ content, status }]`, status pending / in_progress /
 * completed): the step in progress (else the first pending one) as "n of", how many are done, and its words.
 * Undefined without a list. All done: n = of, no words.
 */
export function stepOf(todos) {
	if (!Array.isArray(todos) || todos.length === 0) return undefined;
	const list = todos.slice(0, MAX_STEPS);
	const done = list.filter((t) => t?.status === "completed").length;
	let i = list.findIndex((t) => t?.status === "in_progress");
	if (i < 0) i = list.findIndex((t) => t?.status !== "completed");
	if (i < 0) return { n: list.length, of: list.length, done };
	const text = cardText(typeof list[i]?.content === "string" ? list[i].content : "", "command", STEP_TEXT_MAX);
	return { n: i + 1, of: list.length, done, ...(text ? { text } : {}) };
}

/**
 * T-198: the card's step for a phone-screen task whose agent keeps no plan: how many steps ran on the phone (not looks at
 * the screen) and the goal the agent gave. The total is not known, so the step is the latest one ("Step 4/4: Open the
 * menu") and the bar shows the steps behind it. Undefined before the first step.
 */
export function screenStepOf(progress) {
	const done = progress?.done;
	if (!Number.isInteger(done) || done < 1) return undefined;
	const n = Math.min(done + 1, MAX_STEPS);
	const text = typeof progress.goal === "string" ? cardText(progress.goal, "command", STEP_TEXT_MAX) : "";
	return { n, of: n, done: n - 1, ...(text ? { text } : {}) };
}

/** T-228: a step as the card carries it, checked again (whole numbers, n and done within of, one short line). */
export function checkStep(step) {
	if (!step || typeof step !== "object") return undefined;
	const int = (v) => (Number.isInteger(v) && v >= 0 && v <= MAX_STEPS ? v : null);
	const n = int(step.n), of = int(step.of), done = int(step.done);
	if (n === null || of === null || done === null || of === 0 || n < 1 || n > of || done > of) return undefined;
	const text = typeof step.text === "string" ? cardText(step.text, "command", STEP_TEXT_MAX) : undefined;
	return { n, of, done, ...(text ? { text } : {}) };
}

/** T-247: a registration's privacy level, checked: "locked" or "none", undefined for all (or anything else). */
export function checkPrivacy(v) {
	return v === "locked" || v === "none" ? v : undefined;
}

/** T-247: what a card may carry at the phone's level (see the header). Pure; [cs] is not changed. */
export function applyPrivacy(cs, privacy) {
	if (privacy !== "locked" && privacy !== "none") return cs;
	const { task, step, ask, agents, more, ...rest } = cs; // T-320: a phone that hides details gets counts, no rows
	if (privacy === "none") return rest;
	const out = { ...rest };
	if (step) out.step = { n: step.n, of: step.of, done: step.done };
	if (ask) {
		const { agent, text, ...bare } = ask;
		out.ask = bare;
	}
	return out;
}

/** T-217: a card for a phone that asks before stopping has no Stop (its Stop could not ask). Pure. */
export function withoutStop(cs, noStop) {
	if (!noStop || cs.stop === undefined) return cs;
	const { stop, ...rest } = cs;
	return rest;
}

/** T-131: the kind of action an approval asks for (D72), from the tool's name only, never its arguments. */
export function actionKind(toolName, { plan = false, risk = null } = {}) {
	if (plan) return "plan";
	const n = typeof toolName === "string" ? toolName.toLowerCase() : "";
	if (SHELL_TOOLS.has(n)) return "command";
	if (WRITE_TOOLS.has(n) || PATCH_TOOLS.has(n) || n === "delete" || n === "move") return "edit";
	if (NET_TOOL_NAMES.has(n)) return "network";
	const r = cleanRisk(risk);
	return r && r.reasons.length === 1 && r.reasons[0] === "network" ? "network" : "other";
}

/** D76: the most a card's command line carries (UTF-16 units, as the Worker's LA_TEXT_MAX.text counts them). */
export const CARD_TEXT_MAX = 120;
// Secrets a command can carry inline: NAME_TOKEN=…, --password …, Bearer tokens and keys in URLs (redactSecretText).
const SECRET_ASSIGN_RE = /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi;
const SECRET_FLAG_RE = /(--?(?:token|password|passwd|secret|api-?key|access-?key|auth)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi;
const SECRET_HEADER_RE = /((?:authorization|x-api-key|api-key|cookie)\s*:\s*)(?:(?:bearer|basic|token)\s+)?[^\s"']+/gi;

/** [text] cut to [max] UTF-16 units on code-point boundaries: the end ("npm run…"), or the middle for a path ("src/…/a.js"). */
export function shortenText(text, max, { middle = false } = {}) {
	if (text.length <= max) return text;
	const cps = Array.from(text);
	const fits = (parts) => parts.join("").length + 1 <= max;
	if (!middle) {
		let n = Math.min(cps.length, max);
		while (n > 0 && !fits(cps.slice(0, n))) n--;
		return `${cps.slice(0, n).join("").trimEnd()}…`;
	}
	// Keep a little more of the end (the file name) than of the start; shrink until it fits in UTF-16 units.
	let tail = Math.ceil((max - 1) * 0.6), head = max - 1 - tail;
	const join = () => `${cps.slice(0, head).join("")}…${cps.slice(cps.length - tail).join("")}`;
	while (join().length > max && head + tail > 0) {
		if (tail > head) tail--;
		else head--;
	}
	return join();
}

/**
 * D76 (owner 2026-12-05): the command, or the file being changed, that a card shows for its one approval. Plain text
 * through the Worker and Apple, so: one line, no control characters, known secret shapes masked, at most CARD_TEXT_MAX
 * (a middle ellipsis for a path). `raw`: the frame's `preview` (lib/approval-risk.js approvalPreview), else an ACP
 * agent's title. Undefined when there is nothing to show (the card keeps "agent · kind · risk").
 */
export function cardText(raw, kind, max = CARD_TEXT_MAX) {
	if (typeof raw !== "string" || kind === "plan") return undefined;
	// eslint-disable-next-line no-control-regex
	let t = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
	const tick = /^`([^`]+)`$/.exec(t);
	if (tick) t = tick[1].trim();
	t = redactSecretText(t).replace(SECRET_HEADER_RE, "$1•••").replace(SECRET_ASSIGN_RE, "$1=•••").replace(SECRET_FLAG_RE, "$1•••")
		.replace(/<redacted>/g, "•••");
	if (!t) return undefined;
	return shortenText(t, max, { middle: kind === "edit" });
}

const isApproval = (w) => !w?.question && w?.frame?.type === "approval/requested" && typeof w.id === "string" && ASK_ID_RE.test(w.id);

/**
 * T-131 / T-320 (D74): the approval a card's buttons act on: the first one that waits (a question or form never gets
 * buttons). `waiting`: `[{ id, agent?, frame?, question? }]`, one per pending request.
 */
export function cardAsk(waiting) {
	const w = Array.isArray(waiting) ? waiting.find(isApproval) : undefined;
	if (!w) return undefined;
	const f = w.frame;
	const plan = Boolean(f.plan);
	const risk = plan ? "high" : cleanRisk(f.risk)?.level ?? "low";
	// A delegation or a discussion step is reviewed in the app (as on the lock screen, lib/phone-push.js notify).
	// D74 (owner 2026-12-04): a high-risk approval keeps Allow / Deny on the card, without unlocking.
	const view = plan || f.delegate !== undefined || w.discussion === true;
	const kind = actionKind(f.toolName, { plan, risk: f.risk });
	// D76: what it runs or changes. Not for a plan, a delegation or a discussion step (their words are a task, read in
	// the app), nor DSH's own reason (fixed words like "needs approval"): its preview comes from the call itself.
	const text = view ? undefined : cardText(typeof f.preview === "string" && f.preview ? f.preview : w.agent === "DSH" ? undefined : f.reason, kind);
	return { id: w.id, kind, risk, ...(w.agent ? { agent: w.agent } : {}), ...(view ? { view: true } : {}), ...(text ? { text } : {}) };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const isActive = (cs) => cs.running > 0 || cs.needsYou > 0;

/**
 * Pure: should [reg] get a push for [next] at [now]? Returns
 *   { send: true, priority, event, alert } | { send: false, retryAt?, expired? }.
 * `reg`: { startedAt, last, lastSentAt, sent: [{at, priority}] }.
 */
export function decidePush(reg, next, now, { ending = false } = {}) {
	if (now - reg.startedAt >= MAX_ACTIVITY_MS) return { send: false, expired: true };
	const recent = reg.sent.filter((s) => now - s.at < HOUR);
	const p10 = recent.filter((s) => s.priority === 10).length;
	const roomAt = recent.length >= ALL_PER_HOUR ? recent[recent.length - ALL_PER_HOUR].at + HOUR : null;
	const event = ending ? "end" : "update";
	const changed = !same(next, reg.last);
	if (!changed && !ending) {
		const due = isActive(next) && reg.lastSentAt !== null && now - reg.lastSentAt >= KEEPALIVE_MS;
		if (!due) return { send: false };
		if (roomAt !== null) return { send: false, retryAt: roomAt };
		return { send: true, priority: 5, event };
	}
	if (roomAt !== null) return { send: false, retryAt: roomAt };
	const rose = next.needsYou > (reg.last?.needsYou ?? 0);
	if ((rose || ending) && p10 < P10_PER_HOUR) {
		return { send: true, priority: 10, event, alert: rose && !ending };
	}
	if (reg.lastSentAt !== null && now - reg.lastSentAt < MIN_GAP_MS) {
		return { send: false, retryAt: reg.lastSentAt + MIN_GAP_MS };
	}
	return { send: true, priority: 5, event };
}

/** The APNs payload. Shrinks the task (then drops it), then drops the ask's command line, until it fits in MAX_PAYLOAD_BYTES. */
export function buildPayload(cs, { now, event = "update", alert = false, pcName = "", attributes = null }) {
	const nowSec = Math.floor(now / 1000);
	const state = { ...cs };
	const make = () => {
		const aps = { timestamp: nowSec, event, "content-state": state, "stale-date": nowSec + STALE_AFTER_MS / 1000 };
		if (event === "end") aps["dismissal-date"] = nowSec + END_DISMISS_AFTER_MS / 1000;
		if (alert && cs.needsYouText) aps.alert = { title: clean(pcName, 60) || cs.label, body: cs.needsYouText };
		if (event === "start") {
			// T-131 push-to-start: the attributes the app's DSHActivityAttributes decodes, an alert iOS requires (the
			// status words only, no sound), and `input-push-token` so iOS 18 hands the app the card's update token.
			aps["attributes-type"] = "DSHActivityAttributes";
			aps.attributes = { pcId: attributes?.pcId ?? "", pcName: clean(attributes?.pcName, 60) || clean(pcName, 60) || cs.label };
			const stale = clean(attributes?.staleText, 120);
			if (stale) aps.attributes.staleText = stale;
			aps.alert = { title: aps.attributes.pcName, body: cs.needsYouText ?? cs.label };
			aps["input-push-token"] = 1;
		}
		return { aps };
	};
	let payload = make();
	while (Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_BYTES && state.task) {
		state.task = state.task.length > 8 ? state.task.slice(0, Math.floor(state.task.length / 2)) : undefined;
		if (!state.task) delete state.task;
		payload = make();
	}
	// T-320: then the rows' titles, their command lines, and at last the rows themselves (the counts stay).
	for (const key of ["title", "text"]) {
		if (Buffer.byteLength(JSON.stringify(payload)) <= MAX_PAYLOAD_BYTES) break;
		if (!state.agents?.some((r) => r[key] !== undefined)) continue;
		state.agents = state.agents.map(({ [key]: _, ...r }) => r);
		payload = make();
	}
	if (Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_BYTES && state.agents) {
		delete state.agents;
		delete state.more;
		payload = make();
	}
	// T-228: then the step's words (the bar and "Step n/of" stay).
	if (Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_BYTES && state.step?.text !== undefined) {
		const { text, ...step } = state.step;
		state.step = step;
		payload = make();
	}
	// D76: then the command line (the card falls back to "agent · kind · risk").
	if (Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_BYTES && state.ask?.text !== undefined) {
		const { text, ...ask } = state.ask;
		state.ask = ask;
		payload = make();
	}
	return payload;
}

/** The Worker's base URL, or null while not configured (https only). */
const workerBase = (endpoint) => (typeof endpoint === "string" && /^https:\/\/[^/\s]+/.test(endpoint) ? trimTrailingSlashes(endpoint) : null);

/**
 * Sends one push through the Worker. Without an endpoint: `{ skipped: "not-configured" }`, nothing
 * leaves the computer. Returns `{ ok, gone }` (`gone`: the activity is over, drop the token).
 */
export function createWorkerSender({ endpoint, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
	const base = workerBase(endpoint);
	return async ({ token, environment, priority, payload }) => {
		if (!base) return { skipped: "not-configured" };
		const res = await fetchImpl(`${base}/api/push/live-activity`, {
			method: "POST",
			headers: { "content-type": "application/json", "user-agent": "dsh-mobile-remote" },
			body: JSON.stringify({ token, environment, priority, payload }),
			signal: AbortSignal.timeout(timeoutMs),
		});
		return { ok: res.status === 200, gone: res.status === 410, status: res.status };
	};
}

/**
 * @param {object} o
 * @param {(push: object) => Promise<object>} o.send   usually createWorkerSender(...)
 * @param {boolean} [o.canPush]     whether `send` reaches a Worker (told to the phone)
 * @param {() => number} [o.now]
 * @param {{ debug?: Function, info?: Function }} [o.logger]
 * @param {string|null} [o.dir]     T-131: the plugin's state folder; the start record and the cards survive a restart
 * @param {() => boolean} [o.watching]  T-131: the app is in the foreground and draws the card itself
 */
export function createLiveActivity({ send, canPush = false, now = Date.now, logger = {}, setTimer = setTimeout, clearTimer = clearTimeout, keepAliveEvery = 5 * 60_000, deviceOf = () => null, dir = null, watching = () => false, progress = null } = {}) {
	/** activityId → registration */
	const regs = new Map();
	/** T-131: pcId (the phone's id for this computer) → its push-to-start token. */
	const starts = new Map();
	/** T-131: pcId → { run, at, ask?, gone?, dismissed? }: a card was started for run `run` (written before the push). */
	const started = new Map();
	/** T-131: when this computer last became busy (ms), null while quiet. */
	let runSince = null;
	const file = dir ? join(dir, STATE_FILE) : null;
	const log = (msg) => logger.debug?.(`[live-activity] ${msg}`);

	const save = () => {
		if (!file) return;
		try {
			mkdirSync(dir, { recursive: true });
			const cards = [...regs].map(([id, r]) => ({ id, token: r.token, environment: r.environment, device: r.device, pcId: r.pcId, pcName: r.pcName, labels: r.labels, startedAt: r.startedAt, since: r.since, last: r.last, ...(r.privacy ? { privacy: r.privacy } : {}), ...(r.noStop ? { noStop: true } : {}) }));
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify({ v: 1, run: runSince, starts: [...starts.values()], started: [...started], cards }), { mode: 0o600 });
			renameSync(tmp, file);
			try { chmodSync(file, 0o600); } catch { /* not every file system has modes */ }
		} catch (err) {
			log(`could not save (${err?.code ?? "error"})`);
		}
	};
	const load = () => {
		if (!file) return;
		let data;
		try {
			data = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			return; // no file yet, or unreadable: start empty
		}
		const t = now();
		const fresh = (at) => Number.isFinite(at) && at <= t && t - at < MAX_ACTIVITY_MS;
		if (fresh(data?.run)) runSince = data.run;
		for (const s of Array.isArray(data?.starts) ? data.starts : []) {
			if (typeof s?.token === "string" && TOKEN_RE.test(s.token) && PC_ID_RE.test(s.pcId ?? "") && starts.size < MAX_START_TOKENS) {
				starts.set(s.pcId, { token: s.token, environment: s.environment === "sandbox" ? "sandbox" : "production", pcId: s.pcId, pcName: clean(s.pcName, 60), staleText: clean(s.staleText, 120), labels: checkLabels(s.labels), device: typeof s.device === "string" ? s.device : null, at: Number(s.at) || 0, ...(checkPrivacy(s.privacy) ? { privacy: s.privacy } : {}), ...(s.noStop === true ? { noStop: true } : {}) });
			}
		}
		for (const e of Array.isArray(data?.started) ? data.started : []) {
			if (Array.isArray(e) && PC_ID_RE.test(e[0] ?? "") && e[1]?.run === runSince && runSince !== null) started.set(e[0], { run: e[1].run, at: Number(e[1].at) || 0, ...(typeof e[1].ask === "string" ? { ask: e[1].ask } : {}), ...(e[1].gone ? { gone: true } : {}), ...(e[1].dismissed ? { dismissed: true } : {}) });
		}
		for (const c of Array.isArray(data?.cards) ? data.cards : []) {
			if (!ID_RE.test(c?.id ?? "") || typeof c.token !== "string" || !TOKEN_RE.test(c.token) || !fresh(c.since) || regs.size >= MAX_REGISTRATIONS) continue;
			regs.set(c.id, { token: c.token, device: typeof c.device === "string" ? c.device : null, environment: c.environment === "sandbox" ? "sandbox" : "production", labels: checkLabels(c.labels), pcName: clean(c.pcName, 60), ...(PC_ID_RE.test(c.pcId ?? "") ? { pcId: c.pcId } : {}), ...(checkPrivacy(c.privacy) ? { privacy: c.privacy } : {}), ...(c.noStop === true ? { noStop: true } : {}), startedAt: Number(c.startedAt) || c.since, since: c.since, last: c.last && typeof c.last === "object" ? c.last : null, lastSentAt: null, sent: [], timer: null });
		}
	};
	load();

	let ticker = null;
	const startTicker = () => {
		if (ticker || !keepAliveEvery) return;
		ticker = setInterval(() => {
			if (regs.size === 0) {
				clearInterval(ticker);
				ticker = null;
				return;
			}
			for (const [id, reg] of regs) if (!reg.timer) void push(id, reg);
		}, keepAliveEvery);
		ticker.unref?.();
	};
	if (regs.size) startTicker();
	let current = contentState({ running: 0, needsYou: 0 });
	let lastSummary = { running: 0, needsYou: 0 };
	/** sessionId → when its last turn failed (a new turn, or one that succeeds, removes it). */
	const failures = new Map();
	const rows = createRowTracker({ now }); // T-320
	let busy = false; // whether the last summary had something running or waiting
	const withRun = (summary) => (runSince !== null ? { ...summary, since: runSince } : summary);
	/** T-131: a Worker from before T-131 refuses the new fields (400): then they are left out, for this process. */
	let legacyWorker = false;
	/** D74: a Worker from before D74 refuses a high-risk ask without `view` (400): then it is sent as View / Deny. */
	let legacyViewRule = false;
	/** D76: a Worker from before D76 refuses `ask.text` (400): then the card goes without it ("agent · kind · risk"). */
	let legacyTextRule = false;
	/** T-228: a Worker from before T-228 refuses `step` (400): then cards go without steps. */
	let legacyStepRule = false;
	/** T-320: a Worker from before T-320 refuses `agents` / `more` (400): then cards go without rows. */
	let legacyRowsRule = false;
	const forWorker = (payload) => {
		let cs0 = payload.aps["content-state"];
		if (legacyRowsRule && (cs0.agents !== undefined || cs0.more !== undefined)) {
			const { agents, more, ...rest } = cs0;
			cs0 = rest;
			payload = { aps: { ...payload.aps, "content-state": cs0 } };
		}
		if (legacyStepRule && cs0.step !== undefined) {
			const { step, ...rest } = cs0;
			cs0 = rest;
			payload = { aps: { ...payload.aps, "content-state": cs0 } };
		}
		if (legacyTextRule && cs0.ask?.text !== undefined) {
			const { text, ...ask } = cs0.ask;
			cs0 = { ...cs0, ask };
			payload = { aps: { ...payload.aps, "content-state": cs0 } };
		}
		if (legacyViewRule && !legacyWorker && cs0.ask?.risk === "high" && cs0.ask.view !== true) {
			payload = { aps: { ...payload.aps, "content-state": { ...cs0, ask: { ...cs0.ask, view: true } } } };
		}
		if (!legacyWorker) return payload;
		const { since, ask, stop, ...plain } = payload.aps["content-state"];
		return { aps: { ...payload.aps, "content-state": plain } };
	};

	/** What one card shows now: the summary in its phone's words, at its phone's privacy level (T-247). */
	const cardFor = (reg) => withoutStop(applyPrivacy(contentState(withRun(lastSummary), reg.labels), reg.privacy), reg.noStop);

	/** The last content of a run: its result, and still the task it was about. */
	const finalState = (reg) => {
		const failed = [...failures.values()].some((at) => at >= reg.since);
		return applyPrivacy(contentState({ running: 0, needsYou: 0, ended: failed ? "failed" : "done", task: reg.last?.task, session: reg.last?.session, since: reg.last?.since ? reg.last.since * 1000 : undefined, rows: lastSummary.rows }, reg.labels), reg.privacy);
	};

	/** T-131: the card went away without our end (410, the person, the phone's cap): remember why, for this run. */
	const cardGone = (pcId, reason) => {
		const rec = pcId ? started.get(pcId) : undefined;
		if (!rec) return;
		if (reason === "dismissed") rec.dismissed = true;
		else rec.gone = true;
	};

	async function push(id, reg, ending = false) {
		if (reg.timer) {
			clearTimer(reg.timer);
			reg.timer = null;
		}
		const t = now();
		const next = ending ? finalState(reg) : cardFor(reg);
		const d = decidePush(reg, next, t, { ending });
		if (d.expired) {
			regs.delete(id);
			save();
			log(`expired ${id}`);
			return;
		}
		if (!d.send) {
			if (d.retryAt) reg.timer = setTimer(() => void push(id, reg, ending), Math.max(0, d.retryAt - t));
			return;
		}
		// T-131: the app in the foreground draws the card itself; a routine refresh waits until it leaves (the 5 s look
		// and the keepalive tick bring it then). Something new that needs the user, and the end, still go.
		if (d.priority === 5 && !ending && watching()) return;
		reg.last = next;
		reg.lastSentAt = t;
		reg.sent = [...reg.sent.filter((s) => t - s.at < HOUR), { at: t, priority: d.priority }];
		const payload = buildPayload(next, { now: t, event: d.event, alert: d.alert, pcName: reg.pcName });
		try {
			let out = await send({ token: reg.token, environment: reg.environment, priority: d.priority, payload: forWorker(payload) });
			const cs = payload.aps["content-state"];
			if (out?.status === 400 && !legacyRowsRule && cs.agents !== undefined) {
				legacyRowsRule = true;
				out = await send({ token: reg.token, environment: reg.environment, priority: d.priority, payload: forWorker(payload) });
			}
			if (out?.status === 400 && !legacyStepRule && cs.step !== undefined) {
				legacyStepRule = true;
				out = await send({ token: reg.token, environment: reg.environment, priority: d.priority, payload: forWorker(payload) });
			}
			if (out?.status === 400 && !legacyTextRule && !legacyWorker && cs.ask?.text !== undefined) {
				legacyTextRule = true;
				out = await send({ token: reg.token, environment: reg.environment, priority: d.priority, payload: forWorker(payload) });
			}
			if (out?.status === 400 && !legacyViewRule && !legacyWorker && cs.ask?.risk === "high" && cs.ask.view !== true) {
				legacyViewRule = true;
				out = await send({ token: reg.token, environment: reg.environment, priority: d.priority, payload: forWorker(payload) });
			}
			if (out?.status === 400 && !legacyWorker && (cs.since !== undefined || cs.ask || cs.stop)) {
				legacyWorker = true;
				out = await send({ token: reg.token, environment: reg.environment, priority: d.priority, payload: forWorker(payload) });
			}
			if (out?.gone || d.event === "end") {
				regs.delete(id);
				if (out?.gone) cardGone(reg.pcId, "gone");
				save();
			}
			log(`${id} ${d.event} p${d.priority}${out?.skipped ? ` (${out.skipped})` : ""}`);
		} catch (e) {
			log(`${id} send failed: ${e?.name ?? "error"}`);
		}
	}

	/**
	 * T-131: start a card on every phone that gave a push-to-start token and has no card of this run. The record goes
	 * to disk before the push, so a restart (or a second look) never starts a second one. Again in the same run only
	 * when that card went away by itself (cap, iOS) and a new approval waits; never after the person swiped it away.
	 */
	async function startCards() {
		if (!canPush || runSince === null || starts.size === 0 || watching()) return;
		for (const st of [...starts.values()]) {
			if ([...regs.values()].some((r) => r.pcId === st.pcId)) continue;
			const cs = withoutStop(applyPrivacy(contentState(withRun(lastSummary), st.labels), st.privacy), st.noStop);
			if (!isActive(cs)) return;
			const rec = started.get(st.pcId);
			if (rec && rec.run === runSince && (rec.dismissed || !rec.gone || !cs.ask || rec.ask === cs.ask.id)) continue;
			const t = now();
			started.set(st.pcId, { run: runSince, at: t, ...(cs.ask ? { ask: cs.ask.id } : {}) });
			save();
			const payload = buildPayload(cs, { now: t, event: "start", attributes: st });
			try {
				let out = await send({ token: st.token, environment: st.environment, priority: 10, payload: forWorker(payload) });
				if (out?.status === 400 && !legacyRowsRule && cs.agents !== undefined) {
					legacyRowsRule = true; // T-320: a Worker from before T-320
					out = await send({ token: st.token, environment: st.environment, priority: 10, payload: forWorker(payload) });
				}
				if (out?.status === 400 && !legacyStepRule && cs.step !== undefined) {
					legacyStepRule = true; // T-228: a Worker from before T-228
					out = await send({ token: st.token, environment: st.environment, priority: 10, payload: forWorker(payload) });
				}
				if (out?.status === 400 && !legacyTextRule && cs.ask?.text !== undefined) {
					legacyTextRule = true; // D76: a Worker from before D76
					out = await send({ token: st.token, environment: st.environment, priority: 10, payload: forWorker(payload) });
				}
				if (out?.gone) {
					starts.delete(st.pcId);
					save();
				}
				log(`start ${out?.ok ? "sent" : `not sent${out?.skipped ? ` (${out.skipped})` : ` (${out?.status ?? "?"})`}`}`);
			} catch (e) {
				log(`start failed: ${e?.name ?? "error"}`);
			}
		}
	}

	/** One card's update token (the app's HTTP route, or the sealed channel after a push-to-start). */
	const register = (body, device) => {
		const id = body.activityId;
		const environment = body.environment === "sandbox" ? "sandbox" : "production";
		const startedAt = Number.isFinite(body.startedAt) && body.startedAt <= now() ? body.startedAt : now();
		if (!regs.has(id) && regs.size >= MAX_REGISTRATIONS) {
			// The oldest goes: iOS lets an app run only a few activities at once anyway.
			const [oldest] = regs.keys();
			const old = regs.get(oldest);
			if (old?.timer) clearTimer(old.timer);
			regs.delete(oldest);
		}
		const prev = regs.get(id);
		const pcId = PC_ID_RE.test(body.pcId ?? "") ? body.pcId : prev?.pcId;
		const st = pcId ? starts.get(pcId) : undefined;
		const labels = body.labels ? checkLabels(body.labels) : prev?.labels ?? st?.labels ?? checkLabels(null);
		// T-247: the level the phone sent with this card, else what it sent with its start token, else what it had.
		const privacy = "privacy" in body ? checkPrivacy(body.privacy) : prev?.privacy ?? st?.privacy;
		// T-217: the phone asks before a stop: its cards get no Stop. An app that does not say keeps what it had.
		const noStop = "confirmStop" in body ? body.confirmStop === true : prev?.noStop ?? st?.noStop ?? false;
		regs.set(id, {
			token: body.token,
			device,
			environment,
			labels,
			pcName: clean(body.pcName, 60) || prev?.pcName || st?.pcName || "",
			...(pcId ? { pcId } : {}),
			...(privacy ? { privacy } : {}),
			...(noStop ? { noStop: true } : {}),
			startedAt,
			// This computer's clock (startedAt is the phone's): failures from here on are this run's.
			since: prev?.since ?? now(),
			// The app started the activity with what it knew: count that as the last state shown.
			last: prev?.last ?? (body.contentState && typeof body.contentState === "object" ? contentState(body.contentState, labels) : null),
			lastSentAt: prev?.lastSentAt ?? null,
			sent: prev?.sent ?? [],
			timer: prev?.timer ?? null,
		});
		save();
		startTicker();
		log(`registered ${id}`);
	};
	const unregister = (id, reason) => {
		const reg = regs.get(id);
		if (reg?.timer) clearTimer(reg.timer);
		if (reg) cardGone(reg.pcId, reason);
		if (regs.delete(id) || reg) save();
	};

	return {
		/** A turn of a main session started (`kind` "start") or ended with that reason kind. */
		turn(sessionId, kind) {
			if (kind !== "start" && !DONE_REASONS.has(kind) && !FAILED_REASONS.has(kind)) return;
			failures.delete(sessionId);
			if (!FAILED_REASONS.has(kind)) return;
			failures.set(sessionId, now());
			if (failures.size > 64) failures.delete(failures.keys().next().value);
		},

		/** The agent's summary changed: `{ running, needsYou, failed?, thinking?, task?, session?, ask?, stop?, step?, sessions? }`. */
		update(summary) {
			lastSummary = summary ?? { running: 0, needsYou: 0 };
			const active = isActive(contentState(lastSummary));
			const fresh = active && !busy; // a quiet computer ended its cards: the next card starts its own list
			busy = active;
			// T-320: the rows: who runs or waits now, and the ones that finished during this run.
			if (lastSummary.sessions) {
				if (fresh) rows.clear();
				lastSummary = { ...lastSummary, rows: rows.update(lastSummary.sessions, (sid) => failures.has(sid)) };
			}
			// T-228: the Android progress cards (lib/progress-push.js), before a run that ended forgets when it began.
			const failedRun = runSince !== null && [...failures.values()].some((at) => at >= runSince);
			progress?.update(withRun(lastSummary), { failed: failedRun });
			if (active && runSince === null) {
				runSince = now();
				save();
			} else if (!active && runSince !== null && ![...regs.values()].some((r) => r.last && isActive(r.last))) {
				// The run is over (every card got its end first): the next one may start cards again.
				runSince = null;
				started.clear();
				save();
			}
			current = contentState(withRun(lastSummary));
			for (const [id, reg] of regs) {
				const next = cardFor(reg);
				// Quiet now and it was active: end the activity (priority 10, dismissed after a minute).
				const ending = !isActive(next) && reg.last !== null && isActive(reg.last);
				void push(id, reg, ending);
			}
			if (active) void startCards();
		},

		/**
		 * `POST /live-activity/token`: register `{activityId, token, ...}`, or `{activityId, token: null, reason?}` to
		 * forget; T-131: `{startToken, pcId, environment, pcName?, staleText?, labels?}` (push-to-start), or
		 * `{startToken: null, pcId}`.
		 */
		async handle(req, res, method) {
			if (method !== "POST") return sendError(res, 405, "method-not-allowed"), true;
			let body;
			try {
				body = JSON.parse(await readBody(req, 8 * 1024));
			} catch {
				return sendError(res, 400, "invalid-json"), true;
			}
			if (body && "startToken" in body) {
				if (typeof body.pcId !== "string" || !PC_ID_RE.test(body.pcId)) return sendError(res, 400, "invalid-pc-id"), true;
				if (body.startToken === null) {
					if (starts.delete(body.pcId)) save();
					return sendJson(res, 200, { ok: true }), true;
				}
				if (typeof body.startToken !== "string" || !TOKEN_RE.test(body.startToken)) return sendError(res, 400, "invalid-token"), true;
				if (!starts.has(body.pcId) && starts.size >= MAX_START_TOKENS) starts.delete([...starts.values()].sort((a, b) => a.at - b.at)[0].pcId);
				// One phone, one token: the same token under another id is that phone after a re-pair.
				for (const [k, s] of starts) if (s.token === body.startToken && k !== body.pcId) starts.delete(k);
				const privacy = checkPrivacy(body.privacy); // T-247
				const noStop = body.confirmStop === true; // T-217
				starts.set(body.pcId, { token: body.startToken, environment: body.environment === "sandbox" ? "sandbox" : "production", pcId: body.pcId, pcName: clean(body.pcName, 60), staleText: clean(body.staleText, 120), labels: checkLabels(body.labels), device: deviceOf(req), at: now(), ...(privacy ? { privacy } : {}), ...(noStop ? { noStop: true } : {}) });
				// The phone's level or Stop choice changed: its cards on this computer follow at once (their next push).
				for (const reg of regs.values()) {
					if (reg.pcId !== body.pcId) continue;
					if (privacy) reg.privacy = privacy;
					else delete reg.privacy;
					if (noStop) reg.noStop = true;
					else delete reg.noStop;
				}
				save();
				log("start token registered");
				if (runSince !== null) void startCards();
				return sendJson(res, 200, { ok: true, push: canPush, start: canPush }), true;
			}
			const id = body?.activityId;
			if (typeof id !== "string" || !ID_RE.test(id)) return sendError(res, 400, "invalid-activity-id"), true;
			if (body.token === null) {
				unregister(id, body.reason);
				return sendJson(res, 200, { ok: true }), true;
			}
			if (typeof body.token !== "string" || !TOKEN_RE.test(body.token)) return sendError(res, 400, "invalid-token"), true;
			register(body, deviceOf(req));
			return sendJson(res, 200, { ok: true, push: canPush, budget: { p10PerHour: P10_PER_HOUR, perHour: ALL_PER_HOUR, minGapMs: MIN_GAP_MS } }), true;
		},

		/**
		 * T-131: a card's token or end that came over the sealed answer channel (lib/phone-push.js, `type: "activity"`),
		 * from the phone that registered [device]: `{ id, decision: "token" | "end", token?, environment?, pcId?, reason? }`.
		 */
		activityFromPhone(a, device) {
			if (!a || !ID_RE.test(a.id ?? "")) return false;
			if (a.decision === "end") return unregister(a.id, a.reason), true;
			if (typeof a.token !== "string" || !TOKEN_RE.test(a.token)) return false;
			register({ activityId: a.id, token: a.token, environment: a.environment, pcId: a.pcId, startedAt: a.startedAt }, device ?? null);
			// The first update right away: the card was started with what we knew a moment ago.
			const reg = regs.get(a.id);
			if (reg) void push(a.id, reg);
			return true;
		},

		/** Forget one paired device's tokens; with `unattributed` (a revoke) also those of no known device. */
		forget(device, { unattributed = false } = {}) {
			let changed = false;
			for (const [id, reg] of regs) {
				if (reg.device !== device && !(unattributed && !reg.device)) continue;
				if (reg.timer) clearTimer(reg.timer);
				changed = regs.delete(id) || changed;
			}
			for (const [k, s] of starts) if (s.device === device || (unattributed && !s.device)) changed = starts.delete(k) || changed;
			if (changed) save();
		},

		/** For tests and diagnostics. */
		get size() {
			return regs.size;
		},
		get startTokens() {
			return starts.size;
		},
		get current() {
			return current;
		},
		/** T-131: the run's start record (tests). */
		startedFor: (pcId) => started.get(pcId),

		/** What the keepalive timer does; exported for tests. */
		tick() {
			for (const [id, reg] of regs) if (!reg.timer) void push(id, reg);
		},

		close() {
			if (ticker) clearInterval(ticker);
			ticker = null;
			for (const reg of regs.values()) if (reg.timer) clearTimer(reg.timer);
			regs.clear();
		},
	};
}


/**
 * The plugin's side in one call (lib/index.js): the service, the agent summary it pushes, and the 5 s look
 * (approvals and questions come and go without an agent status change) while a token is registered.
 * `refresh()` on every agent status change; `sessionEvent()` on every session event; `close()` on shutdown.
 *
 * @param {object} o
 * @param {object} o.ctx            the plugin context (`ctx.get("agents")`, `ctx.logger`)
 * @param {object} o.config         the plugin config (`liveActivityPush.endpoint`)
 * @param {(agent: object) => string} o.agentSessionId
 * @param {(session: object) => string} o.sessionTitleOf
 * @param {() => Array<{rpcId?: unknown, sessionId?: string}>} o.pending  pending approvals and questions (one entry per phone)
 * @param {(entry: object) => object|undefined} [o.askFrame]  T-131: a pending DSH approval's `approval/requested` frame
 * @param {() => object|null} [o.hub]  T-131: the Agent Hub (its sessions' running turns and approvals count too)
 * @param {(sessionId: string) => Promise<unknown>} [o.stopSession]  T-131: stop a DSH session's turn (`session.cancel`)
 * @param {{ markAllowOnlyInApp?: (id: string) => void }} [o.phonePush]  T-131: View / Deny-only approvals
 * @param {string|null} [o.dir]     T-131: where the start record and the cards are kept
 * @param {() => boolean} [o.watching]  T-131: the app is in the foreground
 * @param {(agent: object) => Array<{content: string, status: string}>|null} [o.todosOf]  T-228: a DSH session's todo list
 */
export function attachLiveActivity({ ctx, config, agentSessionId, sessionTitleOf, pending, send, now, every = 5_000, deviceOf, askFrame = () => undefined, hub = () => null, stopSession = async () => {}, phonePush = null, dir = null, watching, todosOf = () => null, screenProgress = () => undefined }) {
	// T-228: Android phones that take progress cards (sealed notifications through phonePush).
	const progress = phonePush?.progressTargets ? createProgressPush({ phonePush, pcName: () => phonePush.pcName?.() ?? "", now, watching, logger: ctx?.logger ?? {} }) : null;
	const endpoint = liveActivityEndpoint(config);
	const service = createLiveActivity({ send: send ?? createWorkerSender({ endpoint }), canPush: workerBase(endpoint) !== null, now, logger: ctx?.logger ?? {}, deviceOf, dir, watching, progress });
	const showTitles = config?.liveActivityPush?.titles === true;
	/** T-131: DSH session id → how many turns it started in this process (the Stop button names one turn). */
	const turns = new Map();
	const dshStep = (sid) => `t${turns.get(sid) ?? 0}`;
	const hubSessions = () => {
		try {
			const s = hub?.()?.sessions;
			return s && typeof s.values === "function" ? [...s.values()] : [];
		} catch {
			return [];
		}
	};
	const summary = () => {
		let running = 0, task, session, stop, step;
		/** T-320: one entry per agent session that runs or waits, by session id. */
		const sessions = new Map();
		const stepNumbers = (s) => (s ? { step: { n: s.n, of: s.of, done: s.done } } : {});
		const plan = (read) => {
			try {
				return stepOf(read());
			} catch {
				return undefined;
			}
		};
		for (const a of ctx.get("agents")?.list?.() ?? []) {
			if (!(a?.status === "running" || a?.status === "busy") || a?.session?.header?.origin === "subagent") continue;
			running++;
			const sid = agentSessionId(a);
			const title = showTitles ? sessionTitleOf(a.session) : undefined;
			sessions.set(sid, { sid, agent: "DSH", state: "running", ...(title ? { title } : {}), ...stepNumbers(plan(() => todosOf(a))) });
			if (!session) {
				session = agentSessionId(a);
				// T-84: the title is free text the user wrote; it travels to Apple in clear (an activity update cannot be
				// sealed), so it is sent only when the owner turns `liveActivityPush.titles` on.
				task = showTitles ? sessionTitleOf(a.session) : undefined;
				stop = dshStep(session);
				step = plan(() => todosOf(a)); // T-228
			}
		}
		// T-131: the Agent Hub's main sessions (every agent counts, D72), and their approvals and questions.
		const hubbed = hubSessions();
		for (const s of hubbed) {
			if (!s?.turnRunning || s.parentId) continue;
			running++;
			const hubTitle = showTitles && typeof s.title === "string" && s.title ? s.title : undefined;
			sessions.set(s.id, { sid: s.id, agent: agentName(s.agentId), state: "running", ...(hubTitle ? { title: hubTitle } : {}), ...stepNumbers(plan(() => s.todos)) });
			if (!session) {
				session = s.id;
				task = showTitles && typeof s.title === "string" && s.title ? s.title : undefined;
				stop = `t${s.turn ?? 0}`;
				step = plan(() => s.todos); // T-228: the agent's ACP plan (lib/acp/hub.js)
			}
		}
		// T-198: an agent without a plan that is working the phone's screen: its steps so far.
		if (!step && session) {
			try {
				step = screenStepOf(screenProgress(session));
			} catch {
				step = undefined;
			}
			const own = sessions.get(session);
			if (step && own && !own.step) Object.assign(own, stepNumbers(step));
		}
		// The same approval or question goes to every connected phone: count it once.
		const waiting = new Map();
		for (const e of pending()) {
			if (waiting.has(e?.rpcId)) continue;
			// The frame is kept, and the answer is looked up, by the id the phone knows (`phoneId`); DSH's event id differs.
			const id = e?.phoneId ?? e?.rpcId;
			const frame = typeof id === "string" ? askFrame({ ...e, rpcId: id }) ?? askFrame(e) : undefined;
			waiting.set(e?.rpcId, { id, sessionId: e?.sessionId, ...(frame ? { frame } : {}), ...(Array.isArray(e?.questions) ? { question: true } : {}), agent: "DSH" });
		}
		for (const s of hubbed) {
			for (const [id, p] of s?.approvals ?? []) waiting.set(`hub:${id}`, { id, sessionId: s.id, frame: p?.frame, agent: agentName(s.agentId), ...(/^acp:dsh:discussion-/.test(s.id ?? "") ? { discussion: true } : {}) });
			for (const [id] of s?.questions ?? []) waiting.set(`hubq:${id}`, { id, sessionId: s.id, question: true });
		}
		const needsYou = waiting.size;
		// A tap opens the one conversation that waits; with several, none, so the app shows its inbox.
		if (needsYou === 1) session = [...waiting.values()][0].sessionId || session;
		else if (needsYou > 1) session = undefined;
		const pendingList = [...waiting.values()];
		const ask = cardAsk(pendingList);
		// T-320: a waiting row per session; approvals before questions, so the row the buttons act on is the first one.
		let first = true;
		for (const w of [...pendingList.filter((x) => !x.question), ...pendingList.filter((x) => x.question)]) {
			const key = w.sessionId || w.id;
			const row = sessions.get(key) ?? { sid: key, side: true, agent: w.agent ?? agentName(hubbed.find((s) => s.id === w.sessionId)?.agentId ?? "DSH") };
			if (row.state === "waiting") continue;
			const own = cardAsk([w]);
			sessions.set(key, { ...row, state: "waiting", ...(own ? { kind: own.kind, risk: own.risk, ...(own.text ? { text: own.text } : {}) } : {}), ...(own && first ? { first: true } : {}) });
			if (own) first = false;
		}
		// The computer refuses an Allow from outside the app for what the card offers only View / Deny.
		if (ask?.view) phonePush?.markAllowOnlyInApp?.(ask.id);
		return { running, needsYou, task, session, sessions: [...sessions.values()], ...(ask ? { ask } : {}), ...(stop && running === 1 && needsYou === 0 ? { stop } : {}), ...(step && running === 1 ? { step } : {}) };
	};
	const refresh = () => {
		if (service.size === 0 && service.startTokens === 0 && !progress?.active) return;
		try {
			service.update(summary());
		} catch {
			// A summary that can't be read this time is retried on the next look.
		}
	};
	const timer = every ? setInterval(refresh, every) : null;
	timer?.unref?.();
	return {
		handle: (req, res, method) => service.handle(req, res, method),
		forget: (device, options) => service.forget(device, options),
		refresh,
		summary,
		sessionEvent(session, event) {
			if (session?.header?.origin === "subagent") return;
			if (event?.type === "turn/start") {
				if (typeof session?.id === "string") {
					const n = (turns.get(session.id) ?? 0) + 1;
					turns.delete(session.id);
					turns.set(session.id, n);
					if (turns.size > 256) turns.delete(turns.keys().next().value);
				}
				service.turn(session?.id, "start");
				refresh(); // T-131: a turn that starts starts the card within seconds
			} else if (event?.type === "turn/end") service.turn(session?.id, event.data?.reason?.kind);
		},
		/**
		 * T-131: a card button that came over the sealed channel (lib/phone-push.js attachPushAnswers): a card's token or
		 * end (`type: "activity"`), or Stop (`type: "stop"`, `id` the session, `step` the turn the card showed). Stop
		 * acts only when that very turn still runs. Returns whether something was done.
		 */
		answer(a, device) {
			if (a?.type === "activity") return service.activityFromPhone(a, device);
			if (a?.type !== "stop" || typeof a.id !== "string" || typeof a.step !== "string") return false;
			const s = hubSessions().find((x) => x?.id === a.id);
			if (s) return Boolean(s.turnRunning && `t${s.turn ?? 0}` === a.step && hub?.()?.stopFromPush?.(a.id, s.turn) === true);
			const runningDsh = (ctx.get("agents")?.list?.() ?? []).some((x) => (x?.status === "running" || x?.status === "busy") && agentSessionId(x) === a.id);
			if (!runningDsh || dshStep(a.id) !== a.step) return false;
			void Promise.resolve().then(() => stopSession(a.id)).catch(() => {});
			return true;
		},
		get size() {
			return service.size;
		},
		close() {
			if (timer) clearInterval(timer);
			service.close();
			progress?.close();
		},
	};
}
