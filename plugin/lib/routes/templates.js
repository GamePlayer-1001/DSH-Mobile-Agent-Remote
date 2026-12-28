/**
 * HTTP routes: templates synced per computer (T-187, D79, lib/templates-sync.js). `GET /templates` lists what this
 * computer keeps; `POST /templates` merges the phone's templates and hidden marks (last edit wins per id) and answers
 * the merged set. Paired phones only: a computer is refused before routing (D23). Off: 404 like any unknown path.
 */
import { requireGet, sendJson } from "../http-util.js";
import { TEMPLATE_LIMITS } from "../templates-sync.js";
import { NOT_HANDLED } from "./route-groups.js";

export async function handleTemplatesRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/templates") {
		miss.now = true;
		return NOT_HANDLED;
	}
	const { templateSync, readJson, error } = deps;
	if (!templateSync?.enabled) {
		if (method !== "GET" && method !== "HEAD") req.resume?.();
		return error(res, 404, "not-found");
	}
	if (method === "POST") {
		const body = await readJson(req, res, TEMPLATE_LIMITS.body);
		if (body === undefined) return;
		if (!Array.isArray(body?.templates ?? []) || !Array.isArray(body?.hidden ?? [])) return error(res, 400, "bad-request");
		try {
			return sendJson(res, 200, { ok: true, ...templateSync.merge(body) });
		} catch (err) {
			if (err?.status === 413) return error(res, 413, "payload-too-large");
			return error(res, 500, "templates-save-failed");
		}
	}
	if (requireGet(method, res)) return;
	sendJson(res, 200, { ok: true, ...templateSync.list() });
}
