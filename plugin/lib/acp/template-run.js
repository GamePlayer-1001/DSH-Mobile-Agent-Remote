/**
 * T-366 and T-367 (D73, D78, D129): template runs. A chat template is ONE step, a multi-step template several; each
 * step is given to ONE agent at ONE permission (owner, 2026-12-23: several agents never do the same task), and a step
 * marked `gate` stops the run until the phone agrees (mock-up B, docs/research/t362-mockups-2026-12-17/templates.png).
 *
 *   POST /agents/template-run          { title, cwd, task, steps: [{ title, agentId, level, prompt, gate?, checklist? }] }
 *                                      → 202 { runId }
 *   GET  /agents/template-run?runId=   the run: each step's state, its card, what it is doing, and the result list
 *   POST /agents/template-run/<runId>  { action: "agree" }            the run goes on after the waiting step
 *                                      { action: "revise", note }     the waiting step's agent does it again with the note
 *                                      { action: "stop" }             every session of the run ends; edits stay
 *                                      { action: "again", from }      a finished run once more from step `from` (0-based)
 *
 * This is not a second orchestration: what a step is, is 协同's "give this to agent X with this permission and wait".
 * It reuses the group's permission table (./collab/permissions.js: which agent may write, the asking mode a writing
 * step gets, the checked project folder), the T-373 four-block brief and the T-375 source line (./briefs.js: the
 * user's words verbatim, what the user agreed to, the constraints; an earlier step's answer is another agent's text),
 * and the D78 result parser (./run-results.js: the checklist). Steps run one after another in the project folder:
 *
 *   level  "read"    the agent's mode that changes nothing (./permission-levels.js READ_ONLY_MODES; an agent without
 *                    measured modes keeps its own and every approval asks the phone)
 *   level  "write"   the asking mode of a 协同 task (./collab/permissions.js `taskModeFor`): edits and commands ask
 *                    the phone; only agents the group lets write may have it. Never a full-auto mode.
 *
 * At most one run with a writing step works in a folder at a time (`template-folder-busy`). Runs live in memory: a
 * plugin restart ends them (their sessions stay in the agents' history). Phones only; each run belongs to the phone
 * that started it. Feature `agent-template-steps`.
 */
import { randomBytes } from "node:crypto";
import { sendJson } from "../http-util.js";
import { fromAgent } from "./briefs.js";
import { levelsOf, projectFolder, taskModeFor } from "./collab/permissions.js";
import { READ_ONLY_MODES } from "./permission-levels.js";
import { doingOf, FINDING_FORMAT, parseFindings, pendingOf, resultOf } from "./run-results.js";
import { AGENT_ID } from "./switches.js";

export const LEVELS = Object.freeze(["read", "write"]);
const MAX_STEPS = 6;
const MAX_RUNS = 32;
const MAX_TASK = 20_000;
const MAX_PROMPT = 4000;
const MAX_TITLE = 80;
const MAX_NOTE = 4000;
const MAX_CARD = 8000; // what the waiting step's card shows of its answer
const MAX_EARLIER = 12_000; // of each earlier step's answer in a later step's context

const fail = (status, code) => Object.assign(new Error(code), { status, code });
const text = (v, max) => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null);
const clamp = (s, n) => (s.length > n ? `${s.slice(0, n)}\n[cut]` : s);
const firstLine = (s) => (String(s ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "").slice(0, 160);

/** The steps the phone sent, checked; anything wrong is `bad-request`, a level the agent may not take `level-not-offered`. */
export function checkSteps(raw) {
	if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_STEPS) throw fail(400, "bad-request");
	return raw.map((s) => {
		const title = text(s?.title, MAX_TITLE);
		const prompt = text(s?.prompt, MAX_PROMPT);
		const agentId = typeof s?.agentId === "string" && AGENT_ID.test(s.agentId) ? s.agentId : null;
		if (!title || !prompt || !agentId || !LEVELS.includes(s?.level)) throw fail(400, "bad-request");
		if (s.level === "write" && !levelsOf(agentId).includes("project-write")) throw fail(400, "level-not-offered");
		return { title, prompt, agentId, level: s.level, gate: s.gate === true, checklist: s.checklist === true };
	});
}

