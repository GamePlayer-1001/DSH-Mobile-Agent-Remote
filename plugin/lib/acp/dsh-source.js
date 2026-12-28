/**
 * T-356 (T-316): a DSH conversation as the source of a hand-off to an Agent Hub agent ("Continue with Codex" in a DSH
 * chat). Read through the plugin's own session reading (live from the host, else its saved log), in the shape of the
 * Hub's events, so lib/acp/handoff-context.js treats both alike: what the person wrote, the replies, the results of
 * commands and tools, and how each turn ended. Never reasoning, injected context, raw tool input, images or files.
 *
 * `remote`: the conversation's tools run on another computer over SSH (T-336), so its folder is not one of this
 * computer's; a hand-off from there is refused (lib/acp/parallel.js), as an agent here would work in the wrong place.
 */
import { statSync } from "node:fs";
import { isTimelineRecord, summarizeEvent } from "../timeline.js";
import { projectedSelectionOf } from "../host-exec-host.js";

const ID = /^(?!acp:)[^\s\u0000-\u001f]{1,300}$/i;
export const isDshSessionId = (id) => typeof id === "string" && ID.test(id);

/** DSH's turn reasons in the words the Hub uses (handoff-context.js INTERRUPTED). */
const REASONS = { completed: "completed", "max-tokens": "completed", aborted: "cancelled", interrupted: "ended", error: "error" };

export function hubEventsOfDsh(events) {
	const out = [];
	const names = new Map(); // callId -> the tool's name (a result may come without it)
	for (const event of events ?? []) {
		if (!isTimelineRecord(event)) continue;
		let d;
		try {
			// `compactTools` keeps a user message whole here; the tool results below keep their 2000 characters.
			d = summarizeEvent(event, { compactTools: event.type === "user/message" }).data;
		} catch {
			continue;
		}
		if (!d) continue;
		if (event.type === "tool/call") names.set(d.callId, d.name);
		else if (event.type === "user/message") {
			if ((d.sourceKind ?? "user") === "user" && d.text.trim()) out.push({ type: event.type, data: { text: d.text } });
		} else if (event.type === "assistant/message") out.push({ type: event.type, data: { text: d.text } });
		else if (event.type === "tool/result") out.push({ type: event.type, data: { name: d.name ?? names.get(d.callId) ?? "tool", text: d.text, isError: d.isError } });
		else if (event.type === "turn/end") out.push({ type: event.type, data: { reason: REASONS[d.reason?.kind ?? d.reason] ?? "completed" } });
	}
	return out;
}

const localFolder = (cwd) => {
	try {
		return statSync(cwd).isDirectory();
	} catch {
		return false;
	}
};

/** `read(id)` → `{ events, cwd, running, remote }`, or null when there is no such conversation. */
export function createDshSource({ ctx, eventsOf, loadDormantSession }) {
	return async function read(id) {
		if (!isDshSessionId(id)) return null;
		const agents = ctx.get("agents");
		const agent = agents?.get?.(id) ?? agents?.list?.().find((a) => a?.session?.id === id);
		const live = agent?.session ?? ctx.get("sessions")?.get?.(id);
		let events;
		let cwd = live?.header?.cwd;
		const query = ctx.get("sessionQuery");
		if (live) events = eventsOf(live);
		else {
			if (!query?.readSession) return null;
			const loaded = await loadDormantSession(query, id);
			if (!loaded?.ok) return null;
			events = eventsOf(loaded.snapshot);
			cwd = loaded.snapshot?.header?.cwd ?? (await query.listSessions?.(AbortSignal.timeout(10_000)))?.find((r) => r?.header?.id === id)?.header?.cwd;
		}
		const host = await projectedSelectionOf({ sessions: () => ctx.get("sessions"), projections: () => ctx.get("sessionProjections"), query: () => query }, id);
		return {
			events: hubEventsOfDsh(events), cwd: typeof cwd === "string" ? cwd : "",
			running: agent?.status === "running" || agent?.status === "busy",
			remote: Boolean(host) || !localFolder(cwd),
		};
	};
}
