/**
 * T-400: messages the phone sends to an Agent Hub session while its turn runs. Before, the Hub answered 409
 * `turn-running` and the phone showed an error. Now this computer keeps them, in order, and sends the first one
 * when the turn ends; the phone sees them as `mobile/queue` frames (the same rows as DSH's own queue, so the
 * chat's queue dock shows them), and may take one back (`remove`), change its words (`edit`) or send it now
 * (`steer`). ACP has no way to add words to a turn that runs, so "now" stops the running turn first and the
 * message goes as soon as it has ended.
 *
 * In memory only, like the rest of a Hub session: a session that ends (released, idle, switched off, process gone)
 * drops what waited, and the phone hears an empty queue. A turn the user stopped, or one that failed (usage
 * limit, not logged in, the agent busy elsewhere, an error, the turn ceiling), does not send the next one by
 * itself: Stop means stop, and a failure would most likely repeat. The rows stay; the phone's "send now" or its next message sends them, oldest first.
 *
 * T-390's group conversations are meant to use this too; each of their sessions is a Hub session.
 */
import { MAX_MESSAGE_IMAGE_BYTES, totalImageBytes } from "../image-limits.js";

/**
 * The most messages that wait per session; one more is refused (409 `queue-full`). Their images together may be as
 * large as one message's (`MAX_MESSAGE_IMAGE_BYTES`), so what waits never holds more memory than one big send.
 */
export const MAX_QUEUED = 10;

/**
 * Turn endings after which the next queued message goes by itself. Not `cancelled`: the user's Stop stops, and what
 * waited stays for them to send or take back (only "send now" stops a turn to send).
 */
const GOES_ON = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal"]);

/**
 * @param {object} o
 * @param {(s:object, frame:object) => void} o.publish sends a frame to the devices that see the session
 * @param {(s:object, item:object) => void} o.deliver sends one message as the session's next turn
 * @param {(s:object) => void} o.stop stops the session's running turn
 */
export function createSendQueue({ publish, deliver, stop }) {
	let seq = 0;
	const itemsOf = (s) => (s.sendQueue ??= []);
	const rows = (s) => (s.sendQueue ?? []).map((m) => ({ id: m.id, text: m.text, placement: "queued", ...(m.images.length ? { images: m.images.length } : {}) }));
	const frameOf = (s) => ({ type: "mobile/queue", sessionId: s.id, agent: s.agentId, rows: rows(s) });
	const changed = (s) => publish(s, frameOf(s));
	const usable = (s) => !s.endReason && !s.client?.exited;

	/** Sends the first waiting message when nothing runs. True when one went. */
	function drain(s) {
		const items = s.sendQueue;
		if (!items?.length || s.turnRunning || s.delivering || !usable(s)) return false;
		const item = items.shift();
		s.sendNow = false;
		changed(s);
		s.delivering = true;
		try {
			deliver(s, item);
		} finally {
			s.delivering = false;
		}
		return true;
	}

	return {
		rows,
		size: (s) => s.sendQueue?.length ?? 0,
		/** A frame for a stream that just connected, when something waits. */
		frames: (s) => (s.sendQueue?.length ? [frameOf(s)] : []),
		/**
		 * Keeps a message: `{ text, images, refs }` (images as sent, turned into attachments when it goes; `refs` the
		 * `@` conversations already read). `first` puts it before the others (send now). `{ id }`, or `{ error }`
		 * (`queue-full`, `queue-images-too-large`) when it cannot wait.
		 */
		add(s, { text, images = [], refs = null, brief = null }, { first = false } = {}) {
			const items = itemsOf(s);
			if (items.length >= MAX_QUEUED) return { error: "queue-full" };
			if (images.length && totalImageBytes([...items.flatMap((m) => m.images), ...images]) > MAX_MESSAGE_IMAGE_BYTES) return { error: "queue-images-too-large" };
			const item = { id: `q${(++seq).toString(36)}`, text, images, refs, brief }; // `brief`: T-373's options, read when it goes
			if (first) items.unshift(item);
			else items.push(item);
			changed(s);
			return { id: item.id };
		},
		/** At a turn's end, with ACP's stop reason (or the Hub's own: `usage_limit`, `error`, …). */
		turnEnded(s, reason) {
			if (!s.sendQueue?.length) return false;
			if (!s.sendNow && !GOES_ON.has(reason)) return false;
			return drain(s);
		},
		drain,
		/** Stops the running turn so the first waiting message goes next; with nothing running it goes at once. */
		sendNow(s) {
			if (!s.turnRunning) return drain(s);
			s.sendNow = true;
			stop(s);
			return true;
		},
		/** The session ended: nothing that waited is sent. */
		drop(s) {
			if (!s.sendQueue?.length) return;
			s.sendQueue = [];
			changed(s);
		},
		/**
		 * `POST /agents/queue` `{ sessionId, itemId, action: { kind: "remove" | "edit" | "steer", content? } }`, as the
		 * phone's dock sends to DSH's `/api/messages`. 404 `queue-item-not-found` when it already went or was taken back.
		 */
		answer(res, s, body, { sendJson, error }) {
			const items = s.sendQueue ?? [];
			const at = items.findIndex((m) => m.id === body?.itemId);
			const kind = body?.action?.kind;
			if (!["remove", "edit", "steer"].includes(kind)) return error(res, 400, "bad-request", "action.kind is remove, edit or steer");
			if (at < 0) return error(res, 404, "queue-item-not-found");
			if (kind === "remove") {
				items.splice(at, 1);
				changed(s);
				return sendJson(res, 200, { ok: true, accepted: true });
			}
			if (kind === "edit") {
				const content = Array.isArray(body.action.content) ? body.action.content : [];
				const text = content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n").trim();
				if (!text) return error(res, 400, "empty-text");
				items[at].text = text; // its prompt is built from the words when it goes (`@` references included)
				changed(s);
				return sendJson(res, 200, { ok: true, accepted: true });
			}
			const [item] = items.splice(at, 1);
			items.unshift(item);
			changed(s);
			const stopping = s.turnRunning;
			this.sendNow(s);
			return sendJson(res, 200, { ok: true, accepted: true, ...(stopping ? { stopping: true } : {}) });
		},
	};
}
