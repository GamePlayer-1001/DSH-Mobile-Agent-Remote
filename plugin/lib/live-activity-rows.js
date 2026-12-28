/**
 * T-320 (D116): which agents a computer's card lists. The summary says who runs or waits now; this keeps when each
 * one started and the ones that finished, so a finished agent's row stays until the card ends. What a row may carry
 * is checked in lib/live-activity.js `cardRows`.
 */
import { loadSnapshot } from "./acp/registry.js";

/** Finished rows remembered per run (the card shows three; the rest only count in "N more"). */
const MAX_DONE = 16;

let names;
/** An agent's display name from the bundled registry ("Claude Agent", "Codex"), else its id without "-acp". */
export function agentName(id) {
	if (id === "DSH" || id === "dsh") return "DSH";
	if (!names) names = new Map((loadSnapshot()?.agents ?? []).map((a) => [a.id, a.name]));
	const raw = String(id ?? "").replace(/^custom[:-]/, "");
	const name = names.get(raw) ?? raw.replace(/-acp$/, "");
	return name.replace(/[^A-Za-z0-9 ._-]+/g, " ").trim().slice(0, 40) || "Agent";
}

/**
 * `update(sessions, failed)`: `sessions` are the ones running or waiting now (`{ sid, agent, state, ... }`), `failed(sid)`
 * whether a session that left ended badly. A `side` entry waits without a turn of its own here (a sub-agent's or a
 * delegation's approval): answered, it leaves no finished row. Returns them, each with `since` (ms, when first seen in this run), followed by
 * the finished ones (newest first). `clear()` when a new run starts.
 */
export function createRowTracker({ now = Date.now } = {}) {
	/** sid → { since, agent, title, side } */
	const live = new Map();
	/** sid → row, oldest first */
	const done = new Map();
	return {
		update(sessions, failed = () => false) {
			const seen = new Set();
			const rows = [];
			for (const s of Array.isArray(sessions) ? sessions : []) {
				if (!s?.sid || seen.has(s.sid)) continue;
				seen.add(s.sid);
				done.delete(s.sid);
				const was = live.get(s.sid);
				const since = was?.since ?? now();
				live.set(s.sid, { since, agent: s.agent, title: s.title, side: Boolean(s.side) && (was?.side ?? true) });
				rows.push({ ...s, since: Math.floor(since / 1000) });
			}
			for (const [sid, was] of live) {
				if (seen.has(sid)) continue;
				live.delete(sid);
				if (was.side) continue;
				done.set(sid, { sid, state: failed(sid) ? "failed" : "done", agent: was.agent, ...(was.title ? { title: was.title } : {}) });
				if (done.size > MAX_DONE) done.delete(done.keys().next().value);
			}
			return [...rows, ...[...done.values()].reverse()];
		},
		clear() {
			live.clear();
			done.clear();
		},
	};
}
