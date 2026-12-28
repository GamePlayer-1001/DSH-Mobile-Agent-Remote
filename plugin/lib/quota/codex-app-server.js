/**
 * Codex quota through the documented `codex app-server` (T-134): https://developers.openai.com/codex/app-server
 *
 * The user's own `codex` binary is started as `codex app-server` (JSON-RPC over stdio, one JSON object per line),
 * asked `initialize` → `initialized` → `account/rateLimits/read`, and closed. It answers from its own login in
 * `~/.codex`: this plugin never reads, stores or sends a token, embeds no client id and calls no URL itself.
 * T-387: when it cannot read, it says why ({ unavailable: reason }, lib/quota/run-json.js): no Codex at all
 * (`not-found`), no answer in time (`timeout`), a Codex without the method (`too-old`), and, asked through the documented
 * `account/read` only after the read failed, not signed in (`not-signed-in`) or an API-key login (`api-key-login`).
 *
 * Answer (the usage page's quota shape, lib/account-usage.js):
 *   { windows: [{ window, remainingPercent, resetAt?, limited? }], credits?: { unlimited, balance? }, plan? }
 * `window` is "5h" / "weekly" / … from `windowDurationMins`; a second metered bucket is "<its name> · <window>".
 */
import { spawn } from "node:child_process";
import { usageWindowLabel } from "../account-usage.js";
import { unavailable } from "./run-json.js";

/** Measured 2026-12-23 on the owner's Mac: 5 to 11 s per read (codex 0.180.0), so 20 s left little room on a slow line. */
export const CODEX_TIMEOUT_MS = 30_000;
const MAX_LINE = 1 << 20;
const CLIENT_INFO = Object.freeze({ name: "dsh_mobile_quota", title: "DSH Mobile quota", version: "1" });

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v, n = 60) => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, n) : null);

/** One `RateLimitSnapshot` → windows with an optional bucket prefix. */
function snapshotWindows(snap, prefix) {
	const out = [];
	const limited = snap.rateLimitReachedType != null || snap.spendControlReached === true;
	for (const w of [snap.primary, snap.secondary]) {
		if (!isObj(w)) continue;
		const used = num(w.usedPercent);
		const mins = num(w.windowDurationMins);
		const label = mins === null ? null : usageWindowLabel(mins * 60);
		if (used === null || used < 0 || used > 100 || label === null) continue;
		const remainingPercent = Math.round((100 - used) * 10) / 10;
		const resetS = num(w.resetsAt);
		const resetAt = resetS !== null && resetS > 0 ? new Date(resetS * 1000).toISOString() : undefined;
		out.push({ window: prefix ? `${prefix} · ${label}` : label, remainingPercent, ...(resetAt ? { resetAt } : {}), ...(limited && remainingPercent <= 0 ? { limited: true } : {}) });
	}
	return out;
}

/**
 * `GetAccountRateLimitsResponse` → the usage page's shape, or null when it holds nothing to show.
 * Buckets: `rateLimitsByLimitId` when present (the `codex` bucket first, unprefixed), else `rateLimits`.
 */
export function normalizeCodexRateLimits(result) {
	if (!isObj(result)) return null;
	const byId = isObj(result.rateLimitsByLimitId) ? Object.entries(result.rateLimitsByLimitId).filter(([, s]) => isObj(s)) : [];
	const buckets = byId.length ? byId : isObj(result.rateLimits) ? [[result.rateLimits.limitId ?? "codex", result.rateLimits]] : [];
	buckets.sort(([a], [b]) => (a === "codex" ? -1 : b === "codex" ? 1 : 0));
	const windows = [];
	const seen = new Set();
	for (const [id, snap] of buckets) {
		const prefix = id === "codex" ? null : text(snap.limitName) ?? text(id);
		for (const w of snapshotWindows(snap, prefix)) if (!seen.has(w.window)) { seen.add(w.window); windows.push(w); }
	}
	const main = buckets.find(([id]) => id === "codex")?.[1] ?? buckets[0]?.[1];
	const c = main?.credits;
	let credits;
	if (isObj(c) && typeof c.unlimited === "boolean" && (c.unlimited || c.hasCredits === true)) {
		credits = c.unlimited ? { unlimited: true } : { unlimited: false, ...(text(c.balance, 20) ? { balance: text(c.balance, 20) } : {}) };
	}
	if (windows.length === 0 && !credits) return null;
	const plan = text(main?.planType, 40);
	return { windows, ...(credits ? { credits } : {}), ...(plan && plan !== "unknown" ? { plan } : {}) };
}

