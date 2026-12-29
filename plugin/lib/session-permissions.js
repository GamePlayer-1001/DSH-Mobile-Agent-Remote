import { isEndpointUnavailable } from "./rpc-adapter.js";

// The host contributes Auto to catalog().options only while the reviewer is live.
// The static table and defaultOptions describe a different set of choices.
export function permissionCatalog(service) {
	try {
		const catalog = service?.catalog?.();
		if (Array.isArray(catalog?.options)) return catalog;
	} catch {
		// A failed permissions lookup must not break the model catalog.
	}
	let options;
	try {
		const table = service?.presets;
		if (!table || typeof table !== "object") return;
		options = Object.entries(table)
			.filter(([value]) => value !== "auto")
			.map(([value, spec]) => ({ value, name: spec?.name, description: spec?.description }));
	} catch {
		return undefined;
	}
	try {
		return { options, defaultPreset: service.defaultSettings?.()?.defaultPreset };
	} catch {
		return { options };
	}
}

// Read permissions at response time, including on a model-cache hit. Keep the
// mobile { id, name, description } shape and the synthetic Read Only entry.
export function withPermissions(ctx, body) {
	const service = ctx.get("permissionPresets");
	const { options = [], defaultPreset } = permissionCatalog(service) ?? {};
	const rows = new Map([["read-only", { id: "read-only", name: "Read Only", description: "只读 · 拒绝一切写入操作" }]]);
	for (const option of options) {
		const id = option?.value;
		if (typeof id !== "string" || !id || id === "custom" || rows.has(id)) continue;
		if (id === "auto") {
			if (typeof service.current === "function") rows.set(id, {
				id, name: "自动审查（无沙箱，仅本会话）",
				description: "实验功能，无沙箱。模型放行后以完全权限执行，拒绝时可能请你确认。审查可能误判，会额外消耗额度。",
			});
		} else {
			rows.set(id, { id, name: option.name ?? id, description: option.description });
		}
	}
	const permissionPreset = defaultPreset !== "auto" && rows.has(defaultPreset) ? defaultPreset : undefined;
	return { ...body, permissionPresets: [...rows.values()], defaults: { ...body.defaults, permissionPreset } };
}

export function autoAvailable(ctx) {
	const service = ctx.get("permissionPresets");
	return typeof service?.current === "function" && permissionCatalog(service)?.options.some(o => o?.value === "auto") === true;
}

export const autoUnavailable = "自动审查暂不可用，请检查电脑端的自动授权审查插件后刷新权限列表。";
export const autoChanged = "未能确认自动审查仍在生效，请先核对该会话的访问模式。";

export function autoIsCurrent(ctx, sessionId) {
	try {
		const session = ctx.get("sessions")?.get(sessionId);
		return !!session && autoAvailable(ctx) && ctx.get("permissionPresets")?.current(session) === "auto";
	} catch {
		return false;
	}
}

export async function selectPermission(deps, session, preset) {
	if (preset !== "auto") return deps.applyPermissionPreset(session, preset);
	const unavailable = () => Object.assign(new Error(autoUnavailable), { code: "auto-unavailable", status: 409 });
	if (!autoAvailable(deps.ctx)) throw unavailable();
	let result;
	try {
		result = await deps.apiRpc("permissionPresets.set", { sessionId: session.id, preset });
	} catch (err) {
		if (isEndpointUnavailable(err) || !autoAvailable(deps.ctx)) throw unavailable();
		throw err;
	}
	// Once the host accepted the call, another client may already be using the
	// session. A failed recheck must not trigger session disposal or a retry.
	return result?.currentValue === "auto" && autoIsCurrent(deps.ctx, session.id);
}
