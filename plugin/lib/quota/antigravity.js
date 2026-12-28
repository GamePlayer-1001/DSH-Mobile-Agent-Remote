/**
 * T-377: Antigravity's plan quota, read through the user's own `agy usage --json` (a documented subcommand since agy
 * 1.5.22, https://antigravity.google/docs/cli/commands/usage.md). It starts no conversation and calls no model; this
 * plugin never reads a login or calls a Google URL. An older agy has no such subcommand and could take the word for a
 * prompt, so the version is asked first and nothing else is run there.
 *
 * Answer (agy 1.6.1): { status: "SUCCESS", command: { name: "usage", data: { groups: [{ name, buckets: [{ name, window,
 *   remaining_fraction?, reset_time? }] }] } } }. A bucket without `remaining_fraction` is not known and is left out.
 */
import { isoTime, runJsonOr, runOutput, unavailable } from "./run-json.js";

export const AGY_ARGS = Object.freeze(["usage", "--json"]);
const FIRST_VERSION = [1, 5, 22];
const TIMEOUT_MS = 20_000;
const MAX_WINDOWS = 8;

const text = (v) => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, 40) : null);

/** Whether this `agy --version` output is of a version that has `agy usage`. */
export function hasUsageCommand(output) {
	const m = /(\d+)\.(\d+)\.(\d+)/.exec(output ?? "");
	if (!m) return false;
	for (let i = 0; i < 3; i++) if (Number(m[i + 1]) !== FIRST_VERSION[i]) return Number(m[i + 1]) > FIRST_VERSION[i];
	return true;
}

/** The `agy usage --json` answer → `{ windows }`, or null. Pure. */
export function normalizeAntigravityQuota(body) {
	if (body?.status !== "SUCCESS" || !Array.isArray(body.command?.data?.groups)) return null;
	const groups = body.command.data.groups.filter((g) => Array.isArray(g?.buckets) && g.buckets.length);
	const windows = [];
	const seen = new Set();
	for (const g of groups) {
		const group = groups.length > 1 ? text(g.name) : null;
		for (const b of g.buckets) {
			const left = b?.remaining_fraction;
			if (typeof left !== "number" || !(left >= 0 && left <= 1)) continue;
			const label = /^(5h|five[ _-]?hours?)$/i.test(b.window ?? "") ? "5h" : text(b.window) ?? text(b.name);
			if (!label) continue;
			const window = group ? `${group} · ${label}` : label;
			if (seen.has(window)) continue;
			seen.add(window);
			const remainingPercent = Math.round(left * 1000) / 10;
			const resetAt = isoTime(b.reset_time);
			windows.push({ window, remainingPercent, ...(resetAt ? { resetAt } : {}), ...(remainingPercent <= 0 ? { limited: true } : {}) });
		}
	}
	return windows.length ? { windows: windows.slice(0, MAX_WINDOWS) } : null;
}

/**
 * Ask the version, then `agy usage` once. Resolves to `{ windows }`, null (nothing to show) or, T-387,
 * `{ unavailable: reason }` (`too-old` before 1.5.22; not-found / timeout / failed from the run); never rejects.
 */
export async function readAntigravityQuota({ command = "agy", ...o } = {}) {
	const version = await runOutput(command, ["--version"], o);
	if (version.unavailable) return version;
	if (!hasUsageCommand(version.out)) return unavailable("too-old");
	const body = await runJsonOr(command, AGY_ARGS, { timeoutMs: TIMEOUT_MS, ...o });
	return body?.unavailable ? body : normalizeAntigravityQuota(body);
}
