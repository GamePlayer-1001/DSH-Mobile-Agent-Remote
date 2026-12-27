const SOFT_BYTES = 256 * 1024;
const HARD_BYTES = 1024 * 1024;
const GRACE_MS = 2000;

/**
 * Check after a live SSE write. ServerResponse.writableLength includes the
 * current synchronous batch. A cursor replay followed by a live frame can
 * cross the soft limit before a healthy socket gets its first chance to flush.
 * Each response gets one non-renewing deadline per burst. No extra frame queue.
 */
export function createSseBackpressureGuard(drop) {
	const pending = new WeakMap();

	function clear(res) {
		const state = pending.get(res);
		if (!state) return;
		pending.delete(res);
		clearTimeout(state.timer);
		res.removeListener("drain", state.drain);
	}

	function check(res) {
		const bytes = res.writableLength;
		if (!(bytes > SOFT_BYTES)) return clear(res);
		if (bytes > HARD_BYTES) {
			clear(res);
			return drop(res, "cap");
		}
		if (pending.has(res)) return;

		const state = {};
		state.drain = () => {
			if (pending.get(res) === state && res.writableLength <= SOFT_BYTES) clear(res);
		};
		state.timer = setTimeout(() => {
			if (pending.get(res) !== state) return;
			clear(res);
			if (!res.destroyed && !res.writableEnded && res.writableLength > SOFT_BYTES) drop(res, "timeout");
		}, GRACE_MS);
		state.timer.unref?.();
		pending.set(res, state);
		res.on("drain", state.drain);
	}

	return { check, clear };
}
