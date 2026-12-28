/**
 * Grok Build's plan usage, read through the user's own Grok CLI (`grok usage --json`, in the CLI since 1.0.106). The
 * program answers from its own login (~/.grok); this plugin never reads a credential or calls an xAI URL.
 *
 * What the CLI's own guide (user-guide/17-sessions.md, "The grok usage subcommand") says, and what was seen on
 * 2026-12-25 with 1.0.106 on macOS:
 *   - without a session id it prints the plan's usage limit, but only where Grok runs through its background service
 *     ("daemon route"); elsewhere it exits 1 with "`grok usage` can't show your plan's usage here yet. Run /usage
 *     inside grok instead." on stderr (seen), and an older background service says it "can't report usage yet";
 *   - without a login it says so on stderr and exits 1;
 *   - a team-metered deployment prints "Usage limits are managed by your team." and exits 0.
 * NOT verified: the JSON of a successful answer. No account with a plan was available, and the guide gives no example.
 * So `normalizeGrokUsage` accepts only plainly named percentages (or a used/limit pair) wherever they sit in the answer,
 * and anything else is reported as `no-data` with the answer's key names (never its values) for the computer's log, so
 * the real shape can be added from one user's log line.
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { isoTime, unavailable } from "./run-json.js";

export const GROK_ARGS = Object.freeze(["usage", "--json"]);
export const GROK_TIMEOUT_MS = 15_000;
const MAX_OUTPUT = 1 << 18;
const MAX_WINDOWS = 6;
const MAX_DEPTH = 5;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : null);
const text = (v, n = 32) => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, n) : null);
const first = (o, keys) => { for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k]; return undefined; };

const USED = ["usedPercent", "used_percent", "usedPercentage", "used_percentage", "percentUsed", "percent_used", "utilization"];
const REMAINING = ["remainingPercent", "remaining_percent", "remainingPercentage", "remaining_percentage", "percentRemaining", "percent_remaining"];
const USED_AMOUNT = ["used", "usage", "consumed"];
const LIMIT_AMOUNT = ["limit", "total", "quota", "allowance"];
const RESET = ["resetsAt", "resets_at", "resetAt", "reset_at", "resetTime", "reset_time", "nextResetAt", "next_reset_at", "periodEnd", "period_end"];
const LABEL = ["window", "name", "label", "period", "kind", "type", "interval"];

/** One object → its remaining percentage (0–100, one decimal), or null when it names none. */
function remainingOf(o) {
	const rem = num(first(o, REMAINING));
	if (rem !== null) return rem >= 0 && rem <= 100 ? Math.round(rem * 10) / 10 : null;
	const used = num(first(o, USED));
	if (used !== null) return used >= 0 && used <= 100 ? Math.round((100 - used) * 10) / 10 : null;
	const amount = num(first(o, USED_AMOUNT));
	const limit = num(first(o, LIMIT_AMOUNT));
	if (amount !== null && limit !== null && limit > 0 && amount >= 0) return Math.round(Math.max(0, 100 - (amount / limit) * 100) * 10) / 10;
	return null;
}

/** The `grok usage --json` answer → `{ windows, plan? }`, or null when it names no percentage. Pure. */
export function normalizeGrokUsage(body) {
	const windows = [];
	const seen = new Set();
	const walk = (v, key, depth) => {
		if (windows.length >= MAX_WINDOWS || depth > MAX_DEPTH) return;
		if (Array.isArray(v)) { for (const x of v.slice(0, 16)) walk(x, key, depth + 1); return; }
		if (!isObj(v)) return;
		const remainingPercent = remainingOf(v);
		if (remainingPercent !== null) {
			const label = text(first(v, LABEL)) ?? text(key) ?? "plan";
			if (!seen.has(label)) {
				seen.add(label);
				const reset = isoTime(first(v, RESET));
				windows.push({ window: label, remainingPercent, ...(reset ? { resetAt: reset } : {}), ...(remainingPercent <= 0 ? { limited: true } : {}) });
			}
			return; // its children describe the same window
		}
		for (const [k, x] of Object.entries(v).slice(0, 32)) walk(x, k, depth + 1);
	};
	walk(body, null, 0);
	if (windows.length === 0) return null;
	const plan = isObj(body) ? text(first(body, ["plan", "planName", "plan_name", "tier", "subscription"]), 40) : null;
	return { windows, ...(plan ? { plan } : {}) };
}

/** The answer's key names two levels deep ("limits{used,limit},plan"), for the log: never a value. */
export function grokShapeOf(body) {
	const name = (k) => (/^[A-Za-z0-9_]{1,24}$/.test(k) ? k : "?");
	if (Array.isArray(body)) return `array of ${body.length}`;
	if (!isObj(body)) return typeof body;
	return `keys: ${Object.entries(body).slice(0, 10).map(([k, v]) => (isObj(v) ? `${name(k)}{${Object.keys(v).slice(0, 6).map(name).join(",")}}` : Array.isArray(v) ? `${name(k)}[${isObj(v[0]) ? Object.keys(v[0]).slice(0, 6).map(name).join(",") : ""}]` : name(k))).join(",")}`;
}

/** What the program said when it gave no JSON → the reason. */
export function grokReasonOf(code, out, err) {
	const said = `${out}\n${err}`;
	if (/managed by your team/i.test(said)) return unavailable("not-supported");
	if (/not signed in|not logged in|sign in to|grok login/i.test(said)) return unavailable("not-signed-in");
	if (/can't show your plan's usage here|can.t report usage yet/i.test(said)) return unavailable("not-supported");
	if (/unrecognized subcommand|unexpected argument|unknown (sub)?command|invalid value/i.test(said)) return unavailable("too-old");
	return unavailable("failed", `exit ${code}`);
}

/**
 * Run `grok usage --json` once. Resolves to `{ windows, plan? }` or `{ unavailable: reason }`; never rejects.
 * @param {{ command?:string, spawnImpl?:typeof spawn, timeoutMs?:number, env?:object, cwd?:string }} [opts]
 */
export function readGrokQuota({ command = "grok", spawnImpl = spawn, timeoutMs = GROK_TIMEOUT_MS, env = process.env, cwd = homedir() } = {}) {
	return new Promise((resolve) => {
		let child;
		let out = "";
		let err = "";
		let done = false;
		const finish = (value) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try { child?.kill("SIGTERM"); } catch { /* gone */ }
			resolve(value);
		};
		const timer = setTimeout(() => finish(unavailable("timeout")), timeoutMs);
		timer.unref?.();
		const failed = (e) => finish(unavailable(e?.code === "ENOENT" ? "not-found" : "failed"));
		try {
			child = spawnImpl(command, [...GROK_ARGS], { stdio: ["ignore", "pipe", "pipe"], env, cwd, windowsHide: true });
		} catch (e) {
			failed(e);
			return;
		}
		child.on?.("error", failed);
		child.stdout?.setEncoding?.("utf8");
		child.stderr?.setEncoding?.("utf8");
		child.stdout?.on?.("data", (d) => { out += d; if (out.length > MAX_OUTPUT) finish(unavailable("failed")); });
		child.stderr?.on?.("data", (d) => { if (err.length < 4096) err += d; });
		child.on?.("close", (code) => {
			let body;
			try { body = JSON.parse(out.trim()); } catch { body = undefined; }
			if (code !== 0 || body === undefined || body === null || typeof body !== "object") return finish(grokReasonOf(code, out, err));
			finish(normalizeGrokUsage(body) ?? unavailable("no-data", grokShapeOf(body)));
		});
	});
}