/** Whether an error answer means this Codex does not know the method (it answers "unknown variant `<method>`"). */
const unknownMethod = (e) => e?.code === -32601 || /unknown variant/i.test(String(e?.message ?? ""));

/** The `account/read` answer → why the limits could not be read, or null (a ChatGPT login: nothing to show). */
export function reasonOfAccount(m) {
	if (m?.error) return unavailable(unknownMethod(m.error) ? "too-old" : "failed");
	const a = m?.result?.account;
	if (a === null || a === undefined) return unavailable("not-signed-in");
	if (a?.type === "apiKey") return unavailable("api-key-login");
	return a?.type === "chatgpt" ? unavailable("no-data", "ChatGPT login, no rate limits in the answer") : unavailable("not-supported");
}

/**
 * Ask the user's `codex app-server` once. Resolves to the normalized answer, null (a ChatGPT login with nothing to
 * show), or `{ unavailable: reason }`. Never rejects.
 * @param {{ command?:string, spawnImpl?:typeof spawn, timeoutMs?:number, env?:object }} [opts]
 */
export function readCodexQuota({ command = "codex", spawnImpl = spawn, timeoutMs = CODEX_TIMEOUT_MS, env = process.env } = {}) {
	return new Promise((resolve) => {
		let child;
		let done = false;
		let buf = "";
		const finish = (value) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try { child?.stdin?.end(); } catch { /* closed */ }
			try { child?.kill("SIGTERM"); } catch { /* gone */ }
			resolve(value);
		};
		const timer = setTimeout(() => finish(unavailable("timeout")), timeoutMs);
		timer.unref?.();
		try {
			child = spawnImpl(command, ["app-server"], { stdio: ["pipe", "pipe", "ignore"], env, windowsHide: true });
		} catch (err) {
			finish(unavailable(err?.code === "ENOENT" ? "not-found" : "failed"));
			return;
		}
		const send = (m) => { try { child.stdin.write(`${JSON.stringify(m)}\n`); } catch { finish(unavailable("failed")); } };
		child.on("error", (err) => finish(unavailable(err?.code === "ENOENT" ? "not-found" : "failed")));
		child.on("exit", () => finish(unavailable("failed")));
		child.stdin?.on?.("error", () => finish(unavailable("failed")));
		child.stdout.setEncoding?.("utf8");
		child.stdout.on("data", (chunk) => {
			buf += chunk;
			if (buf.length > MAX_LINE) return finish(unavailable("failed"));
			let i;
			while ((i = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, i).trim();
				buf = buf.slice(i + 1);
				if (!line) continue;
				let m;
				try { m = JSON.parse(line); } catch { continue; }
				if (m?.id === 1) {
					if (m.error) return finish(unavailable("failed"));
					send({ method: "initialized" });
					send({ id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
				} else if (m?.id === 2) {
					if (m.error && unknownMethod(m.error)) return finish(unavailable("too-old"));
					const q = m.error ? null : normalizeCodexRateLimits(m.result);
					if (q) return finish(q);
					send({ id: 3, method: "account/read", params: {} }); // T-387: why there is nothing
				} else if (m?.id === 3) {
					return finish(reasonOfAccount(m));
				}
			}
		});
		send({ id: 1, method: "initialize", params: { clientInfo: CLIENT_INFO } });
	});
}
