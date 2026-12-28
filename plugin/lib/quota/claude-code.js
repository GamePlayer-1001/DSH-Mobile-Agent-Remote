/**
 * Claude Code plan usage (T-134), read through the user's own `claude` program.
 *
 * Route: `claude -p /usage --output-format stream-json --verbose`. `/usage` is a local command: no model call, no
 * tokens. Since Claude Code 2.1 its answer carries `usage_report`, the structured twin of the /usage text, documented
 * in the Agent SDK types (`SDKUsageReport`, @anthropic-ai/claude-agent-sdk; marked experimental) and filled only for
 * claude.ai Pro / Max logins. The program answers from its own login; this plugin never reads a token or calls an
 * Anthropic URL. The run is kept bare: no settings sources (so no hooks or plugins), no MCP servers, no session file.
 *
 * Why not the other documented routes: the statusline JSON (`rate_limits`) reaches only a statusline command the user
 * configured, and changing that is the user's call; the SDK `rate_limit_event` arrives only inside a session with a
 * model call, and the ACP adapter does not forward it.
 *
 * Shapes read (both documented as SDK types):
 *   usage_report.rate_limits.limits[]  { kind, group, percent (used), resets_at, scope?, severity }   (current)
 *   usage_report.rate_limits.{five_hour,seven_day,seven_day_opus,seven_day_sonnet}  { utilization, resets_at }  (older)
 * API-key, Bedrock or Vertex logins, or no `claude`: null, and the agent stays hidden.
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { unavailable } from "./run-json.js";

export const CLAUDE_TIMEOUT_MS = 30_000;
export const CLAUDE_ARGS = Object.freeze(["-p", "/usage", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config"]);
const MAX_OUTPUT = 2 << 20;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v, n = 60) => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, n) : null);
const iso = (v) => {
	if (typeof v !== "string" || v.trim() === "") return undefined;
	const ms = Date.parse(v);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
};

function windowOf(used, resetsAt, label, critical = false) {
	const u = num(used);
	if (u === null || u < 0 || u > 100) return null;
	const remainingPercent = Math.round((100 - u) * 10) / 10;
	const resetAt = iso(resetsAt);
	return { window: label, remainingPercent, ...(resetAt ? { resetAt } : {}), ...(critical && remainingPercent <= 0 ? { limited: true } : {}) };
}

/** One server row → a window label the forecast knows ("5h", "weekly", "<model> · weekly"), or null. */
function rowLabel(row) {
	const kind = text(row.kind) ?? "";
	const group = text(row.group) ?? "";
	const base = kind === "session" || group === "session" ? "5h" : kind.startsWith("weekly") || group === "weekly" ? "weekly" : null;
	if (base === null) return null;
	const scope = text(row.scope?.model?.display_name) ?? text(row.scope?.surface?.display_name);
	return kind === "weekly_all" || !scope ? base : `${scope} · ${base}`;
}

/** `usage_report` (or its `rate_limits`) → `{ windows, plan? }`, or null when there is nothing to show. */
export function normalizeClaudeUsage(report) {
	const rl = isObj(report?.rate_limits) ? report.rate_limits : null;
	if (!rl) return null;
	const windows = [];
	const seen = new Set();
	const add = (w) => { if (w && !seen.has(w.window)) { seen.add(w.window); windows.push(w); } };
	if (Array.isArray(rl.limits)) {
		for (const row of rl.limits) {
			if (!isObj(row)) continue;
			const label = rowLabel(row);
			if (label) add(windowOf(row.percent, row.resets_at, label, row.severity === "critical"));
		}
	} else {
		for (const [key, label] of [["five_hour", "5h"], ["seven_day", "weekly"], ["seven_day_opus", "Opus · weekly"], ["seven_day_sonnet", "Sonnet · weekly"]]) {
			if (isObj(rl[key])) add(windowOf(rl[key].utilization, rl[key].resets_at, label));
		}
	}
	if (windows.length === 0) return null;
	const plan = text(report.subscription_type, 40);
	return { windows, ...(plan ? { plan } : {}) };
}

/** The `usage_report` from a stream-json transcript (one JSON object per line), or null. */
export function usageReportFrom(output) {
	for (const line of String(output ?? "").split("\n")) {
		const t = line.trim();
		if (!t.startsWith("{")) continue;
		let m;
		try { m = JSON.parse(t); } catch { continue; }
		if (m?.type === "assistant" && isObj(m.usage_report)) return m.usage_report;
	}
	return null;
}

/** T-387: a transcript without a report → `api-key-login` when its init names a key as the login, else null. */
export function claudeReasonFrom(output) {
	for (const line of String(output ?? "").split("\n")) {
		const t = line.trim();
		if (!t.startsWith("{")) continue;
		let m;
		try { m = JSON.parse(t); } catch { continue; }
		if (m?.type === "system" && typeof m.apiKeySource === "string") return m.apiKeySource !== "none" ? unavailable("api-key-login") : null;
	}
	return null;
}

/** Which kinds of lines a transcript had ("system,assistant,result"), for the log: it ran and reported no allowance. */
export function claudeShapeOf(output) {
	const kinds = [];
	for (const line of String(output ?? "").split("\n")) {
		const t = line.trim();
		if (!t.startsWith("{")) continue;
		try {
			const k = JSON.parse(t)?.type;
			if (typeof k === "string" && /^[a-z_]{1,24}$/.test(k) && !kinds.includes(k) && kinds.length < 8) kinds.push(k);
		} catch { /* not a message */ }
	}
	return kinds.length ? `lines: ${kinds.join(",")}` : "no output";
}

/**
 * Run `claude -p /usage` once. Resolves to the normalized answer, null, or `{ unavailable: reason }` (T-387: not-found,
 * timeout, api-key-login, failed); never rejects.
 * @param {{ command?:string, spawnImpl?:typeof spawn, timeoutMs?:number, env?:object, cwd?:string }} [opts]
 */
export function readClaudeQuota({ command = "claude", spawnImpl = spawn, timeoutMs = CLAUDE_TIMEOUT_MS, env = process.env, cwd = homedir() } = {}) {
	return new Promise((resolve) => {
		let child;
		let out = "";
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
		const failed = (err) => finish(unavailable(err?.code === "ENOENT" ? "not-found" : "failed"));
		try {
			child = spawnImpl(command, [...CLAUDE_ARGS], { stdio: ["ignore", "pipe", "ignore"], env, cwd, windowsHide: true });
		} catch (err) {
			failed(err);
			return;
		}
		child.on("error", failed);
		child.stdout.setEncoding?.("utf8");
		child.stdout.on("data", (chunk) => {
			out += chunk;
			if (out.length > MAX_OUTPUT) finish(unavailable("failed"));
		});
		// It ran and is signed in, yet reported nothing: said as such (owner, 2026-12-25), with the output's shape for the log.
		child.on("close", (code) => finish(normalizeClaudeUsage(usageReportFrom(out)) ?? claudeReasonFrom(out) ?? unavailable("no-data", `exit ${code}; ${claudeShapeOf(out)}`)));
	});
}
