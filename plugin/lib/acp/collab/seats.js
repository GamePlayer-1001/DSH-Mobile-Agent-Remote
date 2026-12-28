/**
 * 协同 (T-390): the seats' lasting sessions (design §3.1, §6). Each seat is ONE session for the life of the group:
 *
 *   ACP agent   an Agent Hub session (lib/acp/hub.js `create`, and `open` = `session/load` after its process ended
 *               or the plugin restarted), in the folder and mode its permission gives (./permissions.js). The agent
 *               keeps its own history, so a call sends only the group's new messages.
 *   DSH         a real DSH conversation (owner Q4): made through the plugin's own new-session path
 *               (lib/routes/sessions.js `createSession`), its DSH Team mode switched off (`agentTeams.setEnabled`), each
 *               call sent as a user message the way `/send` sends one (`followup`), the answer read from its events.
 *
 * A seat's session is made the first time the seat is called on (seats nobody calls on start nothing). Its approvals
 * and questions are the Hub's own cards (they reach the phone and the lock screen as before, with `groupId` and
 * `seatId` added); `pending` lists them for the group's one "needs you" list and `cancel` stops the seat's turn and
 * answers them `cancelled` (the Hub's cancel). A used-up quota keeps the seat out until its reset time.
 */
import { EventEmitter } from "node:events";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { configValueOffered, parseHubSessionId } from "../hub.js";
import { DSH_AGENT_ID } from "../switches.js";
import { blocksToText } from "../../timeline.js";
import { modeFor, scratchFolder, talkLevel, taskModeFor, usesFolder } from "./permissions.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WAIT_MS = 4 * 60 * 60_000;
const failed = (code) => Object.assign(new Error(code), { code });

/** The usage a finished turn reported, in the group's short form. */
const usageOf = (u) => (u && typeof u === "object" ? {
	...(Number.isFinite(u.inputTokens) ? { in: u.inputTokens } : {}),
	...(Number.isFinite(u.outputTokens) ? { out: u.outputTokens } : {}),
	...(Number.isFinite(u.cachedReadTokens) ? { cached: u.cachedReadTokens } : {}),
} : {});

