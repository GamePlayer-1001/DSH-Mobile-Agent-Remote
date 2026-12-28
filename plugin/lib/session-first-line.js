// T-386 (owner, 2026-12-23): a session the host has not titled yet is listed under the person's first message, not
// under its id ("33b8ff84…28xx"). The id stays the last fallback.
import { blocksToText, stripConversationReferences } from "./timeline.js";

/** The longest first line used as a title, in characters (an ellipsis ends a longer one). */
export const FIRST_LINE_MAX_CHARS = 60;

/**
 * The person's first message in `events`, on one line and trimmed; undefined when there is none. Messages the host
 * injected (a `source.kind` other than "user": plugins, tools, agent instructions) do not count, nor do messages with
 * no text (an image alone).
 */
export function firstUserLineOf(events) {
	for (const event of events ?? []) {
		if (event?.type !== "user/message") continue;
		const data = event.data;
		const kind = data?.source?.kind ?? data?.message?.source?.kind;
		if (typeof kind === "string" && kind !== "" && kind !== "user") continue;
		const content = Array.isArray(data?.content) ? data.content : data?.message?.content;
		const text = stripConversationReferences(blocksToText(Array.isArray(content) ? content : [], { imagePlaceholder: false }))
			.replace(/\s+/g, " ")
			.trim();
		if (text === "") continue;
		const chars = [...text];
		return chars.length > FIRST_LINE_MAX_CHARS ? `${chars.slice(0, FIRST_LINE_MAX_CHARS - 1).join("").trimEnd()}…` : text;
	}
	return undefined;
}

const FIRST_LINE_MAP_MAX = 2000;

/**
 * What a session without a host title is listed as (lib/index.js keeps one of these): the person's first message, from
 * the live session's events or remembered from a dormant one's log, and only then its short id. A dormant session
 * still under its id is marked, so the list's next background log read (the one that fills `lastMessageAt`) looks for
 * its first message.
 * @param {{ eventsOf:(session:object)=>object[], shortId:(id:string)=>string, wasRead:(id:string)=>boolean|undefined }} deps
 */
export function createFirstLines({ eventsOf, shortId, wasRead }) {
	const lines = new Map(); // sessionId -> first user line
	const wanted = new Set(); // dormant sessions listed under their id
	const remember = (sessionId, line) => {
		if (typeof line !== "string" || line === "") return;
		lines.delete(sessionId);
		lines.set(sessionId, line);
		if (lines.size > FIRST_LINE_MAP_MAX) lines.delete(lines.keys().next().value);
	};
	return {
		/** A dormant session's log was read: keep its first line and stop asking for it. */
		read(sessionId, events) {
			wanted.delete(sessionId);
			remember(sessionId, firstUserLineOf(events));
		},
		/** Whether the list should read this dormant session's log for its first message. */
		wants: (sessionId) => wanted.has(sessionId),
		title(sessionId, session) {
			const id = typeof sessionId === "string" ? sessionId : "";
			let line = lines.get(id);
			if (line === undefined && session) {
				line = firstUserLineOf(eventsOf(session));
				if (id !== "") remember(id, line);
			}
			if (line !== undefined) return line;
			if (!session && id !== "" && !wasRead(id)) wanted.add(id);
			return shortId(id);
		},
	};
}
