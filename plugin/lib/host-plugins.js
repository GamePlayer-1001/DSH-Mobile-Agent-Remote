/**
 * Host plugin management from the phone (plan appendix D #13): read the installed plugins and bundles, switch
 * them on or off, read and change simple plugin settings, switch every third-party plugin off at once and undo
 * that (T-338, lib/host-plugins-bulk.js), and browse the plugin market and install from it (T-339,
 * lib/host-plugin-market.js). Installing was refused here until D118/D120: it runs third-party code in-process on
 * the computer, outside the workspace sandbox, so it is allowed only under T-189's rules (paired phone over an
 * encrypted path, unlock, a confirmation naming the version and publisher); see the threat notes in
 * host-plugin-market.js. Removal stays on the computer.
 *
 * What the host exposes (checked 2026-11-25 on 0.2.2-rc.5 and 0.2.3-alpha.2, both in dsh-base):
 *   ctx.pluginManager (@deepseek-ai/dsh-plugin-manager)
 *     listPlugins()  → [{ entryId, moduleName, meta?, enabled, fiberPhase, diagnostic?, patchId? | readOnlyReason }]
 *                      readOnlyReason: 'management-required' (the manager itself, its owner) | 'unaddressable'
 *     listBundles()  → [{ name, version?, description?, meta?, enabled, installed, optional, official,
 *                         availability: installation|profile|missing, readOnlyReason?, error?, … }]
 *     setPluginEnabled(entryId, enabled) / setBundleEnabled(name, enabled)
 *                    → ChangeResult { changed, application: applied|restart-required|overridden|failed|cancelled,
 *                                     restartReason?, error?: { code, diagnostic? }, warnings? }
 *   ctx.configEditor (@deepseek-ai/dsh-config-editor)
 *     configuration() → [{ entry (Loader entry; entry.id is the entryId above), inherited, override }]
 *     edit(entry, (current, inherited) => next)  validates through the plugin's schema, saves the profile patch,
 *                    reloads the plugin. Throws when the entry is gone or a home / command-line patch wins.
 *
 * Safety rules on top of the host's:
 *   - every change needs `confirm: true` (the phone asks the user first) and an authenticated phone
 *     (`writeAllowed(req)`: auth on and the request carried the token or came over the paired relay);
 *   - this plugin (mobile-remote) and its bundle are read-only here: switching it off from the phone would cut
 *     the phone off;
 *   - a bundle that is not on disk (`availability: 'missing'`) cannot be switched on from the phone, because
 *     that is an install;
 *   - settings: values under secret-looking keys, or that look like secrets, are masked and never sent; only
 *     top-level string / number / boolean fields that are not masked can be changed, and only fields that
 *     already exist.
 *
 * Routes (under /api):
 *   GET   /host-plugins                         { ok, plugins: [...], bundles: [...], configurable }
 *   POST  /host-plugins/toggle   { kind: 'plugin'|'bundle', id, enabled, confirm: true } → { ok, result }
 *   GET   /host-plugins/config?entryId=         { ok, entryId, fields: [{ key, type, value?, masked, editable }] }
 *   PATCH /host-plugins/config   { entryId, set: { key: value }, confirm: true } → { ok, fields }
 *   /host-plugins/bulk-off…                     lib/host-plugins-bulk.js (T-338)
 *   /host-plugins/bulk-off/restart…             lib/host-plugins-restart.js (T-403): restart DSH from the phone
 *   /host-plugins/market…                       lib/host-plugin-market.js (T-339); `market` in the list says it is there
 *   503 plugin-manager-unavailable / config-editor-unavailable when the host lacks the service.
 */
import { createBulkOff } from "./host-plugins-bulk.js";
import { RestartError } from "./host-plugins-restart.js";
import { readBody, sendError, sendJson } from "./http-util.js";

/** Feature name in /bootstrap `features` (the app's PluginFeature.hostPlugins). */

/** This plugin's own names: never switched off or reconfigured from the phone. */
export const SELF_NAMES = Object.freeze(["@dsh-mobile/mobile-remote", "mobile-remote"]);

