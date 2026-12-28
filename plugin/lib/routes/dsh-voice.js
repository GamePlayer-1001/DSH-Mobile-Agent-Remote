/**
 * HTTP route (T-340, D118): the computer's own voice settings, read and changed from the phone.
 *
 *   GET  /api/dsh-settings/voice → { ok, available: false }
 *                                | { ok, available: true, values, choices }
 *   POST /api/dsh-settings/voice { confirm, changes: { <key>: id } } → the same view, read back after the write
 *
 * Keys, each present only when the host has it (DSH's optional voice bundles switched on):
 *   sttEngine, sttLanguage   `ctx.speechToText`  (voice input; DSH 0.2.2 and 0.3)
 *   ttsVoice                 `ctx.textToSpeech`  (read aloud; DSH 0.3)
 * Both services are on the host plane. Choices come from their `snapshot()` and writes go through their
 * `configure()`, which validates and saves into DSH's profile like the settings page on the computer does.
 * These are not the phone's own voice settings (voice/voice_settings.dart), which stay on the phone.
 */
import { requirePost, sendJson } from "../http-util.js";
import { rpcError } from "../rpc-adapter.js";

const AUTO = "auto";

function service(ctx, name) {
	try {
		const found = ctx?.get?.(name);
		return typeof found?.snapshot === "function" && typeof found.configure === "function" ? found : null;
	} catch {
		return null;
	}
}

/** What the phone shows: the current ids and, per key, the `{ id, label? }` the host accepts. */
export function voiceViewOf(ctx) {
	const values = {};
	const choices = {};
	const add = (key, value, list) => {
		if (typeof value !== "string" || !value || !list.length) return;
		values[key] = value;
		choices[key] = list;
	};
	const stt = service(ctx, "speechToText")?.snapshot();
	if (stt?.providers?.length) {
		const { mode, providerId, language } = stt.selection ?? {};
		const engines = stt.providers.map((p) => ({ id: p.id, ...(p.displayName ? { label: String(p.displayName) } : {}) }));
		// 0.3 reports a `mode` and takes "auto"; 0.2.x has no automatic choice.
		if (mode !== undefined) engines.unshift({ id: AUTO });
		add("sttEngine", mode === AUTO ? AUTO : providerId, engines);
		const languages = [...new Set(stt.providers.flatMap((p) => p.languages ?? []))];
		add("sttLanguage", language, languages.map((id) => ({ id })));
	}
	const tts = service(ctx, "textToSpeech")?.snapshot();
	const speaker = tts?.providers?.find((p) => p.id === tts.selected);
	if (speaker) add("ttsVoice", speaker.voice, (speaker.voices ?? []).map((id) => ({ id })));
	const available = Object.keys(values).length > 0;
	return available ? { available, values, choices } : { available: false };
}

export async function handleDshVoiceRoute(deps, req, res, method) {
	const { ctx, error, readJson } = deps;
	const read = () => sendJson(res, 200, { ok: true, ...voiceViewOf(ctx) });
	try {
		if (method === "GET") return read();
		if (requirePost(method, res)) return;
		const body = await readJson(req, res);
		if (body === undefined) return;
		if (deps.authEnabled !== true) return error(res, 403, "pairing-required", "changing the computer's settings needs a paired, authenticated phone");
		if (body?.confirm !== true) return error(res, 400, "confirmation-required", "confirm the change on the phone first");
		const changes = Object.entries(body.changes && typeof body.changes === "object" ? body.changes : {});
		if (!changes.length) return error(res, 400, "bad-request", "nothing to change");
		const view = voiceViewOf(ctx);
		if (!view.available) return error(res, 409, "settings-unavailable", "this computer has no voice settings");
		// Check everything before the first write, so a refused request changes nothing.
		for (const [key, value] of changes) {
			if (!Object.hasOwn(view.choices, key)) return error(res, 400, "unknown-setting", `this computer has no setting "${key.slice(0, 40)}"`);
			if (!view.choices[key].some((c) => c.id === value)) return error(res, 400, "bad-request", `"${key}" has no such choice`);
		}
		const next = Object.fromEntries(changes);
		const stt = {
			...(next.sttEngine === undefined ? {} : { providerId: next.sttEngine }),
			...(next.sttLanguage === undefined ? {} : { language: next.sttLanguage }),
		};
		if (Object.keys(stt).length) await service(ctx, "speechToText").configure(stt);
		if (next.ttsVoice !== undefined) await service(ctx, "textToSpeech").configure({ voice: next.ttsVoice });
		ctx?.logger?.info?.(`mobile-remote: DSH voice settings changed from the phone (${Object.keys(next).join(", ")})`);
		return read();
	} catch (err) {
		return error(res, ...rpcError(err, method === "GET" ? "settings-read-failed" : "settings-write-failed"));
	}
}
