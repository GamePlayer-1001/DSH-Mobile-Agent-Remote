/**
 * HTTP routes: update this plugin from the phone (T-189): `/api/plugin-update`, `/api/plugin-update/status`, and the
 * newer-version notice (T-226): `/api/plugin-update/latest` (lib/plugin-latest.js). The
 * logic and the checks are in lib/plugin-update.js; this group claims the prefix in the same tick as the other groups
 * (./route-groups.js) and builds the service once per plugin instance.
 */
import { mobileRemoteStateDir } from "../auto-config.js";
import { createPluginLatest } from "../plugin-latest.js";
import { createPluginUpdate, fetchRegistryManifest } from "../plugin-update.js";
import { sendError, sendJson } from "../http-util.js";
import { NOT_HANDLED } from "./route-groups.js";
import { updateControl } from "../update-control.js";

const services = new WeakMap();
const latests = new WeakMap();

/** Paired phones over an encrypted path only (the same rule as the terminal); true, or the refusal code. */
export function phoneOnly(deps, req) {
	const device = deps.relayPeerOf?.(req) ?? null;
	if (device === null) return "encrypted-only";
	const kind = deps.relay?.devices?.kindOf?.(device) ?? null;
	return kind === "phone" ? true : "device-not-allowed";
}

export function phoneAuthorization(deps, req) {
	const id = deps.relayPeerOf?.(req);
	return () => !deps.disposed && Boolean(id) && deps.relay?.devices?.kindOf?.(id) === "phone";
}

export function pluginUpdateOf(deps, { stateDir } = {}) {
	let service = services.get(deps);
	if (!service) {
		const ctx = deps.ctx;
		service = createPluginUpdate({
			streamEpoch: deps.streamLog?.epoch,
			control: updateControl(deps),
			authorize: (req) => phoneAuthorization(deps, req),
			manager: () => ctx?.get?.("pluginManager"),
			version: () => deps.pluginVersion(),
			stateDir: stateDir ?? mobileRemoteStateDir(),
			allowed: (req) => phoneOnly(deps, req),
			hasHmr: () => {
				try { return ctx?.get?.("hmr") !== undefined; } catch { return null; }
			},
			onProgress: (listener) => {
				if (typeof ctx?.on !== "function") return undefined;
				return ctx.on("plugin-manager/update-state", listener);
			},
			fetchManifest: (registry, version) => fetchRegistryManifest(registry, version),
			logger: ctx?.logger,
		});
		services.set(deps, service);
	}
	return service;
}

export function pluginLatestOf(deps, { fetchTags } = {}) {
	let service = latests.get(deps);
	if (!service) {
		service = createPluginLatest({ version: () => deps.pluginVersion(), allowed: (req) => phoneOnly(deps, req), ...(fetchTags ? { fetchTags } : {}) });
		latests.set(deps, service);
	}
	return service;
}

/** GET /api/plugin-update/latest (T-226): whether npm has a newer version than this copy. */
async function handleLatest(deps, req, res, method) {
	if (method !== "GET" && method !== "HEAD") return sendError(res, 405, "method-not-allowed");
	const gate = phoneOnly(deps, req);
	if (gate !== true) return sendError(res, 403, gate);
	try {
		sendJson(res, 200, { ok: true, ...(await pluginLatestOf(deps).check()) });
	} catch {
		sendError(res, 502, "registry-unreachable");
	}
}

/** The computer's own settings page (lib/client.js): `/relay/…` paths need no token and are this desktop's only. */
export const DESKTOP_UPDATE = "/relay/plugin-update";

/** This computer's desktop (index.js localDesktopGate: loopback, no proxy, same site); true, or the refusal code. */
export function desktopOnly(deps, req) {
	let gate;
	try { gate = deps.localDesktopGate?.(req); } catch { gate = undefined; }
	return gate?.ok === true ? true : String(gate?.code ?? "loopback-only");
}

export async function handlePluginUpdateRoutes(deps, req, res, url, rest, method, miss) {
	if (rest === "/plugin-update/latest") return handleLatest(deps, req, res, method);
	if (rest === DESKTOP_UPDATE || rest === `${DESKTOP_UPDATE}/status`) {
		const over = { allowed: (r) => desktopOnly(deps, r), authorize: () => () => !deps.disposed };
		if (await pluginUpdateOf(deps).handle(req, res, rest.slice("/relay".length), method, over)) return;
		return NOT_HANDLED;
	}
	if (rest !== "/plugin-update" && rest !== "/plugin-update/status") {
		miss.now = true;
		return NOT_HANDLED;
	}
	if (await pluginUpdateOf(deps).handle(req, res, rest, method)) return;
	return NOT_HANDLED;
}