/** The mode a step's session opens in (undefined: the agent keeps its own, and every approval asks the phone). */
export const modeOf = (step) => (step.level === "write" ? taskModeFor(step.agentId) : READ_ONLY_MODES[step.agentId]);

/**
 * Blocks 2 and 3 of the step's T-373 brief, from what the user set on the phone: the earlier steps they agreed to (with
 * their notes, which are their own words) and the step's permission. Nothing else fills them.
 */
export function renderBriefBlocks(run, i) {
	const name = (k) => `step ${k + 1}, "${run.steps[k].title}"`;
	const confirmed = [
		...run.agreed.filter((a) => a.step < i).map((a) => `The user agreed to the answer of ${name(a.step)}${a.note ? `, adding: ${a.note}` : ""}.`),
		...run.notes.filter((n) => n.step < i).map((n) => `On ${name(n.step)} the user asked for: ${n.note}`),
	];
	const step = run.steps[i];
	const constraints = [step.level === "write"
		? `You may change files in ${run.folder}; every edit and command asks the user's phone first.`
		: "Read only: change no files and run nothing that changes anything."];
	return { confirmed, constraints };
}

/** What the step's agent is told besides the user's words: which step, what to do, and what earlier steps answered. */
export function stepContext(run, i) {
	const step = run.steps[i];
	const rules = [
		`This is step ${i + 1} of ${run.steps.length} of the template "${run.title}": ${step.title}. You are the only agent on this step; do only this step, other agents do the others.`,
		step.prompt,
		...(step.checklist ? [FINDING_FORMAT] : []),
	];
	const earlier = run.steps.slice(0, i).map((s, k) => s.reply && fromAgent({ sessionId: s.sessionId, agent: s.agentId, what: `its answer to step ${k + 1}, ${s.title}` }, clamp(s.reply, MAX_EARLIER))).filter(Boolean);
	return [...rules, ...earlier].join("\n\n");
}