const SECRET_KEY_RE = /(token|secret|passw|pwd|api[-_]?key|apikey|private|credential|cookie|auth|signature|session[-_]?key|^key$|[-_]key$|Key$)/i;
const MASK = "••••••";
const ENTRY_ID_RE = /^[A-Za-z0-9._:@/-]{1,200}$/;
const MAX_FIELDS = 200;
const VALUE_MAX = 2000;

/** True for a value that looks like a credential whatever its key is called. */
export function looksSecret(value) {
	if (typeof value !== "string") return false;
	const v = value.trim();
	if (/^(sk|pk|rk|ghp|gho|ghs|xox[abpr]|glpat|AKIA)[-_]?[A-Za-z0-9]/.test(v) && v.length >= 16) return true;
	if (/^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/.test(v)) return true; // JWT
	if (/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(v)) return true;
	// Long unbroken base64 / hex runs.
	if (v.length >= 32 && /^[A-Za-z0-9+/=_-]+$/.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v)) return true;
	return false;
}
export const isSecretKey = (key) => SECRET_KEY_RE.test(String(key));

/** Copy with every secret-looking value replaced by MASK, recursively (depth-limited). */
export function maskConfig(value, key = "", depth = 0) {
	if (depth > 6) return MASK;
	if (value === null || value === undefined) return value ?? null;
	if (Array.isArray(value)) return value.slice(0, 100).map((v) => maskConfig(v, key, depth + 1));
	if (typeof value === "object") {
		const out = {};
		for (const [k, v] of Object.entries(value).slice(0, MAX_FIELDS)) out[k] = maskConfig(v, k, depth + 1);
		return out;
	}
	if (key && isSecretKey(key) && value !== "" && typeof value !== "boolean") return MASK;
	if (looksSecret(value)) return MASK;
	if (typeof value === "string" && value.length > VALUE_MAX) return `${value.slice(0, VALUE_MAX)}…`;
	return value;
}

/** The top-level fields of a plugin's config, as the phone shows them. */
export function configFields(config) {
	const fields = [];
	const obj = config && typeof config === "object" && !Array.isArray(config) ? config : {};
	for (const [key, raw] of Object.entries(obj).slice(0, MAX_FIELDS)) {
		const type = raw === null ? "null" : Array.isArray(raw) ? "array" : typeof raw;
		const masked = (isSecretKey(key) && raw !== "" && typeof raw !== "boolean" && raw !== null) || looksSecret(raw);
		const scalar = type === "string" || type === "number" || type === "boolean";
		const field = { key, type, masked, editable: scalar && !masked };
		if (masked) field.value = MASK;
		else if (scalar) field.value = typeof raw === "string" && raw.length > VALUE_MAX ? `${raw.slice(0, VALUE_MAX)}…` : raw;
		else field.value = maskConfig(raw, key, 1);
		// A clamped string cannot be edited back safely.
		if (typeof raw === "string" && raw.length > VALUE_MAX) field.editable = false;
		fields.push(field);
	}
	return fields;
}

const text = (t) => {
	if (typeof t === "string") return t;
	if (t && typeof t === "object") {
		const out = {};
		for (const [k, v] of Object.entries(t).slice(0, 20)) if (typeof v === "string") out[k] = v.slice(0, 500);
		return Object.keys(out).length ? out : null;
	}
	return null;
};

/**
 * @param {{
 *   manager: () => any, configEditor: () => any, selfEntryId?: () => string|undefined,
 *   writeAllowed: (req) => boolean, logger?: any, stateDir?: string,
 *   market?: { handle: (req, res, rest, method, url) => Promise<boolean>, available: () => boolean },
 *   restart?: ReturnType<typeof import("./host-plugins-restart.js").createBulkRestart>,
 * }} deps
 */
