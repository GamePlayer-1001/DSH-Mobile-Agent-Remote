/**
 * 协同 (T-411, design §1 table and §10.2): `group_board_read`, the seats' read-only tool for the group's task board,
 * next to `group_read` (./group-read.js, which dispatches it and counts it against the same limits: one call returns at
 * most PER_CALL_TOKENS, one seat reads at most PER_ROUND_TOKENS of the record and the board together per user
 * message). It shows each task's id, state, owner, write paths, dependencies, branch, the computer's change counts and
 * whether it is merged, and a plan that waits for the user's Start. Titles and reasons are the host's or the members'
 * words: they come after the computer's `[dsh-source]` line with every `[dsh-` marker escaped (T-375). Worktree paths
 * and session ids stay on the computer.
 */
import { quoteMarkers } from "../briefs.js";

export const GROUP_BOARD_READ = "group_board_read";

export const GROUP_BOARD_READ_TOOL = Object.freeze({
	name: GROUP_BOARD_READ,
	description: "DSH Mobile 协同: read your group's task board (tasks, owners, states, write paths, dependencies, change counts, merges). Read-only. Optionally one task by id. It counts against the same limit as group_read.",
	inputSchema: {
		type: "object",
		properties: { task: { type: "string", description: "one task id, such as T2 (default: the whole board)" } },
	},
	annotations: { readOnlyHint: true },
});

const STATES = { todo: "to do", working: "in progress", "handed-back": "handed back", checking: "being checked", merged: "merged", cancelled: "cancelled by the user", blocked: "cannot be done", stopped: "stopped", "needs-you": "waits for the user" };
const line = (s) => quoteMarkers(String(s ?? "").replace(/[\r\n]+/g, " ").slice(0, 300));
const list = (a) => (Array.isArray(a) && a.length ? a.map((x) => line(x)).join(", ") : "none");

function taskLine(g, t) {
	const name = g.group.seats.find((s) => s.seatId === t.owner)?.name ?? "a removed seat";
	const parts = [
		`${line(t.id)} [${STATES[t.state] ?? line(t.state)}] ${line(t.title)}`,
		`owner ${line(name)}`,
		`paths ${list(t.paths)}`,
		`depends on ${list(t.dependsOn)}`,
	];
	if (t.branch) parts.push(`branch ${line(t.branch)}`);
	if (t.result) parts.push(`changes ${Number(t.result.files) || 0} files +${Number(t.result.add) || 0} -${Number(t.result.del) || 0}`);
	if (t.merged) parts.push(`merged ${String(t.merged).slice(0, 12)}`);
	if (t.rework) parts.push(`sent back ${t.rework} times`);
	if (t.reason) parts.push(`reason: ${line(t.reason)}`);
	return `- ${parts.join("; ")}`;
}

/** The board as text, or `{ error }`. */
export function boardText(g, { task } = {}) {
	const w = g.group.work;
	const proposed = (g.group.plans ?? []).findLast((p) => p.state === "proposed");
	const out = [];
	if (w?.board?.length) {
		const rows = typeof task === "string" && task ? w.board.filter((t) => t.id === task) : w.board;
		if (!rows.length) return { error: `no task ${String(task).slice(0, 20)} on the board: it has ${w.board.map((t) => t.id).join(", ")}` };
		out.push(`Run: ${w.active ? (w.paused ? "paused" : "running") : "finished"}; main branch ${line(w.branch ?? "?")}; ${w.merges?.length ?? 0} merges.`);
		for (const t of rows) out.push(taskLine(g, t));
	} else out.push("No task board yet: nothing has been started.");
	if (proposed && !task) {
		out.push(`A plan waits for the user's Start (${proposed.tasks?.length ?? 0} tasks):`);
		for (const t of proposed.tasks ?? []) out.push(taskLine(g, { ...t, state: "todo" }));
	}
	return { text: out.join("\n") };
}
