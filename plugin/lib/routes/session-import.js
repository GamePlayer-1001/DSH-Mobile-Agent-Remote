/**
 * T-337 (D120): copy a conversation into a new DSH session, from another agent's own session (Agent Hub) or from our
 * export. The rules and the history format are in lib/session-import.js; nothing leaves this computer.
 *
 *   POST /sessions/import/file?id=<32 hex>&offset=N   the export, in chunks (≤ 256 KiB) → { ok, offset }
 *   POST /sessions/import/preview { source, labels? } → { ok, title, folder, messageCount, lastMessage, existing }
 *   POST /sessions/import { source, another?, labels? } → { ok, sessionId, messageCount }
 *     T-356: `source.handoff: true` (agent sessions only): "Continue with DSH": the original request and the latest turns
 *     within the hand-off budget, always a new conversation, not remembered as a copy; 409 turn-running.
 *     409 already-imported { sessionId } unless `another` (a repeated import is never merged).
 *   source: { kind: "agent", sessionId: "acp:…", cwd, title? } | { kind: "file", uploadId }
 *   labels: { tools, failed }, the words for the tool summary, in the phone's language.
 */
import { statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { sendJson } from "../http-util.js";
import { isProtectedPath } from "../protected-paths.js";
import { mobileRemoteStateDir } from "../auto-config.js";
import { readUploadChunk } from "../resumable-upload.js";
import {
	MAX_IMPORT_FILE_BYTES, buildSeed, createImportStore, fileSourceId, importError, messagesFromHubEvents, parseExport, summaryOf,
} from "../session-import.js";
import { createSession } from "./sessions.js";
import { hasHostCoordinate } from "../workspace-compat.js";
import { NOT_HANDLED } from "./route-groups.js";

const UPLOAD_TTL_MS = 15 * 60_000;
const MAX_UPLOADS = 2;
const UPLOAD_ID = /^[a-f0-9]{32}$/;
const states = new WeakMap(); // per deps (per plugin instance)

function stateOf(deps) {
	let state = states.get(deps);
	if (!state) {
		state = { uploads: new Map(), running: new Set(), store: createImportStore(deps.stateDir ?? mobileRemoteStateDir()) };
		states.set(deps, state);
	}
	const cutoff = Date.now() - UPLOAD_TTL_MS;
	for (const [id, u] of state.uploads) if (u.at < cutoff) state.uploads.delete(id);
	return state;
}

async function receiveFile(deps, req, res, url) {
	const { error } = deps;
	const body = readUploadChunk(req); // listeners first: the body may already be arriving
	const id = url.searchParams.get("id") ?? "";
	const offset = Number(url.searchParams.get("offset"));
	let chunk;
	try {
		chunk = await body;
	} catch (err) {
		return error(res, err.status ?? 400, err.code ?? "upload-interrupted");
	}
	if (!UPLOAD_ID.test(id) || !Number.isSafeInteger(offset) || offset < 0 || chunk.length === 0) return error(res, 400, "bad-request");
	const { uploads } = stateOf(deps);
	let upload = uploads.get(id);
	if (offset === 0) {
		upload = { chunks: [], size: 0, at: Date.now() };
		uploads.delete(id);
		while (uploads.size >= MAX_UPLOADS) uploads.delete(uploads.keys().next().value);
		uploads.set(id, upload);
	}
	// A repeated chunk (its reply was lost) is accepted once.
	if (upload && offset + chunk.length === upload.size) return sendJson(res, 200, { ok: true, offset: upload.size });
	if (!upload || offset !== upload.size) return error(res, 409, "upload-offset");
	if (upload.size + chunk.length > MAX_IMPORT_FILE_BYTES) {
		uploads.delete(id);
		return error(res, 413, "payload-too-large");
	}
	upload.chunks.push(chunk);
	upload.size += chunk.length;
	upload.at = Date.now();
	sendJson(res, 200, { ok: true, offset: upload.size });
}

/** `{ sourceId, title, folder, messages }` of the request's source. */
async function loadSource(deps, req, source) {
	if (source?.kind === "file") {
		const upload = stateOf(deps).uploads.get(source.uploadId);
		if (!upload) throw importError("upload-not-found", 404);
		upload.at = Date.now();
		const conversation = parseExport(Buffer.concat(upload.chunks, upload.size));
		return { ...conversation, sourceId: fileSourceId(conversation) };
	}
	if (source?.kind !== "agent" || typeof source.sessionId !== "string") throw importError("bad-request", 400);
	const hub = deps.agentHub;
	if (!hub?.enabled) throw importError("not-found", 404);
	if (source.handoff === true) {
		const read = await hub.historyForHandoff(req, source.sessionId, typeof source.cwd === "string" ? source.cwd : undefined);
		if (!read.messages.length) throw importError("nothing-to-import");
		const title = [read.title, source.title].find((t) => typeof t === "string" && t.trim()) ?? "";
		return { handoff: true, sourceId: `handoff:${source.sessionId}`, title: title.trim().slice(0, 200), folder: read.cwd ?? "", messages: read.messages };
	}
	const read = await hub.historyForImport(req, source.sessionId, typeof source.cwd === "string" ? source.cwd : undefined);
	const messages = messagesFromHubEvents(read.events);
	if (!messages.length) throw importError("nothing-to-import");
	const title = [read.title, source.title].find((t) => typeof t === "string" && t.trim()) ?? "";
	return { sourceId: source.sessionId, title: title.trim().slice(0, 200), folder: read.cwd ?? "", messages };
}

/** The folder the copy is filed under: the source's own, when this computer has it and it is not protected. */
function usableFolder(folder) {
	try {
		if (folder && isAbsolute(folder) && !isProtectedPath(folder) && statSync(folder).isDirectory()) return folder;
	} catch { /* not on this computer */ }
	return undefined;
}

/** The session an earlier import of this source made, if it is still there. */
async function existingCopy(deps, sourceId) {
	const id = stateOf(deps).store.get(sourceId);
	if (!id) return null;
	if (deps.ctx.get("sessions")?.get?.(id)) return id;
	const query = deps.ctx.get("sessionQuery");
	if (!query?.listSessions) return id;
	const listed = await deps.enumerateSessionsShared(query);
	return !listed.ok || listed.records.some((r) => r?.header?.id === id) ? id : null;
}

const labelsOf = (body) => {
	const word = (v) => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim().slice(0, 40) : undefined);
	return { toolsLabel: word(body.labels?.tools), failedLabel: word(body.labels?.failed) };
};

