/**
 * Restart DSH from the phone after "turn off all third-party plugins" (T-338) or its undo (T-403). Until T-403 the
 * bulk routes only answered `restartRequired` and the phone sent the user to the computer, although the desktop
 * restart the self-update (T-189) and market installs (T-339) use already existed (lib/update-control.js,
 * lib/desktop-restart.js). This connects the two; nothing else restarts DSH.
 *
 * Rules (the same restart as T-189 / T-339):
 *   - only the user starts it: a tap and a confirmation on the phone (`confirm: true`); never automatic;
 *   - a paired phone over an encrypted path (`phoneOnly`), checked again just before DSH quits;
 *   - only the desktop app can be restarted (`control.plan`, macOS / Windows); the CLI answers `canRestart:
 *     "restart-unavailable"` and the phone keeps "restart DSH on the computer";
 *   - running work is not cut off: `waitForIdle` waits (phase `waiting-idle`, at most 30 minutes) until no turn, job,
 *     approval, question, queued message, terminal or transfer is active, then holds new work and quits DSH; a
 *     scheduled task or an unreadable state refuses (`update-scheduled`, `update-unknown`). The phone may cancel
 *     while it waits;
 *   - one at a time, shared with the self-update and market installs (`control.owner`).
 * After the restart the new copy finds `bulk-restart.json` from another boot and answers `state: "done",
 * restarted: true`, so the phone can tell DSH came back.
 *
 * Routes (lib/host-plugins.js; writes also need the paired, authenticated phone the other bulk routes need):
 *   GET  /host-plugins/bulk-off/restart          { ok, canRestart: true | refusal code, restart: state | null }
 *   POST /host-plugins/bulk-off/restart          { confirm: true } → 202 { ok, restart }
 *   POST /host-plugins/bulk-off/restart/cancel   { ok, status: cancelling | not-running }
 * state: { requestId, state: running|done|failed|cancelled, phase: starting|waiting-idle|restarting|cancelling|null,
 *          error: { code } | null, startedAt, finishedAt, restarted? }
 */
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeState } from "./proactive.js";
import { releaseUpdate, requestRestart } from "./update-control.js";

export const RESTART_STATE_FILE = "bulk-restart.json";
const KEEP_MS = 2 * 3600_000;

export class RestartError extends Error {
	constructor(status, code) {
		super(code);
		this.status = status;
		this.code = code;
	}
}

/**
 * @param {{ control?: any, allowed: (req) => true | string, authorize: (req) => () => boolean, stateDir?: string,
 *   logger?: any, now?: () => number, restart?: typeof requestRestart }} deps
 */
export function createBulkRestart({ control, allowed, authorize, stateDir, logger, now = () => Date.now(), restart = requestRestart }) {
	const file = stateDir ? join(stateDir, RESTART_STATE_FILE) : null;
	let current = null;
	const gate = (req) => {
		try { return allowed(req); } catch { return "encrypted-only"; }
	};
	const can = (req) => (control?.plan ? gate(req) : "restart-unavailable");
	const forget = () => {
		try { if (file) unlinkSync(file); } catch { /* none */ }
	};
	/** The copy after a restart: the request a previous boot left behind is done. */
	const restore = () => {
		if (current || !file || !control) return;
		try {
			const saved = JSON.parse(readFileSync(file, "utf8"));
			if (!saved?.requestId || saved.boot === control.boot) return;
			forget();
			if (!(now() - saved.at < KEEP_MS)) return;
			current = { requestId: saved.requestId, state: "done", phase: null, error: null, restarted: true, startedAt: saved.at, finishedAt: now() };
		} catch { /* no restart pending */ }
	};

	function view(req) {
		restore();
		return { canRestart: can(req), restart: current };
	}

	function start(req) {
		restore();
		const c = can(req);
		if (c === "restart-unavailable") throw new RestartError(409, c);
		if (c !== true) throw new RestartError(403, c);
		if (current?.state === "running" || control.owner) throw new RestartError(409, "restart-running");
		const ok = authorize(req);
		if (!ok()) throw new RestartError(403, "device-not-allowed");
		const requestId = `phone-${randomUUID()}`;
		control.owner = requestId;
		const mine = { requestId, state: "running", phase: "starting", error: null, startedAt: now(), finishedAt: null };
		current = mine;
		setImmediate(async () => {
			const cancelled = () => mine.phase === "cancelling";
			const progress = (phase) => { if (!cancelled()) mine.phase = phase; };
			let code;
			try {
				if (file) writeState(file, { boot: control.boot, requestId, at: mine.startedAt });
				await restart(control, () => ok() && !cancelled(), progress);
				code = "restart-unavailable"; // the desktop app did not quit
			} catch (err) {
				code = String(err?.message ?? "operation-error");
			} finally {
				releaseUpdate(control, requestId);
			}
			forget();
			Object.assign(mine, cancelled() ? { state: "cancelled", error: null } : { state: "failed", error: { code } }, { phase: null, finishedAt: now() });
			logger?.info?.(`mobile-remote: restart after bulk plugin change: ${mine.state}${mine.error ? ` (${code})` : ""}`);
		});
		logger?.info?.("mobile-remote: restart after bulk plugin change requested from the phone");
		return mine;
	}

	/** Cancels only while waiting for work to finish; once DSH is quitting it is too late. */
	function cancel() {
		if (current?.state !== "running" || current.phase === "restarting") return "not-running";
		current.phase = "cancelling";
		return "cancelling";
	}

	return { view, start, cancel };
}
