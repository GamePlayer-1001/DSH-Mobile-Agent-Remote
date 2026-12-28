/**
 * HTTP route: drafts synced per computer (T-219, D86), `GET|POST /api/drafts`. The store and its rules are in
 * lib/drafts-sync.js. Listed as the feature `drafts-sync`; an app without it keeps drafts on the phone only.
 *
 * GET  [?sessionId=]                                  → `{ ok, v: 1, drafts: [{sessionId, text, updatedAt}] }`
 * POST `{ drafts: [{sessionId, text, updatedAt}] }`   → the same, after merging (later `updatedAt` wins; `text: ""` is
 *      a clear). Only those three fields are kept: attachments go as references already in the text, never as data.
 * A computer device (D23) gets nothing: it is refused before this route (lib/peer/computer-access.js) and here.
 */
import { mobileRemoteStateDir } from "../auto-config.js";
import { DRAFT_LIMITS, createDraftsSync } from "../drafts-sync.js";
import { requireGet, sendJson } from "../http-util.js";
import { NOT_HANDLED } from "./route-groups.js";

const stores = new WeakMap();

/** The store of one plugin instance (tests pass their own state directory). */
export function draftsOf(deps, { stateDir } = {}) {
	let store = stores.get(deps);
	if (!store) {
		store = createDraftsSync({ dir: stateDir ?? deps.stateDir ?? mobileRemoteStateDir(), logger: deps.ctx?.logger });
		stores.set(deps, store);
	}
	return store;
}

export async function handleDraftsRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/drafts") {
		miss.now = true;
		return NOT_HANDLED;
	}
	const { error, readJson } = deps;
	if (deps.isComputerDevice?.(req)) {
		if (method !== "GET" && method !== "HEAD") req.resume?.();
		return error(res, 403, "device-not-allowed", "only a paired phone may do this");
	}
	const store = draftsOf(deps);
	if (method === "POST") {
		const body = await readJson(req, res, DRAFT_LIMITS.body);
		if (body === undefined) return;
		if (!body || typeof body !== "object" || !Array.isArray(body.drafts)) return error(res, 400, "bad-request", "drafts: an array");
		try {
			return sendJson(res, 200, { ok: true, v: 1, drafts: store.merge(body.drafts) });
		} catch (err) {
			if (err?.status === 413) return error(res, 413, "payload-too-large");
			return error(res, 500, "drafts-save-failed");
		}
	}
	if (requireGet(method, res)) return;
	sendJson(res, 200, { ok: true, v: 1, drafts: store.list(url.searchParams.get("sessionId")) });
}
