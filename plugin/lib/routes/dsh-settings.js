/**
 * HTTP routes (T-335, D120): the settings DSH 0.3 added, read and changed from the phone.
 *
 *   GET  /api/dsh-settings → { ok, available: false }
 *                          | { ok, available: true, values, revisions, limits }
 *   POST /api/dsh-settings { confirm, changes: { <key>: value }, revisions: { <ns>: n } }
 *                          → the same view, read back after the write
 *
 * Keys (each present only when this host has the field), with where DSH keeps them (checked on 0.3.0-rc.1):
 *   personaPrefix, personaSuffix   system-prompt      text placed before and after DSH's own guidance, every chat
 *   recommendations                action-cards       `enabled`, the personalised recommendation cards
 *   collapsedReplies               ui-chat            `foldedReplies` "final" (true) or "all" (false)
 *   concurrentUploads              ui-conversation    `maxConcurrentFileUploads`
 *
 * 0.2.x has `foldedReplies` too, so the page counts as present only when the host also has the persona text or the
 * card switch. Ranges and defaults are the host's own (its form schema); writes carry the revision the phone read,
 * so a change made on the computer in between is never overwritten. Paired phones only: a computer device is
 * refused before the route groups run (lib/peer/computer-access.js).
 */
import { requirePost, sendJson } from "../http-util.js";
import { isEndpointUnavailable, rpcError } from "../rpc-adapter.js";
import { NOT_HANDLED } from "./route-groups.js";
import { handleDshVoiceRoute } from "./dsh-voice.js";

/** Longest persona text the phone may save. DSH sets no limit; this one only bounds a request. */
export const PERSONA_MAX = 16_000;
/** Template variables DSH registers for persona text (dsh-agent-loop). */
const DSH_VARIABLES = ["model", "provider"];

const plain = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

const FIELDS = {
	personaPrefix: { ns: "system-prompt", field: "personaPrefix", type: "string" },
	personaSuffix: { ns: "system-prompt", field: "personaSuffix", type: "string" },
	recommendations: { ns: "action-cards", field: "enabled", type: "boolean" },
	collapsedReplies: { ns: "ui-chat", field: "foldedReplies", type: "string", read: (v) => v === "final", write: (v) => (v ? "final" : "all") },
	concurrentUploads: { ns: "ui-conversation", field: "maxConcurrentFileUploads", type: "number" },
};
/** Present on 0.3 only; without one of them the page is hidden. */
const MARKERS = ["personaPrefix", "personaSuffix", "recommendations"];

/** The serialized schema node of one field of a namespace's form, or undefined. */
function schemaField(namespace, field) {
	const refs = namespace?.schema?.refs;
	const root = refs?.[namespace.schema.uid];
	const id = root?.dict?.[field];
	return id === undefined ? undefined : refs[id];
}

/** `settings/describe` → what the phone shows: values, one revision per namespace, the number field's range. */
export function viewOf(described) {
	const namespaces = Array.isArray(described?.namespaces) ? described.namespaces : [];
	const values = {};
	const revisions = {};
	const limits = {};
	for (const [key, spec] of Object.entries(FIELDS)) {
		const ns = namespaces.find((n) => n?.ns === spec.ns);
		const node = schemaField(ns, spec.field);
		const raw = ns?.value?.[spec.field];
		if (!node || !Number.isInteger(ns.revision) || typeof raw !== spec.type) continue;
		values[key] = spec.read ? spec.read(raw) : raw;
		revisions[spec.ns] = ns.revision;
		if (spec.type === "number") {
			const { min, max, step } = node.meta ?? {};
			limits[key] = Object.fromEntries(Object.entries({ min, max, step }).filter(([, v]) => Number.isFinite(v)));
		}
		if (spec.type === "string" && !spec.read) limits[key] = { maxLength: PERSONA_MAX };
	}
	const available = described?.writable !== false && MARKERS.some((key) => Object.hasOwn(values, key));
	return available ? { available, values, revisions, limits } : { available: false };
}

/**
 * The first `{{…}}` DSH could not fill in, or null. DSH's interpolation is strict: an unknown or malformed
 * reference fails the prompt assembly of every chat, so such text is never written. [known] also carries the names
 * the computer's current text already uses (another plugin may have registered them).
 */
export function badReference(text, known) {
	for (let open = text.indexOf("{{"); open >= 0; open = text.indexOf("{{", open + 2)) {
		const group = /^\{\{([^{}]*)\}\}/u.exec(text.slice(open));
		if (!group) {
			if (text.indexOf("}}", open + 2) >= 0) return text.slice(open, open + 16);
			continue;
		}
		if (!known.has(group[1])) return group[0].slice(0, 40);
	}
	return null;
}

