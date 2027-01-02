/**
 * T-370: the event stream of a phone whose app is in the background with "keep connected" on (Android).
 *
 * The full stream carries every step of every reply and a ping each 25 seconds. With the screen off each of those wakes
 * the phone's radio, and phone makers list the app as draining the battery. A phone that connects with
 * `x-dsh-stream: quiet` hears only what it can act on without being looked at: approvals and questions, notifications,
 * whether an agent runs, a turn's start, end and to-do list, results. It is pinged only after [QUIET_PING_MS] without
 * anything else, below the relay's 75-second limit for a silent phone.
 *
 * Nothing is lost: the phone keeps the cursor of its full stream and reconnects with it when it is opened
 * (lib/event-stream-log.js). An older app never sends the header and gets the full stream.
 */
export const QUIET_STREAM_HEADER = "x-dsh-stream";
export const QUIET_PING_MS = 45_000; // checked every 25 s, so a ping goes out at 50 s
/**
 * How long the LAN bridge lets an event stream sit silent before it frees the upstream. User report 2026-12-29: it was
 * 60 s, but a quiet stream (a phone in the background) is pinged after 45 s, checked every 25 s, so up to 70 s apart,
 * later still on a busy plugin, and those streams were cut again and again. 120 s is past that and still frees a dead one.
 */
export const SSE_BRIDGE_IDLE_MS = 120_000;

/** Session records the phone's own notices, lock-screen card and home widgets are made from. */
const KEPT_RECORDS = new Set(["turn/start", "turn/end", "todo/write", "session/title"]);
/** Frames that only matter to a screen somebody is looking at. */
const SCREEN_ONLY = new Set(["session/context", "mobile/queue", "git/changed", "context/restored", "team/board"]);

export const wantsQuiet = (req) => req?.headers?.[QUIET_STREAM_HEADER] === "quiet";

/** Whether a quiet stream gets [frame]. */
export function quietAllows(frame) {
	if (frame?.type === "session/event") return KEPT_RECORDS.has(frame.event?.type);
	return !SCREEN_ONLY.has(frame?.type);
}

/** Whether [res] is due a ping: a full stream at every beat, a quiet one only after silence. */
export const pingDue = (res, now = Date.now()) => !res.dshQuiet || now - (res.dshWroteAt ?? 0) >= QUIET_PING_MS;
