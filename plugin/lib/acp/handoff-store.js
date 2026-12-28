/**
 * T-356 (T-316, T-311): which session took work over from which, and whether the context still waits for the user's
 * first message there. Kept in `~/.dsh/acp/handoffs.json` (mode 0600) so that a hand-off outlives the agent's process
 * and a plugin restart.
 *
 * Only ids, the agent, a turn count and a flag are written, never a word of a conversation (lib/acp/hub.js, rule 5):
 * after a restart the context is read again from the earlier session.
 *
 * Row: { from: the earlier session's id, agent: its agent, turns: how many turns it had, beforeTurn?, waiting, at, cwd?, native? }.
 * `native`: the agent's own session id when it is not the one in our id. An agent may never have saved a session that
 * was not used yet; the chat then goes on in a new one of the agent's, under the id the phone knows.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_ROWS = 200;

/** [dir] null: in memory only (tests, and hubs without a folder). */
export function createHandoffStore(dir) {
	const file = dir ? join(dir, "handoffs.json") : null;
	const rows = new Map();
	if (file) {
		try {
			const raw = JSON.parse(readFileSync(file, "utf8"));
			for (const [id, r] of raw?.v === 1 && Array.isArray(raw.rows) ? raw.rows : []) {
				if (typeof id !== "string" || typeof r?.from !== "string" || typeof r.agent !== "string") continue;
				rows.set(id, {
					from: r.from, agent: r.agent, turns: Number.isSafeInteger(r.turns) ? r.turns : 0, waiting: r.waiting === true, at: Number(r.at) || 0,
					...(Number.isSafeInteger(r.beforeTurn) && r.beforeTurn > 0 ? { beforeTurn: r.beforeTurn } : {}),
					...(typeof r.cwd === "string" && r.cwd ? { cwd: r.cwd } : {}),
					...(typeof r.native === "string" && r.native ? { native: r.native } : {}),
				});
			}
		} catch {
			/* none yet, or damaged: nothing waits */
		}
	}
	const save = () => {
		if (!file) return;
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, `${JSON.stringify({ v: 1, rows: [...rows] })}\n`, { mode: 0o600 });
			renameSync(tmp, file);
			chmodSync(file, 0o600);
		} catch {
			/* best effort: without it the hand-off still works until the plugin restarts */
		}
	};
	return {
		get: (id) => rows.get(id) ?? null,
		/** The ones of an agent (`prefix`: `acp:<agent>:`) that still wait, newer than [since]: an agent lists no unused session. */
		waiting: (prefix, since) => [...rows].filter(([id, r]) => r.waiting && r.cwd && r.at > since && id.startsWith(prefix)).map(([id, r]) => ({ id, cwd: r.cwd, at: r.at })),
		setNative(id, native) {
			rows.get(id).native = native;
			save();
		},
		/** The id the phone knows for an agent's own session, if it differs (`prefix`: `acp:<agent>:`). */
		idOfNative(prefix, native) {
			for (const [id, r] of rows) if (r.native === native && id.startsWith(prefix)) return id;
			return null;
		},
		set(id, row) {
			rows.delete(id);
			rows.set(id, row);
			while (rows.size > MAX_ROWS) rows.delete(rows.keys().next().value);
			save();
		},
		/** The first message went out with the context. */
		sent(id) {
			const row = rows.get(id);
			if (!row?.waiting) return;
			row.waiting = false;
			save();
		},
	};
}
