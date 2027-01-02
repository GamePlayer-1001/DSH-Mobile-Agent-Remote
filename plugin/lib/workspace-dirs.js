/**
 * The folder of a DSH workspace, and the workspace a new session goes into.
 *
 * DSH 0.2 and 0.3: a workspace record has its folder as `path`; one folder is one workspace (`resolveByPath`).
 * DSH 0.4 (checked on 0.4.0-rc.1, @deepseek-ai/dsh-workspace): a workspace has no `path`. Its folder is the main
 * directory of its default environment, `registry.environments.mainDirectory(workspace.defaultEnvironmentId)`, and
 * several workspaces may start in one folder (`findByMainDirectory` lists them; `resolveByPath` and `create` take the
 * first). Picking the first could file a conversation under the wrong workspace, so an app that can ask which one
 * (it sends `workspaceChoice: true`) gets 409 `workspace-ambiguous` for a folder that several workspaces share and
 * names one by `workspaceId` (ported from public PR GamePlayer-1001/DSH-Mobile-Agent-Remote#17 by cui-2017). The
 * apps in the stores (3.8.1 and older) cannot ask: they get the first, as DSH itself picks, instead of a session
 * they cannot start at all.
 */
import { isAbsolute } from "node:path";

const valid = (s) => typeof s === "string" && s.length > 0 && !s.includes("\0");
const absolute = (s) => valid(s) && isAbsolute(s);

/** A refusal createSession answers as it is: `{ status, code }`. */
export const workspaceFailure = (status, code) => Object.assign(new Error(code), { status, code });

/** The folder new sessions of `workspace` start in, or undefined when it cannot be read. */
export function workspaceDirectory(registry, workspace) {
	if (!workspace) return undefined;
	try {
		const id = workspace.defaultEnvironmentId;
		const path = id !== undefined || registry?.environments !== undefined
			? (valid(id) ? registry?.environments?.mainDirectory?.(id) : undefined)
			: workspace.path;
		return absolute(path) ? path : undefined;
	} catch {
		return undefined;
	}
}

/** The folders of every registered workspace (each once at most per workspace; unreadable ones left out). */
export function workspacePaths(registry) {
	try {
		return (registry?.list?.() ?? []).map((w) => workspaceDirectory(registry, w)).filter(Boolean);
	} catch {
		return [];
	}
}

/** Every workspace that starts in `cwd`. A path the host cannot resolve rejects (as the host's own lookups do). */
export async function workspacesIn(registry, cwd) {
	if (typeof registry?.findByMainDirectory === "function") {
		const found = await registry.findByMainDirectory(cwd);
		return Array.isArray(found) ? found.filter((w) => valid(w?.id) || w?.path) : [];
	}
	const one = await registry?.resolveByPath?.(cwd);
	return one ? [one] : [];
}

/**
 * The workspace a new session goes into, for a request with `workspaceId` and/or `cwd`:
 *   `{ workspace, cwd }` (cwd = the workspace's own folder) or `{ workspace: null, cwd }` when no workspace has it
 *   and the host cannot register one. Throws `workspaceFailure`: 400 invalid-workspace-id / cwd-not-a-directory,
 *   404 workspace-not-found, 409 workspace-ambiguous (several start in cwd, no id, and the app can choose) /
 *   workspace-mismatch (the id's workspace does not start in cwd), 503 workspace-unavailable (its folder cannot be
 *   read). Without `canChoose` several workspaces in cwd give the first.
 */
export async function workspaceForNewSession(registry, { workspaceId, cwd, canChoose = false }) {
	if (workspaceId !== undefined) {
		if (!valid(workspaceId)) throw workspaceFailure(400, "invalid-workspace-id");
		const workspace = registry?.get?.(workspaceId);
		if (!workspace || workspace.id !== workspaceId) throw workspaceFailure(404, "workspace-not-found");
		const main = workspaceDirectory(registry, workspace);
		if (!main) throw workspaceFailure(503, "workspace-unavailable");
		if (cwd) {
			let matches;
			try { matches = await workspacesIn(registry, cwd); } catch { throw workspaceFailure(400, "cwd-not-a-directory"); }
			if (!matches.some((w) => w.id === workspaceId)) throw workspaceFailure(409, "workspace-mismatch");
		}
		return { workspace, cwd: main };
	}
	let matches = [];
	try { matches = await workspacesIn(registry, cwd); } catch { matches = []; } // create below gives the clear error
	if (matches.length > 1 && canChoose) {
		const err = workspaceFailure(409, "workspace-ambiguous");
		err.workspaces = matches.slice(0, 50).map((w) => ({ id: w.id, title: typeof w.title === "string" ? w.title : "" }));
		throw err;
	}
	let workspace = matches[0] ?? null;
	if (!workspace && typeof registry?.create === "function") {
		try { workspace = await registry.create(cwd); } catch { throw workspaceFailure(400, "cwd-not-a-directory"); }
	}
	const main = workspaceDirectory(registry, workspace);
	return main ? { workspace, cwd: main } : { workspace: null, cwd };
}
