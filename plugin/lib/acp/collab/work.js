/**
 * 协同 (T-390, H2): the work phase (design §10). The host splits the goal into tasks; the user's tap on Start is the
 * approval (owner Q5: no further tap per merge, the summary can undo); each member works on its OWN task in its own
 * worktree; the host checks what comes back; the computer merges.
 *
 *   plan       the host's ```协同任务 block (./plan.js) becomes a plan card; nothing runs until the user taps Start
 *              (`start`, with the owners or removals the user changed on the card).
 *   board      one owner per task, enforced by ./plan.js; tasks whose write paths overlap wait for each other; at most
 *              `parallelTasks` run at once and a seat works on one task at a time. States:
 *              todo → working → handed-back → checking → merged, or stopped, blocked (the member gave up),
 *              needs-you (rework limit, an unreadable verdict, a git failure), cancelled (the user's).
 *   member     a NEW session of its agent in the task's worktree (./seats.js `runTask`), whose first message is the
 *              T-373 brief (lib/acp/briefs.js): the user's words verbatim, the host's part of the plan for this task,
 *              the constraints; the group's discussion follows under a T-375 source line, within a small budget.
 *   hand back  when its turn ends the computer commits and counts (./branches.js); "Cannot do: …" gives the task up.
 *   check      the host gets the task, the computer's numbers, the member's note and the diff (within the hand-off
 *              budget; past it only the file list), never the member's transcript; it answers ```协同检查.
 *   merge      pass: into the merge worktree, then main by fast-forward only when the user's checkout allows it (else
 *              `pending`, retried at the next merge, at the end and on the phone's "merge into main").
 *              rework or a merge conflict: back to the SAME member with the host's notes, at most `reworkRounds` times.
 *   summary    when every task is merged, cancelled or given up: the facts (tasks, files, lines, merges, tokens and
 *              calls per seat) are the computer's; the host writes only the notes, in one call.
 *
 * Calls of the work phase are not counted against a user message's budget: their number is fixed by the board (one
 * member turn per task and round, one check per hand-back, one summary). Stop (engine `stop`): every task's turn is
 * cancelled, nothing new starts, worktrees and branches stay (the user retries a task, or cleans up). A restart picks the
 * run up where it was: a working task's session is reopened and told to carry on (at most twice), a waiting check is made.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { estimateTokens, handoffBudget } from "../handoff-context.js";
import { fromAgent, quoteMarkers, renderBrief, sourceLine } from "../briefs.js";
import * as git from "./branches.js";
import { blockOf, editPlan, gaveUp, PLAN_BLOCK, readCheck, readPlan, WRITING_LEVELS, withoutBlock } from "./plan.js";
import { limitsOf } from "./engine.js";

export const TERMINAL = new Set(["merged", "cancelled", "blocked"]);
export const NOTE_CHARS = 1500;
/** The discussion a member gets with its brief (tokens): the brief matters, the talk around it much less. */
export const CONTEXT_TOKENS = 1500;
const MAX_RESUMES = 2;
const cut = (text, n) => (text.length > n ? `${text.slice(0, n)} [cut; ${text.length - n} more characters]` : text);
const label = (s) => String(s ?? "").replace(/[\r\n"]+/g, " ").trim().slice(0, 120);
const problem = (code, status = 409) => Object.assign(new Error(code), { code, status });

/** Notices of the work phase: a `code` the phone translates, `args`, and English for the seats. */
const NOTICES = {
	"plan-unusable": (a) => `The host's task table could not be used (${a.reason}).`,
	"work-running": () => "A run is on the board already; the new task table was not used.",
	"work-no-folder": () => "This group has no project folder, so it can only discuss.",
	"work-started": (a) => `Started: ${a.n} tasks, each on its own branch; checked work is merged into ${a.branch}.`,
	"plan-edited": () => "The user changed the plan on the card before starting.",
	"task-failed": (a) => `${a.task} could not run (${a.reason}).`,
	"task-blocked": (a) => `${a.name} gave ${a.task} up: ${a.reason}`,
	"merge-conflict": (a) => `${a.task} did not merge cleanly (${a.files.join(", ")}); it goes back to ${a.name}.`,
	"rework-limit": (a) => `${a.task} went back ${a.n} times; it waits for you.`,
	"check-unclear": (a) => `The host's verdict on ${a.task} could not be read; it waits for you.`,
	"main-updated": (a) => `${a.branch} moved from ${a.from.slice(0, 7)} to ${a.to.slice(0, 7)}.`,
	"main-blocked": (a) => `Not merged into ${a.branch} yet (${a.reason}). The work is safe on ${a.mergeBranch}.`,
	"task-cancelled": (a) => `You cancelled ${a.task}.`,
	"task-reassigned": (a) => `You gave ${a.task} to ${a.name}.`,
	"undone": (a) => `You took the run's merges off ${a.branch} (${a.how}).`,
	"cleaned": (a) => `Worktrees removed${a.kept.length ? `; kept branches with work of their own: ${a.kept.join(", ")}` : ""}.`,
	"host-unavailable": (a) => `The host is not available to check ${a.task} (${a.reason}).`,
};

/** Calls of one seat run one after another (the host talks and checks; a session takes one turn at a time). */
export function lockSeats(runner) {
	const chains = new Map();
	const locked = (key, fn) => {
		const prev = chains.get(key) ?? Promise.resolve();
		const next = prev.then(fn, fn);
		const tail = next.catch(() => {});
		chains.set(key, tail);
		void tail.then(() => chains.get(key) === tail && chains.delete(key));
		return next;
	};
	return Object.assign(Object.create(runner), { run: (group, seat, prompt) => locked(`${group.id}:${seat.seatId}`, () => runner.run(group, seat, prompt)) });
}

export function createWork({ engine, runner, onFrame = () => {}, now = Date.now, budgetTokens, logger, branches = git } = {}) {
	const live = new Map(); // groupId -> { host: Promise, busy: n }
	const warn = (m) => logger?.warn?.(`mobile-remote: collab: ${m}`);
	const rt = (g) => {
		if (!live.has(g.group.id)) live.set(g.group.id, { host: Promise.resolve(), busy: 0 });
		return live.get(g.group.id);
	};
	/** Every async step is counted, so `idle()` knows when nothing runs. */
	const track = (g, p) => {
		const r = rt(g);
		r.busy++;
		return Promise.resolve(p).catch((err) => warn(`work step failed: ${err?.message ?? err}`)).finally(() => r.busy--);
	};
	const W = (g) => g.group.work;
	const seatOf = (g, id) => g.group.seats.find((s) => s.seatId === id);
	const host = (g) => seatOf(g, g.group.hostSeat);
	const nameOf = (g, id) => seatOf(g, id)?.name ?? id;
	const lim = (g) => limitsOf(g.group.budget);
	const save = (g) => {
		try {
			engine.save(g.group.id);
		} catch (err) {
			warn(`group not saved: ${err?.message ?? err}`);
		}
	};
	const say = (g, m) => {
		try {
			return engine.append(g.group.id, m);
		} catch (err) {
			warn(`message not written: ${err?.message ?? err}`);
			return null;
		}
	};
	const notice = (g, code, args = {}) => say(g, { from: "system", to: null, kind: "notice", code, args, text: NOTICES[code]?.(args) ?? code });
	const taskRow = (g, t) => ({
		id: t.id, title: t.title, owner: t.owner, ownerName: nameOf(g, t.owner), state: t.state, ...(t.reason ? { reason: t.reason } : {}),
		paths: t.paths, dependsOn: t.dependsOn, branch: t.branch ?? null, sessionId: t.sessionId ?? null, rework: t.rework,
		result: t.result ? { commit: t.result.commit, files: t.result.files, add: t.result.add, del: t.result.del } : null, merged: t.merged ?? null,
		...(t.remote ? { remote: t.remote } : {}), // H3: a task done on another computer (./remote/runner.js)
	});
	function boardView(g) {
		const w = W(g);
		if (!w) return { tasks: [], work: null };
		return {
			tasks: w.board.map((t) => taskRow(g, t)),
			work: { id: w.short, active: w.active, paused: w.paused === true, summarized: w.summarized, undone: w.undone, cleaned: w.cleaned === true, branch: w.branch, mergeBranch: w.mergeBranch, from: w.mainBefore, to: w.mainAfter, pending: w.pending ?? null, merges: w.merges.length },
		};
	}
	const frame = (g) => onFrame({ type: "group/board", groupId: g.group.id, ...boardView(g) });
	function usage(g, seatId, prompt, u) {
		const w = W(g);
		const row = (w.usage[seatId] ??= { in: 0, out: 0, sent: 0, calls: 0 });
		const sent = estimateTokens(prompt);
		row.sent += sent;
		row.in += Number.isFinite(u?.in) ? u.in : sent;
		row.out += Number.isFinite(u?.out) ? u.out : 0;
		row.calls += 1;
	}
	const active = (g) => Boolean(W(g)?.active);
	const canWork = (group) => Boolean(group.folder) && group.seats.some((s) => s.seatId !== group.hostSeat && WRITING_LEVELS.includes(s.permission.level));

	// ── the plan card ──────────────────────────────────────────────────────────────────────────────────────────────
	function answer(g, seat, item, text) {
		const body = blockOf(text, PLAN_BLOCK);
		if (body == null) return null;
		if (active(g)) {
			notice(g, "work-running");
			return null;
		}
		if (!g.group.folder) {
			notice(g, "work-no-folder");
			return null;
		}
		const r = readPlan(body, g.group);
		if (!r.ok) {
			const reason = `${r.reason}${r.detail ? `: ${r.detail}` : ""}`;
			if (item.kind === "host-plan-fix") {
				notice(g, "plan-unusable", { reason });
				return null;
			}
			return { fix: reason };
		}
		const plans = (g.group.plans ??= []);
		for (const p of plans) if (p.state === "proposed") p.state = "replaced";
		const plan = { id: randomUUID().slice(0, 8), state: "proposed", plan: r.plan, tasks: r.tasks, words: g.log.findLast((m) => m.from === "user")?.text ?? "", at: now() };
		plans.push(plan);
		g.group.plans = plans.slice(-5);
		return { kind: "plan", text: withoutBlock(text, PLAN_BLOCK) || r.plan || "", plan: { id: plan.id, plan: r.plan, tasks: r.tasks } };
	}

	async function start(id, { planId, owners, remove } = {}) {
		const g = engine.load(id);
		const plan = (g.group.plans ?? []).find((p) => p.id === planId);
		if (!plan) throw problem("plan-not-found", 404);
		if (plan.state !== "proposed") throw problem("plan-used");
		if (active(g)) throw problem("work-running");
		const edited = (owners && Object.keys(owners).length) || (Array.isArray(remove) && remove.length);
		const e = edited ? editPlan(plan.tasks, { owners, remove }, g.group) : { ok: true, tasks: plan.tasks };
		if (!e.ok) throw problem(e.reason, 400);
		const old = W(g);
		if (old && !old.cleaned) await branches.cleanupWork(old, old.board).catch(() => {});
		const short = randomBytes(2).toString("hex");
		const at = await branches.startWork(g.group.folder, short);
		g.group.work = {
			v: 1, short, ...at, planId: plan.id, plan: plan.plan, words: plan.words, planSeq: g.log.findLast((m) => m.kind === "plan" && m.plan?.id === plan.id)?.seq ?? null,
			board: e.tasks.map((t) => ({ ...t, state: "todo", rework: 0, resumes: 0, result: null, merged: null, sessionId: null, branch: null, worktree: null, from: null })),
			merges: [], active: true, paused: false, summarized: false, undone: false, cleaned: false, pending: null, usage: {}, startedAt: now(),
		};
		plan.state = "started";
		if (edited) plan.tasks = e.tasks;
		save(g);
		notice(g, "work-started", { n: e.tasks.length, branch: at.branch });
		if (edited) notice(g, "plan-edited");
		frame(g);
		tick(g);
		return boardView(g);
	}

	function drop(id, planId) {
		const g = engine.load(id);
		const plan = (g.group.plans ?? []).find((p) => p.id === planId);
		if (!plan) throw problem("plan-not-found", 404);
		if (plan.state !== "proposed") throw problem("plan-used");
		plan.state = "dropped";
		save(g);
		return { ok: true };
	}

	// ── scheduling ─────────────────────────────────────────────────────────────────────────────────────────────────
	const depsMet = (w, t) => t.dependsOn.every((d) => ["merged", "cancelled"].includes(w.board.find((x) => x.id === d)?.state));
	function tick(g) {
		const w = W(g);
		if (!w?.active || w.paused) return;
		const working = w.board.filter((t) => t.state === "working");
		for (const t of w.board) {
			if (working.length >= lim(g).parallelTasks) break;
			if (t.state !== "todo" || !depsMet(w, t) || working.some((x) => x.owner === t.owner)) continue;
			const seat = seatOf(g, t.owner);
			if (!seat || !runner.available(seat).ok) continue;
			working.push(t);
			void track(g, startTask(g, t));
		}
		maybeFinish(g);
	}

	async function startTask(g, t) {
		const w = W(g);
		const seat = seatOf(g, t.owner);
		t.state = "working";
		t.reason = undefined;
		t.startedAt = now();
		save(g);
		frame(g);
		try {
			await branches.taskWorktree(w, t, seat.agentId);
		} catch (err) {
			return needsYou(g, t, `worktree: ${err?.code ?? err?.message ?? "failed"}`);
		}
		save(g);
		await runMember(g, t, briefFor(g, t));
	}

	function needsYou(g, t, reason, code = null, args = {}) {
		t.state = "needs-you";
		t.reason = String(reason).slice(0, 200);
		if (code) notice(g, code, args);
		save(g);
		frame(g);
		tick(g);
	}

	async function runMember(g, t, prompt) {
		const seat = seatOf(g, t.owner);
		const turn = (t.turnNo = (t.turnNo ?? 0) + 1);
		let r;
		try {
			r = await runner.runTask(g.group, seat, t, prompt);
		} catch (err) {
			if (t.state !== "working" || t.turnNo !== turn) return;
			t.state = "stopped";
			t.reason = String(err?.code ?? err?.message ?? "failed").slice(0, 120);
			notice(g, "task-failed", { task: t.id, reason: t.reason });
			save(g);
			frame(g);
			return tick(g);
		}
		save(g); // the task's session id
		if (t.state !== "working" || t.turnNo !== turn) return; // stopped, cancelled or given to another meanwhile
		if (r?.cancelled) {
			t.state = "stopped";
			t.reason = "cancelled";
			save(g);
			return frame(g);
		}
		usage(g, seat.seatId, prompt, r?.usage);
		await handBackTask(g, t, String(r?.text ?? ""));
	}

	async function handBackTask(g, t, text) {
		const seat = seatOf(g, t.owner);
		let result;
		try {
			result = await branches.handBack(t, `dsh-collab: ${t.id} ${t.title}`);
		} catch (err) {
			return needsYou(g, t, `commit: ${err?.code ?? err?.message ?? "failed"}`);
		}
		const { names, ...facts } = result;
		t.result = result;
		const gave = gaveUp(text);
		say(g, { from: seat.seatId, to: null, kind: "handback", taskId: t.id, facts, ...(gave ? { gaveUp: true } : {}), text: cut(text.trim() || "(no note)", NOTE_CHARS) });
		if (gave) {
			t.state = "blocked";
			t.reason = gave;
			notice(g, "task-blocked", { task: t.id, name: seat.name, reason: gave });
			save(g);
			frame(g);
			return tick(g);
		}
		t.state = "handed-back";
		t.note = cut(text.trim(), NOTE_CHARS);
		save(g);
		frame(g);
		queueCheck(g, t);
	}

	// ── the host's check ───────────────────────────────────────────────────────────────────────────────────────────
	function queueCheck(g, t) {
		const r = rt(g);
		const step = () => check(g, t);
		r.host = r.host.then(step, step);
		void track(g, r.host);
	}

	async function check(g, t) {
		const w = W(g);
		if (t.state !== "handed-back" || !w.active) return;
		const h = host(g);
		const a = runner.available(h);
		if (!a.ok) {
			t.reason = "host-unavailable";
			notice(g, "host-unavailable", { task: t.id, reason: a.reason });
			save(g);
			return frame(g);
		}
		t.state = "checking";
		t.reason = undefined;
		save(g);
		frame(g);
		const ask = async (prompt) => {
			const ans = await runner.run(g.group, h, prompt);
			if (!ans?.cancelled) usage(g, h.seatId, prompt, ans?.usage);
			return ans;
		};
		let ans;
		try {
			ans = await ask(await checkPrompt(g, t));
		} catch (err) {
			if (t.state !== "checking") return;
			t.state = "handed-back";
			t.reason = String(err?.code ?? err?.message ?? "failed").slice(0, 120);
			notice(g, "host-unavailable", { task: t.id, reason: t.reason });
			save(g);
			return frame(g);
		}
		if (t.state !== "checking") return; // stopped or cancelled meanwhile
		if (ans?.cancelled) {
			t.state = "handed-back";
			save(g);
			return frame(g);
		}
		let v = readCheck(ans.text, t.id);
		if (!v.ok) {
			try {
				ans = await ask(`[dsh-collab] Your verdict on ${t.id} could not be read (${v.reason}). Reply with only the block:\n\`\`\`协同检查\n{"task":"${t.id}","verdict":"pass","notes":"..."}\n\`\`\`\n("verdict": "pass" or "rework").`);
			} catch {
				ans = null;
			}
			if (t.state !== "checking") return;
			v = ans && !ans.cancelled ? readCheck(ans.text, t.id) : { ok: false };
			if (!v.ok) return needsYou(g, t, "check-unclear", "check-unclear", { task: t.id });
		}
		say(g, { from: h.seatId, to: null, kind: "check", taskId: t.id, verdict: v.verdict, text: v.notes || withoutBlock(ans.text, ["协同检查", "collab-check"]) || v.verdict });
		if (v.verdict === "pass") return mergeIt(g, t);
		return rework(g, t, v.notes, null);
	}

	async function mergeIt(g, t) {
		const w = W(g);
		const seat = seatOf(g, t.owner);
		let m;
		try {
			m = await branches.mergeTask(w, t, `dsh-collab: merge ${t.id} ${t.title} (${seat?.name ?? t.owner})`);
		} catch (err) {
			return needsYou(g, t, `merge: ${err?.code ?? err?.message ?? "failed"}`);
		}
		if (!m.ok) {
			notice(g, "merge-conflict", { task: t.id, name: seat?.name ?? "", files: m.conflict });
			return rework(g, t, "", m.conflict);
		}
		t.state = "merged";
		t.merged = m.commit;
		t.endedAt = now();
		w.merges.push(m.commit);
		say(g, { from: "system", to: null, kind: "merge", taskId: t.id, facts: { commit: m.commit, ...(t.result ? { files: t.result.files, add: t.result.add, del: t.result.del } : {}) }, text: `${t.id} merged into ${w.mergeBranch}.` });
		save(g);
		await toMain(g);
		frame(g);
		tick(g);
	}

	/** The merge worktree into the user's branch (fast-forward only). */
	async function toMain(g) {
		const w = W(g);
		if (!w.merges.length) return;
		let f;
		try {
			f = await branches.fastForward(w);
		} catch (err) {
			f = { ok: false, reason: err?.code ?? "main-failed" };
		}
		if (f.ok) {
			if (!w.mainAfter) w.mainBefore = f.from;
			if (f.to !== w.mainAfter) notice(g, "main-updated", { branch: w.branch, from: f.from, to: f.to });
			w.mainAfter = f.to;
			w.pending = null;
		} else {
			if (w.pending !== f.reason) notice(g, "main-blocked", { branch: w.branch, mergeBranch: w.mergeBranch, reason: f.reason });
			w.pending = f.reason;
		}
		save(g);
		return f;
	}

	async function rework(g, t, notes, conflict) {
		t.rework += 1;
		if (t.rework > lim(g).reworkRounds) return needsYou(g, t, "rework-limit", "rework-limit", { task: t.id, n: t.rework - 1 });
		t.state = "working";
		save(g);
		frame(g);
		const w = W(g);
		const h = host(g);
		const parts = [`[dsh-collab] Task ${t.id} "${label(t.title)}" comes back to you (round ${t.rework} of at most ${lim(g).reworkRounds}).`];
		if (notes) parts.push(fromAgent({ sessionId: h.sessionId, agent: h.agentId, what: "the host's notes on your task" }, notes));
		if (conflict) parts.push(`Your branch did not merge cleanly into ${w.mergeBranch}. The computer has merged ${w.mergeBranch} into your worktree; resolve the conflict markers in: ${conflict.join(", ")}. Keep what both sides meant; change nothing else.`);
		parts.push('Fix it, then end with a line "Hand back:" and what you changed (or "Cannot do: <reason>").');
		await runMember(g, t, parts.join("\n\n"));
	}

	// ── what the member and the host are sent ──────────────────────────────────────────────────────────────────────
	/** The group's talk that led to the plan, newest kept, within CONTEXT_TOKENS. */
	function talkBefore(g) {
		const w = W(g);
		const upTo = w.planSeq ?? Infinity;
		const msgs = g.log.filter((m) => m.seq < upTo && m.kind !== "notice" && m.from !== "system").slice(-12);
		const chars = Math.min(handoffBudget(budgetTokens), CONTEXT_TOKENS) * 4;
		const out = [];
		let size = 0;
		for (const m of [...msgs].reverse()) {
			const who = m.from === "user" ? "User" : `${label(nameOf(g, m.from))}${m.from === g.group.hostSeat ? " (host)" : ""}`;
			const line = `— ${who}: ${m.from === "user" ? cut(m.text, 1200) : cut(quoteMarkers(m.text), 600)}`;
			if (size + line.length > chars) break;
			out.unshift(line);
			size += line.length + 1;
		}
		return out.length ? `${sourceLine({ what: "the group's discussion before the plan (other agents' words and the user's)" })}\n${out.join("\n")}` : "";
	}

	function briefFor(g, t) {
		const w = W(g);
		const seat = seatOf(g, t.owner);
		const h = host(g);
		const others = w.board.filter((x) => x.id !== t.id).map((x) => `${x.id} (${label(nameOf(g, x.owner))}): ${label(x.title)}`);
		const brief = renderBrief({
			words: w.words || undefined,
			wordsFrom: `said by the user in the group "${label(g.group.title)}"`,
			confirmed: [`Your task ${t.id}: ${t.title}`, t.brief, w.plan ? `The whole plan: ${w.plan}` : "", others.length ? `Other tasks, each with its own owner (do not do them): ${others.join("; ")}` : ""],
			constraints: [
				`Work only in this folder, your own git worktree on branch ${t.branch}. Do not switch branches, do not push.`,
				t.paths.length ? `Write only in: ${t.paths.join(", ")}` : "No write paths were given: keep the change to this task.",
				...(t.previousOwners?.length ? ["Another agent worked on this task before you; what it changed is already in this worktree."] : []),
				'When you are done, end with a line "Hand back:" and what you changed and how you checked it. If you cannot do it, a line "Cannot do: <reason>". The computer commits; the host checks.',
			],
			filledBy: h.agentId,
		});
		return [`[dsh-collab] Group "${label(g.group.title)}": a task for you, ${label(seat.name)}, from the host ${label(h.name)}. The user tapped Start on the plan.`, brief, talkBefore(g)].filter(Boolean).join("\n\n");
	}

	async function checkPrompt(g, t) {
		const w = W(g);
		const seat = seatOf(g, t.owner);
		const r = t.result ?? { files: 0, add: 0, del: 0, names: [], commit: "" };
		const names = r.names ?? [];
		const outside = t.paths.length ? names.filter((n) => !t.paths.some((p) => n === p || n.startsWith(`${p}/`))) : [];
		const head = [
			`[dsh-collab] ${label(seat.name)} handed back task ${t.id} "${label(t.title)}". Check it.`,
			`The task: ${cut(t.brief || t.title, 1500)}${t.paths.length ? `\nWrite paths: ${t.paths.join(", ")}` : ""}`,
			`The computer counted: commit ${String(r.commit).slice(0, 12)}, ${r.files} files, +${r.add} -${r.del}. Files: ${names.slice(0, 40).join(", ")}${names.length > 40 ? ", ..." : ""}${outside.length ? `\nOutside the task's paths: ${outside.slice(0, 20).join(", ")}` : ""}`,
			fromAgent({ sessionId: t.sessionId, agent: seat.agentId, what: "its hand-back note" }, t.note || "(no note)"),
		].join("\n\n");
		const tail = `Reply with one block:\n\`\`\`协同检查\n{"task":"${t.id}","verdict":"pass","notes":"..."}\n\`\`\`\n"pass": the computer merges it into ${w.branch}. "rework": it goes back to ${label(seat.name)} with your notes (rework used ${t.rework} of ${lim(g).reworkRounds}).`;
		const room = handoffBudget(budgetTokens) * 4 - head.length - tail.length - 600;
		let diff = "";
		if (room > 2000) {
			try {
				const d = await branches.diffOf(t, room);
				diff = d.truncated ? `The change is too long to show here (${r.files} files); read it in ${t.worktree} if you can, or judge from the files and the note.` : `${sourceLine({ sessionId: t.sessionId, agent: seat.agentId, what: "the change it made" })}\n${quoteMarkers(d.text)}`;
			} catch {
				diff = "(the change could not be read)";
			}
		}
		return [head, diff, tail].filter(Boolean).join("\n\n");
	}

	// ── the end of a run ───────────────────────────────────────────────────────────────────────────────────────────
	function factsOf(g) {
		const w = W(g);
		const tasks = w.board.map((t) => ({ id: t.id, title: t.title, owner: t.owner, ownerName: nameOf(g, t.owner), state: t.state, files: t.result?.files ?? 0, add: t.result?.add ?? 0, del: t.result?.del ?? 0, rework: t.rework, commit: t.merged ?? null }));
		const merged = tasks.filter((t) => t.state === "merged");
		const seats = Object.entries(w.usage).map(([seatId, u]) => ({ seatId, name: nameOf(g, seatId), ...u }));
		return {
			branch: w.branch, from: w.mainBefore, to: w.mainAfter, pending: w.pending ?? null, merges: w.merges.length, tasks,
			files: merged.reduce((n, t) => n + t.files, 0), add: merged.reduce((n, t) => n + t.add, 0), del: merged.reduce((n, t) => n + t.del, 0),
			tokens: { in: seats.reduce((n, s) => n + s.in, 0), out: seats.reduce((n, s) => n + s.out, 0), calls: seats.reduce((n, s) => n + s.calls, 0), seats },
		};
	}

	function maybeFinish(g) {
		const w = W(g);
		if (!w?.active || w.finishing || !w.board.every((t) => TERMINAL.has(t.state))) return;
		w.finishing = true;
		void track(g, (async () => {
			if (w.pending && w.merges.length) await toMain(g);
			let notes = "";
			const h = host(g);
			if (w.merges.length && runner.available(h).ok) {
				const facts = factsOf(g);
				const prompt = `[dsh-collab] Every task of this run is done. The computer's facts: ${facts.tasks.map((t) => `${t.id} ${t.state} (${label(t.ownerName)}, ${t.files} files, rework ${t.rework})`).join("; ")}; ${facts.merges} merges${facts.to ? ` into ${w.branch}` : ""}${w.pending ? `; not in ${w.branch} yet: ${w.pending}` : ""}.\nWrite the notes for the user's summary: at most 5 short lines, what was done and anything they should know. No numbers (the computer shows them), no table, no block.`;
				const step = () => runner.run(g.group, h, prompt);
				const r = rt(g);
				r.host = r.host.then(step, step);
				try {
					const ans = await r.host;
					if (ans && !ans.cancelled) {
						usage(g, h.seatId, prompt, ans.usage);
						notes = cut(withoutBlock(String(ans.text ?? ""), PLAN_BLOCK), NOTE_CHARS);
					}
				} catch {
					/* the facts go out without notes */
				}
			}
			w.active = false;
			w.summarized = true;
			w.finishing = false;
			say(g, { from: notes ? h.seatId : "system", to: null, kind: "final", facts: factsOf(g), text: notes });
			save(g);
			frame(g);
		})());
	}

	// ── what the user does on the board ────────────────────────────────────────────────────────────────────────────
	/** Stop all (the engine's `stop`): nothing new starts, every task's turn is cancelled, worktrees stay. */
	function stop(g) {
		const w = W(g);
		if (!w?.active) return 0;
		w.paused = true;
		let n = 0;
		for (const t of w.board) {
			if (t.state === "working") {
				n += runner.pendingTask?.(t)?.length ?? 0;
				t.state = "stopped";
				t.reason = "user-stop";
				void runner.cancelTask(t).catch(() => {});
			} else if (t.state === "checking" || t.state === "handed-back") {
				t.state = "stopped";
				t.reason = "user-stop";
				t.stoppedFrom = "handed-back";
			}
		}
		save(g);
		frame(g);
		return n;
	}

	function taskOf(g, tid) {
		const t = W(g)?.board.find((x) => x.id === tid);
		if (!t) throw problem("task-not-found", 404);
		return t;
	}

	async function cancel(id, tid) {
		const g = engine.load(id);
		const t = taskOf(g, tid);
		if (TERMINAL.has(t.state)) throw problem("task-finished");
		const was = t.state;
		t.state = "cancelled";
		t.reason = undefined;
		t.endedAt = now();
		save(g);
		frame(g);
		if (was === "working" || t.sessionId) await runner.cancelTask(t, { end: true }).catch(() => {});
		if (t.worktree) {
			const kept = await branches.dropTask(W(g), t).catch(() => true);
			t.worktree = null;
			if (!kept) t.branch = null;
		}
		notice(g, "task-cancelled", { task: t.id });
		save(g);
		frame(g);
		tick(g);
		return boardView(g);
	}

	async function reassign(id, tid, owner) {
		const g = engine.load(id);
		const t = taskOf(g, tid);
		if (TERMINAL.has(t.state)) throw problem("task-finished");
		const e = editPlan([t], { owners: { [t.id]: owner } }, g.group);
		if (!e.ok) throw problem(e.reason, 400);
		const next = e.tasks[0].owner;
		if (next === t.owner) return boardView(g);
		const was = t.state;
		t.state = "todo";
		if (was === "working" || t.sessionId) await runner.cancelTask(t, { end: true }).catch(() => {});
		(t.previousOwners ??= []).push(t.owner);
		t.owner = next;
		t.sessionId = null;
		t.rework = 0;
		t.reason = undefined;
		t.stoppedFrom = undefined;
		notice(g, "task-reassigned", { task: t.id, name: nameOf(g, next) });
		save(g);
		frame(g);
		tick(g);
		return boardView(g);
	}

	function retry(id, tid) {
		const g = engine.load(id);
		const w = W(g);
		const t = taskOf(g, tid);
		if (!["stopped", "needs-you", "blocked", "handed-back"].includes(t.state)) throw problem("task-not-waiting");
		w.paused = false;
		w.active = true;
		w.summarized = false;
		if ((t.stoppedFrom === "handed-back" || t.state === "handed-back") && t.result && t.reason !== "rework-limit") {
			t.state = "handed-back";
			t.stoppedFrom = undefined;
			t.reason = undefined;
			save(g);
			frame(g);
			queueCheck(g, t);
		} else if (!t.worktree) {
			t.state = "todo";
			t.reason = undefined;
			save(g);
		} else {
			if (t.reason === "rework-limit") t.rework = 0;
			t.state = "working";
			t.reason = undefined;
			t.stoppedFrom = undefined;
			save(g);
			frame(g);
			const prompt = t.sessionId ? `[dsh-collab] The user asked you to carry on with task ${t.id} "${label(t.title)}". Finish it, then end with a line "Hand back:" (or "Cannot do: <reason>").` : briefFor(g, t);
			void track(g, runMember(g, t, prompt));
		}
		tick(g);
		return boardView(g);
	}

	async function mainAction(id, action) {
		const g = engine.load(id);
		const w = W(g);
		if (!w) throw problem("no-work", 404);
		if (action === "ff") {
			if (!w.pending) return boardView(g);
			const f = await toMain(g);
			frame(g);
			if (!f?.ok) throw problem(f?.reason ?? "main-failed");
			return boardView(g);
		}
		if (action === "undo") {
			if (w.undone) throw problem("already-undone");
			if (w.board.some((t) => t.state === "working" || t.state === "checking")) throw problem("work-running");
			const u = await branches.undoMerges(w);
			w.undone = true;
			w.mainUndo = u.to;
			notice(g, "undone", { branch: w.branch, how: u.how });
			save(g);
			frame(g);
			return { ...boardView(g), how: u.how };
		}
		if (action === "cleanup") {
			if (w.board.some((t) => t.state === "working" || t.state === "checking")) throw problem("work-running");
			const kept = await branches.cleanupWork(w, w.board);
			for (const t of w.board) {
				t.worktree = null;
				if (!kept.includes(t.branch)) t.branch = null;
			}
			w.cleaned = true;
			w.active = false;
			notice(g, "cleaned", { kept });
			save(g);
			frame(g);
			return { ...boardView(g), kept };
		}
		throw problem("bad-request", 400);
	}

	/** After a restart: the run carries on where it was (design: a group is an ordinary session that survives). */
	function resume(g) {
		const w = W(g);
		if (!w?.active || rt(g).resumed) return;
		rt(g).resumed = true;
		w.finishing = false;
		if (w.paused) return;
		for (const t of w.board) {
			if (t.state === "working") {
				t.resumes = (t.resumes ?? 0) + 1;
				if (t.resumes > MAX_RESUMES || !t.worktree) {
					t.state = "stopped";
					t.reason = "restarted";
					continue;
				}
				const prompt = t.sessionId ? `[dsh-collab] The computer restarted while you worked on task ${t.id} "${label(t.title)}". Carry on from where you are, then end with a line "Hand back:" (or "Cannot do: <reason>").` : briefFor(g, t);
				void track(g, runMember(g, t, prompt));
			} else if (t.state === "checking" || t.state === "handed-back") {
				t.state = "handed-back";
				queueCheck(g, t);
			}
		}
		save(g);
		tick(g);
	}

	function needs(g) {
		const w = W(g);
		if (!w) return [];
		const out = [];
		for (const t of w.board) {
			if (t.state === "working") for (const f of runner.pendingTask?.(t) ?? []) out.push({ kind: "seat", seatId: t.owner, taskId: t.id, frame: f });
			if (t.state === "needs-you") out.push({ kind: "task", seatId: t.owner, taskId: t.id, text: t.reason ?? "" });
		}
		return out;
	}

	return {
		answer, start, drop, stop, cancel, reassign, retry, mainAction, resume, needs, canWork, boardView: (id) => boardView(engine.load(id)), facts: (id) => factsOf(engine.load(id)),
		/** H3: the board frame again (a remote task's transfer moved on). */
		touch: (id) => { const g = engine.load(id); if (g?.group.work) frame(g); },
		/** Whether any step of any run is under way (tests; the plugin's busy check). */
		busy: () => [...live.values()].some((r) => r.busy > 0),
		plans: (g) => (g.group.plans ?? []).map((p) => ({ id: p.id, state: p.state })),
	};
}
