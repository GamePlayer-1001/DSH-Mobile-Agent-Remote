/**
 * Resuming the live event stream (T-225): every frame sent to the `/events` streams gets a number (`streamSeq`),
 * and the recent ones are kept, so a phone that reconnects with `x-dsh-stream-cursor: <epoch>:<seq>` gets exactly
 * the frames it missed, in order, before the live ones.
 *
 * The number travels inside the JSON (`streamSeq`), not as an SSE `id:` line: the app's parser (sse.dart) only
 * accepts frames that start with `data: `, so an `id:` line would make older apps drop every frame.
 *
 * What is kept: frames sent to all streams (`broadcast`) and the Agent Hub's per-device frames (`keep` with a
 * renderer that decides again, at replay time, whether that stream's device may see it). What is not kept: frames
 * that already have their own authoritative replay on every connect (pending questions and approvals, pending
 * phone actions, task views, result cards): replaying them twice would show a card twice. They still use up a
 * number, so the phone's cursor moves past them.
 *
 * Bounds: `maxEntries` frames, `maxBytes` of text and `maxAgeMs`. When a frame is dropped, cursors before it can
 * no longer be answered (`floor`); so can a cursor from another epoch (the plugin restarted) or from the future.
 * Such a phone is told `resumed: false` in `hello.stream` and reloads in full, as it did before T-225.
 */
import { randomBytes } from "node:crypto";

/** Current state comes from connect() or, for quota with its live account permissions, GET /quota/agents. */
export const OWN_REPLAY_TYPES = new Set(["mobile/frame", "phone-action-request", "session/jobs", "turn/result", "quota/changed"]);

export const STREAM_CURSOR_HEADER = "x-dsh-stream-cursor";

export function createStreamLog({
	maxEntries = 5000,
	maxBytes = 4 * 1024 * 1024,
	maxAgeMs = 15 * 60 * 1000,
	maxReplayBytes = 192 * 1024,
	now = Date.now,
	epoch = randomBytes(6).toString("hex"),
} = {}) {
	let seq = 0;
	let floor = 0; // a cursor below this cannot be answered
	let bytes = 0;
	const entries = []; // { seq, at, size, render: (res) => string|null }
	let head = 0; // entries before head are dropped (compacted now and then)

	const drop = () => {
		const e = entries[head++];
		bytes -= e.size;
		floor = e.seq;
		if (head > 1024 && head * 2 > entries.length) {
			entries.splice(0, head);
			head = 0;
		}
	};
	const trim = () => {
		const oldest = now() - maxAgeMs;
		while (head < entries.length && (entries.length - head > maxEntries || bytes > maxBytes || entries[head].at < oldest)) drop();
	};

	/** The SSE text of one frame, numbered; kept for replay unless its type has its own replay. */
	function line(frame) {
		const n = ++seq;
		const text = `data: ${JSON.stringify({ ...frame, streamSeq: n })}\n\n`;
		if (!OWN_REPLAY_TYPES.has(frame?.type)) push(n, text.length, () => text);
		else trim();
		return text;
	}

	/**
	 * A frame whose text depends on the stream it goes to (`frameFor(res)` returns the frame object, or null when
	 * that stream may not have it). Returns `(res) => text|null` for the live send; the same function replays it.
	 */
	function keep(frameFor, { type } = {}) {
		const n = ++seq;
		const render = (res) => {
			const f = frameFor(res);
			return f ? `data: ${JSON.stringify({ ...f, streamSeq: n })}\n\n` : null;
		};
		if (!OWN_REPLAY_TYPES.has(type)) push(n, 256, render);
		else trim();
		return render;
	}

	function push(n, size, render) {
		entries.push({ seq: n, at: now(), size, render });
		bytes += size;
		trim();
	}

	/** Parse the header value; null when absent or malformed. */
	function parse(value) {
		const raw = Array.isArray(value) ? value[0] : value;
		if (typeof raw !== "string" || raw.length > 64) return null;
		const at = raw.lastIndexOf(":");
		if (at <= 0) return null;
		const n = Number(raw.slice(at + 1));
		return Number.isInteger(n) && n >= 0 ? { epoch: raw.slice(0, at), seq: n } : null;
	}

	/**
	 * What to tell and send a stream that connects with `cursorValue` (the header value): `stream` goes into its
	 * hello frame (this log's epoch, its current number, whether it resumed), `frames` are the texts it missed, in
	 * order. Keep the existing replay budget in string units. The actual UTF-8 writes and pending cards can
	 * exceed that estimate, so the SSE backpressure guard checks the response's queued bytes separately.
	 */
	function resume(cursorValue, res) {
		trim();
		const c = parse(cursorValue);
		let ok = c !== null && c.epoch === epoch && c.seq >= floor && c.seq <= seq;
		const frames = [];
		if (ok) {
			let size = 0;
			for (let i = head; i < entries.length && ok; i++) {
				const e = entries[i];
				if (e.seq <= c.seq) continue;
				const text = e.render(res);
				if (!text) continue;
				frames.push(text);
				size += text.length;
				if (size > maxReplayBytes) ok = false;
			}
		}
		const stream = { epoch, seq, resumed: ok };
		if (!ok && cursorValue !== undefined && cursorValue !== null && cursorValue !== "") stream.reset = true; // asked, refused
		return { ok, stream, frames: ok ? frames : [] };
	}

	return {
		line,
		keep,
		resume,
		parse,
		get epoch() { return epoch; },
		get seq() { return seq; },
		get floor() { return floor; },
		get size() { return entries.length - head; },
	};
}
