/**
 * T-333: turns that a restart of the computer's DSH cut off.
 *
 * Every running turn of a conversation (DSH or Agent Hub) leaves a marker on disk; its end removes it. Markers still
 * there when the plugin starts again are what the restart cut off. The phone lists them (GET /api/interrupted), and
 * the user resumes or dismisses each one. Nothing here resumes by itself.
 *
 * A DSH marker is checked against the session's own log before it is shown, with the host's definition of
 * interrupted: the latest turn never ended, ended `interrupted` (the closer a reader appends after a crash), or was
 * aborted because its agent was disposed (a graceful shutdown).
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sweepStaleTmp } from "./state-tmp.js";
import { blocksToText, isVisibleConversationMessage, stripConversationReferences } from "./timeline.js";

export const INTERRUPTED_FILE = "interrupted-turns.json";
export const MAX_ENTRIES = 100;
/** An interrupted turn nobody came back to is forgotten. */
export const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** A Hub agent process that died mid-turn: if the computer's DSH is going down, the marker must outlive it. */
export const ENDED_GRACE_MS = 5_000;
const MAX_STATE_BYTES = 256 * 1024;

const validId = (id) => typeof id === "string" && id.trim() !== "" && id.length <= 512;
const line = (value, limit) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit).toWellFormed() : "");
const stepOfTodos = (todos) => line(Array.isArray(todos) ? todos.find((t) => t?.status === "in_progress")?.content : "", 80);

/** Did this `turn/end` come from the host stopping, not from the turn finishing? */
export function isRestartReason(reason) {
	return reason?.kind === "interrupted" || (reason?.kind === "aborted" && reason.reason?.kind === "disposed");
}

/** The latest turn in a session log was cut off (or the log has no turn at all: the marker is believed). */
export function logSaysInterrupted(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		if (events[i]?.type === "turn/start") return true;
		if (events[i]?.type === "turn/end") return isRestartReason(events[i].data?.reason);
	}
	return true;
}