/** The user's pictures go into DSH's attachment store; one it refuses is named in the message instead. */
async function storeImages(deps, messages) {
	const store = deps.ctx.get("attachments");
	const saved = new Map();
	for (const m of messages) {
		if (m.role !== "user" || !m.images?.length) continue;
		const refs = [];
		for (const image of m.images) {
			try {
				if (!store?.saveImage) throw new Error("no attachment store");
				refs.push(await store.saveImage({ data: image.data, mediaType: image.mediaType, name: basename(image.name) }));
			} catch (err) {
				deps.ctx.logger.warn?.(`mobile-remote: imported picture not stored: ${err?.message ?? err}`);
				m.text = `${m.text}\n[${image.name}]`.trim();
			}
		}
		saved.set(m, refs);
	}
	return saved;
}

async function importSession(deps, req, res, body, preview) {
	const { error } = deps;
	if (hasHostCoordinate(body) || hasHostCoordinate(body.source)) return error(res, 400, "unsupported-host");
	if (body.cwd != null || body.folder != null || body.source?.workspaceId != null) return error(res, 400, "invalid-import-location");
	const conversation = await loadSource(deps, req, body.source);
	const labels = labelsOf(body);
	const existing = conversation.handoff ? null : await existingCopy(deps, conversation.sourceId);
	if (preview) {
		return sendJson(res, 200, {
			ok: true, title: conversation.title, folder: usableFolder(conversation.folder) ?? "", ...summaryOf(conversation, labels), existing,
		});
	}
	if (existing && body.another !== true) return sendJson(res, 409, { error: "already-imported", sessionId: existing });
	const { running, store, uploads } = stateOf(deps);
	if (running.has(conversation.sourceId)) return error(res, 409, "import-busy");
	running.add(conversation.sourceId);
	try {
		const folder = usableFolder(conversation.folder);
		if (conversation.handoff && !folder) return error(res, 409, "handoff-remote-folder"); // never go on in another folder
		if (conversation.folder && !folder && body.workspaceId === undefined) return error(res, 409, "import-folder-unavailable");
		const seed = async () => {
			const saved = await storeImages(deps, conversation.messages);
			return buildSeed(conversation, { labels, images: (m) => saved.get(m) ?? [] });
		};
		const rememberImport = sessionId => {
			if (conversation.handoff) return;
			try { store.set(conversation.sourceId, sessionId); }
			catch (err) { deps.ctx.logger.warn?.(`mobile-remote: import not remembered: ${err?.message ?? err}`); }
		};
		const location = { cwd: folder, workspaceId: body.workspaceId };
		const made = await createSession(Object.assign(Object.create(deps), { rememberImport }), res, location, { seed });
		if (!made) return; // answered
		if (body.source.kind === "file") uploads.delete(body.source.uploadId);
		sendJson(res, 200, { ok: true, sessionId: made.sessionId, messageCount: conversation.messages.length });
	} finally {
		running.delete(conversation.sourceId);
	}
}

export async function handleSessionImportRoutes(deps, req, res, url, rest, method, miss) {
	if (rest !== "/sessions/import" && rest !== "/sessions/import/preview" && rest !== "/sessions/import/file") {
		miss.now = true;
		return NOT_HANDLED;
	}
	if (method !== "POST") return deps.error(res, 405, "method-not-allowed");
	if (hasHostCoordinate(url.searchParams)) return deps.error(res, 400, "unsupported-host");
	if (rest === "/sessions/import/file") return receiveFile(deps, req, res, url);
	const body = await deps.readJson(req, res);
	if (body === undefined) return;
	if (!body || typeof body !== "object") return deps.error(res, 400, "bad-request");
	try {
		await importSession(deps, req, res, body, rest === "/sessions/import/preview");
	} catch (err) {
		if (err?.status) return deps.error(res, err.status, err.code, err.message === err.code ? undefined : err.message);
		if (body.source?.kind === "agent" && deps.agentHub?.enabled) return deps.agentHub.importFailure(res, err, body.source.sessionId);
		deps.ctx.logger.warn?.(`mobile-remote: import failed: ${err?.message ?? err}`);
		deps.error(res, 500, "import-failed");
	}
}
