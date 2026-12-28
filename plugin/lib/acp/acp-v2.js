/**
 * ACP v2 on the wire, v1 to the rest of the plugin (T-313, D113). `lib/acp/client.js` offers v2 in `initialize`; an
 * agent that answers `protocolVersion: 2` is spoken to in v2, and everything it sends is turned back into the v1
 * shapes `hub.js`, `agents.js` and `roundtable.js` already read. An agent that answers 1 (`agy acp`)
 * never reaches this file; codex-acp answers 2.
 *
 * Source: the ACP v2 Preview (announced 2026-11-20, "not frozen") and its migration guide,
 * https://agentclientprotocol.com/protocol/v2/migration. What is translated:
 *
 *   initialize result   `info` → `agentInfo`; `capabilities` → `agentCapabilities` (`session.prompt` →
 *                       `promptCapabilities`, `session.mcp` → `mcpCapabilities`; advertising `session` means list,
 *                       resume and close, so `loadSession` and `sessionCapabilities.{list,close,resume}` are set).
 *   session/load        → `session/resume` with `replayFrom: { type: "start" }`; it settles at `replay_complete`.
 *   session/prompt      v2 answers `{ messageId }` at once; the turn ends with `state_update` `idle`. The client
 *                       waits for that and answers `{ stopReason, usage? }` like v1. An idle with an `error` rejects.
 *   set_config_option   gains `type` ("id" | "boolean"); option `configId` / `groupId` are mirrored to `id` / `group`.
 *   mcpServers          each gets `type: "stdio"` when it has a command and no type.
 *   request_permission  `subject.toolCall` (or a `command` subject) becomes `toolCall`, `title` its title.
 *   session/update      the first `tool_call_update` of an id is a `tool_call`; `plan_update` (items) → `plan`;
 *                       whole `user_message` / `agent_message` / `agent_thought` → their `_chunk`s; a diff's
 *                       `changes` → v1 diff items (path, and old/new text null for add/delete); `config_option_update`
 *                       options mirrored as above. `state_update` is read here and passed on as is (the Hub ignores it).
 *
 * Not translated (the plugin does not use them): auth/login, fs and terminal methods (gone in v2), terminal updates,
 * tool_call_content_chunk.
 */

/** v2 support markers are objects; `null` / missing means unsupported. */
const on = (v) => v !== undefined && v !== null && v !== false;

/** A v2 initialize result in v1 shape (the original fields stay too). */
export function v1Info(result) {
	const r = result && typeof result === "object" ? result : {};
	const caps = r.capabilities && typeof r.capabilities === "object" ? r.capabilities : {};
	const session = on(caps.session) ? caps.session : null;
	const agentCapabilities = {
		...(session ? { loadSession: true, sessionCapabilities: { list: {}, close: {}, resume: {} } } : {}),
		...(session?.prompt ? { promptCapabilities: { ...session.prompt, image: on(session.prompt.image), audio: on(session.prompt.audio), embeddedContext: on(session.prompt.embeddedContext) } } : {}),
		...(session?.mcp ? { mcpCapabilities: { ...session.mcp, http: on(session.mcp.http), sse: false } } : {}),
	};
	return { ...r, agentInfo: r.agentInfo ?? r.info, agentCapabilities };
}

/** Config options with the v1 names beside the v2 ones. */
export function v1ConfigOptions(list) {
	if (!Array.isArray(list)) return list;
	return list.map((o) => (o && typeof o === "object" ? { ...o, id: o.id ?? o.configId, ...(o.groupId !== undefined && o.group === undefined ? { group: o.groupId } : {}) } : o));
}

/** v2 `session/new` / `session/resume` params: typed MCP servers. */
export function v2SessionParams(params) {
	const servers = Array.isArray(params?.mcpServers) ? params.mcpServers.map((s) => (s && typeof s === "object" && !s.type && typeof s.command === "string" ? { type: "stdio", ...s } : s)) : params?.mcpServers;
	return { ...params, ...(servers ? { mcpServers: servers } : {}) };
}

/** v1 diff items from a v2 diff (`changes[]`). */
function v1Content(content) {
	if (!Array.isArray(content)) return content;
	return content.flatMap((c) => {
		if (c?.type !== "diff" || !Array.isArray(c.changes)) return [c];
		return c.changes.filter((ch) => typeof ch?.path === "string").map((ch) => ({
			type: "diff", path: ch.path,
			oldText: ch.operation === "add" ? null : "",
			newText: ch.operation === "delete" ? null : "",
			...(ch.oldPath ? { oldPath: ch.oldPath } : {}),
			...(c.patch ? { patch: c.patch } : {}),
		}));
	});
}

/**
 * One v2 `session/update` → zero or more v1 updates. `seen` holds the tool call ids already created for this
 * client (the first `tool_call_update` of an id creates the call in v2).
 */
export function v1Updates(update, seen) {
	const u = update && typeof update === "object" ? update : {};
	switch (u.sessionUpdate) {
		case "tool_call_update": {
			const id = String(u.toolCallId ?? "");
			const out = { ...u, ...(u.content ? { content: v1Content(u.content) } : {}) };
			if (seen.has(id)) return [out];
			seen.add(id);
			while (seen.size > 5000) seen.delete(seen.values().next().value);
			return [{ ...out, sessionUpdate: "tool_call" }];
		}
		case "plan_update":
			return u.plan?.type === "items" && Array.isArray(u.plan.items) ? [{ sessionUpdate: "plan", entries: u.plan.items }] : [];
		case "user_message":
		case "agent_message":
		case "agent_thought": {
			const blocks = Array.isArray(u.content) ? u.content : u.content ? [u.content] : [];
			return blocks.map((content) => ({ sessionUpdate: `${u.sessionUpdate}_chunk`, messageId: u.messageId, content }));
		}
		case "config_option_update":
			return [{ ...u, configOptions: v1ConfigOptions(u.configOptions) }];
		default:
			return [u];
	}
}

/** v2 permission params in v1 shape: `toolCall` from the subject. */
export function v1PermissionParams(params) {
	const p = params && typeof params === "object" ? params : {};
	if (p.toolCall) return p;
	const subject = p.subject ?? {};
	let toolCall = {};
	if (subject.type === "tool_call" && subject.toolCall) toolCall = { ...subject.toolCall, ...(subject.toolCall.content ? { content: v1Content(subject.toolCall.content) } : {}) };
	else if (subject.type === "command") toolCall = { kind: "execute", rawInput: { command: subject.command, cwd: subject.cwd } };
	if (typeof p.title === "string" && !toolCall.title) toolCall.title = p.title;
	return { ...p, toolCall };
}