export function createHostPluginRoutes({ manager, configEditor, selfEntryId, writeAllowed, logger, stateDir, market, restart }) {
	const get = (fn) => {
		try { return fn?.(); } catch { return undefined; }
	};
	const mgr = () => {
		const m = get(manager);
		return m && typeof m.listPlugins === "function" ? m : undefined;
	};
	const editor = () => {
		const e = get(configEditor);
		return e && typeof e.configuration === "function" && typeof e.edit === "function" ? e : undefined;
	};
	const isSelf = (row) => {
		const own = get(selfEntryId);
		return (own && row?.entryId === own) || SELF_NAMES.includes(row?.moduleName) || SELF_NAMES.includes(row?.name);
	};
	const readJsonBody = async (req, res) => {
		try {
			return JSON.parse(await readBody(req)) ?? {};
		} catch (err) {
			sendError(res, err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "bad-request");
			return undefined;
		}
	};
	/** Refuses unless the phone is authenticated and the user confirmed. Returns true when it answered. */
	const refuseWrite = (req, res, body) => {
		if (!writeAllowed(req)) {
			sendError(res, 403, "pairing-required", "changing plugins needs a paired, authenticated phone");
			return true;
		}
		if (body?.confirm !== true) {
			sendError(res, 400, "confirmation-required", "confirm the change on the phone first");
			return true;
		}
		return false;
	};

	const pluginView = (row) => ({
		entryId: String(row.entryId),
		moduleName: String(row.moduleName ?? ""),
		title: text(row.meta?.title),
		description: text(row.meta?.description),
		enabled: row.enabled === true,
		phase: typeof row.fiberPhase === "string" ? row.fiberPhase : null,
		diagnostic: typeof row.diagnostic === "string" ? row.diagnostic.slice(0, 500) : null,
		readOnly: isSelf(row) ? "this-plugin" : row.readOnlyReason ?? null,
		self: isSelf(row) === true,
	});
	const bundleView = (b) => ({
		name: String(b.name),
		version: typeof b.version === "string" ? b.version : null,
		title: text(b.meta?.title),
		description: text(b.meta?.description) ?? (typeof b.description === "string" ? b.description.slice(0, 500) : null),
		enabled: b.enabled === true,
		official: b.official === true,
		optional: b.optional === true,
		available: b.availability !== "missing",
		readOnly: isSelf(b) ? "this-plugin" : b.readOnlyReason ?? (b.availability === "missing" ? "not-installed" : null),
		error: b.error?.code ?? null,
		self: isSelf(b) === true,
	});
	const resultView = (r) => ({
		changed: r?.changed === true,
		application: typeof r?.application === "string" ? r.application : "failed",
		restartReason: r?.restartReason ?? null,
		error: r?.error ? { code: String(r.error.code ?? "operation-error"), diagnostic: typeof r.error.diagnostic === "string" ? r.error.diagnostic.slice(0, 500) : null } : null,
		warnings: Array.isArray(r?.warnings) ? r.warnings.filter((w) => typeof w === "string").slice(0, 10) : [],
	});
	const bulk = createBulkOff({ manager: () => mgr(), isSelf, stateDir, logger });
	const bulkAnswer = (res, out) => {
		if (out.changed) { sendJson(res, 409, { ok: false, error: "list-changed", candidates: out.changed }); return; }
		sendJson(res, 200, { ok: true, record: out.record ?? null, restartRequired: out.restartRequired === true, nothing: out.nothing === true });
	};
	const findConfigRow = (ed, entryId) => {
		const rows = ed.configuration();
		return (Array.isArray(rows) ? rows : []).find((r) => r?.entry?.id === entryId);
	};

	return async function handleHostPlugins(req, res, rest, method, url) {
		if (rest !== "/host-plugins" && !rest.startsWith("/host-plugins/")) return false;
		try {
			if (rest === "/host-plugins") {
				if (method !== "GET" && method !== "HEAD") { sendError(res, 405, "method-not-allowed"); return true; }
				const m = mgr();
				if (!m) { sendError(res, 503, "plugin-manager-unavailable", "this computer's DSH does not offer plugin management"); return true; }
				const plugins = (await m.listPlugins()).filter((r) => r && r.entryId).map(pluginView);
				let bundles = [];
				if (typeof m.listBundles === "function") {
					try {
						bundles = (await m.listBundles()).filter((b) => b && typeof b.name === "string").map(bundleView);
					} catch (err) {
						logger?.debug?.(`mobile-remote: listBundles: ${err?.message ?? err}`);
					}
				}
				const marketOn = (() => { try { return market?.available() === true; } catch { return false; } })();
				sendJson(res, 200, { ok: true, plugins, bundles, configurable: editor() !== undefined, bulkOff: true, market: marketOn });
				return true;
			}
			if (rest === "/host-plugins/toggle") {
				if (method !== "POST") { sendError(res, 405, "method-not-allowed"); return true; }
				const body = await readJsonBody(req, res);
				if (body === undefined) return true;
				if (refuseWrite(req, res, body)) return true;
				const m = mgr();
				if (!m) { sendError(res, 503, "plugin-manager-unavailable"); return true; }
				const { kind, id, enabled } = body;
				if ((kind !== "plugin" && kind !== "bundle") || typeof id !== "string" || !ENTRY_ID_RE.test(id) || typeof enabled !== "boolean") {
					sendError(res, 400, "bad-request", "kind (plugin|bundle), id and enabled are required");
					return true;
				}
				if (kind === "plugin") {
					const row = (await m.listPlugins()).find((r) => r?.entryId === id);
					if (!row) { sendError(res, 404, "unknown-plugin"); return true; }
					if (isSelf(row)) { sendError(res, 403, "this-plugin", "the phone cannot switch off the plugin it talks through"); return true; }
					if (row.readOnlyReason) { sendError(res, 403, row.readOnlyReason); return true; }
					const result = resultView(await m.setPluginEnabled(id, enabled));
					if (result.application !== "failed") bulk.forget("plugin", id);
					sendJson(res, 200, { ok: true, result });
					return true;
				}
				if (typeof m.listBundles !== "function" || typeof m.setBundleEnabled !== "function") { sendError(res, 503, "plugin-manager-unavailable"); return true; }
				const bundle = (await m.listBundles()).find((b) => b?.name === id);
				if (!bundle) { sendError(res, 404, "unknown-bundle"); return true; }
				if (isSelf(bundle)) { sendError(res, 403, "this-plugin", "the phone cannot switch off the plugin it talks through"); return true; }
				if (bundle.readOnlyReason) { sendError(res, 403, bundle.readOnlyReason); return true; }
				if (enabled && bundle.availability === "missing") { sendError(res, 403, "not-installed", "installing is done on the computer"); return true; }
				const result = resultView(await m.setBundleEnabled(id, enabled));
				if (result.application !== "failed") bulk.forget("bundle", id);
				sendJson(res, 200, { ok: true, result });
				return true;
			}
			if (rest === "/host-plugins/bulk-off/restart" || rest === "/host-plugins/bulk-off/restart/cancel") {
				// T-403: restart DSH after a bulk change, only when the user taps it (lib/host-plugins-restart.js).
				if (!restart) { sendError(res, 503, "restart-unavailable"); return true; }
				if (rest === "/host-plugins/bulk-off/restart" && (method === "GET" || method === "HEAD")) {
					sendJson(res, 200, { ok: true, ...restart.view(req) });
					return true;
				}
				if (method !== "POST") { sendError(res, 405, "method-not-allowed"); return true; }
				const body = await readJsonBody(req, res);
				if (body === undefined) return true;
				if (refuseWrite(req, res, body)) return true;
				if (rest.endsWith("/cancel")) { sendJson(res, 200, { ok: true, status: restart.cancel() }); return true; }
				try {
					sendJson(res, 202, { ok: true, restart: restart.start(req) });
				} catch (err) {
					if (err instanceof RestartError) sendError(res, err.status, err.code);
					else throw err;
				}
				return true;
			}
			if (rest === "/host-plugins/bulk-off" || rest.startsWith("/host-plugins/bulk-off/")) {
				if (!mgr()) { sendError(res, 503, "plugin-manager-unavailable"); return true; }
				if (rest === "/host-plugins/bulk-off" && (method === "GET" || method === "HEAD")) {
					sendJson(res, 200, { ok: true, ...(await bulk.preview()), ...(restart ? restart.view(req) : { canRestart: "restart-unavailable", restart: null }) });
					return true;
				}
				if (method !== "POST") { sendError(res, 405, "method-not-allowed"); return true; }
				const m = mgr();
				if (typeof m.listBundles !== "function" || typeof m.setBundleEnabled !== "function" || typeof m.setPluginEnabled !== "function") { sendError(res, 503, "plugin-manager-unavailable"); return true; }
				const body = await readJsonBody(req, res);
				if (body === undefined) return true;
				if (refuseWrite(req, res, body)) return true;
				try {
					if (rest === "/host-plugins/bulk-off") {
						const ids = body.ids;
						if (!Array.isArray(ids) || ids.length > 200 || ids.some((k) => typeof k !== "string" || k.length > 220)) {
							sendError(res, 400, "bad-request", "ids: the list the phone confirmed");
							return true;
						}
						bulkAnswer(res, await bulk.switchOff(ids));
					} else if (rest === "/host-plugins/bulk-off/retry") bulkAnswer(res, await bulk.retry());
					else if (rest === "/host-plugins/bulk-off/undo") bulkAnswer(res, await bulk.undo());
					else sendError(res, 404, "not-found");
				} catch (err) {
					if (err?.status === 409) sendError(res, 409, "bulk-running");
					else throw err;
				}
				return true;
			}
			if (rest === "/host-plugins/market" || rest.startsWith("/host-plugins/market/")) {
				if (!market) sendError(res, 503, "plugin-market-unavailable");
				else await market.handle(req, res, rest, method, url);
				return true;
			}
			if (rest === "/host-plugins/config") {
				const ed = editor();
				if (!ed) { sendError(res, 503, "config-editor-unavailable", "this computer's DSH does not offer plugin settings"); return true; }
				if (method === "GET" || method === "HEAD") {
					const entryId = url?.searchParams?.get("entryId") ?? "";
					if (!ENTRY_ID_RE.test(entryId)) { sendError(res, 400, "bad-request", "entryId"); return true; }
					const row = findConfigRow(ed, entryId);
					if (!row) { sendError(res, 404, "not-configurable", "this plugin has no settings the profile can change"); return true; }
					const self = isSelf({ entryId, moduleName: row.entry?.options?.name });
					const fields = configFields(row.entry?.options?.config ?? {});
					if (self) for (const f of fields) f.editable = false;
					sendJson(res, 200, { ok: true, entryId, readOnly: self ? "this-plugin" : null, fields });
					return true;
				}
				if (method === "PATCH") {
					const body = await readJsonBody(req, res);
					if (body === undefined) return true;
					if (refuseWrite(req, res, body)) return true;
					const { entryId, set } = body;
					if (typeof entryId !== "string" || !ENTRY_ID_RE.test(entryId) || !set || typeof set !== "object" || Array.isArray(set) || !Object.keys(set).length) {
						sendError(res, 400, "bad-request", "entryId and a non-empty set are required");
						return true;
					}
					const row = findConfigRow(ed, entryId);
					if (!row) { sendError(res, 404, "not-configurable"); return true; }
					if (isSelf({ entryId, moduleName: row.entry?.options?.name })) { sendError(res, 403, "this-plugin", "change this plugin's settings on the computer"); return true; }
					const current = row.entry?.options?.config ?? {};
					const editable = new Map(configFields(current).map((f) => [f.key, f]));
					for (const [k, v] of Object.entries(set)) {
						const f = editable.get(k);
						if (!f || !f.editable) { sendError(res, 403, "field-not-editable", k); return true; }
						if (typeof v !== f.type) { sendError(res, 400, "bad-request", `${k} must be a ${f.type}`); return true; }
						if (typeof v === "number" && !Number.isFinite(v)) { sendError(res, 400, "bad-request", `${k} must be finite`); return true; }
						if (typeof v === "string" && v.length > VALUE_MAX) { sendError(res, 400, "bad-request", `${k} is too long`); return true; }
						if (typeof v === "string" && looksSecret(v)) { sendError(res, 403, "field-not-editable", "secrets are set on the computer"); return true; }
					}
					await ed.edit(row.entry, (cur) => ({ ...cur, ...set }));
					const after = findConfigRow(ed, entryId);
					sendJson(res, 200, { ok: true, entryId, fields: configFields(after?.entry?.options?.config ?? { ...current, ...set }) });
					return true;
				}
				sendError(res, 405, "method-not-allowed");
				return true;
			}
			sendError(res, 404, "not-found");
			return true;
		} catch (err) {
			// The plugin's schema refused the value, the entry changed during a reload, or a home patch wins.
			sendError(res, 400, "plugin-change-failed", String(err?.message ?? err).slice(0, 300));
			return true;
		}
	};
}
