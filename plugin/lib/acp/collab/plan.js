/**
 * 协同 (T-390, H2): the two blocks the host writes in the work phase (design §5.4, §10.1, §10.2, §10.5), read and
 * checked here, on the computer. Nothing a model writes becomes a task unless it passes these checks.
 *
 *   ```协同任务  {"plan":"…","tasks":[{"id":"T1","title":"…","owner":"Claude","brief":"…","paths":["lib/auth/"],"dependsOn":[]}]}
 *   ```协同检查  {"task":"T2","verdict":"pass"|"rework","notes":"…"}
 *
 * One owner per task (D136, the owner's absolute rule): `owner` is ONE seat of the group, by name or seat id. Two
 * owners (a list, "A and B", "A, B"), "everyone" / 全体, the host itself, a name not in the group, or a seat that may not
 * write are refused, and the host is asked once to write the table again. Write paths are repository-relative paths
 * (`gitPath`, lib/acp/shared-git.js); a task without paths may write anywhere. Two tasks whose paths overlap (the same
 * path, or one inside the other; no paths overlaps everything) never run at the same time: the later one in the list
 * gets a dependency on the earlier one. Dependencies must name tasks of the same table, without cycles.
 */
import { gitPath } from "../shared-git.js";

export const MAX_TASKS = 12;
const MAX_TITLE = 120;
const MAX_BRIEF = 4000;
const MAX_PATHS = 20;
const TASK_ID = /^T\d{1,3}$/;
const EVERYONE = /^(?:全体|所有人|大家|all|everyone|everybody|anyone|任何人)$/i;
const SEVERAL = /\s*(?:,|，|、|;|；|\/|\+|&|\band\b|和|与|及)\s*/i;
/** Levels whose seat may own a task (it works in its own worktree; ./permissions.js). */
export const WRITING_LEVELS = Object.freeze(["branch-write", "project-write"]);

