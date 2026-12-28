/**
 * 协同 (T-390, H1): one group thread on this computer, discussion only (design §3–§5, §8). Who speaks is decided
 * here, on the computer, and every limit is counted here, never left to a prompt.
 *
 * Routing of a user message (`to` comes from the phone's @ picker, never from parsing names in the text):
 *   none / "host"         the host answers
 *   [members]             those members, one after another in the order picked (the next sees the previous answer);
 *                         the host does NOT step in afterwards
 *   [members + host]      the members, then the host sums up
 *   "all"                 every member once in seat order, then the host sums up
 * A seat's answer may call on others with a line starting "@Name" (./mentions.js): the host on members (at most two a
 * time; once they answered the host gets the floor again), a member on another member or the host.
 *
 * Limits per user message ("a round"), defaults from the owner's Q9 and the design: CALLS (6) model calls in all;
 * the host at most HOST (3) times; members call on each other at most PEER (3) times; the same pair at most PAIR (2)
 * exchanges; a chain at most DEPTH (2) deep (A @B, B @C; C's @ is not queued). A call past a limit is not made: the
 * group gets a notice line, and a member-to-member limit hands the floor to the host to sum up (within its budget).
 * Calls run one at a time. A new user message drops what was queued and not started; the seat that is speaking
 * finishes. Stop: the queue is emptied, every seat's turn is cancelled (its pending approvals answer `cancelled`), the
 * sessions stay, and the next message carries on.
 *
 * A seat runs only when called on, and gets only what was said since it last spoke (./context.js). Seats are driven
 * through `runner` (./seats.js: Agent Hub sessions and DSH conversations; tests pass fakes).
 */
import { randomUUID } from "node:crypto";
import { buildDelta } from "./context.js";
import { parseMentions } from "./mentions.js";
import { MAX_TEXT, groupIdOf } from "./store.js";

/** A message as the phone gets it: the conversations' excerpts stay on the computer (the titles go). */
export const forPhone = ({ refBlocks, ...m }) => m;

/**
 * T-411: a call on a seat that shows no sign of work for IDLE_MS is given up for this round. A sign of work is any
 * event of the seat's session (text, reasoning, a tool call or its result), a tool call still open (a command that
 * runs long and prints nothing), or an approval or question waiting for the user; `runner.activity(seat)` reports
 * them. Three minutes: agents stream their reasoning and text while they think, and a model reply that has not begun
 * after three silent minutes is a connection that is not coming back (a real round waited about seven while Codex
 * kept reconnecting to its model service). The seat's turn is cancelled, the thread gets one line, the round goes on
 * without it; calling on it again sends it what it missed.
 */
export const SEAT_IDLE_MS = 3 * 60_000;
const IDLE_CHECK_MS = 5_000;

export const DEFAULT_LIMITS = Object.freeze({ callsPerMessage: 6, hostPerMessage: 3, peerMentions: 3, pairExchanges: 2, chainDepth: 2, reworkRounds: 2, parallelTasks: 2 });
const HOST_CALLS_AT_ONCE = 2;
const clampInt = (v, lo, hi, d) => (Number.isSafeInteger(v) && v >= lo && v <= hi ? v : d);
export const limitsOf = (budget = {}) => ({
	callsPerMessage: clampInt(budget.callsPerMessage, 2, 20, DEFAULT_LIMITS.callsPerMessage),
	hostPerMessage: clampInt(budget.hostPerMessage, 1, 10, DEFAULT_LIMITS.hostPerMessage),
	peerMentions: clampInt(budget.peerMentions, 0, 10, DEFAULT_LIMITS.peerMentions),
	pairExchanges: clampInt(budget.pairExchanges, 0, 10, DEFAULT_LIMITS.pairExchanges),
	chainDepth: clampInt(budget.chainDepth, 0, 5, DEFAULT_LIMITS.chainDepth),
	// H2 (design §10, owner Q9): rework rounds per task, tasks running at once.
	reworkRounds: clampInt(budget.reworkRounds, 0, 5, DEFAULT_LIMITS.reworkRounds),
	parallelTasks: clampInt(budget.parallelTasks, 1, 4, DEFAULT_LIMITS.parallelTasks),
});