export function createInterruptedTurns({ stateDir, broadcast, logger, now = Date.now, endedGraceMs = ENDED_GRACE_MS }) {
	const file = join(stateDir, INTERRUPTED_FILE);
	/** sessionId → { sessionId, kind: "dsh"|"agent", agent, cwd, title, step, todo, at, live, checked, busy } */
	const entries = new Map();
	const timers = new Set();
	/** A message that arrived before its turn started (the Agent Hub's order): sessionId → its first line. */
	const asked = new Map();
	let disposed = false;

	function changed() {
		try { broadcast?.({ type: "interrupted/changed" }); } catch { /* live transport optional */ }
	}
	function save() {
		if (disposed) return;
		const tmp = `${file}.${randomUUID()}.tmp`;
		try {
			mkdirSync(resolve(file, ".."), { recursive: true, mode: 0o700 });
			const rows = [...entries.values()].map(({ sessionId, kind, agent, cwd, title, step, at }) => ({ sessionId, kind, agent, cwd, title, step, at }));
			writeFileSync(tmp, JSON.stringify({ v: 1, turns: rows }), { mode: 0o600, flag: "wx" });
			renameSync(tmp, file);
		} catch {
			try { unlinkSync(tmp); } catch { /* absent */ }
			// Never include an exception: it can contain paths or user text.
			try { logger?.warn?.("mobile-remote: interrupted turns could not be saved"); } catch { /* logger optional */ }
		}
	}
	function remove(id) {
		const entry = entries.get(id);
		if (!entry) return;
		entries.delete(id);
		save();
		if (!entry.live) changed();
	}

	sweepStaleTmp(file);
	try {
		if (statSync(file).size > MAX_STATE_BYTES) throw new Error("state too large");
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (raw.v === 1 && Array.isArray(raw.turns)) for (const r of raw.turns.slice(-MAX_ENTRIES)) {
			if (!validId(r?.sessionId) || !Number.isFinite(r.at) || now() - r.at > MAX_AGE_MS) continue;
			const kind = r.kind === "agent" ? "agent" : "dsh";
			if (kind === "agent" && (!line(r.agent, 100) || typeof r.cwd !== "string")) continue;
			entries.set(r.sessionId, { sessionId: r.sessionId, kind, agent: kind === "agent" ? line(r.agent, 100) : "",
				cwd: typeof r.cwd === "string" ? r.cwd : "", title: kind === "dsh" ? line(r.title, 200) : "", step: kind === "dsh" ? line(r.step, 80) : "", todo: false,
				at: r.at, live: false, checked: kind === "agent", busy: false });
		}
	} catch { /* Missing, corrupt or unreadable state: nothing to list. */ }

	/** One turn event of a conversation; `base` says which conversation. */
	function note(base, event) {
		const id = base.sessionId;
		const d = event.data ?? {};
		let entry = entries.get(id);
		if (event.type === "turn/start") {
			const replaced = entry && !entry.live;
			entries.delete(id);
			entry = { ...base, title: base.title || entry?.title || "", step: asked.get(id) ?? "", todo: false, at: now(), live: true, checked: true, busy: false };
			asked.delete(id);
			entries.set(id, entry);
			if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
			save();
			if (replaced) changed(); // the user (or the host) continued it
			return;
		}
		let ask = "";
		if (event.type === "user/message") {
			const kind = d.source?.kind ?? d.message?.source?.kind;
			if (kind != null && kind !== "user") return;
			const text = typeof d.text === "string" ? d.text : blocksToText((d.message ?? d).content, { imagePlaceholder: false });
			ask = line(stripConversationReferences(text), 80);
			if (!ask) return;
			if (!entry?.live) {
				asked.delete(id);
				asked.set(id, ask);
				if (asked.size > MAX_ENTRIES) asked.delete(asked.keys().next().value);
				return;
			}
		}
		if (!entry?.live) return;
		if (event.type === "turn/end") {
			if (isRestartReason(d.reason)) return;
			if (entry.kind === "agent" && d.reason === "ended") {
				const timer = setTimeout(() => {
					timers.delete(timer);
					if (entries.get(id) === entry) remove(id);
				}, endedGraceMs);
				timer.unref?.();
				timers.add(timer);
				return;
			}
			remove(id);
			return;
		}
		let step = entry.step;
		if (event.type === "todo/write") {
			const todo = stepOfTodos(d.todos);
			if (todo) { step = todo; entry.todo = true; }
		} else if (event.type === "user/message") {
			if (!entry.todo) step = ask;
		} else if (event.type === "session/title") {
			const title = line(d.title, 200);
			if (!title || title === entry.title) return;
			entry.title = title;
			save();
			return;
		}
		if (step === entry.step) return;
		entry.step = step;
		save();
	}

	return {
		/** A DSH `session/event`. Subagent sessions are part of their parent's work. */
		onEvent(session, event) {
			if (disposed) return;
			try {
				if (!validId(session?.id) || session.header?.origin === "subagent") return;
				if (!["turn/start", "turn/end", "todo/write", "user/message", "session/title"].includes(event?.type)) return;
				if (event.type === "user/message" && !isVisibleConversationMessage(event)) return;
				note({ sessionId: session.id, kind: "dsh", agent: "", cwd: session.header?.cwd ?? "", title: "" }, event);
			} catch { /* never break the host's event delivery */ }
		},
		/**
		 * An Agent Hub session's turns (lib/acp/hub.js), never a replayed history. Only which session, which agent, its
		 * folder and when: the Hub writes nothing of a conversation to disk, so no title and no message text here.
		 */
		onHubEvent(s, event) {
			if (disposed) return;
			try {
				// A session delegated by another agent is part of that turn's work.
				if (!validId(s?.id) || s.parentId || (event?.type !== "turn/start" && event?.type !== "turn/end")) return;
				note({ sessionId: s.id, kind: "agent", agent: s.agentId, cwd: s.cwd, title: "" }, event);
			} catch { /* never break the hub */ }
		},
		/**
		 * What the last restart cut off, newest first. `running(id)`: the host is working on it now (a plugin reload is
		 * not a restart). `readEvents(id)`: the DSH session's log, `null` when the session no longer exists; it may throw.
		 */
		async list({ running = () => false, readEvents } = {}) {
			for (const entry of [...entries.values()]) {
				if (entry.live || entry.checked || running(entry.sessionId) || !readEvents) continue;
				try {
					const events = await readEvents(entry.sessionId);
					if (entries.get(entry.sessionId) !== entry) continue;
					if (events === null || !logSaysInterrupted(events)) remove(entry.sessionId);
					else entry.checked = true;
				} catch { /* unreadable now: shown, and checked again next time */ }
			}
			return [...entries.values()]
				.filter((e) => !e.live && !e.busy && now() - e.at <= MAX_AGE_MS && !running(e.sessionId))
				.sort((a, b) => b.at - a.at)
				.map(({ sessionId, kind, agent, cwd, title, step, at }) => ({ sessionId, kind, agent, cwd, title, step, at }));
		},
		/**
		 * Claim one interrupted turn for resuming, so two phones cannot send "continue" twice. `null`: nothing to resume
		 * (already resumed, dismissed or running). Call `done()` once the message is delivered, else `release()`.
		 */
		claim(sessionId) {
			const entry = entries.get(sessionId);
			if (!entry || entry.live || entry.busy) return null;
			entry.busy = true;
			return {
				entry: { ...entry },
				done: () => { if (entries.get(sessionId) === entry) remove(sessionId); else changed(); },
				release: () => { entry.busy = false; },
			};
		},
		dismiss(sessionId) {
			const entry = entries.get(sessionId);
			if (!entry || entry.live || entry.busy) return false;
			remove(sessionId);
			return true;
		},
		/** Markers stay on disk: a plugin that stops with turns running is exactly the case to remember. */
		dispose() {
			disposed = true;
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
		},
	};
}
