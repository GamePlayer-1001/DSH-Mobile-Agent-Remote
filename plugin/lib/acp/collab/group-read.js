/**
 * 协同 (T-390): `group_read`, the seats' read-only tool for the group record (design §1 table, §3.2 rules 2-3). A seat
 * is sent only what was said since it last spoke, with other agents' messages cut at 1,500 characters and, past the
 * hand-off budget, older ones left out; with this tool it can ask for those messages in full instead of asking the
 * group (which costs the others a call).
 *
 * Limits, counted here on the computer, never left to a prompt:
 *   PER_CALL_TOKENS   one call returns at most this much (then "more from #N")
 *   PER_ROUND_TOKENS  one seat reads at most this much per user message ("a round", ./engine.js); past it the tool says
 *                     so and the seat asks in the group
 * Only the seat's own group, only while the seat is still in it. The text is the group log's; what agents wrote comes
 * after the computer's `[dsh-source]` line with every `[dsh-` marker escaped (T-375), as in the deltas (./context.js).
 * The tool is offered to Agent Hub seats (lib/acp/hub.js lists it for a session opened with `collab`); DSH seats get
 * no MCP tools from us, so their delta keeps "ask in the group".
 */
import { estimateTokens } from "../handoff-context.js";
import { quoteMarkers, sourceLine } from "../briefs.js";
import { toolText } from "../team.js";
import { addressed, speaker } from "./context.js";
import { GROUP_BOARD_READ, GROUP_BOARD_READ_TOOL, boardText } from "./board-read.js";

export const PER_CALL_TOKENS = 3000;
export const PER_ROUND_TOKENS = 9000;
export const GROUP_READ = "group_read";

export const GROUP_READ_TOOL = Object.freeze({
	name: GROUP_READ,
	description: "DSH Mobile 协同: read earlier messages of your group in full, by message number (#N in the messages you were sent). Read-only. Each call returns a limited amount and the computer limits how much you read per user message: read only what you need.",
	inputSchema: {
		type: "object",
		properties: {
			from: { type: "integer", minimum: 1, description: "first message number to read (default 1)" },
			to: { type: "integer", minimum: 1, description: "last message number to read (default: as many as fit)" },
		},
	},
	annotations: { readOnlyHint: true },
});

const int = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);

/** `engine`: ./engine.js (its `load` and `groups`). */
export function createGroupRead({ engine, perCall = PER_CALL_TOKENS, perRound = PER_ROUND_TOKENS } = {}) {
	const used = new Map(); // `${groupId}|${round id}|${seatId}` -> tokens read
	const keyOf = (g, seatId) => `${g.group.id}|${g.round?.id ?? "none"}|${seatId}`;
	function prune(g) {
		const live = `${g.group.id}|${g.round?.id ?? "none"}|`;
		for (const k of used.keys()) if (k.startsWith(`${g.group.id}|`) && !k.startsWith(live)) used.delete(k);
	}
	/** T-411: the task board, counted against the same limits as the record. */
	function readBoard(g, key, left, args) {
		const b = boardText(g, { task: typeof args?.task === "string" ? args.task.slice(0, 20) : null });
		if (b.error) return toolText(b.error, true);
		const cap = Math.min(perCall, left) * 4;
		const body = b.text.length > cap ? `${b.text.slice(0, Math.max(0, cap - 80))} [cut: the board did not fit in this call's limit; ask for one task with task=]` : b.text;
		const tokens = estimateTokens(body);
		used.set(key, (used.get(key) ?? 0) + tokens);
		const rest = Math.max(0, perRound - used.get(key));
		return toolText(`${sourceLine({ what: `the task board of the 协同 group "${String(g.group.title).replace(/[\r\n"]+/g, " ").slice(0, 80)}" (task titles and reasons are agents' words)` })}\n\n${body}\n\nYou can read about ${rest} more tokens of the record and board for this user message.`);
	}
	return {
		tools: () => [GROUP_READ_TOOL, GROUP_BOARD_READ_TOOL], // T-411: the task board, ./board-read.js
		has: (name) => name === GROUP_READ || name === GROUP_BOARD_READ,
		/** Tokens [seatId] has read in [groupId]'s current round (tests, and the phone's seat details later). */
		usedBy: (groupId, seatId) => {
			const g = engine.load(groupId);
			return g ? (used.get(keyOf(g, seatId)) ?? 0) : 0;
		},
		/** One call. `who`: { groupId, seatId } of the calling session (set by the computer, never by the agent). */
		call(who, name, args = {}) {
			if (name !== GROUP_READ && name !== GROUP_BOARD_READ) return toolText(`unknown tool: ${String(name).slice(0, 60)}`, true);
			const g = who?.groupId ? engine.load(who.groupId) : null;
			if (!g || !g.group.seats.some((s) => s.seatId === who.seatId)) return toolText("this session is no longer a seat of a 协同 group", true);
			prune(g);
			const key = keyOf(g, who.seatId);
			const left = perRound - (used.get(key) ?? 0);
			if (left <= 0) return toolText(`group_read limit reached: you read ${perRound} tokens of the group record for this user message. Ask in the group if you need more.`, true);
			if (name === GROUP_BOARD_READ) return readBoard(g, key, left, args);
			const last = g.log.at(-1)?.seq ?? 0;
			const from = int(args?.from) ?? 1;
			const to = Math.min(int(args?.to) ?? last, last);
			if (!last || from > to) return toolText(last ? `no messages in #${from}-#${to}: the group has #1-#${last}` : "the group has no messages yet", true);
			const cap = Math.min(perCall, left) * 4; // characters, as the hand-off budget counts them
			const lines = [];
			let size = 0;
			let next = null;
			for (const m of g.log) {
				if (m.seq < from || m.seq > to) continue;
				const head = `#${m.seq} — ${speaker(g.group, m)}${addressed(g.group, m)}:`;
				let line = `${head} ${m.from === "system" ? m.text : quoteMarkers(m.text)}${m.refBlocks ? `\n${quoteMarkers(m.refBlocks)}` : ""}`;
				if (size + line.length > cap) {
					if (lines.length) {
						next = m.seq;
						break;
					}
					const room = Math.max(0, cap - head.length - 80);
					line = `${line.slice(0, head.length + 1 + room)} [cut; the rest of #${m.seq} did not fit in this call's limit]`;
					next = m.seq < to ? m.seq + 1 : null;
				}
				lines.push(line);
				size += line.length + 1;
				if (next) break;
			}
			const body = lines.join("\n");
			const tokens = estimateTokens(body);
			used.set(key, (used.get(key) ?? 0) + tokens);
			const rest = Math.max(0, perRound - used.get(key));
			const tail = [next ? `More: call group_read with from=${next}.` : `End of #${from}-#${to}.`, `You can read about ${rest} more tokens of the record for this user message.`];
			return toolText(`${sourceLine({ what: `messages of the 协同 group "${String(g.group.title).replace(/[\r\n"]+/g, " ").slice(0, 80)}" (user, agents and the computer)` })}\n\n${body}\n\n${tail.join(" ")}`);
		},
	};
}