/** System notices: a `code` the phone translates, `args`, and English text for the seats. */
const NOTICES = {
	"budget-used": (a) => `This message used its ${a.n} model calls. Send another message to continue.`,
	"host-limit": (a) => `The host has spoken ${a.n} times for this message.`,
	"peer-limit": (a) => `Members have called on each other ${a.n} times for this message.`,
	"pair-limit": (a) => `${a.a} and ${a.b} have gone back and forth ${a.n} times; the host takes it from here.`,
	"depth-limit": () => "The chain of members calling on each other is as deep as allowed; the host takes it from here.",
	unavailable: (a) => `${a.name} is not available now (${a.reason}).`,
	failed: (a) => `${a.name} could not answer (${a.reason}).`,
	"timed-out": (a) => `${a.name} showed no sign of work for ${a.minutes} minutes and was skipped for this message. Call on it again to retry.`,
	ignored: (a) => `A call on "${a.name}" was ignored (${a.reason}).`,
	stopped: (a) => `You stopped everything. ${a.cancelled} waiting approvals were cancelled. The sessions are kept; send a message to carry on.`,
	migrated: () => "Moved here from an old collaboration discussion.",
};

/**
 * `work` (H2, ./work.js): `answer(g, seat, item, text)` → null, `{ fix }` (the host's task table cannot be used: ask it
 * once more) or the fields the host's message gets (a plan card); `needs(g)` → more "needs you" items; `stop(g)` → how
 * many waiting approvals of task sessions were cancelled. `canWork(group)` → whether the rules mention tasks.
 */
