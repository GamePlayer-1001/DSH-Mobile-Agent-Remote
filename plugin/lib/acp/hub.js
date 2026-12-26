/**
 * Agent Hub sessions (T-90, plan §5.13): the phone drives a coding agent's session over ACP, and sees it in the
 * frames it already parses.
 *
 * Rules, all measured on the Claude and Codex adapters (docs/research/acp/findings.zh-CN.md):
 *   - One agent process per active session. It ends after `idleMs` with no turn running, when the phone hands the
 *     session back to the computer (`release`: Codex frees a session only when its process exits, §5), when the
 *     agent's "connect" switch goes off, or when the device that started it is revoked (lib/acp/processes.js).
 *   - An explicit permission mode on every new session: Claude `default`, Codex `workspace-write`. Their defaults
 *     (`auto`, `agent`) never ask the phone (§3). The phone may switch only to the modes in `PHONE_MODES` (an
 *     allow-list of modes that ask it); an agent without an entry keeps its mode.
 *   - A computer device (a host of a team discussion) is read-only for now (D23, T-89): it may list and read, never
 *     create, send, answer, configure, cancel or release.
 *   - Every process is in the process table from the moment it is spawned (lib/acp/processes.js), so a switch-off or
 *     a revoke during a session's start ends it; the switch and the pairing are checked again before the session is
 *     registered.
 *   - Frames: ACP updates become the existing `session/event` (turn/start, user/message, assistant/chunk,
 *     assistant/message, tool/call, tool/result, todo/write, turn/end) and `mobile/frame` (approval/requested |
 *     resolved, question/requested | resolved) frames; the only additions are optional fields: `agent`, approval
 *     `options[]` and `configOptions`. An old app ignores them.
 *   - Approvals are answered by option `kind` (`optionId`s differ per agent) and each option's `name` is passed on
 *     verbatim. A cancel answers every pending approval with `cancelled` (the ACP spec requires it).
 *   - History is read live from the agent (`session/list`, `session/load`) and kept only in memory while the session
 *     is active; nothing about a conversation is written to disk or to the log (rule 5). Ids are `acp:<agent>:<id>`.
 *   - Images (an `image` block, Codex's `resource_link` to a local file, Codex's `[@image](data:…)` replay text)
 *     become attachments served by the existing `/attachment` route; a local path goes through the protected-path
 *     checks of the file routes (lib/protected-paths.js).
 *   - A session in use elsewhere (Codex `thread_active_writer`) is reported (409 `agent-session-busy` and an
 *     `agent/status` frame with `status: "busy"`), never forced.
 */
import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sendJson } from "../http-util.js";
import { MAX_IMAGES_HARD, MAX_MESSAGE_IMAGE_BYTES, totalImageBytes } from "../image-limits.js";
import { logAttachmentFailure, sendAttachment } from "../attachment-serve.js";
import { AcpClient, isAuthError } from "./client.js";
import { AGENT_ID, DSH_AGENT_ID } from "./switches.js";
import { isDshSessionId } from "./dsh-source.js"; // T-356
import { createTeamBridge, hintFor, stripHint, titleOf, toolText, toolsFor } from "./team.js";
import { isProtectedFile, isProtectedPath, isStillAt, realPathOf } from "../protected-paths.js";
import { filesOfToolCall, MAX_FILES } from "../turn-result.js";
import { approvalPreview, classifyApproval } from "../approval-risk.js";
import { approvalExtras } from "../approval-diff.js"; // T-229
import { cleanAgentCommands } from "../skill-catalog.js";
import { folderFileMentions, resourceLinksFor } from "../file-mentions.js";
import { searchCode, searchParamsOf } from "../code-search.js";
import { buildConversationReferences, formatConversationReference, messagesOfHubEvents, parseConversationRefs } from "../conversation-mentions.js";
import { SIDE_QUESTION_NOTE, answerAfterQuestion, sideQuestionForks } from "../side-question.js";
import { APPROVE_TEXT, LOCAL_PLAN_OPTIONS, planOfPermission, planOfToolCall, planReplyText } from "./plan-review.js";
import { isFullAutoMode, READ_ONLY_MODES } from "./permission-levels.js"; // T-241
import { usageLimitOf } from "./usage-limit.js"; // T-309 rule 5
import { buildHandoffContext, eventsBeforeTurn, handoffBudget, historyPage } from "./handoff-context.js"; // T-310, T-311
import { createHandoffStore } from "./handoff-store.js"; // T-356
import { createSendQueue } from "./send-queue.js"; // T-400
import { boardLine, briefForMessage, delegationPrompt, displayOf, fromAgent, phoneBlocks, quoteMarkers } from "./briefs.js"; // T-373, T-375

/** The mode a new session gets, per agent; agents without a known ask-mode keep theirs. */
const ASK_MODES = Object.freeze({ "claude-acp": "default", "codex-acp": "workspace-write" });
/**
 * The modes the phone may set without more, per agent: those that ask the phone before acting (findings §1, §3).
 * T-241 (D87): each agent's full-auto mode may also be set, only on a live session with `confirmFullAuto: true`
 * (lib/acp/permission-levels.js, the config route below); it is never a new session's mode nor remembered. Claude's
 * `auto`, `acceptEdits`, `bypassPermissions` and Codex's `agent`, `agent-full-access` act without asking, so they are
 * not here; nor is any mode of an agent we have not measured. Antigravity (T-133, measured 2026-12-04 with `agy acp`
 * 1.5.19): `default` and `plan` both asked before a command (even `ls`) and before an edit; `accept-edits` and `auto`
 * act without asking.
 */
export const PHONE_MODES = Object.freeze({ "claude-acp": Object.freeze(["default", "plan"]), "codex-acp": Object.freeze(["read-only", "workspace-write"]), "antigravity-acp": Object.freeze(["default", "plan"]) });
/** T-380: an outside connection (lib/acp/outside.js) never runs a command unasked: Codex's "Auto in project" is not for it, and it starts read-only. */
const OUTSIDE_NOT = Object.freeze({ "codex-acp": "workspace-write" });
const OUTSIDE_START = Object.freeze({ "codex-acp": "read-only" });
export const phoneMayUseMode = (agentId, mode) => typeof mode === "string" && Object.hasOwn(PHONE_MODES, agentId) && PHONE_MODES[agentId].includes(mode);

const ACP_ID = new RegExp(`^acp:(${AGENT_ID.source.slice(1, -1)}):([^\\s]{1,300})$`, "i");
const hubSessionId = (agentId, id) => `acp:${agentId}:${id}`;
export function parseHubSessionId(s) {
	const m = ACP_ID.exec(String(s ?? ""));
	return m ? { agentId: m[1], id: m[2] } : null;
}

/** T-229: an ACP tool call's `diff` content items (`{ type: "diff", path, oldText?, newText }`), or null. */
const diffItems = (content) => {
	const d = Array.isArray(content) ? content.filter((c) => c?.type === "diff" && typeof c.path === "string") : [];
	return d.length ? d.slice(0, 50) : null;
};
/**
 * T-309 rule 7: may [value] be sent for config option [opt]? Only one the agent listed (select options, flat or
 * grouped), or a boolean for a boolean option. An option that lists no values takes none from the phone; a "Default"
 * placeholder or an empty id reaches the agent only if the agent itself listed it.
 */
export function configValueOffered(opt, value) {
	if (opt?.type === "boolean") return typeof value === "boolean";
	if (typeof value !== "string" || value === "") return false;
	const values = (Array.isArray(opt?.options) ? opt.options : []).flatMap((x) => (Array.isArray(x?.options) ? x.options : [x])).map((x) => x?.value);
	return values.includes(value);
}
/** ACP permission option kinds; any other `kind` in a respond body is the app's request kind ("approval"). */
const OPTION_KINDS = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);

const MAX_EVENTS = 2000; // per active session, in memory
const MAX_IMPORT_EVENTS = 40_000; // T-337: a history read for an import, dropped right after
const MAX_ATTACHMENTS = 64;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Agent processes the Hub runs at once (sessions and short-lived reads); more is 429 (audit F9). */
const MAX_PROCESSES = 8;
/**
 * The longest one turn may run (audit 12-02). Without a ceiling a hung agent held its process slot, and a delegated
 * child its `maxDelegations` slot, for ever: the idle timer waits while a turn runs. 4 hours is far above any turn
 * seen in use (long Claude / Codex tasks run tens of minutes, and the time a card waits for the phone counts too, so
 * a user away for lunch is not cut off), and still frees a stuck slot the same day. At the ceiling the turn is
 * cancelled (`session/cancel`, pending cards `cancelled`); an agent that has not stopped `TURN_CANCEL_GRACE_MS` later is
 * ended (`turn-timeout`). The turn ends with reason `timeout`.
 */
const MAX_TURN_MS = 4 * 60 * 60_000;
const TURN_CANCEL_GRACE_MS = 30_000;
/** T-356: a session that took work over waits this long for the user's first message before its process ends. */
const HELD_MS = 24 * 60 * 60_000;
/** ... and is listed this long, although the agent itself lists no unused session. */
const HELD_LIST_MS = 7 * HELD_MS;
const RECENT_READS = 4;
const RECENT_READ_MS = 10 * 60_000;
const clamp = (s, n) => (typeof s === "string" ? (s.length > n ? s.slice(0, n) : s) : "");
const HANDOFF_CONTEXT = "[dsh-acp-handoff]";
const displayText = (text) => {
	const marker = text.indexOf(HANDOFF_CONTEXT);
	return displayOf(marker < 0 ? text : text.slice(0, marker).trimEnd()); // T-373, T-375
};
/** The most of a message / reasoning / tool output kept while it streams: what its frame carries (audit F10). */
const MAX_TEXT = 20000;
/** A delegated task longer than this is refused (the MCP bridge takes 256 KiB a line). */
const MAX_TASK = 100_000;
/**
 * Delegation limits per parent session (T-93), enforced here on the computer; no route or setting raises them.
 * Each `team_delegate` call that passes the checks puts a card on the phone, so without a limit an agent in a loop
 * could ask without end: a refusal returns at once and the agent may simply call again.
 *   MAX_PENDING_DELEGATIONS   cards one session may have waiting at once. One: a card is a decision the user must read,
 *                             and a second one while the first waits only adds noise (audit 2026-11-29 already
 *                             settled on one; kept, not loosened).
 *   MAX_DELEGATIONS_PER_HOUR  cards one session may raise in a sliding hour. 30: an honest plan rarely hands off
 *                             more than a few subtasks an hour (the most at once is `maxDelegations`, 2 by default),
 *                             so 30 is far above real use and still turns a runaway loop into a short burst.
 * Over either limit the call is refused with a tool error and nothing reaches the phone or the board. A refused card
 * (or a cancelled one) frees the pending slot but still counts in the hour; ending the session (stop-tree) ends both.
 */
export const MAX_PENDING_DELEGATIONS = 1;
/**
 * The longest one `team_delegate` or `team_wait` call waits before it answers "not ready yet, call team_wait" (T-93
 * rest, measured 2026-12-04, docs/research/acp/delegation-timeout-2026-12-04.md): Codex 0.172 ends an MCP tool call
 * after exactly 300 s ("timed out awaiting tools/call after 300s"; the injected server cannot set
 * `tool_timeout_sec`), and MCP progress notifications do not extend it. A phone approval plus a whole child turn often
 * takes longer, and an answer that came after the cut was lost while the agent had moved on. 240 s leaves a minute of
 * margin, and a long task costs one more `team_wait` round trip every 4 minutes. The sub-session's slot is not tied
 * to the call: it is freed when the sub-session ends, and its answer waits for `team_wait` until the parent ends.
 */
export const DELEGATE_WAIT_MS = 240_000;
/** Finished, not yet fetched delegation answers one parent session keeps (the oldest go first). */
const MAX_KEPT_ANSWERS = 8;
export const MAX_DELEGATIONS_PER_HOUR = 30;
export const DELEGATION_WINDOW_MS = 60 * 60_000;
/** End reasons that mean "the computer's switches took this agent out" (T-89): its task waits for another. */
const SWITCHED_OFF = new Set(["roundtable-off", "connect-off"]);
/** JSON for an HTTP header: an agent's file name may hold any character, a header only Latin-1. */
const grow = (cur, add) => (cur.length >= MAX_TEXT ? cur : clamp(cur + add, MAX_TEXT));
/** All images of one session together (base64 characters); the oldest go first (audit F10). */
const ATTACHMENT_BUDGET = 200 * 1024 * 1024;
/**
 * All images of all sessions and recent reads together (audit 12-02): 200 MB × (8 live + 4 recent reads) could reach
 * about 2.4 GB. Over it, images go from the recent reads first (oldest read first), then from the session holding the
 * most; the image just added is always kept.
 */
const ATTACHMENT_TOTAL = 400 * 1024 * 1024;
/** base64 of MAX_ATTACHMENT_BYTES. */
const MAX_IMAGE_B64 = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 4;

/** What the phone can answer to a delegation (T-93): once, or not. No "always allow" in this version. */
const DELEGATE_OPTIONS = Object.freeze([Object.freeze({ optionId: "delegate", kind: "allow_once", name: "Delegate" }), Object.freeze({ optionId: "keep", kind: "reject_once", name: "Don't delegate" })]);
/** Is `child` the folder `parent` or inside it? */
const inside = (parent, child) => {
	const r = relative(parent, child);
	return r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};

/** Bind the approval to the directory shown on the phone, including its identity if the path is replaced. */
function delegationDirectory(parent, requested) {
	if (typeof requested !== "string" || !isAbsolute(requested)) return null;
	const directoryId = (path) => {
		const st = statSync(path, { bigint: true });
		if (!st.isDirectory()) throw new Error("not a directory");
		return `${st.dev}:${st.ino}`;
	};
	try {
		const root = realpathSync(parent);
		const cwd = realpathSync(requested);
		if (!inside(root, cwd) || isProtectedPath(cwd)) return null;
		const rootId = directoryId(root);
		const cwdId = directoryId(cwd);
		return {
			cwd,
			confirm() {
				if (realpathSync(parent) !== root || realpathSync(requested) !== cwd ||
					directoryId(root) !== rootId || directoryId(cwd) !== cwdId || isProtectedPath(cwd)) {
					throw Object.assign(new Error("delegation folder changed"), { code: "cwd-changed" });
				}
			},
		};
	} catch {
		return null;
	}
}

/** Is this ACP error Codex's "session in use by another client"? (findings §5) */
export const isBusyError = (err) => err?.data?.reason === "thread_active_writer" || /in use by another|active writer/i.test(String(err?.message ?? ""));

/** Map an ACP option kind to the outcome word the existing approval frames use. */
export const outcomeOfKind = (kind) => (kind === "allow_once" ? "allowed-once" : kind === "allow_always" ? "allowed-always" : typeof kind === "string" && kind.startsWith("reject") ? "rejected" : "cancelled");

/** Text of ACP content blocks / tool-call content, images aside. */
function textOf(content) {
	const out = [];
	for (const c of Array.isArray(content) ? content : [content]) {
		if (!c || typeof c !== "object") continue;
		if (c.type === "text" && typeof c.text === "string") out.push(c.text);
		else if (c.type === "content") out.push(textOf(c.content));
		else if (c.type === "diff" && typeof c.path === "string") out.push(`(diff) ${c.path}`);
		else if (c.type === "resource" && typeof c.resource?.text === "string") out.push(c.resource.text);
	}
	return out.filter(Boolean).join("\n");
}

/** Codex replays a user's image as text: `[@image](data:image/png;base64,…)` (findings §4). */
const DATA_IMAGE = /\[@image\]\(data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)\)/gi;

/**
 * Elicitation (form mode) → the app's question shape (`questions[]`, answered by `answers[]` of selected labels or
 * a custom text), and back.
 */
