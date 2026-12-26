/**
 * HTTP route: session folders (T-192, D81), `GET|POST /api/session-folders`. The store and its rules are in
 * lib/session-folders.js. Listed as the feature `session-folders` while `sessionFolders.enabled` is on (default
 * on); off, the path answers 404 like any unknown one and the phone groups by project path only.
 *
 * GET  → `{ ok, v: 1, folders: [{id, name, createdAt}], members: {<sessionId>: <folderId>} }`
 * POST `{op: "create", name}` | `{op: "rename", id, name}` | `{op: "delete", id}` |
 *      `{op: "move", sessionIds: [...], id?, name?}` (neither id nor name: out of any folder)
 *      → the same answer as GET, plus `folder` (the folder made, renamed into or moved into) when there is one.
 * A computer device (D23) gets nothing: it is refused before this route (lib/peer/computer-access.js) and here.
 */
import { mobileRemoteStateDir } from "../auto-config.js";
import { registerFeature } from "../protocol.js";
import { FolderError, createSessionFolders } from "../session-folders.js";
import { requirePost, sendJson } from "../http-util.js";
import { NOT_HANDLED } from "./route-groups.js";

const stores = new WeakMap();

/** Whether the config has folders on (the default). */
export const sessionFoldersEnabled = (config) => config?.sessionFolders?.enabled !== false;

/** Lists the feature while folders are on; returns what takes it away again. */
export function registerSessionFolders(config) {
	return sessionFoldersEnabled(config) ? registerFeature("session-folders") : () => {};
}

/** The store of one plugin instance (tests pass their own state directory). */
export function sessionFoldersOf(deps, { stateDir } = {}) {
	let store = stores.get(deps);
	if (!store) {
		store = createSessionFolders({ dir: stateDir ?? deps.stateDir ?? mobileRemoteStateDir(), logger: deps.ctx?.logger });
		stores.set(deps, store);
	}
	return store;
}

export async function handleSessionFoldersRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/session-folders" || !sessionFoldersEnabled(deps.config)) {
		miss.now = true;
		return NOT_HANDLED;
	}
	const { error, readJson } = deps;
	if (deps.isComputerDevice?.(req)) return error(res, 403, "device-not-allowed", "only a paired phone may do this");
	const store = sessionFoldersOf(deps);
	if (method === "GET" || method === "HEAD") {
		sendJson(res, 200, { ok: true, ...store.snapshot() });
		return;
	}
	if (requirePost(method, res)) return;
	const body = await readJson(req, res);
	if (body === undefined) return;
	if (!body || typeof body !== "object" || Array.isArray(body)) return error(res, 400, "bad-request", "a JSON object");
	try {
		let folder = null;
		switch (body.op) {
			case "view":
				store.setView(body.view);
				break;
			case "create":
				folder = store.create(body.name);
				break;
			case "rename":
				folder = store.rename(body.id, body.name);
				break;
			case "delete":
				store.remove(body.id);
				break;
			case "move":
				folder = store.move(body.sessionIds, { id: body.id, name: body.name });
				break;
			default:
				return error(res, 400, "bad-op", "op is create, rename, delete, move or view");
		}
		sendJson(res, 200, { ok: true, ...store.snapshot(), ...(folder ? { folder } : {}) });
	} catch (err) {
		if (err instanceof FolderError) return error(res, err.status, err.code, err.message);
		throw err;
	}
}
