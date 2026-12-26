/**
 * T-184 option 3 (owner, D79): magpie's kept quotas, behind an off-by-default switch (`quota.magpie`, or the phone's
 * switch on the usage page). Read from magpie's documented local route only:
 *
 *   GET http://127.0.0.1:3425/v1/magpie/quotas?kept=1
 *   → { data: [Quota] }, Quota = { provider, name, kind: "subscription"|"plan"|"balance", plan?, user?, alias?,
 *       windows: [{ name, used, remaining, resetsAt?, unlimited?, text?, notReadSince?, balance? }], error?, from? }
 *   (magpie docs/reference.md "GET /v1/magpie/quotas?kept=1"; internal/provider/quotas.go `Quota`, `QuotaSpan`)
 *
 * `kept=1` answers from what magpie last read: it asks no vendor and never waits. The request goes to loopback only
 * (this computer's magpie answers loopback without a key), carries no key or token, follows no redirect, and gives up
 * after MAGPIE_TIMEOUT_MS. No magpie, a refusal or anything unexpected: null, and no row is shown.
 *
 * magpie reads some vendors by means outside our official-only line (T-134), so these rows are second-hand: each is
 * labelled "from magpie" (agent "magpie") and never sends the 20% / 5% alerts.
 */
import { createHash } from "node:crypto";
import { MAGPIE_PORT, isLoopbackHost } from "./routing.js";

export const MAGPIE_TIMEOUT_MS = 3_000;
const MAX_BODY = 1 << 20;
const MAX_ROWS = 24;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v, n = 60) => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, n) : null);

/** magpie's address: `MAGPIE_ADDR` (host:port, loopback only), else 127.0.0.1:3425. */
export function magpieQuotasUrl(env = process.env) {
	const addr = text(env?.MAGPIE_ADDR, 100);
	if (addr) {
		try {
			const u = new URL(/^https?:\/\//.test(addr) ? addr : `http://${addr}`);
			if (u.protocol === "http:" && isLoopbackHost(u.hostname)) return `http://${u.host}/v1/magpie/quotas?kept=1`;
		} catch { /* fall back */ }
	}
	return `http://127.0.0.1:${MAGPIE_PORT}/v1/magpie/quotas?kept=1`;
}

/** magpie's window name → the labels the forecast and the app know ("5h", "weekly", "monthly"), else its own. */
function windowLabel(name) {
	const n = String(name).trim().toLowerCase();
	if (/^(5h|5 ?hours?|five[_ ]hour|session)$/.test(n)) return "5h";
	if (/^(7d|7 ?days?|week|weekly|seven[_ ]day)$/.test(n)) return "weekly";
	if (/^(30d|month|monthly)$/.test(n)) return "monthly";
	return text(name, 40);
}

/** One magpie `Quota` → a usage-page source, or null when it holds no window to show. */
function toSource(q) {
	if (!isObj(q) || !Array.isArray(q.windows)) return null;
	if (q.kind !== "subscription" && q.kind !== "plan") return null; // a key's money: not a quota window
	const windows = [];
	const seen = new Set();
	for (const w of q.windows) {
		if (!isObj(w) || w.unlimited === true || w.text === true || w.notReadSince || w.balance != null) continue;
		const label = windowLabel(w.name ?? "");
		const used = num(w.used);
		const left = num(w.remaining) ?? (used === null ? null : 100 - used);
		if (!label || left === null || left < 0 || left > 100 || seen.has(label)) continue;
		seen.add(label);
		const ms = typeof w.resetsAt === "string" ? Date.parse(w.resetsAt) : NaN;
		const remainingPercent = Math.round(left * 10) / 10;
		windows.push({ window: label, remainingPercent, ...(Number.isFinite(ms) ? { resetAt: new Date(ms).toISOString() } : {}), ...(remainingPercent <= 0 ? { limited: true } : {}) });
	}
	if (windows.length === 0) return null;
	const provider = text(q.provider, 40) ?? "magpie";
	const who = text(q.alias, 60) ?? text(q.user, 80);
	const title = [text(q.name, 60) ?? provider, who].filter(Boolean).join(" · ");
	const plan = text(q.plan, 40);
	// A stable id per account (its readings feed the forecast); the account's name stays out of the state file.
	const key = createHash("sha256").update(`${provider}\0${text(q.user, 200) ?? ""}\0${text(q.name, 200) ?? ""}\0${text(q.from, 100) ?? ""}`).digest("hex").slice(0, 12);
	return { id: `magpie-${key}`, title, kind: "quota", from: "magpie", windows, ...(plan ? { plan } : {}), ...(q.last === true ? { last: true } : {}) };
}

/** magpie's `{ data: [Quota] }` → sources, or null when nothing can be shown. Pure. */
export function normalizeMagpieQuotas(body) {
	const data = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : null;
	if (!data) return null;
	const out = [];
	const ids = new Set();
	for (const q of data) {
		const s = toSource(q);
		if (!s || ids.has(s.id)) continue;
		ids.add(s.id);
		out.push(s);
		if (out.length === MAX_ROWS) break;
	}
	return out.length ? out : null;
}

/**
 * Ask this computer's magpie once. Resolves to sources or null; never rejects.
 * @param {{ fetchImpl?:typeof fetch, timeoutMs?:number, env?:object }} [o]
 */
export async function readMagpieQuotas({ fetchImpl = globalThis.fetch, timeoutMs = MAGPIE_TIMEOUT_MS, env = process.env } = {}) {
	if (typeof fetchImpl !== "function") return null;
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), timeoutMs);
	timer.unref?.();
	try {
		const res = await fetchImpl(magpieQuotasUrl(env), { method: "GET", redirect: "manual", signal: ac.signal, headers: { accept: "application/json" } });
		if (!res || res.status !== 200) return null;
		const body = await res.text();
		if (body.length > MAX_BODY) return null;
		return normalizeMagpieQuotas(JSON.parse(body));
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}