export function questionsOfSchema(message, schema) {
	const props = schema?.properties && typeof schema.properties === "object" ? schema.properties : {};
	return Object.entries(props).slice(0, 10).map(([id, p]) => {
		const labels = Array.isArray(p?.enum) ? p.enum.map(String) : Array.isArray(p?.oneOf) ? p.oneOf.map((o) => String(o?.const ?? "")) : p?.type === "boolean" ? ["true", "false"] : [];
		return {
			id,
			header: clamp(message, 200),
			question: clamp(String(p?.title ?? p?.description ?? id), 500),
			options: labels.slice(0, 20).map((label) => ({ label })),
			multiSelect: p?.type === "array",
			...(labels.length === 0 ? { freeText: true } : {}),
		};
	});
}
export function contentOfAnswers(schema, answers) {
	const props = schema?.properties ?? {};
	const out = {};
	for (const a of Array.isArray(answers) ? answers : []) {
		if (!a || typeof a.id !== "string" || !Object.hasOwn(props, a.id)) continue;
		const p = props[a.id];
		const raw = Array.isArray(a.selected) && a.selected.length > 0 ? (p?.type === "array" ? a.selected.map(String) : String(a.selected[0])) : typeof a.custom === "string" ? a.custom : undefined;
		if (raw === undefined) continue;
		if (p?.type === "boolean") out[a.id] = raw === "true";
		else if (p?.type === "number" || p?.type === "integer") out[a.id] = Number(raw);
		else out[a.id] = raw;
	}
	return out;
}

/**
 * @param {{ catalog, processes, canSee:(kind,agentId)=>boolean, isPaired?:(device)=>boolean, broadcastAgent:(agentId, frame)=>void,
 *   broadcastPhones?:(frame)=>void, readJson, error, idleMs?:number, logger?, clientFactory?:(spec)=>AcpClient, now?:()=>number,
 *   maxProcesses?:number, attachmentBudget?:number, team?:{ board:import("./team.js").TeamBoard, maxDelegations?:number, delegationsPerHour?:number, now?:()=>number } }} deps
 * `team` (T-93, lib/acp/team.js): every session gets the `dsh-team` MCP server; without it, sessions get none (T-90).
 */
