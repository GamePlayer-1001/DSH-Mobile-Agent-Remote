/**
 * HTTP route (T-220): the untrusted-workspace check and "Trust this folder" (lib/workspace-trust.js).
 *
 *   POST /api/workspace-trust  { cwd }                              → { ok, path, trusted, firstUse, unknownRemotes, findings, warn }
 *   POST /api/workspace-trust  { cwd, op: "trust", confirm: true }  → { ok, path, trusted: true }
 *
 * Phones only (D23); trusting needs an authenticated phone and `confirm: true`.
 */
import { mobileRemoteStateDir } from "../auto-config.js";
import { sendJson } from "../http-util.js";
import { McpError } from "../mcp-config.js";
import { createWorkspaceTrust } from "../workspace-trust.js";
import { hasHostCoordinate, workspacePaths } from "../workspace-compat.js";
import { NOT_HANDLED } from "./route-groups.js";

const stores = new WeakMap();

/** The store of one plugin instance (tests pass their own folder). */
export function workspaceTrustOf(deps, { stateDir } = {}) {
	let store = stores.get(deps);
	if (!store) {
		const ctx = deps.ctx;
		store = createWorkspaceTrust({
			dir: stateDir ?? deps.stateDir ?? mobileRemoteStateDir(),
			workspaces: () => workspacePaths(ctx?.get?.("workspaceRegistry")),
			logger: ctx?.logger,
		});
		stores.set(deps, store);
	}
	return store;
}

export async function handleWorkspaceTrustRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/workspace-trust") {
		miss.now = true;
		return NOT_HANDLED;
	}
	const { error, readJson } = deps;
	if (deps.isComputerDevice?.(req)) return error(res, 403, "device-not-allowed", "only a paired phone may do this");
	if (method !== "POST") return error(res, 405, "method-not-allowed");
	const body = await readJson(req, res);
	if (body === undefined) return;
	if (!body || typeof body !== "object" || Array.isArray(body)) return error(res, 400, "bad-request", "a JSON object");
	if (hasHostCoordinate(url.searchParams) || hasHostCoordinate(body)) return error(res, 400, "unsupported-host");
	const store = workspaceTrustOf(deps);
	try {
		if (body.op === "trust") {
			if (deps.authEnabled !== true) return error(res, 403, "pairing-required", "trusting a folder needs a paired, authenticated phone");
			if (body.confirm !== true) return error(res, 400, "confirmation-required");
			return sendJson(res, 200, { ok: true, ...store.trust(body.cwd) });
		}
		if (body.op !== undefined && body.op !== "check") return error(res, 400, "bad-op", "op is check or trust");
		return sendJson(res, 200, { ok: true, ...store.check(body.cwd) });
	} catch (err) {
		if (err instanceof McpError) return error(res, err.status, err.code);
		throw err;
	}
}