function knownVariables(described) {
	const names = new Set(DSH_VARIABLES);
	const ns = described?.namespaces?.find((n) => n?.ns === "system-prompt");
	for (const layer of [ns?.value, ns?.base]) {
		for (const text of [layer?.personaPrefix, layer?.personaSuffix]) {
			if (typeof text !== "string") continue;
			for (const m of text.matchAll(/\{\{([a-z][a-z0-9_]*)\}\}/gu)) names.add(m[1]);
		}
	}
	return names;
}

/** `{ error: [status, code, detail] }`, or the per-namespace patches for [changes]. */
function patchesFor(changes, view, known) {
	const patches = new Map();
	for (const [key, value] of Object.entries(changes)) {
		if (!Object.hasOwn(FIELDS, key) || !Object.hasOwn(view.values, key)) return { error: [400, "unknown-setting", `this computer has no setting "${key.slice(0, 40)}"`] };
		const spec = FIELDS[key];
		if (typeof value !== typeof view.values[key]) return { error: [400, "bad-request", `"${key}" has the wrong type`] };
		if (spec.type === "number") {
			const { min = -Infinity, max = Infinity } = view.limits[key] ?? {};
			if (!Number.isSafeInteger(value) || value < min || value > max) return { error: [400, "out-of-range", `"${key}" is outside the computer's range`] };
		}
		if (typeof value === "string") {
			if (value.length > PERSONA_MAX) return { error: [400, "too-long", `"${key}" is longer than ${PERSONA_MAX} characters`] };
			const bad = badReference(value, known);
			if (bad) return { error: [400, "unknown-variable", bad] };
		}
		const patch = patches.get(spec.ns) ?? {};
		patch[spec.field] = spec.write ? spec.write(value) : value;
		patches.set(spec.ns, patch);
	}
	return patches.size === 0 ? { error: [400, "bad-request", "nothing to change"] } : { patches };
}

export async function handleDshSettingsRoutes(deps, req, res, url, rest, method, miss) {
	if (rest === "/dsh-settings/voice") return handleDshVoiceRoute(deps, req, res, method); // T-340
	if (rest !== "/dsh-settings") {
		miss.now = true;
		return NOT_HANDLED;
	}
	const { apiRpc, error, readJson } = deps;
	const describe = async () => apiRpc("settings.describe", {});
	if (method === "GET") {
		try {
			return sendJson(res, 200, { ok: true, ...viewOf(await describe()) });
		} catch (err) {
			// No settings controller at all (an old host): the phone hides the page.
			if (isEndpointUnavailable(err)) return sendJson(res, 200, { ok: true, available: false });
			return error(res, ...rpcError(err, "settings-read-failed"));
		}
	}
	if (requirePost(method, res)) return;
	// Two personas of PERSONA_MAX characters pass the default 64 KB body limit.
	const body = await readJson(req, res, 256 * 1024);
	if (body === undefined) return;
	if (deps.authEnabled !== true) return error(res, 403, "pairing-required", "changing the computer's settings needs a paired, authenticated phone");
	if (body?.confirm !== true) return error(res, 400, "confirmation-required", "confirm the change on the phone first");
	if (!plain(body.changes) || !plain(body.revisions)) return error(res, 400, "bad-request", "changes and revisions are required");
	try {
		const described = await describe();
		const view = viewOf(described);
		if (!view.available) return error(res, 409, "settings-unavailable", "this computer has no such settings");
		const { patches, error: refused } = patchesFor(body.changes, view, knownVariables(described));
		if (refused) return error(res, ...refused);
		for (const ns of patches.keys()) {
			if (!Number.isInteger(body.revisions[ns])) return error(res, 400, "bad-request", `revisions["${ns}"] is required`);
			// Refuse before the first write, so a stale page changes nothing at all.
			if (body.revisions[ns] !== view.revisions[ns]) return error(res, 409, "settings-conflict", "the computer's settings changed since they were read");
		}
		for (const [ns, patch] of patches) {
			await apiRpc("settings.update", { ns, patch, expectedRevision: body.revisions[ns] });
		}
		deps.ctx?.logger?.info?.(`mobile-remote: DSH settings changed from the phone (${Object.keys(body.changes).join(", ")})`);
		return sendJson(res, 200, { ok: true, ...viewOf(await describe()) });
	} catch (err) {
		if (err?.code === "settings/conflict") return error(res, 409, "settings-conflict", "the computer's settings changed since they were read");
		return error(res, ...rpcError(err, "settings-write-failed"));
	}
}