export function createSeatRunner({ hub, canSee, dsh = null, now = Date.now, logger } = {}) {
	const limited = new Map(); // seat key -> reset time (ms) of a used-up quota
	const keyOf = (seat) => `${seat.agentId}:${seat.seatId}:${seat.sessionId ?? ""}`;
	const device = (group) => ({ kind: "phone", id: group.deviceId ?? null });
	const isDsh = (seat) => seat.agentId === DSH_AGENT_ID;
	const whoOf = (group, seat) => ({ groupId: group.id, seatId: seat.seatId }); // group_read reads this group, as this seat
	const hubSession = (seat) => (seat.sessionId ? hub.sessions.get(seat.sessionId) : null);

	function available(seat) {
		const until = limited.get(seat.agentId);
		if (until && until > now()) return { ok: false, reason: "usage-limit", resetAt: until };
		if (isDsh(seat)) return dsh ? dsh.available() : { ok: false, reason: "dsh-unavailable" };
		return canSee("phone", seat.agentId) ? { ok: true } : { ok: false, reason: "switched-off" };
	}

	async function hubSeat(group, seat) {
		const live = hubSession(seat);
		if (live && !live.client.exited && !live.endReason) return live;
		const level = seat.permission.level;
		if (seat.sessionId && seat.cwd) {
			const p = parseHubSessionId(seat.sessionId);
			if (p) {
				try {
					return mark(await hub.open(p.agentId, p.id, seat.cwd, device(group), { collab: whoOf(group, seat) }), group, seat);
				} catch (err) {
					logger?.warn?.(`mobile-remote: collab: ${seat.agentId} seat could not be reopened (${err?.code ?? err?.message}); a new session takes its place`);
				}
			}
		}
		const cwd = usesFolder(talkLevel(seat.agentId, level)) ? group.folder : scratchFolder();
		const s = await hub.create(seat.agentId, cwd, device(group), modeFor(seat.agentId, level), { collab: whoOf(group, seat) });
		if (seat.model) {
			const opt = (s.configOptions ?? []).find((o) => o?.category === "model" || o?.id === "model");
			if (opt && configValueOffered(opt, seat.model)) {
				try {
					const r = await s.client.setConfigOption(s.agentSessionId, opt.id, seat.model);
					if (Array.isArray(r?.configOptions)) s.configOptions = r.configOptions;
				} catch {
					/* the agent's own model stays */
				}
			}
		}
		seat.sessionId = s.id;
		seat.cwd = cwd;
		seat.joined = false; // a new session has not seen the rules
		return mark(s, group, seat);
	}
	const mark = (s, group, seat) => {
		s.collab = { groupId: group.id, seatId: seat.seatId };
		return s;
	};

	async function runHub(group, seat, prompt, s0 = null) {
		const s = s0 ?? (await hubSeat(group, seat));
		for (const t0 = now(); s.turnRunning; ) {
			// The user typed into the seat's own chat: the group waits its turn.
			if (now() - t0 > WAIT_MS) throw failed("busy");
			await sleep(100);
		}
		s.collabCancelled = false;
		const reason = await hub.sendGroupText(s, prompt);
		const turn = s.turn;
		if (reason === "cancelled" || s.collabCancelled) return { cancelled: true, sessionId: s.id };
		if (reason === "usage_limit") {
			const end = s.events.findLast((e) => e.type === "turn/end");
			limited.set(seat.agentId, Number(end?.data?.resetAt) || now() + 60 * 60_000);
			throw failed("usage-limit");
		}
		if (reason !== "end_turn" && reason !== "max_tokens") throw failed(reason);
		const text = s.events.filter((e) => e.type === "assistant/message" && e.data?.turn === turn).map((e) => e.data.text ?? "").join("\n").trim();
		const end = s.events.findLast((e) => e.type === "turn/end" && e.data?.turn === turn);
		return { text, usage: usageOf(end?.data?.usage), sessionId: s.id };
	}

	/**
	 * H2: a task's own session (design §10.3): a new session of the owner's agent in the task's worktree, in the mode
	 * that writes and asks the phone; reopened with `session/load` after a restart. `task.sessionId` keeps it.
	 */
	async function taskSession(group, seat, task) {
		const live = task.sessionId ? hub.sessions.get(task.sessionId) : null;
		if (live && !live.client.exited && !live.endReason) return live;
		const p = task.sessionId ? parseHubSessionId(task.sessionId) : null;
		if (p) {
			try {
				return markTask(await hub.open(p.agentId, p.id, task.worktree, device(group)), group, seat, task);
			} catch (err) {
				logger?.warn?.(`mobile-remote: collab: task ${task.id} session could not be reopened (${err?.code ?? err?.message}); a new one takes its place`);
			}
		}
		const s = await hub.create(seat.agentId, task.worktree, device(group), taskModeFor(seat.agentId));
		task.sessionId = s.id;
		return markTask(s, group, seat, task);
	}
	const markTask = (s, group, seat, task) => {
		s.collab = { groupId: group.id, seatId: seat.seatId, taskId: task.id };
		return s;
	};
	const taskHub = (task) => (task.sessionId ? hub.sessions.get(task.sessionId) : null);

	return {
		available,
		/**
		 * T-411: the engine's idle limit (./engine.js SEAT_IDLE_MS). `at`: the time of the seat session's last event;
		 * `busy`: a tool call is still open or an approval or question waits for the user. null while no session exists.
		 */
		activity(seat) {
			if (isDsh(seat)) return dsh?.activity?.(seat) ?? null;
			const s = hubSession(seat);
			if (!s) return null;
			return { at: s.events.at(-1)?.time ?? 0, busy: s.tools.size > 0 || s.approvals.size + s.questions.size > 0 };
		},
		/** Whether [seat]'s session has `group_read` (./group-read.js): Agent Hub seats do, DSH seats do not. */
		canRead: (seat) => !isDsh(seat) && hub.groupToolsOffered?.() === true,
		async run(group, seat, prompt) {
			if (isDsh(seat)) {
				if (!dsh) throw failed("dsh-unavailable");
				return dsh.run(group, seat, prompt);
			}
			return runHub(group, seat, prompt);
		},
		/** H2: one turn of [task]'s own session (owned by [seat]) with [prompt]. */
		async runTask(group, seat, task, prompt) {
			if (isDsh(seat)) {
				if (!dsh) throw failed("dsh-unavailable");
				const holder = { seatId: seat.seatId, sessionId: task.sessionId, permission: { level: "project-write" } };
				const r = await dsh.run(group, holder, prompt, { cwd: task.worktree });
				task.sessionId = holder.sessionId;
				return r;
			}
			const s = await taskSession(group, seat, task);
			return runHub(group, seat, prompt, s);
		},
		/** H2: stops [task]'s turn (its approvals answer `cancelled`); `end` also ends its session. */
		async cancelTask(task, { end = false } = {}) {
			const s = taskHub(task);
			if (!s) return dsh?.cancel({ sessionId: task.sessionId }) ?? 0;
			const n = s.approvals.size + s.questions.size;
			if (s.turnRunning) s.collabCancelled = true;
			hub.cancel(s);
			if (end && !s.endReason) await hub.stop(s, "collab-task-ended").catch(() => {});
			return n;
		},
		pendingTask(task) {
			const s = taskHub(task);
			if (!s) return [];
			return [...s.approvals.values(), ...s.questions.values()].map((p) => ({ ...p.frame, sessionId: s.id, agent: s.agentId }));
		},
		pending(seat) {
			if (isDsh(seat)) return dsh?.pending(seat) ?? [];
			const s = hubSession(seat);
			if (!s) return [];
			return [...s.approvals.values(), ...s.questions.values()].map((p) => ({ ...p.frame, sessionId: s.id, agent: s.agentId }));
		},
		cancel(seat) {
			if (isDsh(seat)) return dsh?.cancel(seat) ?? 0;
			const s = hubSession(seat);
			if (!s) return 0;
			const n = s.approvals.size + s.questions.size;
			if (s.turnRunning) s.collabCancelled = true;
			hub.cancel(s);
			return n;
		},
		keyOf,
	};
}

