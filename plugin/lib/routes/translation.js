/** GET/PUT /api/translation: phone-generated results only; handleApi applies the token/paired-phone gates. */
import { readBody, requireGet, sendJson } from "../http-util.js";
import { isTranslationKey, translationError } from "../translation-cache.js";
import { NOT_HANDLED } from "./route-groups.js";

export async function handleTranslationRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/translation") {
		miss.now = true;
		return NOT_HANDLED;
	}
	if (!deps.translationCache?.enabled) return deps.error(res, 404, "not-found");
	if (deps.isComputerDevice?.(req)) return deps.error(res, 403, "device-not-allowed");
	if (method === "PUT") {
		let body;
		try { body = JSON.parse(await readBody(req, 64 * 1024)); }
		catch (err) {
			// Do not log parse errors: their messages can quote the translation.
			return deps.error(res, err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "bad-request");
		}
		const invalid = translationError(body?.key, body?.text, body?.lang);
		if (invalid) return deps.error(res, 400, invalid);
		deps.translationCache.set(body.key, body.text, body.lang);
		return sendJson(res, 200, { ok: true });
	}
	if (requireGet(method, res)) return;
	const key = url.searchParams.get("key");
	if (!isTranslationKey(key)) return deps.error(res, 400, "bad-key");
	const value = deps.translationCache.get(key);
	sendJson(res, 200, value ? { ok: true, found: true, text: value.text, lang: value.lang } : { ok: true, found: false });
}