const FENCE = /(?:^|\n)[ \t]*(```|~~~)[ \t]*([^\n]*)\n([\s\S]*?)\n[ \t]*\1[ \t]*(?=\n|$)/g;
/** The body of the first fenced block whose info string is one of [names], or null. */
export function blockOf(text, names) {
	for (const m of String(text ?? "").matchAll(FENCE)) {
		if (names.includes(m[2].trim().toLowerCase())) return m[3];
	}
	return null;
}
/** [text] without its fenced blocks named [names] (what the chat shows around them). */
export function withoutBlock(text, names) {
	return String(text ?? "").replace(FENCE, (all, _f, info) => (names.includes(info.trim().toLowerCase()) ? "" : all)).trim();
}
export const PLAN_BLOCK = ["协同任务", "collab-tasks", "collab-plan"];
export const CHECK_BLOCK = ["协同检查", "collab-check"];

const refuse = (reason, detail = "") => ({ ok: false, reason, detail: String(detail).slice(0, 200) });
const normPath = (p) => (typeof p === "string" ? p.trim().replace(/^\.\/+/, "").replace(/\/+$/, "") : p);
/** Whether two tasks' write paths overlap (no paths: the task may write anywhere). */
export function overlaps(a, b) {
	if (!a.length || !b.length) return true;
	return a.some((x) => b.some((y) => x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)));
}

/** The seat [owner] names, or a refusal. */
function ownerOf(owner, seats, hostSeat) {
	if (Array.isArray(owner)) return owner.length === 1 ? ownerOf(owner[0], seats, hostSeat) : refuse("two-owners", owner.join(", "));
	if (typeof owner !== "string" || !owner.trim()) return refuse("no-owner");
	const name = owner.trim().replace(/^[@＠]/, "");
	if (EVERYONE.test(name)) return refuse("owner-everyone", name);
	const lower = name.toLowerCase();
	const seat = seats.find((s) => s.seatId === name || s.name.toLowerCase() === lower);
	if (!seat) {
		if (name.split(SEVERAL).filter(Boolean).length > 1) return refuse("two-owners", name);
		return refuse("owner-not-in-group", name);
	}
	if (seat.seatId === hostSeat) return refuse("owner-host", seat.name);
	if (!WRITING_LEVELS.includes(seat.permission?.level)) return refuse("owner-cannot-write", seat.name);
	return { ok: true, seat };
}

/**
 * Reads the host's task table. `group`: { seats, hostSeat }. Returns `{ ok: true, plan, tasks }` (tasks in table order,
 * with `owner` a seatId and the overlap dependencies added) or `{ ok: false, reason, detail }`.
 */
export function readPlan(body, group) {
	let raw;
	try {
		raw = JSON.parse(String(body ?? ""));
	} catch {
		return refuse("not-json");
	}
	const list = raw?.tasks;
	if (!Array.isArray(list) || !list.length) return refuse("no-tasks");
	if (list.length > MAX_TASKS) return refuse("too-many-tasks", String(list.length));
	const tasks = [];
	for (const [i, t] of list.entries()) {
		if (!t || typeof t !== "object") return refuse("bad-task", String(i + 1));
		const id = typeof t.id === "string" && TASK_ID.test(t.id.trim()) ? t.id.trim() : `T${i + 1}`;
		if (tasks.some((x) => x.id === id)) return refuse("duplicate-id", id);
		const title = typeof t.title === "string" ? t.title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE) : "";
		if (!title) return refuse("no-title", id);
		const who = ownerOf(t.owners ?? t.owner, group.seats, group.hostSeat);
		if (!who.ok) return { ...who, detail: `${id}: ${who.detail}`.trim() };
		const paths = t.paths == null ? [] : Array.isArray(t.paths) ? t.paths.map(normPath) : [normPath(t.paths)];
		if (paths.length > MAX_PATHS || paths.some((p) => !gitPath(p))) return refuse("bad-path", id);
		const deps = Array.isArray(t.dependsOn) ? t.dependsOn.filter((d) => typeof d === "string").map((d) => d.trim()) : [];
		tasks.push({ id, title, owner: who.seat.seatId, brief: typeof t.brief === "string" ? t.brief.trim().slice(0, MAX_BRIEF) : "", paths: [...new Set(paths)], dependsOn: [...new Set(deps)], overlapAfter: [] });
	}
	for (const t of tasks) {
		if (t.dependsOn.some((d) => d === t.id || !tasks.some((x) => x.id === d))) return refuse("bad-dependency", t.id);
	}
	addOverlapDeps(tasks);
	if (hasCycle(tasks)) return refuse("dependency-cycle");
	return { ok: true, plan: typeof raw.plan === "string" ? raw.plan.trim().slice(0, MAX_BRIEF) : "", tasks };
}

/** A later task whose paths overlap an earlier one waits for it (`overlapAfter` names the ones added here). */
export function addOverlapDeps(tasks) {
	for (let i = 0; i < tasks.length; i++) {
		for (let j = 0; j < i; j++) {
			const [a, b] = [tasks[j], tasks[i]];
			if (!overlaps(a.paths, b.paths) || b.dependsOn.includes(a.id) || dependsOn(tasks, a, b.id)) continue;
			b.dependsOn.push(a.id);
			b.overlapAfter.push(a.id);
		}
	}
	return tasks;
}
function dependsOn(tasks, task, id, seen = new Set()) {
	for (const d of task.dependsOn) {
		if (d === id) return true;
		if (seen.has(d)) continue;
		seen.add(d);
		const t = tasks.find((x) => x.id === d);
		if (t && dependsOn(tasks, t, id, seen)) return true;
	}
	return false;
}
const hasCycle = (tasks) => tasks.some((t) => dependsOn(tasks, t, t.id));

/** The host's verdict on a handed-back task: `{ ok, task, verdict: "pass" | "rework", notes }` or a refusal. */
export function readCheck(text, taskId) {
	const body = blockOf(text, CHECK_BLOCK);
	if (body == null) return refuse("no-check-block");
	let raw;
	try {
		raw = JSON.parse(body);
	} catch {
		return refuse("not-json");
	}
	const verdict = String(raw?.verdict ?? "").trim().toLowerCase();
	if (verdict !== "pass" && verdict !== "rework") return refuse("bad-verdict", verdict);
	if (raw?.task != null && String(raw.task).trim() !== taskId) return refuse("other-task", String(raw.task));
	return { ok: true, task: taskId, verdict, notes: typeof raw?.notes === "string" ? raw.notes.trim().slice(0, MAX_BRIEF) : "" };
}

/** A member's hand-back: "Cannot do: …" / 做不下去：… at the start of a line means it gives the task up. */
export function gaveUp(text) {
	const m = /^[ \t>*-]*(?:做不下去|做不了|cannot do|can't do|unable to do)\s*[:：]\s*(.+)$/im.exec(String(text ?? ""));
	return m ? m[1].trim().slice(0, 500) : null;
}

/** Applies the user's changes on the plan card: `owners` { taskId: seatId }, `remove` [taskId]. */
export function editPlan(tasks, { owners, remove } = {}, group) {
	const gone = new Set(Array.isArray(remove) ? remove.filter((x) => typeof x === "string") : []);
	const next = tasks.filter((t) => !gone.has(t.id)).map((t) => ({ ...t, paths: [...t.paths], dependsOn: t.dependsOn.filter((d) => !gone.has(d)), overlapAfter: [] }));
	if (!next.length) return refuse("no-tasks");
	for (const t of next) {
		const want = owners && typeof owners === "object" && Object.hasOwn(owners, t.id) ? owners[t.id] : null;
		if (want == null) continue;
		const who = ownerOf(want, group.seats, group.hostSeat);
		if (!who.ok) return { ...who, detail: `${t.id}: ${who.detail}`.trim() };
		t.owner = who.seat.seatId;
	}
	// The overlap dependencies are worked out again for what is left.
	for (const t of next) {
		const original = tasks.find((x) => x.id === t.id);
		t.dependsOn = t.dependsOn.filter((d) => !original.overlapAfter.includes(d));
	}
	addOverlapDeps(next);
	return { ok: true, tasks: next };
}