export function createSessionHub({ catalog, processes, canSee, isPaired = () => true, canOpenCwd = () => true, broadcastAgent, broadcastPhones = () => {}, readJson, error, idleMs = 15 * 60_000, turnMs = MAX_TURN_MS, logger, clientFactory, now = Date.now, maxProcesses = MAX_PROCESSES, attachmentBudget = ATTACHMENT_BUDGET, attachmentTotal = ATTACHMENT_TOTAL, team = null, respondDiscussion, turnResults, configCache = null, choices = null, onAsk = null, onTurnUsage = null, onSettled = null, thumbs = () => true, dshConversation = null, dshSource = null, onTurnEvent = null, onUsageLimit = null, handoffTokens, acpV2 = false, checkpoints = null, launchEnv = null, handoffs = createHandoffStore(null), notifyTool = null, phoneTools = null, receipts = () => null }) {
	const sessions = new Map(); // hub session id -> state
	const opening = new Map(); // hub session id -> Promise (a load in progress)
	// The last few histories read without opening the session (their process ended at once, audit F9): kept in memory
	// only, so that their images can still be fetched by `/attachment` for a while.
	const recentReads = new Map(); // hub session id -> { s, at }
	// T-167: each agent's last `available_commands_update` per folder (agent + "\n" + cwd), for its skill list.
	const agentCommands = new Map();
	const reading = new Map(); // device kind + hub session id -> Promise (a history read in progress)
	const readingStates = new Set(); // the states those reads are filling (their images count in the total)
	let computerReads = 0; // short reads (history, session list) paired computers have in progress (at most one)
	const endedSources = new Map();
	let stopped = false;
	let approvalSeq = 0;
	const warn = (m) => logger?.warn?.(`mobile-remote: agent hub: ${m}`);
	// T-313: ACP v2 only when the computer switched it on (`agentHub.acpV2`); see lib/acp/client.js.
	const makeClient = clientFactory ?? ((spec) => new AcpClient(spec, { clientInfo: { name: "dsh-mobile-remote", version: "1" }, ...(acpV2 ? { maxProtocolVersion: 2 } : {}) }));

	// ── frames ──
	const emit = (s, type, data) => {
		const event = { seq: ++s.seq, type, data, time: now() };
		s.events.push(event);
		const cap = s.importing ? MAX_IMPORT_EVENTS : MAX_EVENTS; // T-337: an import reads the whole conversation
		if (s.events.length > cap) s.events.splice(0, s.events.length - cap);
		if (!s.replaying) toAgent(s, { type: "session/event", sessionId: s.id, agent: s.agentId, event });
		// T-333: the turns a restart may cut off. Not once the hub stops: ending then is exactly what is remembered.
		if (!s.replaying && !stopped) onTurnEvent?.(s, event);
		return event;
	};
	// After a switch-off or a revoke the agent is no longer visible, but the phones must still hear that its cards are
	// settled and its session ended: those last frames (ids and outcomes only) go to phones directly.
	// A delegated session names its parent (T-93), to the devices that may see the parent's agent.
	const withParent = (s, f) => (s.parentId ? (kind) => (canSee(kind, parseHubSessionId(s.parentId)?.agentId) ? { ...f, parentSessionId: s.parentId } : f) : f);
	const toAgent = (s, f) => {
		const g = withParent(s, f);
		return s.farewell ? broadcastPhones(typeof g === "function" ? g("phone") : g) : broadcastAgent(s.agentId, g);
	};
	const status = (s, st, extra = {}) => toAgent(s, { type: "agent/status", sessionId: s.id, agent: s.agentId, status: st, ...extra });
	const mobileFrame = (s, f) => ({ type: "mobile/frame", frame: { ...f, sessionId: s.id, agent: s.agentId, ...(s.collab ? { groupId: s.collab.groupId, seatId: s.collab.seatId } : {}) } }); // T-390: a 协同 seat's cards say whose
	const frame = (s, f) => toAgent(s, mobileFrame(s, f));
	const sendQueue = createSendQueue({ publish: toAgent, deliver: (s, m) => deliver(s, m.text, m.images, m.refs, m.brief), stop: (s) => cancelTurn(s) }); // T-400
	/** A card that waits for the phone: kept with its pending entry, so a reconnecting stream gets it again. */
	const request = (s, pending, id, entry, f) => {
		pending.set(id, { ...entry, frame: f });
		frame(s, f);
		// The phone may be locked or the app in the background: the plugin's lock-screen push, as for DSH approvals
		// (audit 2026-12-01: a Hub approval or question reached only an open stream).
		if (!s.replaying && onAsk) {
			try {
				onAsk({ sessionId: s.id, agent: s.agentId, title: s.title, kind: pending === s.approvals ? "approval" : "question", id, toolName: f.toolName, risk: f.risk, hasOptions: Array.isArray(f.options) && f.options.length > 0, delegation: Boolean(f.delegate), ...(f.plan ? { plan: true } : {}), ...(f.preview ? { preview: f.preview } : {}), isPending: () => pending.has(id) });
			} catch (err) {
				logger?.warn?.(`agent-hub: lock-screen push for ${id} failed: ${err?.message ?? err}`);
			}
		}
	};
	/** Every unsettled card a device of this kind may see, oldest first per session, shaped as when it was live. */
	function pendingFrames(kind) {
		return [...sessions.values()].filter((s) => canSee(kind, s.agentId)).flatMap((s) =>
			[...s.approvals.values(), ...s.questions.values()].map((p) => {
				const g = withParent(s, mobileFrame(s, p.frame));
				return typeof g === "function" ? g(kind) : g;
			}).concat(sendQueue.frames(s)));
	}

	/** Keep an image in memory for `/attachment`; returns its meta for the frames. */
	function addAttachment(s, att) {
		const id = `a${(++s.attachmentSeq).toString(36)}`;
		s.attachments.set(id, att);
		s.attachmentBytes += att.data?.length ?? 0;
		while (s.attachments.size > MAX_ATTACHMENTS || (s.attachmentBytes > attachmentBudget && s.attachments.size > 1)) dropOldest(s);
		trimAttachments(s, id);
		return { attachmentId: id, mediaType: att.mediaType, ...(att.name ? { name: att.name } : {}) };
	}
	function dropOldest(s) {
		const oldest = s.attachments.keys().next().value;
		s.attachmentBytes -= s.attachments.get(oldest).data?.length ?? 0;
		s.attachments.delete(oldest);
	}
	/** Keep every session's and recent read's images together under `attachmentTotal`; `keepId` of `keep` stays. */
	function trimAttachments(keep, keepId) {
		const recent = [...recentReads.values()].map((r) => r.s);
		const held = new Set([...recent, ...readingStates, ...sessions.values(), keep]);
		let total = 0;
		for (const x of held) total += x.attachmentBytes;
		const droppable = (x) => x.attachments.size > (x === keep && x.attachments.has(keepId) ? 1 : 0) && x.attachmentBytes > 0;
		while (total > attachmentTotal) {
			const victim = recent.find(droppable) ?? [...held].filter(droppable).sort((a, b) => b.attachmentBytes - a.attachmentBytes)[0];
			if (!victim) break;
			const before = victim.attachmentBytes;
			dropOldest(victim); // the new image is the newest of `keep`, so never its oldest while another is left
			total -= before - victim.attachmentBytes;
		}
	}
	function imagesOfContent(s, content) {
		const images = [];
		for (const c of Array.isArray(content) ? content : [content]) {
			const b = c?.type === "content" ? c.content : c;
			if (!b || typeof b !== "object") continue;
			if (b.type === "image" && typeof b.data === "string" && b.data.length <= MAX_IMAGE_B64) {
				images.push(addAttachment(s, { mediaType: typeof b.mimeType === "string" ? b.mimeType : "image/png", data: b.data }));
			} else if (b.type === "resource_link" && typeof b.uri === "string" && /^image\//.test(String(b.mimeType ?? "image/")) && /\.(png|jpe?g|gif|webp|bmp|heic)$/i.test(b.uri)) {
				let path = b.uri;
				try {
					if (path.startsWith("file:")) path = fileURLToPath(path);
				} catch {
					continue;
				}
				if (!isAbsolute(path)) continue;
				images.push(addAttachment(s, { mediaType: typeof b.mimeType === "string" ? b.mimeType : "image/png", path, name: typeof b.name === "string" ? b.name : undefined }));
			}
		}
		return images;
	}
	/** T-154: a `resource_link` to a local file that is not an image: path and name for the phone's file card. */
	function fileOfContent(c) {
		const b = c?.type === "content" ? c.content : c;
		if (b?.type !== "resource_link" || typeof b.uri !== "string" || /^image\//.test(String(b.mimeType ?? ""))) return null;
		let path = b.uri;
		try {
			if (path.startsWith("file:")) path = fileURLToPath(path);
		} catch {
			return null;
		}
		if (!isAbsolute(path) && !/^[A-Za-z]:[\\/]/.test(path)) return null;
		return {
			path, name: typeof b.name === "string" && b.name ? b.name : path.split(/[\\/]/).pop(),
			...(typeof b.mimeType === "string" ? { mediaType: b.mimeType } : {}), ...(Number.isFinite(b.size) ? { size: b.size } : {}),
		};
	}

	function flushAssistant(s) {
		if (s.text === "" && s.reasoning === "" && s.msgImages.length === 0 && s.msgFiles.length === 0) return;
		if (s.turnRunning && !s.replaying) turnResults?.reply({ key: s.id, text: s.text });
		emit(s, "assistant/message", {
			turn: s.turn, step: s.step, messageId: `${s.id}#${s.turn}.${s.step}`,
			text: s.text, reasoningChars: s.reasoningChars,
			...replyModel(s), // T-401
			...(s.reasoning ? { reasoning: s.reasoning } : {}),
			...(s.msgImages.length ? { images: s.msgImages } : {}),
			...(s.msgFiles.length ? { files: s.msgFiles.slice(0, 20) } : {}),
		});
		s.text = "";
		s.reasoning = "";
		s.reasoningChars = 0;
		s.msgImages = [];
		s.msgFiles = [];
		s.step++;
	}
	function flushUser(s) {
		const text = displayText(s.userText);
		if (text !== "" || s.userImages.length) {
			emit(s, "user/message", { messageId: `${s.id}#r${s.seq + 1}`, text: clamp(text, s.importing ? MAX_TEXT : 2000), ...(s.userImages.length ? { images: s.userImages } : {}) });
		}
		s.userText = "";
		s.userImages = [];
	}

	function trackTool(s, t, callId, u) {
		if (!turnResults || !s.turnRunning || s.replaying || s.farewell) return;
		const key = s.id;
		if (t.kind === "execute") {
			const command = u.rawInput?.command ?? u.rawInput?.cmd ?? (typeof u.rawInput === "string" ? u.rawInput : t.title);
			if (!t.check) t.check = turnResults.toolCall({ key, callId, name: "execute", args: { command } });
			const exitCode = [u.exitCode, u.exit_code, u.rawOutput?.exitCode, u.rawOutput?.exit_code].find(Number.isInteger);
			if (exitCode !== undefined) t.exitCode = exitCode;
			if (t.check && t.exitCode !== undefined) turnResults.toolResult({ key, callId, exitCode: t.exitCode });
			else if (t.check && (u.status === "completed" || u.status === "failed")) {
				// T-122: no exit status from the adapter; the runner's summary in the output may still say pass or fail.
				const raw = u.rawOutput;
				const text = [Array.isArray(u.content) ? textOf(u.content) : t.text ?? "", typeof raw === "string" ? raw : "",
					...[raw?.stdout, raw?.stderr, raw?.output, raw?.formatted_output, raw?.aggregated_output].filter((v) => typeof v === "string")];
				turnResults.toolResult({ key, callId, text: text.join("\n"), fromOutput: true });
			}
			return;
		}
		if (t.kind !== "edit" && t.kind !== "delete" && t.kind !== "move") return;
		const safePath = (p) => typeof p === "string" && p !== "" && !isProtectedPath(resolve(s.cwd, p));
		const capture = (files) => turnResults.prepareFileWrites({ key, files: files.slice(0, MAX_FILES).filter((f) => safePath(f.path) && (!f.from || safePath(f.from))) });
		if (!t.writeFiles) {
			const patch = filesOfToolCall("apply_patch", u.rawInput);
			const input = filesOfToolCall("edit", u.rawInput);
			const locations = Array.isArray(u.locations) ? u.locations.map((l) => ({ path: l?.path })) : [];
			const paths = input.length ? input : locations;
			if (patch.length) t.writeFiles = capture(patch);
			else if (t.kind === "delete") t.writeFiles = capture(paths.map((f) => ({ ...f, status: "D" })));
			else if (t.kind === "edit") t.writeFiles = capture(paths);
		}
		if (Array.isArray(u.content)) {
			const diffs = u.content.filter((c) => c?.type === "diff").map((c) => ({
				path: c.path,
				status: t.kind === "delete" || c.newText === null ? "D" : c.oldText == null ? "A" : "M",
			}));
			if (diffs.length) t.diffFiles = capture(diffs);
		}
		if (u.status === "completed") {
			t.writeFiles?.();
			t.diffFiles?.();
			if (!t.writeFiles && !t.diffFiles) turnResults.unattributedWrite({ key }); // T-122: wrote, but named no file
		}
	}

	// The model an ACP session has selected, if the agent offers the choice (T-135 token history).
	const modelOfOptions = (options) => Array.isArray(options) ? options.find((o) => o?.category === "model" || o?.id === "model")?.currentValue : undefined;
	// T-401: the model a live reply was written with; a replay of old turns has only today's choice, so none then.
	const replyModel = (s) => { const m = s.replaying ? undefined : modelOfOptions(s.configOptions); return typeof m === "string" && m ? { model: clamp(m, 120) } : {}; };
	// Both ACP mode-notification forms must enforce the same phone permission boundary.
	const modeOfOptions = (options) => Array.isArray(options) ? options.find((o) => o.category === "mode" || o.id === "mode")?.currentValue : undefined;
	function restorePhoneMode(s, current, before) {
		if (s.fullAuto && isFullAutoMode(s.agentId, current)) return false; // T-241: the phone confirmed it
		if (s.replaying || !Object.hasOwn(PHONE_MODES, s.agentId) || phoneMayUseMode(s.agentId, current) || s.client?.exited || s.endReason) return false;
		s.fullAuto = false;
		const back = phoneMayUseMode(s.agentId, before) ? before : ASK_MODES[s.agentId];
		applyMode(s, back).then(
			() => broadcastAgent(s.agentId, { type: "session/context", sessionId: s.id, agent: s.agentId, configOptions: s.configOptions }),
			() => { warn(`${s.agentId}: could not restore the permission mode; ending the session`); end(s, "mode-not-allowed"); },
		);
		return true;
	}
	/** One ACP `session/update` → frames. */
	function onUpdate(s, u) {
		const kind = u?.sessionUpdate;
		if (kind !== "user_message_chunk") flushUser(s);
		switch (kind) {
			case "user_message_chunk": {
				// A replayed turn (session/load) starts with the user's message. Live, the Hub already showed the phone's
				// own message: an agent echoing it (codex-acp on ACP v2 does) must not show it twice.
				if (!s.replaying) return;
				if (s.text || s.reasoning) flushAssistant(s);
				const c = u.content;
				if (c?.type === "text" && typeof c.text === "string") {
					let text = stripHint(c.text);
					text = text.replace(DATA_IMAGE, (_, mediaType, data) => {
						if (data.length <= MAX_IMAGE_B64) s.userImages.push(addAttachment(s, { mediaType, data }));
						return "";
					});
					s.userText = grow(s.userText, text);
				} else s.userImages.push(...imagesOfContent(s, c));
				return;
			}
			case "agent_message_chunk": {
				const c = u.content;
				if (c?.type === "text" && typeof c.text === "string") {
					s.text = grow(s.text, c.text);
					if (!s.importing) emit(s, "assistant/chunk", { turn: s.turn, step: s.step, text: clamp(c.text, 4000) });
				} else {
					const file = fileOfContent(c);
					if (file) s.msgFiles.push(file);
					else s.msgImages.push(...imagesOfContent(s, c));
				}
				return;
			}
			case "agent_thought_chunk": {
				const t = typeof u.content?.text === "string" ? u.content.text : "";
				s.reasoning = grow(s.reasoning, t);
				s.reasoningChars += t.length;
				if (t && !s.importing) emit(s, "assistant/chunk", { turn: s.turn, step: s.step, reasoning: true, text: clamp(t, 4000) });
				return;
			}
			case "tool_call": {
				flushAssistant(s);
				const id = String(u.toolCallId ?? "");
				s.tools.set(id, { title: clamp(String(u.title ?? u.kind ?? "tool"), 300), kind: u.kind, ...(diffItems(u.content) ? { diffs: diffItems(u.content) } : {}) });
				let args = "";
				try {
					args = JSON.stringify(u.rawInput ?? {});
				} catch {
					args = "";
				}
				emit(s, "tool/call", { turn: s.turn, step: s.step, callId: id, name: s.tools.get(id).title, arguments: clamp(args, 2000), ...(u.kind ? { kind: u.kind } : {}) });
				if (u.status === "completed" || u.status === "failed") onUpdate(s, { ...u, sessionUpdate: "tool_call_update" });
				else trackTool(s, s.tools.get(id), id, u);
				return;
			}
			case "tool_call_update": {
				const id = String(u.toolCallId ?? "");
				const t = s.tools.get(id) ?? { title: "tool" };
				if (typeof u.title === "string" && u.title !== "") t.title = clamp(u.title, 300);
				if (u.kind) t.kind = u.kind;
				if (diffItems(u.content)) t.diffs = diffItems(u.content); // T-229: kept for the approval's change preview
				s.tools.set(id, t);
				trackTool(s, t, id, u);
				if (!s.replaying) s.proposedPlan = planOfToolCall(u) ?? s.proposedPlan; // T-133: Antigravity's plan, asked about at the turn's end
				if (Array.isArray(u.content)) {
					t.text = clamp(textOf(u.content), MAX_TEXT);
					t.images = [...(t.images ?? []), ...imagesOfContent(s, u.content)];
				}
				if (u.status !== "completed" && u.status !== "failed") return;
				emit(s, "tool/result", { turn: s.turn, step: s.step, callId: id, name: t.title, isError: u.status === "failed", text: clamp(t.text ?? "", 2000), ...(t.images?.length ? { images: t.images.slice(0, 20) } : {}) });
				s.tools.delete(id);
				return;
			}
			case "plan": {
				const todos = (Array.isArray(u.entries) ? u.entries : []).slice(0, 50).map((e) => ({ content: clamp(String(e?.content ?? ""), 200), status: ["pending", "in_progress", "completed"].includes(e?.status) ? e.status : "pending" }));
				if (!s.replaying) s.todos = todos; // T-228: the lock-screen card's steps (lib/live-activity.js stepOf)
				emit(s, "todo/write", { todos });
				return;
			}
			case "usage_update":
				s.usage = { used: Number(u.used) || 0, size: Number(u.size) || 0, ...(u.cost ? { cost: u.cost } : {}) };
				if (s.turnRunning && !s.replaying) growTurn(s.turnGrowth, s.usage); // T-387
				return;
			case "session_info_update":
				if (typeof u.title === "string") s.title = clamp(displayText(u.title), 200);
				return;
			case "current_mode_update": {
				const before = modeOfOptions(s.configOptions);
				if (Array.isArray(s.configOptions)) for (const o of s.configOptions) if (o.category === "mode" || o.id === "mode") o.currentValue = u.currentModeId;
				// An approval option chosen on the phone ("allow always") can make the agent leave the modes that ask the phone
				// (audit 12-01): put the session back instead of showing or keeping a mode that acts without asking.
				if (restorePhoneMode(s, u.currentModeId, before)) return;
				broadcastAgent(s.agentId, { type: "session/context", sessionId: s.id, agent: s.agentId, configOptions: s.configOptions });
				return;
			}
			case "available_commands_update": {
				const key = `${s.agentId}\n${s.cwd}`;
				agentCommands.delete(key);
				agentCommands.set(key, cleanAgentCommands(u.availableCommands));
				while (agentCommands.size > 200) agentCommands.delete(agentCommands.keys().next().value);
				return;
			}
			case "config_option_update": {
				const before = modeOfOptions(s.configOptions);
				if (Array.isArray(u.configOptions)) s.configOptions = u.configOptions.filter((o) => typeof o === "object" && o !== null);
				const mode = Array.isArray(s.configOptions) ? s.configOptions.find((o) => o.category === "mode" || o.id === "mode") : undefined;
				if (mode && restorePhoneMode(s, mode.currentValue, before)) return;
				broadcastAgent(s.agentId, { type: "session/context", sessionId: s.id, agent: s.agentId, configOptions: s.configOptions });
				return;
			}
			default:
		}
	}

	// ── approvals and questions ──
	function settleApproval(s, approvalId, result, outcome, optionId) {
		const p = s.approvals.get(approvalId);
		if (!p) return false;
		s.approvals.delete(approvalId);
		p.resolve(result);
		frame(s, { type: "approval/resolved", approvalId, rpcId: approvalId, outcome, ...(optionId ? { optionId } : {}) });
		try { onSettled?.({ kind: "approval", id: approvalId }); } catch { /* T-130: clearing the phone's notice is best effort */ }
		return true;
	}
	function settleQuestion(s, questionId, result) {
		const q = s.questions.get(questionId);
		if (!q) return false;
		s.questions.delete(questionId);
		q.resolve(result);
		frame(s, { type: "question/resolved", questionId, rpcId: questionId, action: result.action });
		return true;
	}
	/**
	 * T-133: an agent that asks for approval in its message (Antigravity) gets the same card, raised by the Hub once
	 * the turn has ended. Approving leaves plan mode for the asking mode and sends the approval as the next message;
	 * revising with words sends the words; revising without words, or a new message, leaves the session as it is.
	 */
	function raisePlan(s, plan) {
		const approvalId = `${s.id}#p${++approvalSeq}`;
		const options = LOCAL_PLAN_OPTIONS.map((o) => ({ ...o }));
		const { summary, ...body } = plan;
		request(s, s.approvals, approvalId, { resolve: (r) => void afterLocalPlan(s, r), options, plan: true, local: true },
			{ type: "approval/requested", rpcId: approvalId, approvalId, toolName: "plan", callId: "", reason: clamp(summary ?? "", 500), options, plan: body });
	}
	async function afterLocalPlan(s, r) {
		if (r?.outcome?.outcome !== "selected" || s.client.exited || s.endReason) return void sendQueue.drain(s); // T-400: queued words wait for the plan's answer
		const approve = r.outcome.optionId === "implement_plan";
		const text = approve ? r.reply || APPROVE_TEXT : r.reply;
		if (!text) return void sendQueue.drain(s);
		if (approve && modeOfOptions(s.configOptions) === "plan" && phoneMayUseMode(s.agentId, "default")) {
			try {
				await applyMode(s, "default");
				choices?.rememberSession(s.id, "default"); // the phone approved the plan: the session goes on in its asking mode
				broadcastAgent(s.agentId, { type: "session/context", sessionId: s.id, agent: s.agentId, configOptions: s.configOptions });
			} catch {
				warn(`${s.agentId}: could not leave plan mode; the plan was not sent on`);
				return;
			}
		}
		if (s.client.exited || s.endReason) return;
		if (s.turnRunning) s.planReply = text;
		else followUp(s, text);
	}
	/** The phone's words after a plan answer, as the next message (shown in the timeline as the user's). */
	function followUp(s, text) {
		emit(s, "user/message", { messageId: `${s.id}#u${s.turn + 1}`, text: clamp(text, 2000) });
		void runTurn(s, [{ type: "text", text }]);
	}
	/**
	 * T-309 rule 3: Stop reaches the agent only once its turn has started (the prompt went out). Before that the turn is
	 * marked so its prompt is never sent; with no turn running nothing is sent at all (a stray `session/cancel` could
	 * end the next turn on an agent that keeps it).
	 */
	function stopAgentTurn(c) {
		if (c.awaitingSnapshot) c.awaitingSnapshot = false;
		else if (c.turnRunning && c.promptSent) c.client.cancel(c.agentSessionId);
		else if (c.turnRunning) c.cancelBeforeStart = true;
	}
	/** The app's cancel and the lock-screen card's Stop (T-131). */
	function cancelTurn(s) {
		for (const c of [s, ...[...s.children].map((id) => sessions.get(id)).filter(Boolean)]) {
			stopAgentTurn(c); // a cancel reaches the sub-sessions too (T-93)
			cancelPending(c);
		}
	}

	/** Every pending approval → `cancelled`, every question → `cancel` (cancel, switch off, revoke, end). */
	function cancelPending(s) {
		for (const id of [...s.approvals.keys()]) settleApproval(s, id, { outcome: { outcome: "cancelled" } }, "cancelled");
		for (const id of [...s.questions.keys()]) settleQuestion(s, id, { action: "cancel" });
	}

	function wire(s, client) {
		client.on("update", (p) => {
			if (p?.sessionId === s.agentSessionId) onUpdate(s, p.update ?? {});
		});
		client.handle("session/request_permission", (params) => new Promise((resolve) => {
			const approvalId = `${s.id}#p${++approvalSeq}`;
			const options = (Array.isArray(params.options) ? params.options : []).slice(0, 10).map((o) => ({ optionId: String(o.optionId ?? ""), kind: String(o.kind ?? ""), name: clamp(String(o.name ?? ""), 300) }));
			const tc = params.toolCall ?? {};
			let reason = "";
			try {
				reason = clamp(typeof tc.title === "string" ? tc.title : JSON.stringify(tc.rawInput ?? {}), 500);
			} catch {
				reason = "";
			}
			// T-133: a plan to approve (Codex, Claude) travels whole, as Markdown; its words are not a command to judge.
			const plan = planOfPermission(tc);
			// T-132: what the call risks (force push, deleting, keys, outside the folder, network), from its own arguments.
			let risk = null;
			try {
				risk = plan ? null : classifyApproval({ toolName: tc.kind ?? tc.title, args: tc.rawInput, reason: tc.title, cwd: s.cwd, locations: tc.locations });
			} catch {
				risk = null;
			}
			// D76: one line of what it runs or changes, for the lock-screen card (lib/live-activity.js cardAsk).
			let preview = "";
			try {
				preview = plan ? "" : approvalPreview({ toolName: tc.kind ?? tc.title, args: tc.rawInput, reason: tc.title, locations: tc.locations });
			} catch {
				preview = "";
			}
			// T-229: the change as a diff (the agent's own `diff` content first) and the paths a command names.
			const more = plan ? {} : approvalExtras({ toolName: tc.kind ?? tc.title, args: tc.rawInput, cwd: s.cwd, reason: tc.title, content: diffItems(tc.content) ?? s.tools.get(String(tc.toolCallId ?? ""))?.diffs });
			request(s, s.approvals, approvalId, { resolve, options, plan: Boolean(plan) }, { type: "approval/requested", rpcId: approvalId, approvalId, toolName: clamp(String(tc.kind ?? tc.title ?? "tool"), 100), callId: String(tc.toolCallId ?? ""), reason, options, ...(risk ? { risk } : {}), ...(plan ? { plan } : {}), ...(preview ? { preview } : {}), ...more });
		}));
		client.handle("elicitation/create", (params) => new Promise((resolve) => {
			if (params.mode !== "form") return resolve({ action: "decline" });
			const questionId = `${s.id}#q${++approvalSeq}`;
			const questions = questionsOfSchema(params.message, params.requestedSchema);
			request(s, s.questions, questionId, { resolve, schema: params.requestedSchema }, { type: "question/requested", rpcId: questionId, questionId, questions });
		}));
		client.on("exit", () => {
			if (s.teamToken) bridge?.unregister(s.teamToken);
			if (sessions.get(s.id) !== s) return;
			if (!stopped) {
				endedSources.set(s.id, sourceView(s));
				if (endedSources.size > 64) endedSources.delete(endedSources.keys().next().value);
			}
			cancelPending(s);
			sendQueue.drop(s); // T-400
			sessions.delete(s.id);
			clearTimeout(s.idleTimer);
			sessions.get(s.parentId)?.children.delete(s.id);
			// A child negotiating its mode already has a process, but is not a writable session yet.
			for (const e of processes.list((e) => e.parentId === s.id && !e.session)) e.client.kill();
			for (const id of s.children) if (sessions.has(id)) end(sessions.get(id), s.endReason === "tree-stopped" ? "tree-stopped" : "parent-ended"); // the tree goes with its root
			status(s, "ended", { reason: s.endReason ?? "exited" });
		});
	}

	function armIdle(s) {
		clearTimeout(s.idleTimer);
		s.idleTimer = setTimeout(() => {
			if (s.turnRunning || s.approvals.size || s.questions.size) return armIdle(s);
			if (s.heldContext && now() - s.heldAt < HELD_MS) return armIdle(s); // T-356: it waits for the user's first message
			end(s, "idle");
		}, idleMs);
		s.idleTimer.unref?.();
	}
	function end(s, reason) {
		s.endReason = reason;
		cancelPending(s);
		s.client.kill();
	}
	function refreshIfIdle(session) {
		if (!session.refreshAdapter || session.turnRunning || session.children.size || session.approvals.size || session.questions.size || session.heldContext || session.endReason) return;
		end(session, "adapter-updated");
	}

	const gone = () => Object.assign(new Error("agent-not-found"), { status: 404, code: "agent-not-found" });
	/** May this device still use this agent (switch, pairing), and is the process still there? */
	const stillAllowed = (agentId, device, client) => !stopped && !client.exited && canSee(device.kind, agentId) && isPaired(device);

	/** T-356: every place is taken: the session that has waited longest for its first message gives its process up (it opens again at that message, lib/acp/handoff-store.js). */
	async function freeHeld() {
		const s = [...sessions.values()].filter((x) => x.heldContext && !x.turnRunning && !x.endReason).sort((a, b) => a.heldAt - b.heldAt)[0];
		if (!s) return;
		end(s, "idle");
		await s.client.exitedPromise;
	}

	/**
	 * Start the agent and run `initialize`. The process is in the table from its spawn (a switch-off or a revoke during
	 * the start ends it); `entry.session` is set once a session owns it. Any failure kills it.
	 */
	const folderGone = (cwd) => {
		try {
			return !statSync(cwd).isDirectory();
		} catch (err) {
			return err?.code === "ENOENT" || err?.code === "ENOTDIR";
		}
	};
	/**
	 * T-377: a program cannot be started in a folder that no longer exists. Antigravity still opens such a session when it
	 * is started elsewhere: the talk goes on, its file commands fail and the folder is not made again (agy 1.6.1).
	 */
	const opensWithoutFolder = (agentId, cwd) => agentId === "antigravity-acp" && folderGone(cwd);
	async function spawnFor(agentId, cwd, device, delegation, defaultLaunchDir = false) {
		const { spec, reason } = await catalog.launchSpec(agentId, { cwd: defaultLaunchDir ? undefined : cwd });
		if (stopped || !canSee(device.kind, agentId) || !isPaired(device)) throw gone();
		if (!canOpenCwd(cwd)) throw Object.assign(new Error("parallel-group-busy"), { status: 409, code: "parallel-group-busy" });
		if (!spec) throw Object.assign(new Error(reason), { status: 409, code: reason === "adapter-missing" ? "agent-adapter-missing" : "agent-not-installed" });
		if (processes.list().length >= maxProcesses) await freeHeld();
		if (processes.list().length >= maxProcesses) throw Object.assign(new Error("too many agent processes on this computer: end or hand back a session first"), { status: 429, code: "agent-process-limit" });
		delegation?.confirm();
		// T-316: the agent's account folder in use (lib/quota/account-dirs.js), when several are listed for it; T-394: the
		// endpoint and key of the model channel the user picked for it (lib/model-channels.js). Either may be async.
		let extra = null;
		try { extra = (await launchEnv?.(agentId)) ?? null; } catch { extra = null; }
		if (stopped || !canSee(device.kind, agentId) || !isPaired(device)) throw gone();
		const client = makeClient(extra ? { ...spec, env: { ...(spec.env ?? process.env), ...extra } } : spec);
		const origin = delegation ? "team" : device.kind === "computer" ? "computer" : "phone";
		const entry = processes.add(client, { agentId, origin, deviceId: device.id ?? null, cwd, parentId: delegation?.parentId });
		entry.onEnd = (why) => {
			entry.endedBy = why;
			entry.session?.(why);
		};
		try {
			const info = await client.initialize({ capabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } } });
			if (!stillAllowed(agentId, device, client)) throw gone();
			catalog.markStarted?.(agentId);
			return { client, info, entry };
		} catch (err) {
			const revoked = Boolean(entry.endedBy) || !canSee(device.kind, agentId) || !isPaired(device);
			client.kill();
			// It did not start: the agent list shows it greyed with this reason (T-95 (a)) until the next health check.
			if (!revoked && !defaultLaunchDir && err?.code === "exited" && cwd && folderGone(cwd)) {
				throw Object.assign(new Error("the session's folder no longer exists on the computer"), { status: 409, code: "folder-missing" });
			}
			if (!revoked && (err?.code === "exited" || err?.code === "timeout")) catalog.markFailed?.(agentId, err.code);
			throw revoked ? gone() : err;
		}
	}

	/**
	 * T-387: one `usage_update` of a running turn. Growth of `used` adds up; a drop (the agent compacted its context)
	 * only moves the base, and a jump past the window's own size is not a reading of this turn, so neither counts.
	 */
	function growTurn(g, usage) {
		if (!g) return;
		const used = usage.used;
		if (!(used >= 0)) return;
		if (g.base === null || used < g.base) { g.base = used; return; }
		const delta = used - g.base;
		g.base = used;
		if (usage.size > 0 && delta > usage.size) return;
		g.grown += delta;
	}

	function newState(agentId, agentSessionId, cwd, client, info, device) {
		return {
			id: hubSessionId(agentId, agentSessionId), agentId, agentSessionId, cwd, client, info,
			origin: device.kind === "computer" ? "computer" : "phone", deviceId: device.id ?? null,
			seq: 0, turn: 0, step: 0, text: "", reasoning: "", reasoningChars: 0, msgImages: [], msgFiles: [], userText: "", userImages: [],
			tools: new Map(), approvals: new Map(), questions: new Map(), attachments: new Map(), attachmentSeq: 0, attachmentBytes: 0,
			events: [], title: "", usage: null, turnRunning: false, replaying: false, idleTimer: null,
			parentId: null, children: new Set(), teamToken: null, depth: 0, hinted: false, delegationTimes: [], delegations: new Map(),
			proposedPlan: null, planReply: "", // T-133
			// Every assignment is remembered per agent, for the new-session sheet (lib/acp/config-cache.js).
			_configOptions: null,
			get configOptions() {
				return this._configOptions;
			},
			set configOptions(v) {
				this._configOptions = v;
				configCache?.set(agentId, v);
			},
		};
	}

	/** The session owns the process from here. Refused (404) when the switch or the pairing went away meanwhile. */
	function register(s, entry, device) {
		if (entry.endedBy || !stillAllowed(s.agentId, device, s.client)) {
			s.client.kill();
			throw gone();
		}
		sessions.set(s.id, s);
		wire(s, s.client);
		entry.session = (reason) => {
			s.endReason = reason;
			s.farewell = true;
			turnResults?.cancel({ key: s.id });
			cancelPending(s);
		};
		armIdle(s);
	}

	const failure = (res, err, agentId) => {
		if (err?.status) return error(res, err.status, err.code, err.message);
		if (isAuthError(err)) {
			catalog.markNotLoggedIn(agentId);
			return error(res, 409, "agent-not-logged-in", "log in to this agent on the computer");
		}
		if (isBusyError(err)) return error(res, 409, "agent-session-busy", "the agent on the computer is using this session");
		warn(`${agentId}: ${err?.code === "timeout" ? "timed out" : err?.code === "exited" ? "exited" : "request failed"}`); // never the message: it may quote the conversation
		// `timeout` / `exited`: the same words as the health check's (the app shows agentHealthText for them).
		return error(res, 502, "agent-failed", err?.code === "timeout" || err?.code === "exited" ? err.code : "the agent answered with an error");
	};

	/**
	 * T-95 (b): a reopened session gets the mode the phone last set for it (lib/acp/agent-choices.js), never one the
	 * phone may not use; without one, or when the agent no longer offers it, the agent's ask-first mode as before.
	 */
	async function reapplyMode(s) {
		const kept = choices?.sessionMode(s.id);
		if (kept && phoneMayUseMode(s.agentId, kept)) {
			try {
				return await applyMode(s, kept);
			} catch {
				/* fall back to the ask-first mode */
			}
		}
		await applyMode(s);
	}
	/**
	 * T-95 (b): [s]'s current mode (if the phone may use it) is kept for when it reopens; [agentChoice] (the phone's
	 * own new session or mode change, not a parallel run's worktree) is also the agent's starting point next time.
	 */
	function rememberChoice(s, { agentChoice = false, cwd } = {}) {
		if (!choices) return;
		const mode = s.configOptions?.find?.((o) => o?.category === "mode" || o?.id === "mode")?.currentValue;
		const usable = phoneMayUseMode(s.agentId, mode) ? mode : undefined;
		if (usable) choices.rememberSession(s.id, usable);
		if (agentChoice && !s.parentId) choices.rememberHub(s.agentId, { mode: usable, cwd });
	}

	/** Apply the explicit mode (and an optional choice from the phone). */
	async function applyMode(s, wanted) {
		const fromPhone = typeof wanted === "string" && wanted !== "";
		if (fromPhone && !phoneMayUseMode(s.agentId, wanted)) throw Object.assign(new Error("only modes that ask the phone"), { status: 400, code: "mode-not-allowed" });
		const target = fromPhone ? wanted : Object.hasOwn(ASK_MODES, s.agentId) && ASK_MODES[s.agentId];
		if (!target) return;
		const modeOf = (options) => Array.isArray(options) && options.find((o) => o?.category === "mode" || o?.id === "mode");
		const modeOpt = modeOf(s.configOptions);
		const unconfirmed = () => Object.assign(new Error("agent did not confirm the permission mode"), { status: 409, code: "mode-not-allowed" });
		if (!modeOpt) throw unconfirmed();
		if (modeOpt.currentValue === target) return;
		const values = (modeOpt.options ?? []).flatMap((x) => x.options ?? [x]).map((x) => x.value);
		if (!values.includes(target)) throw Object.assign(new Error("no such mode"), { status: 400, code: "mode-not-allowed" });
		const r = await s.client.setConfigOption(s.agentSessionId, modeOpt.id, target);
		if (modeOf(r?.configOptions)?.currentValue !== target) throw unconfirmed();
		s.configOptions = r.configOptions;
	}

	/**
	 * Read a session's history without opening it: a short-lived process loads it and ends at once (audit F9). Holding
	 * it would keep the session from the computer (Codex frees a session only when its process exits) for the idle time.
	 */
	function readHistory(agentId, agentSessionId, cwd, device, retried = false) {
		const key = hubSessionId(agentId, agentSessionId);
		if (opening.has(key)) return opening.get(key);
		// The same session asked again by a device of the same kind: one process serves both. The read is started and
		// checked with the first device, so a phone never joins a computer's read (revoking the computer would fail the
		// phone's, audit 12-02), and each device that joins is checked for itself.
		const readKey = `${device?.kind}\n${key}`;
		const shared = reading.get(readKey);
		if (shared) {
			const mine = () => !stopped && canSee(device.kind, agentId) && isPaired(device);
			return shared.then((s) => {
				if (!mine()) throw gone();
				return s;
			}, (err) => {
				if (err?.code === "agent-not-found" && !retried && mine()) return readHistory(agentId, agentSessionId, cwd, device, true); // the first device went away, not this one
				throw err;
			});
		}
		const p = computerRead(device, async () => {
			try {
				return await readHistoryNow(key, agentId, agentSessionId, cwd, device, false, opensWithoutFolder(agentId, cwd));
			} catch (err) {
				if (err?.code !== "exited" || agentId !== "antigravity-acp" || stopped || !isPaired(device) || !canSee(device.kind, agentId)) throw err;
				const saved = recentRead(key);
				if (saved?.events.length && saved.cwd === cwd) return { ...saved, degraded: true };
				return readHistoryNow(key, agentId, agentSessionId, cwd, device, false, true);
			}
		}).finally(() => reading.delete(readKey));
		reading.set(readKey, p);
		return p;
	}
	/**
	 * Paired computers together run at most one short read (a history or a session list) at a time: they cannot use up
	 * the process slots the phone needs (audit 12-01 for history, 12-02 for lists).
	 */
	function computerRead(device, fn) {
		if (device?.kind !== "computer") return fn();
		if (computerReads >= 1) return Promise.reject(Object.assign(new Error("a computer reads one session at a time"), { status: 429, code: "agent-read-busy" }));
		computerReads++;
		return (async () => {
			try {
				return await fn();
			} finally {
				computerReads--;
			}
		})();
	}
	async function readHistoryNow(key, agentId, agentSessionId, cwd, device, importing = false, defaultLaunchDir = false) {
		const { client, info } = await spawnFor(agentId, cwd, device, undefined, defaultLaunchDir);
		const s = newState(agentId, agentSessionId, cwd, client, info, device);
		s.agentSessionId = nativeOf(key, agentSessionId);
		s.replaying = true;
		s.loaded = true; // T-387
		s.importing = importing;
		readingStates.add(s);
		try {
			client.on("update", (u) => {
				if (u?.sessionId === s.agentSessionId) onUpdate(s, u.update ?? {});
			});
			const r = await client.loadSession({ sessionId: s.agentSessionId, cwd });
			flushUser(s);
			flushAssistant(s);
			s.configOptions = Array.isArray(r?.configOptions) ? r.configOptions : null;
			if (!stillAllowed(agentId, device, client)) throw gone();
		} catch (err) {
			if (isBusyError(err)) broadcastAgent(agentId, { type: "agent/status", sessionId: key, agent: agentId, status: "busy", busy: "in-use-elsewhere" });
			throw err;
		} finally {
			readingStates.delete(s);
			client.kill();
			// Gone before we answer (SIGKILL: milliseconds), so "no process holds it" is true when the phone hears back.
			await Promise.race([client.exitedPromise, new Promise((r) => setTimeout(r, 2000).unref?.())]);
		}
		s.client = null;
		if (importing) return s; // T-337: not kept
		recentReads.delete(key);
		recentReads.set(key, { s, at: now() });
		while (recentReads.size > RECENT_READS) recentReads.delete(recentReads.keys().next().value);
		return s;
	}
	/** T-337: a session's whole history for a copy into DSH (lib/routes/session-import.js). Never kept. */
	async function historyForImport(sessionId, cwd, device) {
		const parsed = gate(device, sessionId);
		const fail = (status, code) => Object.assign(new Error(code), { status, code });
		if (!parsed) throw fail(404, "session-not-found");
		const live = sessions.get(sessionId);
		if (live) return { events: live.events, title: live.title, cwd: live.cwd, running: live.turnRunning };
		if (!cwd || !isAbsolute(cwd)) throw fail(400, "bad-request");
		if (isProtectedPath(cwd)) throw fail(403, "path-protected");
		const s = await computerRead(device, () => readHistoryNow(sessionId, parsed.agentId, parsed.id, cwd, device, true, opensWithoutFolder(parsed.agentId, cwd)));
		return { events: s.events, title: s.title, cwd };
	}
	const recentRead = (key) => {
		const r = recentReads.get(key);
		if (r && now() - r.at > RECENT_READ_MS) recentReads.delete(key);
		return r && now() - r.at <= RECENT_READ_MS ? r.s : null;
	};

	/** Open an existing session (session/load: the replay becomes the in-memory history). */
	async function open(agentId, agentSessionId, cwd, device, { collab } = {}) {
		const key = hubSessionId(agentId, agentSessionId);
		if (sessions.has(key)) return sessions.get(key);
		if (opening.has(key)) return opening.get(key);
		recentReads.delete(key); // live from here: the session's own attachments
		const p = (async () => {
			const { client, info, entry } = await spawnFor(agentId, cwd, device, undefined, opensWithoutFolder(agentId, cwd));
			const s = newState(agentId, agentSessionId, cwd, client, info, device);
			const t = await teamFor(0, client.pid, { agentId, device, mode: choices?.sessionMode(key), collab });
			bindTeam(s, t);
			s.agentSessionId = nativeOf(key, agentSessionId);
			try {
				s.replaying = true;
				s.loaded = true; // T-387: its context did not start at 0 here
				client.on("update", (u) => {
					if (u?.sessionId === s.agentSessionId) onUpdate(s, u.update ?? {});
				});
				const r = await client.loadSession({ sessionId: s.agentSessionId, cwd, mcpServers: t.servers }).catch(async (err) => {
					// T-356: a session that took work over and was never used: the agent may not have saved it. Nothing is lost
					// by starting another one for the same chat.
					if (!handoffs.get(key)?.waiting || client.exited || isBusyError(err) || isAuthError(err)) throw err;
					const made = await client.newSession({ cwd, mcpServers: t.servers });
					s.loaded = false; // T-387: a new context after all
					s.agentSessionId = String(made.sessionId);
					handoffs.setNative(key, s.agentSessionId);
					return made;
				});
				flushUser(s);
				flushAssistant(s);
				s.replaying = false;
				client.removeAllListeners("update");
				s.configOptions = Array.isArray(r?.configOptions) ? r.configOptions : null;
				await reapplyMode(s);
				await restoreHandoff(s, device);
				register(s, entry, device);
				return s;
			} catch (err) {
				dropTeam(t);
				client.kill();
				if (entry.endedBy) throw gone();
				if (isBusyError(err)) broadcastAgent(agentId, { type: "agent/status", sessionId: key, agent: agentId, status: "busy", busy: "in-use-elsewhere" });
				throw err;
			}
		})().finally(() => opening.delete(key));
		opening.set(key, p);
		return p;
	}

	async function runTurn(s, prompt) {
		// T-387: an agent that reports tokens only through `usage_update` (Codex) gets the turn's growth of `used`. A
		// session made here starts from 0; a loaded one from what its replay said, else from its first update this turn.
		s.turnGrowth = { base: s.usage ? s.usage.used : s.loaded ? null : 0, grown: 0 };
		s.turnRunning = true;
		s.promptSent = false;
		s.cancelBeforeStart = false;
		let limit = null; // T-309 rule 5
		s.turn++;
		s.todos = undefined; // T-228: a new turn writes its own plan
		s.step = 0;
		clearTimeout(s.idleTimer);
		emit(s, "turn/start", { turn: s.turn });
		status(s, "running");
		let reason = "end_turn";
		let timedOut = false;
		let killTimer = null;
		const ceiling = setTimeout(() => {
			timedOut = true;
			warn(`${s.agentId}: a turn ran past ${Math.round(turnMs / 60_000)} min; cancelling it`);
			stopAgentTurn(s);
			cancelPending(s);
			killTimer = setTimeout(() => end(s, "turn-timeout"), Math.min(TURN_CANCEL_GRACE_MS, turnMs));
			killTimer.unref?.();
		}, turnMs);
		ceiling.unref?.();
		try {
			// T-311: the first turn seen of a session gets its baseline checkpoint before the agent starts.
			if (checkpoints) await checkpoints.turnStart({ sessionId: s.id, cwd: s.cwd, turn: s.turn }).catch(() => {});
			if (turnResults) {
				s.awaitingSnapshot = true;
				await turnResults.start({ key: s.id, cwd: s.cwd, turn: s.turn, sessionWorkspace: true });
				if (s.client.exited || s.endReason) reason = "ended";
				else if (!s.awaitingSnapshot) reason = "cancelled";
				s.awaitingSnapshot = false;
			}
			if (reason === "end_turn" && s.cancelBeforeStart) reason = "cancelled";
			if (reason === "end_turn") {
				const hint = s.teamToken && !s.hinted ? [{ type: "text", text: hintFor(s.depth, s.teamExtra) }] : [];
				s.hinted = true;
				// T-311, T-356: the context of the work this session took over goes after the user's first message; it is kept
				// until the agent has answered that prompt (one that failed to arrive sends it again with the next message).
				const held = s.heldContext ? [{ type: "text", text: `${HANDOFF_CONTEXT}\n${s.heldContext}` }] : [];
				const pending = s.client.prompt(s.agentSessionId, [...prompt, ...held, ...hint]);
				s.promptSent = true;
				const r = await pending;
				if (held.length) {
					s.heldContext = null;
					handoffs.sent(s.id);
				}
				reason = typeof r?.stopReason === "string" ? r.stopReason : "end_turn";
				if (r?.usage) s.usage = { ...(s.usage ?? {}), ...r.usage };
				if (r?.usage) s.turnGrowth = null; // the agent's own counts win; never both
				// T-135: the turn's own token counts go to the token history (lib/usage-history.js); never fails the turn.
				if (r?.usage && onTurnUsage) try { onTurnUsage({ agentId: s.agentId, model: modelOfOptions(s.configOptions), usage: r.usage, time: now() }); } catch { /* history only */ }
			}
		} catch (err) {
			limit = usageLimitOf(err, now());
			if (limit) {
				reason = "usage_limit";
				try { onUsageLimit?.({ agentId: s.agentId, name: s.info?.agentInfo?.title || s.info?.agentInfo?.name || s.agentId, ...limit }); } catch { /* the quota row only */ }
			} else if (isAuthError(err)) {
				catalog.markNotLoggedIn(s.agentId);
				reason = "not-logged-in";
			} else if (isBusyError(err)) {
				reason = "busy";
				status(s, "busy", { busy: "in-use-elsewhere" });
			} else reason = err?.code === "exited" ? "ended" : "error";
		}
		clearTimeout(ceiling);
		clearTimeout(killTimer);
		s.promptSent = false;
		s.cancelBeforeStart = false;
		if (timedOut) reason = "timeout";
		flushAssistant(s);
		for (const [id, t] of s.tools) emit(s, "tool/result", { turn: s.turn, step: s.step, callId: id, name: t.title, isError: true, text: clamp(t.text ?? "", 2000) });
		s.tools.clear();
		cancelPending(s);
		const resultReason = reason === "end_turn" ? "completed" : reason;
		const grown = s.turnGrowth?.grown ?? 0;
		s.turnGrowth = null;
		// T-387: the context the agent said this turn added; it splits nothing, so all of it is counted as input.
		if (grown > 0 && onTurnUsage) try { onTurnUsage({ agentId: s.agentId, model: modelOfOptions(s.configOptions), usage: { inputTokens: grown }, time: now() }); } catch { /* history only */ }
		const publish = () => !stopped && !s.farewell && (!sessions.has(s.id) || sessions.get(s.id) === s);
		if (turnResults && publish()) await turnResults.end({ key: s.id, turn: s.turn, reason: resultReason, publish });
		emit(s, "turn/end", { turn: s.turn, reason: resultReason, stopReason: reason, ...(s.usage ? { usage: s.usage } : {}), ...(limit?.resetAt ? { resetAt: limit.resetAt } : {}) });
		void checkpoints?.turnEnd({ sessionId: s.id, turn: s.turn, cwd: s.cwd }); // T-311: the files after this turn
		s.turnRunning = false;
		const plan = s.proposedPlan;
		const reply = s.planReply;
		s.proposedPlan = null;
		s.planReply = "";
		if (sessions.get(s.id) === s) {
			status(s, "idle");
			armIdle(s);
			// T-133: Codex ends its turn after "revise": the phone's words go next; Antigravity's plan is asked about now.
			if (reply && !s.client.exited && !s.endReason) followUp(s, reply);
			else if (plan && reason === "end_turn") raisePlan(s, plan);
			else if (!sendQueue.turnEnded(s, reason)) refreshIfIdle(s); // T-400: what the phone sent meanwhile
		}
		return reason;
	}

	const sourceView = (s) => ({
		cwd: s.cwd, agentId: s.agentId, running: s.turnRunning && !s.client?.exited,
		reply: clamp(s.events.findLast((e) => e.type === "assistant/message" && e.data.text)?.data.text, 8000),
	});
	/** T-356: a DSH conversation handed over: the paired phone only, never an outside connection (D122) or a computer. */
	async function dshSession(id, device) {
		if (!dshSource || device.kind !== "phone" || device.outside || !isPaired(device)) return null;
		const read = await dshSource(id);
		if (read?.cwd && isProtectedPath(read.cwd)) throw Object.assign(new Error("path-protected"), { status: 403, code: "path-protected" });
		return read;
	}
	async function source(id, device) {
		if (isDshSessionId(id)) {
			const d = await dshSession(id, device);
			return d && { cwd: d.cwd, agentId: DSH_AGENT_ID, running: d.running, remote: d.remote, reply: clamp(d.events.findLast((e) => e.type === "assistant/message" && e.data.text)?.data.text, 8000) };
		}
		const parsed = gate(device, id);
		if (!parsed) return null;
		const s = sessions.get(id) ?? recentRead(id);
		if (s) return sourceView(s);
		if (endedSources.has(id)) return endedSources.get(id);
		const read = await readState(parsed, device);
		return read ? sourceView(read) : null;
	}
	/** A session that is neither open nor recently read, read from the agent's own history (its folder from its list). */
	async function readState({ agentId, id: agentSessionId }, device) {
		const metadata = (await querySessions(agentId, undefined, device)).find((row) => row.sessionId === nativeOf(hubSessionId(agentId, agentSessionId), agentSessionId));
		if (!metadata || typeof metadata.cwd !== "string" || !isAbsolute(metadata.cwd)) return null;
		if (isProtectedPath(metadata.cwd)) throw Object.assign(new Error("path-protected"), { status: 403, code: "path-protected" });
		return readHistory(agentId, agentSessionId, metadata.cwd, device);
	}
	/** T-310: session [id]'s events for a hand-off: open, recently read, or read now. Null: not visible or not found. */
	async function eventsFor(id, device) {
		if (isDshSessionId(id)) {
			const d = await dshSession(id, device);
			return d ? { events: d.events, agentId: DSH_AGENT_ID } : null;
		}
		const parsed = gate(device, id);
		if (!parsed) return null;
		const s = sessions.get(id) ?? recentRead(id) ?? await readState(parsed, device);
		return s ? { events: s.events, agentId: s.agentId } : null;
	}
	/**
	 * T-310: the context block for an agent taking over from session [id] (lib/acp/handoff-context.js), within the
	 * computer's budget (`agentHub.handoffTokens`). `readTool`: the receiving session has the dsh-team read tool.
	 */
	async function handoffBlock(id, device, { readTool = Boolean(bridge), beforeTurn } = {}) {
		const got = await eventsFor(id, device);
		if (!got) return { text: "", turns: 0, omitted: 0 };
		const events = beforeTurn ? eventsBeforeTurn(got.events, beforeTurn) : got.events; // T-311: up to a checkpoint
		return buildHandoffContext(events, { from: got.agentId, sessionId: id, budgetTokens: handoffBudget(handoffTokens), readTool });
	}
	const handoffContext = async (id, device, opts) => (await handoffBlock(id, device, opts)).text;
	/**
	 * T-316, T-311: [s] took over the work of session `from` ([turns] turns of it), for the line the chat shows. With
	 * [held] it waits: no turn starts, and that context goes with the user's first message there (runTurn).
	 */
	function tookOver(s, { from, agent, turns, beforeTurn, held = "" }) {
		s.heldContext = held || null;
		s.heldAt = now();
		handoffs.set(s.id, { from, agent, turns, waiting: Boolean(held), at: s.heldAt, cwd: s.cwd, ...(beforeTurn ? { beforeTurn } : {}) });
	}
	/** The agent's own id of a session the phone knows as [key] (lib/acp/handoff-store.js `native`). */
	const nativeOf = (key, agentSessionId) => handoffs.get(key)?.native ?? agentSessionId;
	let groupTools = null; // T-390 (协同): group_read for seat sessions, lib/acp/collab/group-read.js
	let contextAgain = null; // lib/acp/parallel.js: builds a hand-off's context again from the earlier session
	/** T-356: a session opened again (its process ended, or the plugin restarted) still knows what it took over, and what it has not sent yet. */
	async function restoreHandoff(s, device) {
		const row = handoffs.get(s.id);
		if (!row) return;
		s.handoffFrom = row.from;
		if (!row.waiting) return;
		s.heldContext = await contextAgain?.(row, device).catch(() => null) || `The earlier session (${row.from}) cannot be read any more. Say so, and ask the user for what you need from it.`;
		s.heldAt = now();
	}
	/** What a session took over, for the chat's one line: `{ agent, turns, waiting }`. */
	function handoffView(device, id) {
		const row = handoffs.get(id);
		return row && canSee(device.kind, row.agent) ? { handoff: { agent: row.agent, turns: row.turns, waiting: row.waiting } } : {};
	}
	/** The phone's message as the session's next turn; answers its turn number. T-400: also what waited in the queue. */
	function deliver(s, text, images, refs, briefOpts) {
		// T-133: a new message answers a plan the Hub asked about (it stays unapproved).
		for (const [id, p] of s.approvals) if (p.local) settleApproval(s, id, { outcome: { outcome: "cancelled" } }, "cancelled");
		const brief = briefForMessage(s, text, briefOpts ?? {}); // T-373
		const prompt = [...(text ? [{ type: "text", text }] : []), ...(brief ? [{ type: "text", text: brief }] : []), ...(refs ? [{ type: "text", text: refs }] : []), ...images.map((im) => ({ type: "image", mimeType: im.mediaType, data: im.data })), ...resourceLinksFor(s.cwd, text)];
		// The phone's own message, as the existing timeline shows it (images by attachment).
		const userImages = images.map((im) => addAttachment(s, { mediaType: im.mediaType, data: im.data }));
		const turn = s.turn + 1;
		emit(s, "user/message", { messageId: `${s.id}#u${turn}`, text: clamp(text, 2000), ...(userImages.length ? { images: userImages } : {}) });
		void runTurn(s, prompt);
		return turn;
	}
	/** `blocks` (T-367): what a template step's brief holds in blocks 2 to 4 (lib/acp/template-run.js). */
	function sendText(s, text, context, blocks) {
		if (s.client.exited || s.endReason) throw gone();
		if (s.turnRunning) throw Object.assign(new Error("turn-running"), { status: 409, code: "turn-running" });
		const brief = briefForMessage(s, text, blocks ? { blocks } : {}); // T-373: before the message joins the timeline
		if (text) emit(s, "user/message", { messageId: `${s.id}#u${s.turn + 1}`, text: clamp(text, 2000) });
		const prompt = [text, brief, context ? `${HANDOFF_CONTEXT}\n${context}` : ""].filter(Boolean).join("\n\n");
		// T-161: each `@` file reference also goes as a `resource_link` (ACP's baseline prompt content).
		return runTurn(s, [{ type: "text", text: prompt }, ...resourceLinksFor(s.cwd, text)]);
	}

	/** `handoffFrom` (T-310): the session this one takes over from; its history is what `team_history_read` reads. */
	async function create(agentId, cwd, device, mode, { handoffFrom, collab } = {}) {
		if (!canSee(device.kind, agentId) || !isPaired(device)) throw gone();
		const { client, info, entry } = await spawnFor(agentId, cwd, device);
		const t = await teamFor(0, client.pid, { agentId, device, mode, collab });
		try {
			const r = await client.newSession({ cwd, mcpServers: t.servers });
			const s = newState(agentId, String(r.sessionId), cwd, client, info, device);
			bindTeam(s, t);
			if (typeof handoffFrom === "string") s.handoffFrom = handoffFrom;
			s.configOptions = Array.isArray(r?.configOptions) ? r.configOptions : null;
			await applyMode(s, mode);
			register(s, entry, device);
			rememberChoice(s);
			return s;
		} catch (err) {
			dropTeam(t);
			client.kill();
			await client.exitedPromise;
			throw entry.endedBy ? gone() : err;
		}
	}

	async function endIn(folder, reason) {
		const entries = processes.list((e) => {
			if (!e.cwd) return false;
			if (inside(folder, e.cwd)) return true;
			try {
				return inside(folder, realPathOf(e.cwd));
			} catch {
				return false;
			}
		});
		for (const e of entries) {
			e.onEnd?.(reason);
			e.client.kill();
		}
		await Promise.all(entries.map((e) => e.client.exitedPromise));
	}

	// ── delegation (T-93): the dsh-team MCP server of each session, the board, the tree ──
	const board = team?.board ?? null;
	const maxDelegations = Math.max(1, Number(team?.maxDelegations) || 2);
	let delegating = 0; // approved delegations whose sub-session is starting or running
	// Tests may lower the hourly cap and move the clock (agentHubTest); nothing raises it.
	const perHour = Math.min(MAX_DELEGATIONS_PER_HOUR, Math.max(1, Math.floor(Number(team?.delegationsPerHour)) || MAX_DELEGATIONS_PER_HOUR));
	const teamNow = typeof team?.now === "function" ? team.now : now;
	// Tests shorten the wait (agentHubTest.delegateWaitMs); nothing lengthens it past the measured limit.
	const waitMs = Math.min(DELEGATE_WAIT_MS, Math.max(1, Number(team?.waitMs) || DELEGATE_WAIT_MS));
	const bridge = team ? createTeamBridge({ onCall: (holder, method, params) => teamCall(holder, method, params) }) : null;
	// T-356: which sessions get `notify_phone`. One an outside connection opened (or a sub-session of it) and a read-only
	// one do not; a session may become read-only later, so a call is checked again (teamCall).
	const isOutside = (device) => device?.outside === true || String(device?.id ?? "").startsWith("outside:");
	const readOnlyMode = (agentId, mode) => Object.hasOwn(READ_ONLY_MODES, agentId) && READ_ONLY_MODES[agentId] === mode;
	async function teamFor(depth, rootPid, { agentId, device, mode, collab = null } = {}) {
		if (!bridge) return { servers: [] };
		const outside = isOutside(device);
		const own = notifyTool && !outside && !readOnlyMode(agentId, mode) ? [notifyTool.tool] : [];
		const phone = phoneTools && !outside && !readOnlyMode(agentId, mode); // T-365 (lib/acp/phone-tools.js): listed while a phone can answer
		// T-390: a 协同 seat's session also reads its group's record (lib/acp/collab/group-read.js); read-only, so any mode.
		const group = () => (collab && groupTools ? groupTools.tools() : []);
		// A seat never delegates (design §1: no agents outside the group's board), so it gets the tools of depth 1.
		const holder = { s: null, depth: collab ? Math.max(1, depth) : depth, outside, phone, collab, get extra() { return [...(phone ? [...own, ...phoneTools.list()] : own), ...group()]; } };
		const token = bridge.register(holder, { rootPid }); // only the agent's process tree may use it (T-123)
		try {
			return { servers: [await bridge.serverFor(token)], holder, token };
		} catch {
			bridge.unregister(token);
			return { servers: [] };
		}
	}
	const bindTeam = (s, t) => {
		if (!t.holder) return;
		t.holder.s = s;
		s.teamToken = t.token;
		s.depth = t.holder.depth;
		s.teamExtra = t.holder.extra;
	};
	const dropTeam = (t) => t?.token && bridge?.unregister(t.token);
	const inTeam = (agentId) => canSee("computer", agentId); // "allowed into the team discussion" (D23)
	const boardFrame = () => broadcastPhones({ type: "team/board", tasks: board.list() });
	const delegationFrame = (parent, f) => broadcastAgent(parent.agentId, { type: "team/delegation", parentSessionId: parent.id, ...f });

	async function teamCall(holder, method, params) {
		if (method === "hint") return hintFor(holder.depth, holder.extra).trim(); // asked while the session starts
		if (method === "tools") return toolsFor(holder.depth, holder.extra);
		const s = holder.s;
		if (!s || sessions.get(s.id) !== s) throw new Error("this session has ended");
		if (method === "team_agents") {
			const all = await catalog.list({ check: inTeam });
			return toolText(JSON.stringify({ agents: all.filter((a) => inTeam(a.id)).map((a) => ({ id: a.id, name: a.name, state: a.state, ...(a.id === s.agentId ? { you: true } : {}) })) }));
		}
		if (method === "notify_phone" && notifyTool) {
			if (holder.outside) return toolText("not in a session opened by an outside connection", true);
			if (readOnlyMode(s.agentId, modeOfOptions(s.configOptions))) return toolText("not in a read-only session", true);
			const agent = await Promise.resolve(catalog.get?.(s.agentId, { check: false })).catch(() => null);
			const r = await notifyTool.send(agent?.name || s.info?.agentInfo?.title || s.agentId, params);
			return toolText(r.text, !r.ok);
		}
		if (holder.collab && groupTools?.has(method)) return groupTools.call(holder.collab, method, params); // T-390
		if (holder.phone && phoneTools.has(method)) {
			if (readOnlyMode(s.agentId, modeOfOptions(s.configOptions))) return toolText("not in a read-only session", true);
			return phoneTools.call(method, params, { sessionId: s.id });
		}
		if (method === "team_board_read") return toolText(`${boardLine()}\n\n${quoteMarkers(JSON.stringify({ tasks: board.list() }))}`); // T-375
		if (method === "team_board_post") {
			const own = (id) => { const t = board.get(id); return t && (t.sessionId === s.id || t.parentSessionId === s.id); };
			if (params.taskId && !own(params.taskId)) return toolText("no such task of this session: see team_board_read", true);
			const t = typeof params.taskId === "string" && params.taskId ? board.update(params.taskId, { status: params.status, title: params.title }) : typeof params.title === "string" && params.title.trim() ? board.add({ title: params.title, status: params.status ?? "open", agent: s.agentId, sessionId: s.id }) : null;
			if (!t) return toolText("give a title for a new task, or the taskId of an existing one", true);
			boardFrame();
			return toolText(JSON.stringify({ task: t }));
		}
		if (holder.collab && (method === "team_delegate" || method === "team_wait")) return toolText("refused: a 协同 seat does not delegate; the host splits work into tasks on the group's board", true);
		if (method === "team_delegate") {
			if (holder.depth > 0) return toolText("refused: a delegated session cannot delegate further (one level only)", true);
			return delegate(s, params);
		}
		if (method === "team_history_read") {
			// T-310: only the session this one took over from (a hand-off, or the parent of a delegated task).
			if (!s.handoffFrom) return toolText("this session did not take over work from another session: there is no earlier history to read", true);
			let got = null;
			try {
				got = await eventsFor(s.handoffFrom, { kind: s.origin === "computer" ? "computer" : "phone", id: s.deviceId });
			} catch {
				got = null;
			}
			if (!got) return toolText("the earlier session's history cannot be read now", true);
			return toolText(fromAgent({ sessionId: s.handoffFrom, agent: got.agentId, what: "earlier turns of the session you took over" }, historyPage(got.events, { from: params.from, limit: params.limit }).text)); // T-375
		}
		if (method === "team_wait") {
			if (holder.depth > 0) return toolText("refused: a delegated session has no delegated tasks", true);
			const job = typeof params.taskId === "string" ? s.delegations.get(params.taskId) : undefined;
			if (!job) return toolText("no delegated task with this taskId in this session (its answer may already have been returned)", true);
			return awaitDelegation(s, params.taskId, job);
		}
		throw new Error(`unknown tool: ${clamp(method, 60)}`);
	}

	/** Ask the phone, in the parent session: once or not at all. */
	const askDelegation = (parent, agentId, task, cwd) => new Promise((resolve) => {
		const approvalId = `${parent.id}#d${++approvalSeq}`;
		const entry = { resolve: (r) => resolve(r?.outcome?.outcome === "selected" && r.outcome.optionId === "delegate"), options: DELEGATE_OPTIONS };
		request(parent, parent.approvals, approvalId, entry, { type: "approval/requested", rpcId: approvalId, approvalId, toolName: "team_delegate", callId: "", reason: `${agentId}: ${task}`, /* T-380: the whole task (≤ MAX_TASK); the app makes it read before Delegate works */ options: DELEGATE_OPTIONS, delegate: { agent: agentId, cwd } });
	});

	async function startChild(parent, agentId, folder, device) {
		const { cwd } = folder;
		const confirm = () => {
			if (sessions.get(parent.id) !== parent || parent.stopped || parent.endReason || !inTeam(agentId)) throw gone();
			folder.confirm();
		};
		const { client, info, entry } = await spawnFor(agentId, cwd, device, { parentId: parent.id, confirm });
		const t = await teamFor(1, client.pid, { agentId, device });
		// T-380: a read-only parent hands work to a read-only child (delegate() refuses an agent with no such mode).
		const readOnly = readOnlyMode(parent.agentId, modeOfOptions(parent.configOptions)) ? READ_ONLY_MODES[agentId] : undefined;
		try {
			confirm();
			const r = await client.newSession({ cwd, mcpServers: t.servers });
			const s = newState(agentId, String(r.sessionId), cwd, client, info, device);
			s.origin = "team";
			s.parentId = parent.id;
			s.configOptions = Array.isArray(r?.configOptions) ? r.configOptions : null;
			bindTeam(s, t);
			await applyMode(s, readOnly);
			confirm();
			register(s, entry, device);
			parent.children.add(s.id);
			return s;
		} catch (err) {
			dropTeam(t);
			client.kill();
			throw entry.endedBy ? gone() : err;
		}
	}

	async function delegate(parent, params) {
		const agentId = typeof params.agent === "string" ? params.agent : "";
		const task = typeof params.task === "string" ? params.task.trim() : "";
		if (!task) return toolText("task is required", true);
		if (task.length > MAX_TASK) return toolText(`the task is too long (at most ${MAX_TASK} characters): send a shorter one and name the files instead`, true);
		if (!AGENT_ID.test(agentId) || !inTeam(agentId) || !(await catalog.has(agentId))) return toolText(`no agent "${clamp(agentId, 80)}" in the team: see team_agents`, true);
		if (readOnlyMode(parent.agentId, modeOfOptions(parent.configOptions)) && !phoneMayUseMode(agentId, READ_ONLY_MODES[agentId])) return toolText(`refused: this session is read-only and ${clamp(agentId, 80)} has no read-only mode`, true);
		const requested = params.cwd === undefined || params.cwd === "" ? parent.cwd : params.cwd;
		const folder = delegationDirectory(parent.cwd, requested);
		if (!folder) return toolText("cwd must be an existing, unprotected folder inside this session's folder", true);
		if (delegating >= maxDelegations) return toolText(`${delegating} delegated tasks are running (the most at once): wait for one to finish`, true);
		if ([...parent.approvals.keys()].filter((id) => id.startsWith(`${parent.id}#d`)).length >= MAX_PENDING_DELEGATIONS) return toolText("another delegation is already waiting for the user's approval on the phone: call team_wait with its taskId", true);
		const t0 = teamNow();
		parent.delegationTimes = parent.delegationTimes.filter((t) => t0 - t < DELEGATION_WINDOW_MS);
		if (parent.delegationTimes.length >= perHour) {
			const wait = Math.max(1, Math.ceil((parent.delegationTimes[0] + DELEGATION_WINDOW_MS - t0) / 60_000));
			return toolText(`refused: this session already asked for ${perHour} delegations in the last hour (the most): do the work yourself, or try again in ${wait} min`, true);
		}
		parent.delegationTimes.push(t0); // synchronous with the checks above: parallel calls cannot slip past them
		const rec = board.add({ title: titleOf(params.title) || `${agentId} task`, status: "open", agent: agentId, parentSessionId: parent.id });
		boardFrame();
		// The work goes on without the call (T-93 rest): the call waits at most `waitMs`, then team_wait fetches it.
		const job = { agentId, phase: "asking", result: null };
		job.done = runDelegation(parent, params, agentId, task, folder, rec, job)
			.then((r) => (job.result = r), () => (job.result = toolText(`${agentId} failed`, true)))
			.then(() => {
				// answers nobody fetched: keep the newest few
				const kept = [...parent.delegations].filter(([, j]) => j.result);
				for (const [id] of kept.slice(0, Math.max(0, kept.length - MAX_KEPT_ANSWERS))) parent.delegations.delete(id);
			});
		parent.delegations.set(rec.id, job);
		return awaitDelegation(parent, rec.id, job);
	}

	/** Wait at most `waitMs` for a delegated task: its answer (handed over once), or where it stands and its taskId. */
	async function awaitDelegation(parent, taskId, job) {
		let timer;
		await Promise.race([job.done, new Promise((r) => { timer = setTimeout(r, waitMs); timer.unref?.(); })]);
		clearTimeout(timer);
		if (job.result) {
			parent.delegations.delete(taskId);
			return job.result;
		}
		if (sessions.get(parent.id) !== parent) throw new Error("this session has ended");
		const where = { asking: "still waiting for the user's approval on the phone", starting: `approved, ${job.agentId} is starting` }[job.phase] ?? `${job.agentId} is still working on it`;
		return toolText(JSON.stringify({ taskId, status: job.phase === "asking" ? "waiting-for-approval" : "running", note: `${where}: call team_wait with this taskId to get the answer` }));
	}

	async function runDelegation(parent, params, agentId, task, folder, rec, job) {
		const settle = (status, text, isError = true, child) => {
			if (status !== "done" && !inTeam(agentId)) status = "reassign"; // switched off meanwhile (T-89)
			board.update(rec.id, { status });
			boardFrame();
			delegationFrame(parent, { taskId: rec.id, agent: agentId, status, ...(child ? { sessionId: child.id } : {}) });
			return toolText(text, isError);
		};
		delegationFrame(parent, { taskId: rec.id, agent: agentId, status: "asking" });
		if (!(await askDelegation(parent, agentId, task, folder.cwd))) return settle("stopped", "the user did not approve this delegation");
		job.phase = "starting"; // answered: on a busy computer the agent takes seconds to start, and the caller must not be told to wait for the user
		if (sessions.get(parent.id) !== parent || parent.stopped) return settle("stopped", "stopped");
		if (delegating >= maxDelegations) return settle("failed", "too many delegated tasks are running: wait for one to finish");
		delegating++;
		let child;
		try {
			try {
				child = await startChild(parent, agentId, folder, { kind: "phone", id: parent.deviceId });
			} catch (err) {
				return settle(err?.code === "agent-not-found" ? "stopped" : "failed", `could not start ${agentId} (${err?.code ?? "failed"})`);
			}
			job.phase = "running";
			board.update(rec.id, { status: "in_progress", sessionId: child.id });
			boardFrame();
			delegationFrame(parent, { taskId: rec.id, agent: agentId, status: "running", sessionId: child.id });
			emit(child, "user/message", { messageId: `${child.id}#u1`, text: clamp(task, 2000) });
			// T-310: the parent's request and latest turns go after the task (never cutting it); the rest via team_history_read.
			child.handoffFrom = parent.id;
			const context = buildHandoffContext(parent.events, { from: parent.agentId, sessionId: parent.id, budgetTokens: handoffBudget(handoffTokens), readTool: true }).text;
			await runTurn(child, [...delegationPrompt(parent, task, params), ...(context ? [{ type: "text", text: `${HANDOFF_CONTEXT}\n${context}` }] : [])]); // T-373, T-375
			const ended = child.events.findLast((e) => e.type === "turn/end");
			const answer = child.events.filter((e) => e.type === "assistant/message" && e.data.turn === child.turn).map((e) => e.data.text).join("\n\n");
			if (sessions.get(child.id) === child) end(child, "delegation-done");
			// Its process can be gone before the reason is noted: not in the team and not finished says the same.
			if (SWITCHED_OFF.has(child.endReason) || (ended?.data?.reason !== "completed" && !inTeam(agentId))) return settle("reassign", `${agentId} was taken out of the team on the computer`, true, child);
			if (parent.stopped || child.endReason === "tree-stopped" || child.endReason === "parent-ended") return settle("stopped", "stopped by the user", true, child);
			const said = (text) => fromAgent({ sessionId: child.id, agent: agentId, what: "its answer to the task you delegated" }, text); // T-375
			if (ended?.data?.reason !== "completed") return settle("failed", `${agentId} did not finish (${ended?.data?.reason ?? "ended"})${answer ? `:\n${said(clamp(answer, MAX_TEXT))}` : ""}`, true, child);
			return settle("done", answer ? said(answer) : "(no answer)", false, child);
		} finally {
			delegating--;
		}
	}

	/** End a whole tree: the root (or the root of a delegated session) and every sub-session. */
	function stopTree(s) {
		const root = (s.parentId && sessions.get(s.parentId)) || s;
		root.stopped = true;
		let n = 0;
		for (const id of [...root.children]) {
			const c = sessions.get(id);
			if (c) {
				end(c, "tree-stopped");
				n++;
			}
		}
		stopAgentTurn(root);
		end(root, "tree-stopped");
		return n + 1;
	}

	/** A session the device may use: active or openable, of an agent it can see. */
	function gate(device, sessionId) {
		const parsed = parseHubSessionId(sessionId);
		if (!parsed || !canSee(device.kind, parsed.agentId)) return null;
		return parsed;
	}

	// ── attachments (/attachment with an acp: session id) ──
	function serveAttachment(req, res, device, sessionId, attachmentId) {
		const parsed = gate(device, sessionId);
		const s = parsed && (sessions.get(sessionId) ?? recentRead(sessionId));
		const att = s?.attachments.get(String(attachmentId ?? ""));
		if (!att) {
			logAttachmentFailure(logger, sessionId, attachmentId, 404, "attachment-not-found"); // T-129: an evicted ACP image (memory only) lands here
			return error(res, 404, "attachment-not-found");
		}
		let buf;
		if (att.data) buf = Buffer.from(att.data, "base64");
		else {
			// A path the agent named: the same identity checks as the file routes (T-62).
			if (isProtectedPath(att.path)) return error(res, 403, "path-protected");
			let fd;
			try {
				fd = openSync(att.path, "r");
				const st = fstatSync(fd);
				if (!st.isFile() || st.size > MAX_ATTACHMENT_BYTES) return error(res, 404, "attachment-not-found");
				if (isProtectedFile(st) || !isStillAt(att.path, st)) return error(res, 403, "path-protected"); // as the file routes: the full walk only for a file with several names
				buf = Buffer.alloc(st.size);
				let off = 0;
				while (off < st.size) {
					const n = readSync(fd, buf, off, st.size - off, off);
					if (n <= 0) break;
					off += n;
				}
				buf = buf.subarray(0, off);
			} catch {
				return error(res, 404, "attachment-not-found");
			} finally {
				if (fd !== undefined) closeSync(fd);
			}
		}
		return sendAttachment(req, res, buf, { mediaType: att.mediaType, meta: { name: att.name ?? null }, key: `${sessionId}/${attachmentId}`, logger, thumbs: thumbs() });
	}

	// A parent of an agent this device may not see is not named (a computer sees only team agents).
	const parentOf = (device, id) => (id && gate(device, id) ? { parentSessionId: id } : {});
	const listView = (device, agentId, x, id = handoffs.idOfNative(`acp:${agentId}:`, x.sessionId) ?? hubSessionId(agentId, x.sessionId), live = sessions.get(id)) => ({ id, agent: agentId, cwd: typeof x.cwd === "string" ? x.cwd : null, title: typeof x.title === "string" ? clamp(displayText(x.title), 200) : "", updatedAt: x.updatedAt ?? null, active: Boolean(live), ...parentOf(device, live?.parentId) });

	const querySessions = (agentId, cwd, device) => computerRead(device, () => querySessionsNow(agentId, cwd, device));
	async function querySessionsNow(agentId, cwd, device) {
		const { client } = await spawnFor(agentId, undefined, device);
		try {
			const out = [];
			let cursor;
			for (let page = 0; page < 10; page++) {
				const r = await client.listSessions({ ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) });
				for (const row of Array.isArray(r?.sessions) ? r.sessions : []) {
					if (typeof row?.sessionId !== "string" || !row.sessionId) continue;
					if (agentId === "antigravity-acp" && cwd && (typeof row.cwd !== "string" || relative(cwd, row.cwd) !== "")) continue;
					out.push(row);
				}
				cursor = r?.nextCursor;
				if (!cursor) break;
			}
			return out;
		} finally {
			client.kill();
			await client.exitedPromise;
		}
	}

	/** `/agents/<sub>` routes for sessions. `device` comes from lib/acp/wire.js. */
	/** T-212 (2): the read-only mode a side question runs in, per agent (none known: the agent's asking mode). */
	const SIDE_MODES = { "codex-acp": "read-only", "claude-acp": "plan", "antigravity-acp": "plan" };
	/** T-212 (2): whether `parentId` can take a side question now: a parallel session of the same agent. */
	async function sideQuestionSupport(parentId, device) {
		const parsed = gate(device, parentId);
		const parent = parsed && (sessions.get(parentId) ?? recentRead(parentId));
		if (!parent) return { available: false, reason: "session-not-open" };
		if (!canSee(device.kind, parent.agentId) || !(await catalog.has(parent.agentId))) return { available: false, reason: "agent-not-found" };
		if (processes.list().length >= maxProcesses) return { available: false, reason: "agent-process-limit" };
		return { available: true };
	}
	/** T-212 (2): start the side session and ask; answers its id. The main session is not touched. */
	async function sideQuestion(parentId, text, device) {
		const support = await sideQuestionSupport(parentId, device);
		if (!support.available) throw Object.assign(new Error(support.reason), { status: support.reason === "agent-process-limit" ? 429 : 409, code: support.reason });
		const parent = sessions.get(parentId) ?? recentRead(parentId);
		const child = await create(parent.agentId, parent.cwd, device, SIDE_MODES[parent.agentId]);
		child.sideOf = parent.id;
		sideQuestionForks().add(child.id, parent.id);
		const reference = formatConversationReference({ id: parent.id, title: clamp(parent.title ?? "", 120) }, messagesOfHubEvents(parent.events));
		emit(child, "user/message", { messageId: `${child.id}#u${child.turn + 1}`, text: clamp(text, 2000) });
		void runTurn(child, [{ type: "text", text }, { type: "text", text: SIDE_QUESTION_NOTE }, { type: "text", text: reference }]);
		return child.id;
	}
	/** T-212 (2): the side session's reply so far; null when it is not one this device may read. */
	function sideQuestionAnswer(id, device) {
		const s = gate(device, id) && (sessions.get(id) ?? recentRead(id));
		if (!s) return null;
		const text = answerAfterQuestion(messagesOfHubEvents(s.events));
		return { done: !s.turnRunning && (s.turn > 0 || Boolean(s.endReason)), text };
	}
	/** T-212 (2): drop the side session: its process ends; the agent keeps its own record (D51). */
	function sideQuestionDrop(id, device) {
		const s = gate(device, id) && sessions.get(id);
		if (s && s.sideOf) end(s, "side-question-dropped");
	}

	/** T-212: a held conversation's messages for an `@` reference (open, or read in the last minutes); never starts an agent. */
	function conversationMessages(id, device) {
		const s = sessions.get(id) ?? recentRead(id);
		return s && gate(device, s.id) ? messagesOfHubEvents(s.events) : null;
	}

	async function handle(req, res, url, sub, method, device) {
		const perAgent = /^\/([^/]+)\/sessions$/.exec(sub);
		if (perAgent) {
			const agentId = perAgent[1];
			// Read the body first (same tick: see lib/routes/route-groups.js), then check.
			const body = method === "POST" ? await readJson(req, res) : null;
			if (method === "POST" && body === undefined) return;
			if (method === "POST" && !isPaired(device)) return error(res, 404, "not-found"); // revoked while the body arrived
			if (!canSee(device.kind, agentId) || !(await catalog.has(agentId))) return error(res, 404, "agent-not-found");
			if (method === "GET") {
				try {
					const rows = await querySessions(agentId, url.searchParams.get("cwd"), device);
					// T-212: temporary side-question sessions are not listed.
					const forks = sideQuestionForks();
					const unique = new Map();
					for (const row of rows) {
						const item = listView(device, agentId, row);
						if (forks.has(item.id) || unique.has(item.id)) continue;
						item.cwd = sessions.get(item.id)?.cwd || handoffs.get(item.id)?.cwd || item.cwd;
						unique.set(item.id, item);
					}
					const listed = [...unique.values()];
					const waiting = handoffs.waiting(`acp:${agentId}:`, now() - HELD_LIST_MS).filter((w) => !listed.some((row) => row.id === w.id)); // T-356
					const cwd = url.searchParams.get("cwd");
					for (const w of waiting) if (!cwd || cwd === w.cwd) listed.unshift({ id: w.id, agent: agentId, cwd: w.cwd, title: "", updatedAt: new Date(w.at).toISOString(), active: sessions.has(w.id) });
					return sendJson(res, 200, { ok: true, agent: agentId, sessions: listed });
				} catch (err) {
					return failure(res, err, agentId);
				}
			}
			if (method !== "POST") return error(res, 405, "method-not-allowed");
			if (device.kind === "computer") return error(res, 403, "device-not-allowed", "a computer device can only read");
			const cwd = typeof body?.cwd === "string" && isAbsolute(body.cwd) ? body.cwd : null;
			if (!cwd) return error(res, 400, "bad-request", "cwd (an absolute folder) is required");
			if (isProtectedPath(cwd)) return error(res, 403, "path-protected");
			if (body?.mode !== undefined && !phoneMayUseMode(agentId, body.mode)) return error(res, 400, "mode-not-allowed", "only modes that ask the phone");
			if (device.outside && body?.mode !== undefined && OUTSIDE_NOT[agentId] === body.mode) return error(res, 400, "mode-not-allowed", "an outside connection's session asks before every step");
			try {
				const s = await create(agentId, cwd, device, body?.mode ?? (device.outside ? OUTSIDE_START[agentId] : undefined));
				if (!device.outside) rememberChoice(s, { agentChoice: true, cwd }); // the phone's remembered choice is the phone's
				return sendJson(res, 200, { ok: true, sessionId: s.id, agent: agentId, configOptions: s.configOptions });
			} catch (err) {
				return failure(res, err, agentId);
			}
		}

		if (sub === "/history") {
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			const sessionId = url.searchParams.get("sessionId");
			const parsed = gate(device, sessionId);
			if (!parsed) return error(res, 404, "session-not-found");
			let s = sessions.get(sessionId);
			if (!s) {
				const cwd = handoffs.get(sessionId)?.cwd || url.searchParams.get("cwd");
				if (!cwd || !isAbsolute(cwd)) return error(res, 400, "bad-request", "cwd is required to open a session that is not active");
				if (isProtectedPath(cwd)) return error(res, 403, "path-protected");
				try {
					s = await readHistory(parsed.agentId, parsed.id, cwd, device);
				} catch (err) {
					// T-356: it took work over and was never used, and the agent did not save it: an empty chat that still waits.
					if (handoffs.get(sessionId)?.waiting && !err?.status && !isAuthError(err) && !isBusyError(err)) {
						return sendJson(res, 200, { ok: true, sessionId, agent: parsed.agentId, events: [], configOptions: configCache?.get(parsed.agentId) ?? null, title: "", running: false, ...handoffView(device, sessionId) });
					}
					return failure(res, err, parsed.agentId);
				}
			}
			return sendJson(res, 200, { ok: true, sessionId: s.id, agent: s.agentId, events: s.events, ...(s.degraded ? { degraded: true } : {}), ...(folderGone(s.cwd) ? { folderMissing: true } : {}), configOptions: s.configOptions, title: s.title, running: s.turnRunning, ...handoffView(device, s.id), ...parentOf(device, s.parentId), ...(s.children?.size ? { children: [...s.children].filter((id) => gate(device, id)) } : {}) });
		}

		if (sub === "/commands") {
			// T-167: what the agent itself said it offers (commands and skills), used as `/name` text. Empty until
			// the agent has sent its list for that folder; an agent that never sends one has no list on the phone.
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			const sessionId = url.searchParams.get("sessionId");
			const parsed = gate(device, sessionId);
			if (!parsed) return error(res, 404, "session-not-found");
			const cwd = (sessions.get(sessionId) ?? recentReads.get(sessionId)?.s)?.cwd ?? url.searchParams.get("cwd") ?? "";
			return sendJson(res, 200, { ok: true, commands: [], skills: agentCommands.get(`${parsed.agentId}\n${cwd}`) ?? [] });
		}

		if (sub === "/code-search") {
			// T-223: code search in the session's own folder (never a folder the phone names), protected paths left out.
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			if (device.kind === "computer") return error(res, 403, "device-not-allowed");
			const sessionId = url.searchParams.get("sessionId");
			if (!gate(device, sessionId)) return error(res, 404, "session-not-found");
			const cwd = (sessions.get(sessionId) ?? recentReads.get(sessionId)?.s)?.cwd;
			if (!cwd) return error(res, 404, "session-not-found");
			const r = await searchCode(cwd, searchParamsOf(url.searchParams));
			return r.error ? error(res, r.status, r.error) : sendJson(res, 200, { ok: true, ...r.result });
		}

		if (sub === "/file-mentions") {
			// T-161: `@` candidates in the session's folder, protected paths left out (lib/file-mentions.js).
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			// T-379: file names are a phone's, as for /code-search; the folder may come from the query string.
			if (device.kind === "computer") return error(res, 403, "device-not-allowed");
			const sessionId = url.searchParams.get("sessionId");
			if (!gate(device, sessionId)) return error(res, 404, "session-not-found");
			const cwd = (sessions.get(sessionId) ?? recentReads.get(sessionId)?.s)?.cwd ?? url.searchParams.get("cwd") ?? "";
			const r = await folderFileMentions(cwd, url.searchParams.get("q") ?? "");
			return r.error ? error(res, r.status, r.error) : sendJson(res, 200, { ok: true, items: r.items, ...(r.skipped ? { skipped: r.skipped } : {}) });
		}

		if (sub === "/queue" && method !== "POST") {
			// T-400: what waits to be sent, as the phone's queue dock reads DSH's `/api/queue`.
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			const sessionId = url.searchParams.get("sessionId");
			if (!gate(device, sessionId)) return error(res, 404, "session-not-found");
			const s = sessions.get(sessionId);
			return sendJson(res, 200, { ok: true, queue: s ? sendQueue.rows(s) : [] });
		}

		if (sub === "/team" && board) {
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			const tasks = board.list().filter((t) => (t.agent ? canSee(device.kind, t.agent) : device.kind === "phone")).map(({ parentSessionId, ...t }) => ({ ...t, ...parentOf(device, parentSessionId) }));
			const delegations = [...sessions.values()].filter((x) => x.parentId && canSee(device.kind, x.agentId)).map((x) => ({ sessionId: x.id, ...parentOf(device, x.parentId), agent: x.agentId, running: x.turnRunning }));
			return sendJson(res, 200, { ok: true, tasks, delegations, maxDelegations });
		}

		// POST routes on a session
		const action = /^\/(send|cancel|respond|config|release|stop-tree|queue)$/.exec(sub);
		if (!action) return error(res, 404, "not-found");
		if (method !== "POST") return error(res, 405, "method-not-allowed");
		const body = await readJson(req, res, action[1] === "send" && device.kind !== "computer" ? 64 * 1024 * 1024 : undefined);
		if (body === undefined) return;
		// The pairing may have been revoked while the body arrived (up to 64 MB): check it again, as parallel.js does.
		if (!isPaired(device)) return error(res, 404, "not-found");
		if (device.kind === "computer") return error(res, 403, "device-not-allowed", "a computer device can only read");
		if (action[1] === "respond" && respondDiscussion?.(res, body, device)) return;
		const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
		const parsed = gate(device, sessionId);
		if (!parsed) return error(res, 404, "session-not-found");
		let s = sessions.get(sessionId);

		if (action[1] === "send") {
			const store = body.requestId == null ? null : receipts();
			if (body.requestId != null && (typeof body.requestId !== "string" || !/^[a-z0-9-]{8,64}$/i.test(body.requestId))) return error(res, 400, "bad-request", "invalid requestId");
			const key = store?.receiptKeyOf(sessionId, null, body.requestId);
			const replay = () => {
				if (!store) return false;
				store.pruneReceipts();
				const entry = store.sendReceipts.get(key);
				if (entry?.status !== "done") return false;
				sendJson(res, 202, entry.result);
				return true;
			};
			if (replay()) return;
			const text = typeof body?.text === "string" ? body.text : "";
			const images = (Array.isArray(body?.images) ? body.images : []).slice(0, MAX_IMAGES_HARD).filter((im) => typeof im?.data === "string" && im.data !== "" && /^image\//.test(String(im?.mediaType)));
			if (text.trim() === "" && images.length === 0) return error(res, 400, "empty-text");
			if (images.some((im) => im.data.length > MAX_IMAGE_B64)) return error(res, 413, "image-too-large", `an image may be up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
			if (totalImageBytes(images) > MAX_MESSAGE_IMAGE_BYTES) return error(res, 413, "images-too-large-total");
			if (!s) {
				const cwd = handoffs.get(sessionId)?.cwd || body?.cwd;
				if (typeof cwd !== "string" || !isAbsolute(cwd)) return error(res, 404, "session-not-found");
				if (isProtectedPath(cwd)) return error(res, 403, "path-protected");
				try {
					s = await open(parsed.agentId, parsed.id, cwd, device);
				} catch (err) {
					return failure(res, err, parsed.agentId);
				}
			}
			if (!stillAllowed(s.agentId, device, s.client)) return error(res, 404, "agent-not-found");
			if (device.outside && s.fullAuto) return error(res, 403, "full-auto-phone-only", "this session is in full auto: only the phone sends to it"); // T-380
			if (replay()) return;
			// T-161: `@` file references also go as `resource_link`s (lib/file-mentions.js).
			// T-212: `@` conversations, read on this computer and sent after the text as marked reference blocks.
			const refs = await buildConversationReferences(parseConversationRefs(body?.refs, s.id), (ref) => (ref.id.startsWith("acp:") ? conversationMessages(ref.id, device) : dshConversation?.(ref.id) ?? null));
			if (!stillAllowed(s.agentId, device, s.client) || s.endReason) return error(res, 404, "agent-not-found");
			if (replay()) return;
			let result = null;
			const brief = { device, blocks: phoneBlocks(body?.brief) }; // T-373: read when the message goes
			// T-400: while a turn runs (or others wait) the message waits here; `mode: "steer"` stops the turn to go first.
			if (s.turnRunning || sendQueue.size(s)) {
				const steer = body?.mode === "steer";
				const kept = sendQueue.add(s, { text, images, refs, brief }, { first: steer });
				if (kept.error) return error(res, kept.error === "queue-full" ? 409 : 413, kept.error);
				const stopping = steer && s.turnRunning;
				if (steer) sendQueue.sendNow(s);
				else sendQueue.drain(s);
				// Still waiting, or already sent by the queue (nothing ran): then it is this turn.
				result = sendQueue.rows(s).some((r) => r.id === kept.id) ? { ok: true, accepted: true, queued: true, queueId: kept.id, sessionId: s.id, note: stopping ? "stopping-turn" : "held-until-idle" } : { ok: true, accepted: true, sessionId: s.id, turn: s.turn };
			}
			result ??= { ok: true, accepted: true, sessionId: s.id, turn: deliver(s, text, images, refs, brief) };
			if (store) {
				store.sendReceipts.set(key, { status: "done", result, at: now() });
				store.pruneReceipts();
				store.persistReceipts();
			}
			return sendJson(res, 202, result);
		}
		if (!s) return error(res, 404, "session-not-found");
		if (action[1] === "stop-tree") return sendJson(res, 200, { ok: true, ended: stopTree(s) });
		if (action[1] === "queue") return sendQueue.answer(res, s, body, { sendJson, error }); // T-400
		if (action[1] === "cancel") return cancelTurn(s), sendJson(res, 200, { ok: true, accepted: true });
		if (action[1] === "respond") {
			// The app's generic respond (wrist, notification, the DSH-style card) sends { kind: "question" | "approval" |
			// "cancel", rpcId, approvalId?, outcome? }: its rpcId is the Hub's questionId / approvalId (audit 2026-12-02).
			const questionId = typeof body?.questionId === "string" ? body.questionId : body?.kind === "question" && typeof body?.rpcId === "string" ? body.rpcId : null;
			if (questionId !== null) {
				const q = s.questions.get(questionId);
				if (!q) return error(res, 404, "respond-not-pending");
				const act = body.action === "decline" || body.action === "cancel" ? body.action : "accept";
				settleQuestion(s, questionId, act === "accept" ? { action: "accept", content: contentOfAnswers(q.schema, body.answers) } : { action: act });
				return sendJson(res, 200, { ok: true, accepted: true });
			}
			const approvalId = typeof body?.approvalId === "string" ? body.approvalId : typeof body?.rpcId === "string" ? body.rpcId : "";
			const p = s.approvals.get(approvalId);
			if (!p) return error(res, 404, "respond-not-pending");
			if (body.kind === "cancel" || body.outcome === "cancelled") {
				settleApproval(s, approvalId, { outcome: { outcome: "cancelled" } }, "cancelled");
				return sendJson(res, 200, { ok: true, accepted: true });
			}
			// By optionId, else by kind (`allowed-once` / `rejected` from an app that knows only the old outcomes).
			const wantKind = OPTION_KINDS.has(body.kind) ? body.kind : body.outcome === "allowed-once" ? "allow_once" : body.outcome === "rejected" ? "reject_once" : "";
			const opt = typeof body.optionId === "string" ? p.options.find((o) => o.optionId === body.optionId) : p.options.find((o) => o.kind === wantKind);
			if (!opt) return error(res, 400, "approval-option-invalid", "optionId (or kind) must be one of the offered options");
			// T-133: words with a plan answer ("tell the agent what to change", or how to go on) become the next message.
			const reply = p.plan ? planReplyText(body.text) : "";
			if (reply && !p.local && OPTION_KINDS.has(opt.kind) && opt.kind.startsWith("reject")) s.planReply = reply;
			settleApproval(s, approvalId, { outcome: { outcome: "selected", optionId: opt.optionId }, ...(p.local && reply ? { reply } : {}) }, outcomeOfKind(opt.kind), opt.optionId);
			return sendJson(res, 200, { ok: true, accepted: true });
		}
		if (action[1] === "config") {
			const configId = typeof body?.configId === "string" ? body.configId : "";
			const opt = Array.isArray(s.configOptions) ? s.configOptions.find((o) => o.id === configId) : null;
			if (!opt) return error(res, 400, "bad-request", "unknown configId");
			// T-309 rule 7: only a value the agent offered goes to it; a "Default" placeholder (or any other made-up id) never does.
			if (!configValueOffered(opt, body.value)) return error(res, 400, "bad-request", "not a value this option offers");
			const isMode = opt.category === "mode" || opt.id === "mode";
			// T-241 (D87): full auto only with the phone's confirmation; the flag lets the agent's own notice of it stand.
			const fullAuto = isMode && isFullAutoMode(s.agentId, body.value);
			if (fullAuto && body.confirmFullAuto !== true) return error(res, 400, "full-auto-not-confirmed", "full auto needs confirmFullAuto");
			if (isMode && !fullAuto && !phoneMayUseMode(s.agentId, body.value)) return error(res, 400, "mode-not-allowed", "only modes that ask the phone");
			const wasFullAuto = s.fullAuto === true;
			if (isMode) s.fullAuto = fullAuto;
			try {
				const r = await s.client.setConfigOption(s.agentSessionId, configId, body.value);
				if (Array.isArray(r?.configOptions)) s.configOptions = r.configOptions;
				if (isMode) rememberChoice(s, { agentChoice: true }); // full auto is never remembered (phoneMayUseMode)
				if (isMode && fullAuto !== wasFullAuto) logger?.info?.(`${s.agentId}: full auto ${fullAuto ? "on" : "off"} from the phone`);
				broadcastAgent(s.agentId, { type: "session/context", sessionId: s.id, agent: s.agentId, configOptions: s.configOptions });
				return sendJson(res, 200, { ok: true, configOptions: s.configOptions });
			} catch (err) {
				if (isMode) s.fullAuto = wasFullAuto;
				return failure(res, err, s.agentId);
			}
		}
		// release: hand the session back to the computer (close it, end the process)
		if (s.info?.agentCapabilities?.sessionCapabilities?.close) await s.client.request("session/close", { sessionId: s.agentSessionId }, 3000).catch(() => {});
		end(s, "released");
		await s.client.exitedPromise;
		return sendJson(res, 200, { ok: true });
	}

	return {
		handle,
		serveAttachment,
		refreshAdapter(agentId) {
			for (const session of sessions.values()) {
				if (session.agentId !== agentId) continue;
				session.refreshAdapter = true;
				refreshIfIdle(session);
			}
		},
		/**
		 * T-316 (D116): an account switch moves these agents' idle sessions to the new account: each ends now and opens
		 * again (session/load) under it at its next message. A session with a running turn, an open question or
		 * sub-sessions keeps its process. Answers how many ended.
		 */
		endIdle(agentIds, reason = "account-switched") {
			let n = 0;
			for (const s of [...sessions.values()]) {
				if (!agentIds.includes(s.agentId) || s.turnRunning || s.approvals.size || s.questions.size || s.children.size || s.endReason) continue;
				end(s, reason);
				n++;
			}
			return n;
		},
		/**
		 * A lock-screen or watch answer that came over the relay (lib/phone-push.js): the sender is a registered phone.
		 * False when this Hub has no such pending approval.
		 */
		answerFromPush(approvalId, outcome) {
			const kind = outcome === "allowed-once" ? "allow_once" : "reject_once";
			for (const s of sessions.values()) {
				const opt = s.approvals.get(approvalId)?.options.find((o) => o.kind === kind);
				if (opt) return settleApproval(s, approvalId, { outcome: { outcome: "selected", optionId: opt.optionId } }, outcomeOfKind(kind), opt.optionId);
			}
			return false;
		},
		/**
		 * T-131: Stop on the lock-screen card (lib/live-activity.js): cancels session [sessionId]'s turn only while that
		 * turn ([turn], the card's) still runs; a later turn is not stopped by an old card. False when nothing was done.
		 */
		stopFromPush(sessionId, turn) {
			const s = sessions.get(sessionId);
			if (!s || !s.turnRunning || s.turn !== turn || s.client?.exited) return false;
			cancelTurn(s);
			return true;
		},
		/** A wrist text reply for a Hub session: false when it is not open any more; throws while a turn runs. */
		sendFromPush(sessionId, text) {
			const s = sessions.get(sessionId);
			if (!s || s.client.exited || s.endReason) return false;
			sendText(s, text).catch(() => {}); // the turn reports its own failure to the session
			return true;
		},
		pendingFrames,
		sessions,
		historyForImport,
		failure,
		conversationMessages,
		sideQuestionSupport,
		sideQuestion,
		sideQuestionAnswer,
		sideQuestionDrop,
		/**
		 * T-137: the message text the Hub already holds (open sessions, and the few histories read in the last minutes),
		 * searched literally and case-insensitively for `query`, newest message first. Starts no agent: a session that
		 * is not in memory is not searched (reading it would start its agent and hold the session, audit F9).
		 * `device` sees what the history route would show it. Hits: `{ id, text, at }`, the newest per session.
		 */
		searchHistory(query, device, limit = 30, { questions = false } = {}) {
			const needle = String(query ?? "").toLowerCase();
			if (!needle || !device || stopped) return [];
			const held = new Map();
			for (const s of sessions.values()) held.set(s.id, s);
			for (const [key, r] of recentReads) if (!held.has(key) && recentRead(key)) held.set(key, r.s);
			const hits = [];
			for (const s of held.values()) {
				if (!gate(device, s.id)) continue;
				for (let i = s.events.length - 1; i >= 0; i--) {
					const e = s.events[i];
					if (e.type !== "user/message" && (questions || e.type !== "assistant/message")) continue;
					const text = typeof e.data?.text === "string" ? e.data.text : "";
					if (!text.toLowerCase().includes(needle)) continue;
					// T-218: where it matched, the person's question or a reply.
					hits.push({ id: s.id, text, at: Number.isFinite(e.time) ? e.time : null, role: e.type === "user/message" ? "user" : "assistant" });
					break;
				}
			}
			return hits.sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, limit);
		},
		/** T-333: the user resumes a turn a restart cut off: open the session if needed, then send as usual. */
		async resumeTurn(sessionId, cwd, text, device) {
			if (!gate(device, sessionId)) throw gone();
			let s = sessions.get(sessionId);
			if (!s) {
				if (!cwd || !isAbsolute(cwd) || isProtectedPath(cwd)) throw Object.assign(new Error("path-protected"), { status: 403, code: "path-protected" });
				const { agentId, id } = parseHubSessionId(sessionId);
				s = await open(agentId, id, cwd, device);
			}
			if (!s.turnRunning) sendText(s, text).catch(() => {}); // the turn reports its own failure to the session
		},
		/** T-333: would this device be let into that session? */
		maySend: (sessionId, device) => Boolean(gate(device, sessionId)),
		create, source, sendText, endIn, failure, handoffContext, handoffBlock, tookOver,
		/** T-390 (协同): a seat's session is opened, cancelled and sent the group's new messages (lib/acp/collab/seats.js). */
		open, cancel: (s) => cancelTurn(s),
		sendGroupText(s, text) {
			if (s.client.exited || s.endReason) throw gone();
			if (s.turnRunning) throw Object.assign(new Error("turn-running"), { status: 409, code: "turn-running" });
			emit(s, "user/message", { messageId: `${s.id}#u${s.turn + 1}`, text: clamp(text, 2000) });
			return runTurn(s, [{ type: "text", text }, ...resourceLinksFor(s.cwd, text)]); // the @ picker's files, for a seat in the group's folder
		},
		setContextAgain: (fn) => { contextAgain = fn; },
		/** T-390: the 协同 seats' `group_read` (lib/acp/collab/group-read.js), set once the groups exist. */
		setGroupTools: (t) => { groupTools = t; },
		groupToolsOffered: () => Boolean(bridge && groupTools),
		/** T-390 H2 "look again" (lib/acp/look-again.js): another agent's read-only look comes back to this session. */
		lookBack(s, row, context) {
			if (s.endReason) return false;
			emit(s, "look/result", row);
			s.heldContext = s.heldContext ? `${s.heldContext}\n\n${context}` : context;
			s.heldAt = now();
			return true;
		},
		async stop(s, reason) {
			end(s, reason);
			await s.client.exitedPromise;
		},
		/** The agent was taken out of the team: its unfinished tasks wait for another (T-89). */
		leaveTeam(agentId) {
			const left = (board?.list() ?? []).filter((t) => t.agent === agentId && (t.status === "open" || t.status === "in_progress"));
			for (const t of left) board.update(t.id, { status: "reassign" });
			if (left.length) boardFrame();
		},
		endAll(reason = "hub-stopped") {
			stopped = true;
			recentReads.clear();
			endedSources.clear();
			for (const s of [...sessions.values()]) end(s, reason);
			bridge?.close();
		},
	};
}
