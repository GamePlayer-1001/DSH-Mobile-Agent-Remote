/** DSH 0.4 workspace identity and directory selection. An environment can share
 * its main directory with another workspace. Only the main directory replaces
 * the former Workspace.path in the phone's local folder allowlists. */
import { isAbsolute, parse } from "node:path";
import { normalizeServerPath } from "./api-helpers.js";
import { hostDshVersion } from "./host-version.js";

const valid = (s) => typeof s === "string" && s.length > 0 && !s.includes("\0");
const absolute = (s) => valid(s) && isAbsolute(s) && (process.platform !== "win32" || parse(s).root.length > 1);
const failure = (code, status = 409) => Object.assign(new Error(code), { code, status });
const legacyLocal = (ctx) => /^0\.2\./.test(hostDshVersion(ctx)) && !ctx.get("toolExecHosts") && !ctx.get("workspaceRegistry")?.environments;

// Local-only requests cannot reinterpret an explicit remote coordinate as a
// local path. Check both URL parameters and the decoded JSON before any I/O.
export function hasHostCoordinate(value) {
	return ["hostId", "host", "execHost"].some(key => value instanceof URLSearchParams ? value.has(key) : value?.[key] != null);
}

export function workspaceDirectory(registry, workspace) {
	if (!workspace) return undefined;
	try {
		const id = workspace.defaultEnvironmentId;
		const path = registry?.environments !== undefined || id !== undefined
			? valid(id) && registry?.environments?.mainDirectory(id)
			: workspace.path;
		return absolute(path) ? path : undefined;
	} catch { return undefined; }
}

export function workspacePaths(registry) {
	try { return registry.list().map((w) => workspaceDirectory(registry, w)).filter(Boolean); }
	catch { return []; }
}

// The singular resolveByPath and create both return the first match on 0.4.
// A failed lookup is not permission to register or select another folder.
export async function byDirectory(registry, cwd, workspaceId) {
	if (!absolute(cwd)) throw failure("cwd-not-a-directory", 400);
	if (registry.environments === undefined) return registry.resolveByPath?.(cwd);
	if (typeof registry.findByMainDirectory !== "function") throw failure("workspace-unavailable", 503);
	const matches = await registry.findByMainDirectory(cwd);
	if (!Array.isArray(matches) || matches.some((w) => !valid(w?.id))) throw failure("workspace-unavailable", 503);
	if (workspaceId !== undefined) return matches.find((w) => w.id === workspaceId);
	if (matches.length > 1) throw failure("workspace-ambiguous");
	return matches[0];
}

/** Resolve a mobile location once. An explicit id must still own any supplied
 * directory. When a legacy client sends only cwd, refuse an ambiguous match. */
export async function sessionDestination(ctx, body) {
	const registry = ctx.get("workspaceRegistry");
	if (!registry && typeof ctx.get("agents")?.createFromData === "function") throw failure("workspace-unavailable", 503);
	const { workspaceId } = body;
	if (workspaceId !== undefined && !valid(workspaceId)) throw failure("invalid-workspace-id", 400);
	if (body.cwd !== undefined && typeof body.cwd !== "string") throw failure("cwd-not-a-directory", 400);
	let cwd = normalizeServerPath(body.cwd);
	let workspace;
	if (workspaceId !== undefined) {
		workspace = registry?.get?.(workspaceId);
		if (!workspace || workspace.id !== workspaceId) throw failure("workspace-not-found", 404);
		if (cwd && (await byDirectory(registry, cwd, workspaceId))?.id !== workspaceId) throw failure("workspace-mismatch");
	} else {
		if (!cwd) {
			const first = registry?.list?.()?.[0];
			if (first) {
				cwd = workspaceDirectory(registry, first);
				if (!cwd) throw failure("workspace-unavailable", 503);
			} else {
				if (registry?.environments) throw failure("workspace-unavailable", 503);
				const current = ctx.get("agents")?.list?.()?.[0];
				cwd = current ? localSessionDirectory(ctx, current.session) : process.cwd();
				if (!cwd) throw failure("workspace-unavailable", 503);
			}
		}
		if (!absolute(cwd)) throw failure("cwd-not-a-directory", 400);
		if (!registry) return { cwd };
		workspace = await byDirectory(registry, cwd);
		if (!workspace && typeof registry.create === "function") {
			workspace = await registry.create(cwd);
			if (registry.environments && (!workspace?.id || (await byDirectory(registry, cwd))?.id !== workspace.id)) {
				throw failure("workspace-mismatch");
			}
		}
	}
	const main = workspaceDirectory(registry, workspace);
	if (!main || typeof workspace?.attachSession !== "function") throw failure("workspace-unavailable", 503);
	if (registry.environments && (!valid(workspace.id) || typeof registry.get !== "function" || typeof registry.resolveBySession !== "function")) {
		throw failure("workspace-unavailable", 503);
	}
	return { cwd: main, workspace, registry, environmentId: workspace.defaultEnvironmentId };
}