/** A response object that keeps what a route handler answered (for calling the plugin's own route functions). */
function captureRes() {
	const res = new EventEmitter();
	res.statusCode = 200;
	res.body = "";
	res.headersSent = false;
	res.writeHead = (status) => {
		res.statusCode = status;
		res.headersSent = true;
		return res;
	};
	res.setHeader = () => {};
	res.end = (b) => {
		if (b) res.body += String(b);
		res.done = true;
	};
	res.write = (b) => {
		res.body += String(b);
		return true;
	};
	res.destroy = () => {};
	return res;
}

/**
 * The DSH seat. `deps()`: the plugin's route dependencies (lib/index.js `routeDeps`), null while the plugin starts.
 * `onEvent` is fed with every DSH session event (lib/index.js passes them on: `agentHub.dshEvent`).
 */
export function createDshSeats({ deps, createSession }) {
	const waits = new Map(); // DSH session id -> { texts, resolve, turnSeen }
	const ready = () => {
		const d = deps();
		return d && d.ctx?.get?.("agents") ? d : null;
	};
	async function session(group, seat, cwdOverride) {
		const d = ready();
		if (!d) throw failed("dsh-unavailable");
		const agents = d.ctx.get("agents");
		if (seat.sessionId) {
			const live = agents.get(seat.sessionId) ?? (await d.resumeDormantAgent?.(seat.sessionId))?.agent;
			if (live) return live;
		}
		const cwd = cwdOverride ?? (usesFolder(talkLevel(DSH_AGENT_ID, seat.permission.level)) ? group.folder : scratchFolder());
		const res = captureRes();
		const made = await createSession(d, res, { cwd });
		if (!made?.sessionId) throw failed(JSON.parse(res.body || "{}")?.error ?? "dsh-session-failed");
		seat.sessionId = made.sessionId;
		seat.cwd = cwd;
		seat.joined = false;
		// Owner Q4: DSH's own Team mode is off in a seat, or it would start agents outside the group.
		try { await d.apiRpc("agentTeams.setEnabled", { sessionId: made.sessionId, enabled: false }); } catch { /* an older DSH has no Team mode */ }
		const agent = agents.get(made.sessionId);
		if (!agent) throw failed("dsh-session-failed");
		return agent;
	}
	return {
		available: () => (ready() ? { ok: true } : { ok: false, reason: "dsh-unavailable" }),
		async run(group, seat, prompt, { cwd } = {}) {
			const agent = await session(group, seat, cwd);
			for (const t0 = Date.now(); agent.status === "running"; ) {
				if (Date.now() - t0 > WAIT_MS) throw failed("busy");
				await sleep(100);
			}
			const done = new Promise((resolve) => waits.set(seat.sessionId, { texts: [], resolve, started: false, at: Date.now(), open: new Set() }));
			agent.followup(createUserMessage({ content: [{ type: "text", text: prompt }], source: { kind: "user" } }));
			const r = await done;
			return { ...r, sessionId: seat.sessionId };
		},
		/** T-411: as the Hub seats' `activity`; DSH asks for approvals in its own chat, so an open tool call counts as busy. */
		activity(seat) {
			const w = seat.sessionId ? waits.get(seat.sessionId) : null;
			return w ? { at: w.at ?? 0, busy: w.open.size > 0 } : null;
		},
		/** Every DSH session event (lib/index.js). */
		onEvent(session, event) {
			const w = waits.get(session?.id);
			if (!w || !event) return;
			const d = event.data ?? {};
			w.at = Date.now();
			if (event.type === "tool/call") w.open.add(String(d.callId ?? d.id ?? w.open.size));
			else if (event.type === "tool/result") w.open.delete(String(d.callId ?? d.id ?? ""));
			if (event.type === "turn/start") w.started = true;
			else if (event.type === "assistant/message" && w.started) {
				try { w.texts.push(blocksToText(d.message?.content)); } catch { /* text only */ }
			} else if (event.type === "turn/end" && w.started) {
				waits.delete(session.id);
				const kind = d.reason?.kind ?? d.reason;
				w.resolve(kind === "cancelled" || kind === "aborted" ? { cancelled: true } : { text: w.texts.filter(Boolean).join("\n").trim(), usage: usageOf(d.usage) });
			}
		},
		pending: () => [], // DSH's approvals reach the phone through DSH's own cards (its session's chat)
		cancel(seat) {
			const d = ready();
			if (!d || !seat.sessionId || !waits.has(seat.sessionId)) return 0;
			void d.apiRpc("session.cancel", { sessionId: seat.sessionId }).catch(() => {});
			return 0;
		},
	};
}
