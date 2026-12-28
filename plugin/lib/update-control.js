import { setTimeout as delay } from "node:timers/promises";
import { jobsCallerFor } from "./host-compat.js";
import { restartDesktop, restartPlan } from "./desktop-restart.js";
import { terminalBusy } from "./routes/terminal.js";
import { transferBusy } from "./routes/transfer.js";

const controllers = new WeakMap();
const boot = `${process.ppid}:${process.pid}:${performance.timeOrigin}`;

export function updateReceipt(clientId) {
	return typeof clientId === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(clientId) ? { clientId } : {};
}

export function runtimeForm(ctx, runtime = process) {
	if (runtime.env.DSH_DESKTOP === "1") return "desktop";
	if (runtime.env.ELECTRON_RUN_AS_NODE === "1" && runtime.connected &&
		/[\\/]@deepseek-ai[\\/]dsh-desktop-host[\\/]lib[\\/]index\.js$/.test(runtime.argv[1])) return "desktop";
	try { return ctx.get("desktopBrowserAccess") !== undefined ? "desktop" : "cli"; }
	catch { return "cli"; }
}

export async function inspectUpdate(deps, restarting = false) {
	try {
		const { ctx, agentHub, heldQueue, pendingApprovals, pendingQuestions } = deps;
		const roster = ctx.get("agents");
		const jobs = ctx.get("jobs");
		const agents = roster.list();
		if (!Array.isArray(agents) || !jobs?.list || agents.some((agent) => !agent.id)) return "unknown";
		if (restarting) {
			for (const agent of agents) {
				const entries = await ctx.waterfall("workspace/session-activity", { sessionId: agent.id }, () => Promise.resolve([]));
				if (entries.some((entry) => entry.kind === "schedule")) return "scheduled";
				if (entries.length) return "busy";
			}
		}
		const live = roster.list();
		if (restarting && (agents.length !== live.length || live.some((agent, index) => agent.id !== agents[index].id))) return "busy";
		const callers = new Set([undefined]);
		for (const agent of live) {
			if (agent.status !== "idle" || agent.inbox?.hasPending || agent.inbox?.nextStep?.length || agent.inbox?.nextTurn?.length) return "busy";
			if (!agent.id || !agent.inbox || (typeof agent.inbox.hasPending !== "boolean" &&
				(!Array.isArray(agent.inbox.nextStep) || !Array.isArray(agent.inbox.nextTurn)))) return "unknown";
			const caller = jobsCallerFor(jobs, agent);
			callers.add(caller);
			if (typeof caller === "string") callers.add(agent.id);
		}
		for (const caller of callers) {
			for (const job of jobs.list(caller)) {
				if (["running", "stopping", "queued", "pending"].includes(job.status)) return "busy";
				if (!["completed", "killed", "failed", "cancelled"].includes(job.status)) return "unknown";
			}
		}
		if (pendingApprovals?.size || pendingQuestions?.size || [...heldQueue.values()].some((queue) => queue.length)) return "busy";
		if (agentHub?.discussionBusy?.() || agentHub?.parallelBusy?.() || agentHub?.installing || terminalBusy(deps) || transferBusy(deps)) return "busy";
		if (agentHub?.processes?.list().some((entry) => !entry.session && entry.origin !== "health")) return "busy";
		for (const session of agentHub?.sessions?.values() ?? []) {
			if (session.turnRunning || session.heldContext || session.approvals.size || session.questions.size || session.children.size || session.replaying) return "busy";
		}
		return "idle";
	} catch { return "unknown"; }
}

export function updateControl(deps) {
	let control = controllers.get(deps);
	if (control) return control;
	const plan = deps.runtimeForm?.(deps.ctx) === "desktop" ? restartPlan(process.platform, process.ppid) : null;
	control = { boot, plan, locked: false, quitting: false, pending: 0, owner: null, inspect: (restart) => inspectUpdate(deps, restart) };
	controllers.set(deps, control);
	return control;
}

export function watchDesktop(deps) {
	const control = updateControl(deps);
	if (!control.plan && deps.runtimeForm?.(deps.ctx) !== "desktop") return;
	return deps.ctx.on("connection/request", async (request, response, next) => {
		if (request.method === "GET" || request.method === "HEAD") return next();
		if (control.locked || control.quitting) {
			response.writeHead(503);
			response.end();
			return;
		}
		control.pending++;
		try { return await next(); } finally { control.pending--; }
	});
}

export function enterWork(deps, route, method) {
	if (method === "GET" || method === "HEAD" || ["/plugin-update", "/host-plugins/market/install", "/host-plugins/market/install/cancel", "/host-plugins/bulk-off/restart/cancel", "/presence", "/assistant"].includes(route)) return () => {};
	const control = updateControl(deps);
	if (control.locked) return null;
	control.pending++;
	return () => { control.pending--; };
}

export async function waitForIdle(control, allowed, progress, restart = false) {
	if (!control) return;
	const deadline = Date.now() + 30 * 60_000;
	let waiting = false;
	while (true) {
		if (!allowed()) throw new Error("device-not-allowed");
		let state = control.pending ? "busy" : await control.inspect(restart);
		if (state === "idle" && !control.pending && allowed()) {
			control.locked = true;
			state = await control.inspect(restart);
			if (!allowed()) throw new Error("device-not-allowed");
			if (state === "idle" && !control.pending) return;
		}
		if (state === "unknown" || state === "scheduled" || Date.now() >= deadline) throw new Error(`update-${state}`);
		control.locked = false;
		if (!waiting) progress("waiting-idle");
		waiting = true;
		await delay(2000, undefined, { ref: false });
	}
}

export async function requestRestart(control, allowed, progress) {
	if (!control?.plan) return;
	await waitForIdle(control, allowed, progress, true);
	control.quitting = true;
	progress("restarting");
	await restartDesktop(control.plan, async () => await control.inspect(true) === "idle" && !control.pending && control.locked && allowed());
}

export function releaseUpdate(control, id) {
	if (control?.owner !== id) return;
	control.owner = null;
	control.quitting = false;
	control.locked = false;
}
