/**
 * The model for a new chat when the phone named none (POST /api/sessions without provider/model).
 *
 * The deployment default comes from DSH's `session/modelCatalog`. A user's report (2026-12-13) showed the gateway
 * answering `gateway/invocation-unavailable` ("no active Remote method exports this endpoint"). The cause was DSH 0.3,
 * which renamed it `models/catalog`; lib/rpc-adapter.js `invokeRpc` now asks both names. This stays as the safety net
 * for the next such change: before, one missing endpoint made every new chat fail. Now, only for "this endpoint is
 * not there" errors:
 *   1. ask once more after CATALOG_RETRY_MS (a host that is still starting usually has it by then);
 *   2. else use the model of a chat that is open on this computer (its newest `model/selection` event);
 *   3. else `unavailable`: the route answers 503 `model-catalog-unavailable` and the app says to pick a model.
 * Any other failure is the real answer and is returned as it was.
 */
import { isEndpointUnavailable } from "./rpc-adapter.js";

export const CATALOG_RETRY_MS = 1500;

const eventsOf = (session) => {
	if (!session) return [];
	if (typeof session.snapshotEvents === "function") return session.snapshotEvents() ?? [];
	return Array.isArray(session.events) ? session.events : [];
};

/** The newest complete model selection of an open chat (not a subagent's), or undefined. */
export function modelOfOpenChats(agents) {
	let list = [];
	try {
		list = agents?.list?.() ?? [];
	} catch {
		return undefined;
	}
	for (const agent of list) {
		const session = agent?.session;
		if (session?.header?.origin === "subagent") continue;
		let found;
		try {
			for (const event of eventsOf(session)) {
				if (event?.type !== "model/selection") continue;
				const { provider, model, reasoningEffort } = event.data ?? {};
				if (typeof provider === "string" && provider && typeof model === "string" && model) {
					found = { provider, model, ...(typeof reasoningEffort === "string" && reasoningEffort ? { reasoningEffort } : {}) };
				}
			}
		} catch {
			continue;
		}
		if (found) return found;
	}
	return undefined;
}

/**
 * @returns {Promise<{selected?: object, fallback?: boolean, error?: unknown, unavailable?: boolean}>}
 */
export async function defaultModelForNewSession({ apiRpc, agents, retryMs = CATALOG_RETRY_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
	let last;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			return { selected: (await apiRpc("session.models", {}))?.default };
		} catch (err) {
			if (!isEndpointUnavailable(err)) return { error: err };
			last = err;
			if (attempt === 0) await sleep(retryMs);
		}
	}
	const open = modelOfOpenChats(agents);
	if (open) return { selected: open, fallback: true };
	return { error: last, unavailable: true };
}
