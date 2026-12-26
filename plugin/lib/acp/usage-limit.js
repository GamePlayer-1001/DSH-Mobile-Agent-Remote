/**
 * T-309 rule 5 (D113, after T3 Code): a turn that failed because the agent's plan or provider quota is used up is
 * `usage_limit`, with its reset time when the agent says one, and not a generic `error`. The Hub ends the turn with
 * that reason and tells the quota service (lib/quota/service.js `noteLimit`), whose row for the agent then shows it.
 *
 * Read from the ACP error (message and a small part of `data`) only; nothing is kept or logged. Shapes seen:
 *   Codex       "You've hit your usage limit. ... try again at 5:23 PM." / "... try again in 2 hours 3 minutes."
 *   Claude      "Claude AI usage limit reached|1765900800" (epoch seconds after the bar)
 *   providers   HTTP 429 "rate limit", "quota exceeded", gRPC `RESOURCE_EXHAUSTED` (Gemini, Antigravity)
 *   structured  `data.resetsAt` / `data.resets_at` / `data.resetAt` (ISO or epoch), `data.retryAfter` (seconds)
 */

const LIMIT = /usage limit|rate[ _-]?limit|quota (?:exceeded|exhausted|reached)|limit (?:reached|exceeded)|out of (?:credits|quota)|too many requests|resource[_ ]exhausted|\b429\b/i;

/** Seconds or milliseconds since 1970, or an ISO date → ms, else null. */
function timeOf(v) {
	if (typeof v === "number" && Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
	if (typeof v === "string" && v.trim()) {
		if (/^\d{9,13}$/.test(v.trim())) return timeOf(Number(v));
		const t = Date.parse(v);
		return Number.isFinite(t) ? t : null;
	}
	return null;
}

const UNIT = { second: 1e3, sec: 1e3, minute: 6e4, min: 6e4, hour: 36e5, hr: 36e5, day: 864e5 };

/** A reset time named in words: "in 2 hours 3 minutes", "at 5:23 PM", "|1765900800". */
function resetInText(text, now) {
	const epoch = /\|(\d{10,13})\b/.exec(text);
	if (epoch) return timeOf(Number(epoch[1]));
	const iso = /\b(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)/.exec(text);
	if (iso && Number.isFinite(Date.parse(iso[1]))) return Date.parse(iso[1]);
	const rel = /\bin\s+((?:\d+\s*(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)[\s,and]*)+)/i.exec(text);
	if (rel) {
		let ms = 0;
		for (const m of rel[1].matchAll(/(\d+)\s*(second|sec|minute|min|hour|hr|day)/gi)) ms += Number(m[1]) * UNIT[m[2].toLowerCase()];
		if (ms > 0) return now + ms;
	}
	const at = /\bat\s+(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?/i.exec(text);
	if (at) {
		let h = Number(at[1]);
		const min = Number(at[2] ?? 0);
		const ampm = at[3]?.[0]?.toLowerCase();
		if (ampm === "p" && h < 12) h += 12;
		if (ampm === "a" && h === 12) h = 0;
		if (h < 24 && min < 60 && (at[2] !== undefined || ampm)) {
			const d = new Date(now);
			d.setHours(h, min, 0, 0);
			if (d.getTime() <= now) d.setDate(d.getDate() + 1);
			return d.getTime();
		}
	}
	return null;
}

/**
 * Is [err] (an AcpError, or `{ message, code, data }`) a used-up quota? → `{ resetAt?: string }` (ISO), else null.
 */
export function usageLimitOf(err, now = Date.now()) {
	if (!err || typeof err !== "object") return null;
	const message = String(err.message ?? "");
	let data = "";
	try {
		data = err.data === undefined ? "" : JSON.stringify(err.data).slice(0, 2000);
	} catch {
		data = "";
	}
	const d = err.data && typeof err.data === "object" ? err.data : {};
	const kind = String(d.reason ?? d.type ?? d.code ?? d.errorType ?? "");
	if (!LIMIT.test(message) && !LIMIT.test(kind) && !/usage_limit|rate_limit|insufficient_quota/i.test(data)) return null;
	const fromRetry = Number.isFinite(Number(d.retryAfter ?? d.retry_after)) && Number(d.retryAfter ?? d.retry_after) > 0 ? now + Number(d.retryAfter ?? d.retry_after) * 1000 : null;
	const reset = timeOf(d.resetsAt ?? d.resets_at ?? d.resetAt ?? d.reset_at) ?? fromRetry ?? resetInText(message, now);
	return reset && reset > now - 60_000 ? { resetAt: new Date(reset).toISOString() } : {};
}