export function createTemplateRuns({ hub, catalog, canSee, isPaired, error, readJson, now = Date.now }) {
	const runs = new Map();
	let disposed = false;
	const owned = (run, device) => run && run.deviceId === (device.id ?? null);
	async function allowed(device, ids) {
		if (disposed || device.revoked || !isPaired(device)) throw fail(404, "not-found");
		for (const id of ids) if (!canSee(device.kind, id) || !(await catalog.has(id))) throw fail(404, "agent-not-found");
	}
	const writing = (run) => run.steps.some((s) => s.level === "write");
	const working = (run) => run.status === "running" || run.status === "waiting";

	function view(run) {
		return {
			runId: run.runId, title: run.title, status: run.status, folder: run.folder, startedAt: run.startedAt,
			...(run.endedAt && { endedAt: run.endedAt }), ...(run.error && { error: run.error }), ...(run.result && { result: run.result }),
			steps: run.steps.map((s) => {
				const live = s.session && !s.session.endReason ? s.session : null;
				const pending = pendingOf(live);
				const doing = s.state === "running" ? doingOf(live) : null;
				return {
					title: s.title, agentId: s.agentId, level: s.level, gate: s.gate, state: s.state,
					...(s.sessionId && { sessionId: s.sessionId }), ...(s.startedAt && { startedAt: s.startedAt }), ...(s.endedAt && { endedAt: s.endedAt }),
					...(pending && { pending }), ...(doing && { doing }), ...(s.issues != null && { issues: s.issues }),
					...(s.reply && { summary: firstLine(s.reply) }), ...(s.state === "waiting" && s.reply && { reply: clamp(s.reply, MAX_CARD) }),
				};
			}),
		};
	}

	async function end(step, reason) {
		const s = step.session;
		step.session = null;
		if (s && !s.endReason) await hub.stop(s, reason).catch(() => {});
	}

	async function open(step, run, device) {
		step.session = await hub.create(step.agentId, run.folder, device, modeOf(step));
		step.sessionId = step.session.id;
		step.startedAt = now();
		step.told = false;
	}

	/** One turn of [step]'s own session; the text is the user's words (the task, or a note on a waiting step). */
	async function turn(run, i, words, device) {
		const step = run.steps[i];
		await allowed(device, [step.agentId]);
		if (run.stopped) throw fail(409, "workflow-stopped");
		// A session that ended while the run waited (idle time, the agent exited) is opened again; the new one is told
		// the step and the user's words once more, with the note after them.
		if (step.session && (step.session.endReason || step.session.client?.exited)) {
			step.session = null;
			if (words !== run.task) words = `${run.task}\n\n${words}`;
		}
		if (!step.session) await open(step, run, device);
		const first = !step.told;
		step.told = true;
		step.state = "running";
		if (run.stopped) throw fail(409, "workflow-stopped");
		const reason = await hub.sendText(step.session, words, first ? stepContext(run, i) : "", first ? renderBriefBlocks(run, i) : undefined);
		if (reason !== "end_turn" && reason !== "max_tokens") throw fail(409, run.stopped ? "workflow-stopped" : "handoff-step-incomplete");
		// The whole turn's answer, every message of it, as a 协同 seat's answer is read (./collab/seats.js).
		const s = step.session;
		step.reply = s.events.filter((e) => e.type === "assistant/message" && e.data?.turn === s.turn).map((e) => e.data.text ?? "").join("\n").trim();
		step.issues = step.checklist ? parseFindings(step.reply).total : null;
	}

	/** Steps [from]… one after another; a gate waits for the phone (agree / revise / stop). */
	async function drive(run, from, device) {
		try {
			for (let i = from; i < run.steps.length; i++) {
				const step = run.steps[i];
				await turn(run, i, run.task, device);
				while (step.gate && i < run.steps.length - 1) {
					step.state = "waiting";
					run.status = "waiting";
					const answer = await new Promise((resolve) => (run.answer = resolve));
					run.answer = null;
					if (answer.action === "stop" || run.stopped) throw fail(409, "workflow-stopped");
					run.status = "running";
					if (answer.action === "agree") {
						run.agreed.push({ step: i, note: answer.note ?? "" });
						break;
					}
					run.notes.push({ step: i, note: answer.note });
					await turn(run, i, answer.note, device);
				}
				step.state = "done";
				step.endedAt = now();
				await end(step, "template-step-ended");
			}
			const last = run.steps.findLast((s) => s.checklist) ?? run.steps.at(-1);
			run.result = resultOf(last.reply);
			run.status = "completed";
		} catch (err) {
			for (const s of run.steps) if (s.state === "running" || s.state === "waiting") s.state = "failed";
			run.status = "failed";
			run.error = run.stopped ? "workflow-stopped" : err.status ? err.code : "handoff-failed";
		} finally {
			run.endedAt = now();
			for (const s of run.steps) await end(s, run.stopped ? "workflow-stopped" : "template-step-ended");
		}
	}

	function busyFolder(folder, except) {
		return [...runs.values()].some((r) => r !== except && working(r) && r.folder === folder && writing(r));
	}

	async function start(body, device) {
		const title = text(body?.title, MAX_TITLE);
		const task = text(body?.task, MAX_TASK);
		if (!title || !task) throw fail(400, "bad-request");
		const steps = checkSteps(body?.steps);
		await allowed(device, [...new Set(steps.map((s) => s.agentId))]);
		const folder = (() => {
			try {
				return projectFolder(body?.cwd);
			} catch {
				throw fail(400, "folder-invalid");
			}
		})();
		const run = { runId: randomBytes(6).toString("hex"), title, task, folder, deviceId: device.id ?? null, status: "running", startedAt: now(), agreed: [], notes: [], stopped: false, answer: null, steps: steps.map((s) => ({ ...s, state: "pending" })) };
		if (writing(run) && busyFolder(folder, run)) throw fail(409, "template-folder-busy");
		if (runs.size >= MAX_RUNS) {
			const old = [...runs.values()].find((r) => !working(r));
			if (!old) throw fail(429, "handoff-workflow-limit");
			runs.delete(old.runId);
		}
		// The first step's session opens before the answer, so a missing login or a busy folder is the start's error.
		await open(run.steps[0], run, device);
		runs.set(run.runId, run);
		run.driving = drive(run, 0, device);
		return { runId: run.runId };
	}

	async function act(run, body, device) {
		const action = body?.action;
		if (action === "stop") {
			if (!working(run)) return view(run);
			run.stopped = true;
			run.answer?.({ action: "stop" });
			await Promise.all(run.steps.map((s) => (s.session && !s.session.endReason ? hub.stop(s.session, "workflow-stopped").catch(() => {}) : null)));
			await run.driving;
			return view(run);
		}
		if (action === "agree" || action === "revise") {
			if (run.status !== "waiting" || !run.answer) throw fail(409, "template-not-waiting");
			const note = body?.note == null ? "" : text(body.note, MAX_NOTE);
			if (action === "revise" && !note) throw fail(400, "bad-request");
			if (note === null) throw fail(400, "bad-request");
			run.answer({ action, note });
			return view(run);
		}
		if (action === "again") {
			const from = body?.from;
			if (working(run)) throw fail(409, "template-running");
			if (!Number.isInteger(from) || from < 0 || from >= run.steps.length || (from > 0 && !run.steps[from - 1].reply)) throw fail(400, "bad-request");
			if (writing(run) && busyFolder(run.folder, run)) throw fail(409, "template-folder-busy");
			await allowed(device, [...new Set(run.steps.slice(from).map((s) => s.agentId))]);
			for (const s of run.steps.slice(from)) Object.assign(s, { state: "pending", reply: null, issues: null, sessionId: null, session: null, startedAt: null, endedAt: null, told: false });
			run.agreed = run.agreed.filter((a) => a.step < from);
			run.notes = run.notes.filter((n) => n.step < from);
			Object.assign(run, { status: "running", stopped: false, error: null, result: null, endedAt: null });
			run.driving = drive(run, from, device);
			return view(run);
		}
		throw fail(400, "bad-request");
	}

	return {
		matches: (sub) => sub === "/template-run" || /^\/template-run\/[a-f\d]{12}$/.test(sub),
		// A run waiting at a gate may wait for hours: only a step at work holds an update back.
		busy: () => [...runs.values()].some((r) => r.status === "running"),
		async dispose() {
			disposed = true;
			for (const run of runs.values()) if (working(run)) await act(run, { action: "stop" }, {}).catch(() => {});
		},
		/** For tests: settles when the run's current drive ends. */
		settled: (runId) => runs.get(runId)?.driving,
		async handle(req, res, url, sub, method, device) {
			if (device.kind !== "phone") return error(res, 403, "device-not-allowed");
			let body;
			try {
				if (sub === "/template-run") {
					if (method === "GET" || method === "HEAD") {
						const run = runs.get(url.searchParams.get("runId"));
						if (!owned(run, device)) throw fail(404, "template-run-not-found");
						await allowed(device, [...new Set(run.steps.map((s) => s.agentId))]);
						return sendJson(res, 200, { ok: true, ...view(run) });
					}
					if (method !== "POST") return error(res, 405, "method-not-allowed");
					body = await readJson(req, res);
					if (body === undefined) return;
					return sendJson(res, 202, { ok: true, ...(await start(body, device)) });
				}
				if (method !== "POST") return error(res, 405, "method-not-allowed");
				body = await readJson(req, res);
				if (body === undefined) return;
				const run = runs.get(sub.slice("/template-run/".length));
				if (!owned(run, device)) throw fail(404, "template-run-not-found");
				await allowed(device, []);
				return sendJson(res, 200, { ok: true, ...(await act(run, body, device)) });
			} catch (err) {
				return hub.failure(res, err, body?.steps?.[0]?.agentId ?? null);
			}
		},
	};
}