export async function attachSession({ registry, workspace, cwd, environmentId }, sessionId) {
	if (!workspace) return;
	function validateWorkspace() {
		if (environmentId === undefined) return;
		const current = registry.get(workspace.id);
		if (current?.defaultEnvironmentId !== environmentId || workspaceDirectory(registry, current) !== cwd) throw failure("workspace-changed");
	}
	validateWorkspace();
	await workspace.attachSession(sessionId);
	validateWorkspace();
	if (typeof registry.resolveBySession === "function" && registry.resolveBySession(sessionId)?.id !== workspace.id) {
		throw failure("workspace-mismatch");
	}
}

/** No local file operation may treat a remote host's placeholder, an unknown
 * host or a failed projection as a local directory. Never widen to a sibling
 * environment resource or the process directory. */
export function localSessionDirectory(ctx, session, { toolEvents = false } = {}) {
	if (!session) return undefined;
	try {
		const working = ctx.get("workingDirectory");
		const policy = ctx.get("execHostPolicy");
		if (policy) {
			if (policy.currentHost(session)?.kind !== "local") return undefined;
			const allowed = policy.allowedHosts(session);
			if (!Array.isArray(allowed) || !allowed.some((h) => h.kind === "local")) return undefined;
			// Parameter and prefix styles can route one tool call elsewhere even
			// while the session's current host is local. The event has no trusted
			// per-call host binding. Only a sole local host proves locality here.
			if (toolEvents && allowed.length !== 1) return undefined;
		}
		let cwd;
		if (typeof working?.host === "function") {
			if (working.host(session) !== undefined) return undefined;
			cwd = working.get(session);
		} else if (!policy && legacyLocal(ctx)) {
			cwd = working?.get ? working.get(session) : session.header?.cwd;
		} else {
			const projections = ctx.get("sessionProjections");
			const snapshot = (projections?.getProjections ?? projections?.snapshot)?.call(projections, session, ["workingDirectoryHost", "workingDirectory"]);
			if (!localProjection(snapshot)) return undefined;
			cwd = snapshot.values.workingDirectory;
		}
		return absolute(cwd) ? cwd : undefined;
	} catch { return undefined; }
}

export function sessionForToolEvents(ctx, session) {
	const cwd = localSessionDirectory(ctx, session, { toolEvents: true });
	return { id: session.id, header: { ...session.header, cwd } };
}

function localProjection(projections) {
	return projections?.values?.workingDirectoryHost === null && !projections.error
		&& !projections.meta?.workingDirectoryHost?.error && !projections.meta?.workingDirectory?.error;
}

/** Cold list rows omit the host. Observe the full projection at each check,
 * because a resumed session can change hosts between upload chunks. */
export async function sessionDirectoryById(ctx, id) {
	const live = () => ctx.get("agents")?.get?.(id)?.session ?? ctx.get("sessions")?.get?.(id);
	const session = live();
	if (session) return localSessionDirectory(ctx, session);
	const query = ctx.get("sessionQuery");
	const signal = AbortSignal.timeout(10_000);
	if (!ctx.get("execHostPolicy") && !ctx.get("workingDirectory")?.host && legacyLocal(ctx)) {
		const rows = await query?.listSessions?.(signal);
		const cwd = rows?.find((r) => r?.header?.id === id)?.header?.cwd;
		return absolute(cwd) ? cwd : undefined;
	}
	if (typeof query?.observeSession !== "function") return undefined;
	const lease = await query.observeSession(id, { projectionMode: "all", signal });
	try {
		const values = lease?.projections?.values;
		if (lease?.header?.id !== id || !localProjection(lease.projections)) return undefined;
		if (ctx.get("execHostPolicy")) {
			const state = lease.data?.getState?.("execHostPolicy");
			if (!state?.meta?.registered || state.meta.error) return undefined;
			const allowed = state.value?.allowed;
			if (allowed !== null && !allowed?.some((h) => h.kind === "local")) return undefined;
		}
		const opened = live();
		if (opened) return localSessionDirectory(ctx, opened);
		return absolute(values.workingDirectory) ? values.workingDirectory : undefined;
	} finally { lease?.[Symbol.dispose]?.(); }
}