export function createCollabEngine({ store, runner, onFrame = () => {}, now = Date.now, budgetTokens, logger, work = null, idleMs = SEAT_IDLE_MS, timers = { every: setInterval, clear: clearInterval } } = {}) {
	const groups = new Map(); // id -> { group, log, round }
	const warn = (m) => logger?.warn?.(`mobile-remote: collab: ${m}`);

	function load(id) {
		if (groups.has(id)) return groups.get(id);
		const group = store.read(id);
		if (!group) return null;
		const g = { group, log: store.readLog(id), round: null, running: null };
		groups.set(id, g);
		return g;
	}
	const save = (g) => {
		g.group.updatedAt = now();
		store.write(g.group);
	};
	const nextSeq = (g) => (g.log.length ? g.log[g.log.length - 1].seq + 1 : 1);
	function append(g, message) {
		const m = { seq: nextSeq(g), at: now(), ...message, text: String(message.text ?? "").slice(0, MAX_TEXT) };
		store.append(g.group.id, m, g.log.length);
		g.log.push(m);
		onFrame({ type: "group/message", groupId: g.group.id, message: forPhone(m) });
		return m;
	}
	const notice = (g, code, args = {}) => {
		try {
			return append(g, { from: "system", to: null, kind: "notice", code, args, text: NOTICES[code]?.(args) ?? code });
		} catch (err) {
			warn(`notice not written: ${err?.message ?? err}`);
			return null;
		}
	};
	const seatOf = (g, id) => g.group.seats.find((s) => s.seatId === id);
	const isHost = (g, id) => id === g.group.hostSeat;
	const members = (g) => g.group.seats.filter((s) => !isHost(g, s.seatId));
	const limitsFor = (g) => limitsOf(g.group.budget);

	function stateOf(g) {
		const r = g.round;
		const lim = limitsFor(g);
		return {
			type: "group/state", groupId: g.group.id,
			speaking: g.running ? [g.running.seatId] : [],
			queue: r ? r.queue.length : 0,
			budgetLeft: r ? Math.max(0, lim.callsPerMessage - r.calls) : lim.callsPerMessage,
			callsUsed: r ? r.calls : 0,
			needsYou: needsYou(g).length,
			seats: g.group.seats.map((s) => ({ seatId: s.seatId, state: g.running?.seatId === s.seatId ? "speaking" : r?.queue.some((q) => q.seatId === s.seatId) ? "waiting" : "idle", ...availability(s) })),
		};
	}
	const availability = (s) => {
		const a = runner.available(s);
		return a.ok ? {} : { unavailable: a.reason };
	};
	const publishState = (g) => onFrame(stateOf(g));

	/** [call]'s result, or `{ timedOut }` once the seat has shown no sign of work for `idleMs` (T-411, SEAT_IDLE_MS). */
	function watched(seat, call) {
		const p = call();
		if (typeof runner.activity !== "function" || !(idleMs > 0)) return p;
		let last = now();
		return new Promise((resolve, reject) => {
			const h = timers.every(() => {
				let a = null;
				try { a = runner.activity(seat); } catch { /* counts as no news */ }
				if (a?.busy) last = now();
				else if (Number(a?.at) > last) last = Number(a.at);
				if (now() - last < idleMs) return;
				timers.clear(h);
				resolve({ timedOut: true });
			}, IDLE_CHECK_MS);
			h?.unref?.();
			p.then((v) => { timers.clear(h); resolve(v); }, (e) => { timers.clear(h); reject(e); });
		});
	}

	/** Every approval and question waiting in any seat of the group, and the members' questions for the user. */
	function needsYou(g) {
		const out = [];
		for (const s of g.group.seats) for (const f of runner.pending(s)) out.push({ kind: "seat", seatId: s.seatId, frame: f });
		for (const a of g.group.asks) out.push({ kind: "ask", seatId: a.seatId, id: a.id, text: a.text, seq: a.seq });
		if (work) out.push(...work.needs(g));
		return out;
	}

	function enqueueUser(g, to) {
		const host = g.group.hostSeat;
		if (to === "all") return [...members(g).map((s) => ({ seatId: s.seatId, kind: "member-user", depth: 0 })), { seatId: host, kind: "host-wrap", depth: 0 }];
		if (!Array.isArray(to) || !to.length || (to.length === 1 && to[0] === host)) return [{ seatId: host, kind: "host-user", depth: 0 }];
		const named = to.filter((id) => id !== host).map((id) => ({ seatId: id, kind: "member-user", depth: 0 }));
		return to.includes(host) ? [...named, { seatId: host, kind: "host-wrap", depth: 0 }] : named;
	}

	/** Normalises the phone's `to`: "host" | "all" | [seatId…] (unknown ids refused). */
	function targetsOf(g, to) {
		if (to == null || to === "host") return "host";
		if (to === "all") return "all";
		if (!Array.isArray(to) || to.length > 16) throw Object.assign(new Error("bad to"), { status: 400, code: "bad-request" });
		const ids = [];
		for (const x of to) {
			const id = x === "host" ? g.group.hostSeat : x;
			if (!seatOf(g, id)) throw Object.assign(new Error("no such seat"), { status: 404, code: "seat-not-found" });
			if (!ids.includes(id)) ids.push(id);
		}
		return ids.length ? ids : "host";
	}

	/** `refs`/`refBlocks` (T-390, the @ picker's conversations): read on this computer (./index.js); the seats get the blocks after the text, the phone only the titles. */
	function send(id, { text, to, refs = null, refBlocks = "" }) {
		const g = load(id);
		if (!g) throw Object.assign(new Error("group-not-found"), { status: 404, code: "group-not-found" });
		if (typeof text !== "string" || !text.trim()) throw Object.assign(new Error("empty-text"), { status: 400, code: "empty-text" });
		const targets = targetsOf(g, to);
		if (g.group.archived) g.group.archived = false;
		const m = append(g, { from: "user", to: targets, kind: "say", text, ...(refBlocks ? { refs, refBlocks: String(refBlocks).slice(0, MAX_TEXT) } : {}) });
		// A new round: what was queued and not started goes; the seat speaking now finishes (its call counted before).
		g.round = { id: randomUUID(), userSeq: m.seq, calls: 0, hostCalls: 0, peer: 0, pairs: new Map(), queue: enqueueUser(g, targets === "host" ? null : targets).map((q) => ({ ...q, callSeq: m.seq })), limitHit: false };
		save(g);
		publishState(g);
		void pump(g);
		return m;
	}

	async function pump(g) {
		if (g.running) return;
		const r = g.round;
		if (!r) return;
		const lim = limitsFor(g);
		while (r.queue.length) {
			const item = r.queue[0];
			if (r.calls >= lim.callsPerMessage) {
				r.queue.length = 0;
				notice(g, "budget-used", { n: lim.callsPerMessage });
				break;
			}
			r.queue.shift();
			const seat = seatOf(g, item.seatId);
			if (!seat) continue;
			if (isHost(g, seat.seatId) && r.hostCalls >= lim.hostPerMessage) {
				notice(g, "host-limit", { n: lim.hostPerMessage });
				continue;
			}
			const a = runner.available(seat);
			if (!a.ok) {
				notice(g, "unavailable", { name: seat.name, seatId: seat.seatId, reason: a.reason });
				continue;
			}
			r.calls++;
			if (isHost(g, seat.seatId)) r.hostCalls++;
			g.running = { seatId: seat.seatId, round: r };
			publishState(g);
			const delta = buildDelta(g.group, seat, g.log, item, { limits: lim, budgetTokens, canWork: work?.canWork(g.group), canRead: runner.canRead?.(seat) === true });
			let answer = null;
			try {
				answer = await watched(seat, () => runner.run(g.group, seat, delta.text));
			} catch (err) {
				notice(g, "failed", { name: seat.name, seatId: seat.seatId, reason: String(err?.code ?? err?.message ?? "error").slice(0, 120) });
			}
			g.running = null;
			if (answer?.timedOut) {
				// Its cursor stays: the next call on it sends what it missed. Its turn is stopped, not waited for.
				answer = null;
				try { runner.cancel(seat); } catch { /* the round goes on either way */ }
				notice(g, "timed-out", { name: seat.name, seatId: seat.seatId, minutes: Math.round(idleMs / 60_000) });
				try { save(g); } catch { /* the session id is saved with the next answer */ }
			}
			if (answer?.cancelled) {
				// Its session got the message (it is in its own history): the next call starts after it.
				seat.cursor = delta.lastSeq;
				seat.joined = true;
				if (answer.sessionId) seat.sessionId = answer.sessionId;
				try { save(g); } catch { /* the cursor only saves a repeat */ }
				publishState(g);
				if (g.round !== r) return void pump(g);
				break;
			}
			if (answer) {
				seat.cursor = delta.lastSeq;
				seat.joined = true;
				if (answer.sessionId) seat.sessionId = answer.sessionId;
				const text = String(answer.text ?? "").trim();
				const kind = item.kind === "host-wrap" || item.kind === "host-followup" || item.kind === "host-limit" ? "summary" : "say";
				let shaped = null;
				try {
					shaped = work && isHost(g, seat.seatId) ? work.answer(g, seat, item, text) : null;
				} catch (err) {
					warn(`task table not read: ${err?.message ?? err}`);
				}
				if (shaped?.fix) r.queue.unshift({ seatId: seat.seatId, kind: "host-plan-fix", note: shaped.fix, depth: 0, callSeq: item.callSeq });
				const extra = shaped && !shaped.fix ? shaped : {};
				let said = null;
				try {
					said = append(g, { from: seat.seatId, to: item.from ? [item.from] : item.kind.startsWith("host-") ? null : "user", kind, text: text || "(no answer)", replyTo: item.callSeq ?? null, tokens: { in: delta.tokens, ...(answer.usage ?? {}) }, round: r.id, ...extra });
				} catch (err) {
					warn(`message not written: ${err?.message ?? err}`);
				}
				try { save(g); } catch (err) { warn(`group not saved: ${err?.message ?? err}`); }
				if (said && g.round === r && !r.stopped) follow(g, r, seat, item, said, lim);
			}
			publishState(g);
			if (g.round !== r) return void pump(g); // the user wrote again meanwhile: the new round goes on
		}
		publishState(g);
	}

	/** What a seat's answer asks for: calls on others (within the limits) and questions for the user. */
	function follow(g, r, seat, item, said, lim) {
		const { mentions, asks, ignored } = parseMentions(said.text, { seats: g.group.seats, self: seat.seatId });
		for (const x of ignored) notice(g, "ignored", { name: x.name, reason: x.reason });
		for (const q of asks) {
			g.group.asks.push({ id: randomUUID(), seatId: seat.seatId, text: q, seq: said.seq });
		}
		if (asks.length) {
			try { save(g); } catch { /* the message itself is in the log */ }
		}
		const host = g.group.hostSeat;
		const hostQueued = () => r.queue.some((q) => q.seatId === host);
		const front = [];
		if (isHost(g, seat.seatId)) {
			const called = mentions.filter((m) => m.target !== "all" && m.target !== "user" && m.target !== "host" && m.target !== host);
			for (const m of mentions) if (m.target === "all" || m.target === "user") notice(g, "ignored", { name: m.target, reason: "not-allowed" });
			for (const m of called.slice(HOST_CALLS_AT_ONCE)) notice(g, "ignored", { name: seatOf(g, m.target)?.name ?? "", reason: "two-at-a-time" });
			for (const m of called.slice(0, HOST_CALLS_AT_ONCE)) front.push({ seatId: m.target, kind: "member-host", from: seat.seatId, depth: 0, callSeq: said.seq });
			if (front.length && !hostQueued()) front.push({ seatId: host, kind: "host-followup", depth: 0, callSeq: said.seq });
			r.queue.unshift(...front);
			return;
		}
		let handToHost = false;
		for (const m of mentions) {
			if (m.target === "all" || m.target === "user") {
				notice(g, "ignored", { name: m.target, reason: "not-allowed" });
				continue;
			}
			if (m.target === "host" || m.target === host) {
				if (!hostQueued() && !front.some((q) => q.seatId === host)) front.push({ seatId: host, kind: "host-member", from: seat.seatId, depth: 0, callSeq: said.seq });
				continue;
			}
			const pair = [seat.seatId, m.target].sort().join("|");
			const depth = (item.depth ?? 0) + 1;
			if (r.peer >= lim.peerMentions) {
				if (!r.limitHit) notice(g, "peer-limit", { n: lim.peerMentions });
				r.limitHit = true;
				handToHost = true;
				continue;
			}
			if ((r.pairs.get(pair) ?? 0) >= lim.pairExchanges) {
				notice(g, "pair-limit", { a: seat.name, b: seatOf(g, m.target)?.name ?? "", n: lim.pairExchanges });
				handToHost = true;
				continue;
			}
			if (depth > lim.chainDepth) {
				notice(g, "depth-limit", {});
				handToHost = true;
				continue;
			}
			r.peer++;
			r.pairs.set(pair, (r.pairs.get(pair) ?? 0) + 1);
			front.push({ seatId: m.target, kind: "member-peer", from: seat.seatId, depth, callSeq: said.seq });
		}
		r.queue.unshift(...front);
		if (handToHost && !hostQueued()) r.queue.push({ seatId: host, kind: "host-limit", depth: 0, callSeq: said.seq });
	}

	function stop(id) {
		const g = load(id);
		if (!g) throw Object.assign(new Error("group-not-found"), { status: 404, code: "group-not-found" });
		let cancelled = 0;
		if (g.round) {
			g.round.stopped = true;
			g.round.queue.length = 0;
		}
		if (work) cancelled += work.stop(g) || 0;
		for (const s of g.group.seats) cancelled += runner.cancel(s) || 0;
		notice(g, "stopped", { cancelled });
		publishState(g);
		return { cancelled };
	}

	function create({ title, folder, seats, budget, deviceId, archived = false, migrated = false, id = groupIdOf(randomUUID()) }) {
		const group = { v: 1, id, title, createdAt: now(), updatedAt: now(), folder: folder ?? null, deviceId: deviceId ?? null, hostSeat: seats.find((s) => s.role === "host").seatId, archived, migrated, budget: limitsOf(budget), seats: seats.map(({ role, ...s }) => ({ cursor: 0, joined: false, sessionId: null, cwd: null, model: null, ...s })), asks: [], plans: [], work: null };
		store.write(group);
		const g = { group, log: [], round: null, running: null };
		groups.set(id, g);
		return g;
	}

	return {
		load, send, stop, create, stateOf: (id) => { const g = load(id); return g ? stateOf(g) : null; }, needsYou: (id) => { const g = load(id); return g ? needsYou(g) : []; },
		notice: (id, code, args) => { const g = load(id); return g ? notice(g, code, args) : null; },
		append: (id, message) => append(load(id), message),
		save: (id) => save(load(id)),
		/** Resolves when nothing in the group runs or waits (tests, and the plugin's busy check). */
		busy: () => [...groups.values()].some((g) => g.running || g.round?.queue.length),
		groups,
		limitsFor,
	};
}
