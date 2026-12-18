/**
 * Quota and balance per agent (T-134): one answer per agent, built only from official or documented sources.
 *
 * Owner's red lines (docs/PLAN.md §6.B T-134): read only through official or documented means, "unavailable"
 * otherwise; no embedded client secrets, no private APIs, no spoofed User-Agent, never read or move login tokens.
 * Research and per-agent verdicts: docs/research/quota-sources-2026-12-03.md.
 *
 * This module makes no network call of its own. The only reader today is `queryAccountUsage`
 * (lib/account-usage-query.js, behind `GET /api/account-usage`), which already serves the usage page; it is wrapped,
 * not rewritten. Its three sources belong to the DSH host's own model providers (agent "dsh"), not to the ACP agents:
 *   deepseek     DSH's DeepSeek account service, else the documented `GET /user/balance`  → official
 *   codex        dsh-codex-connect (a community plugin) reading chatgpt.com/backend-api/wham/usage → owner review
 *   opencode-go  `GET opencode.ai/zen/go/v1/usage`                                              → owner review
 * A source under owner review is answered as `awaiting-owner` unless the caller passes `allowOwnerReview: true`;
 * the usage page itself is unchanged.
 *
 * Answer per agent:
 *   { agent, status, reason?, docs?, sources: [{ id, title, kind, review, status, windows?, amount?, currency?, ... }] }
 *   status: "ok" | "not-configured" | "failed" | "awaiting-owner" | "unavailable"
 *   Each window carries `pace` and `forecast` (lib/quota/forecast.js) next to the fields the usage page knows.
 */
import { QUOTA_ROUTES, routeFor } from "./catalog.js";
import { forecastWindow } from "./forecast.js";

export const QUOTA_STATUS = Object.freeze({
	ok: "ok",
	notConfigured: "not-configured",
	failed: "failed",
	awaitingOwner: "awaiting-owner",
	unavailable: "unavailable",
});

/** The answer for an agent with no official source (or none built yet). */
export function unavailable(agent, reason = "no-official-source", docs) {
	return { agent, status: QUOTA_STATUS.unavailable, reason, ...(docs?.length ? { docs: [...docs] } : {}), sources: [] };
}

/** One `queryAccountUsage` source with pace and forecast on each window. `history[window]` = earlier readings. */
function decorate(source, { now, history = {} }) {
	const { id, title, kind, windows, ...rest } = source;
	const out = { id, title, kind, ...rest };
	if (Array.isArray(windows)) {
		out.windows = windows.map((w) => ({ ...w, ...forecastWindow(w, history[`${id}|${w.window}`] ?? [], { now }) }));
	}
	return out;
}

/**
 * Per-agent answers from a `queryAccountUsage` body. Pure: no I/O.
 * @param {object|null} accountUsage  the body of `GET /api/account-usage` (or null when it was not read)
 * @param {string[]} agents           agent ids: "dsh" and ACP registry ids
 * @param {{ now:number, allowOwnerReview?:boolean, history?:Record<string, {at,remaining}[]> }} opts
 */
export function quotaForAgents(accountUsage, agents, { now, allowOwnerReview = false, history } = {}) {
	const byId = new Map((accountUsage?.sources ?? []).filter((s) => s && typeof s.id === "string").map((s) => [s.id, s]));
	const failed = new Map((accountUsage?.failures ?? []).map((f) => [f?.id, f?.reason]));
	return (Array.isArray(agents) ? agents : []).map((agent) => {
		const route = routeFor(agent);
		const wired = (route.sources ?? []).filter((s) => s.wired);
		if (wired.length === 0) return unavailable(agent, route.reason, route.docs);
		const sources = wired.map((s) => {
			const base = { id: s.id, review: s.review };
			if (s.review !== "official" && !allowOwnerReview) return { ...base, status: QUOTA_STATUS.awaitingOwner };
			if (byId.has(s.id)) return { ...base, status: QUOTA_STATUS.ok, ...decorate(byId.get(s.id), { now, history }) };
			if (failed.has(s.id)) return { ...base, status: QUOTA_STATUS.failed, reason: failed.get(s.id) };
			return { ...base, status: QUOTA_STATUS.notConfigured };
		});
		const order = [QUOTA_STATUS.ok, QUOTA_STATUS.failed, QUOTA_STATUS.awaitingOwner, QUOTA_STATUS.notConfigured];
		const status = order.find((st) => sources.some((s) => s.status === st)) ?? QUOTA_STATUS.unavailable;
		return { agent, status, ...(route.docs?.length ? { docs: [...route.docs] } : {}), sources };
	});
}

/**
 * Read once through the existing reader and answer per agent. Reads nothing when no asked agent has a wired source.
 * @param {object} ctx host context (passed to queryAccountUsage)
 * @param {string[]} agents
 * @param {{ query?:Function, now?:()=>number, allowOwnerReview?:boolean, history?:object, client?:object }} opts
 */
export async function readAgentQuotas(ctx, agents, { query, now = Date.now, allowOwnerReview = false, history, client } = {}) {
	const needs = (Array.isArray(agents) ? agents : []).some((a) => (routeFor(a).sources ?? [])
		.some((s) => s.wired && (s.review === "official" || allowOwnerReview)));
	let body = null;
	if (needs) {
		const read = query ?? (await import("../account-usage-query.js")).queryAccountUsage;
		body = await read(ctx, client);
	}
	return quotaForAgents(body, agents, { now: now(), allowOwnerReview, history });
}

export { QUOTA_ROUTES, routeFor };
