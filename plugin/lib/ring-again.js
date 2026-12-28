/**
 * T-314 (D113, D115; after Bark's `call`): an approval or question that still waits after N minutes rings the phone
 * once more, the sound looping for about 30 seconds (iOS's limit for a notification sound; Android posts it on its
 * own insistent channel that stops after 30 seconds).
 *
 * The rules, each covered by test/ring-again.test.mjs:
 *   - exactly once per request: a request that rang, or was armed already, is never armed again;
 *   - only while it still waits: answered on any device (the phone, the computer, a watch, a timeout) → no ring.
 *     The caller's `isPending` is asked when the timer fires, and `settle` drops the timer early;
 *   - N comes from the phone (`ringAgainMinutes` in PATCH /api/assistant; default 5, 0 = off), read when the
 *     request is armed;
 *   - quiet hours hold it (the first push of an approval still goes out in quiet hours, as before; the ring does not),
 *     and so does a routine approval the phone's "ask only about the risky ones" held (it made no first push at all);
 *   - muted sessions and the phone's own Do Not Disturb / Focus: the push is sent at the normal ("active") level, so
 *     the system silences it there; phones that muted the session get none (lib/phone-push.js, `ring`).
 *
 * Critical Alerts (ring through silent mode) need Apple's entitlement (D115, D120: applied for). The level is
 * chosen by `phonePush.criticalRing` in the config, off by default and to stay off until the entitlement is in the
 * app; with it on the plaintext says `ring: "critical"` and the notification extension may use a critical sound.
 *
 * Nothing here answers or allows anything: it only decides whether to send one more notification.
 */

export const RING_SECONDS = 30;
const RUNG_MAX = 512;

/**
 * @param {object} o
 * @param {() => number} o.minutes minutes before the ring (0 = off)
 * @param {() => boolean} o.quiet true inside the quiet hours
 * @param {(entry: object) => unknown} o.ring sends the ring push for an armed entry
 */
export function createRingAgain({ minutes, quiet, ring, setTimer = setTimeout, clearTimer = clearTimeout, logger = {} }) {
	const timers = new Map(); // key -> handle
	const done = new Set(); // keys armed once already (rung, settled or skipped): never again
	const remember = (key) => {
		done.add(key);
		if (done.size > RUNG_MAX) done.delete(done.values().next().value);
	};
	const log = (m) => logger.info?.(`mobile-remote: [ring] ${m}`);
	return {
		/**
		 * Starts the wait for one request. [key] names the request (session and approval or question id);
		 * `entry.isPending()` says whether it still waits. False when nothing was armed.
		 */
		arm(key, entry) {
			if (typeof key !== "string" || key === "" || timers.has(key) || done.has(key)) return false;
			let m;
			try {
				m = Number(minutes());
			} catch {
				m = 0;
			}
			if (!(m > 0)) return false;
			remember(key);
			const handle = setTimer(() => {
				timers.delete(key);
				let pending = false;
				try {
					pending = entry?.isPending?.() === true;
				} catch {
					pending = false;
				}
				if (!pending) return;
				if (quiet()) return log("quiet hours: no ring");
				try {
					void Promise.resolve(ring({ ...entry, minutes: m })).catch(() => {});
				} catch {
					// a failed ring changes nothing else
				}
			}, m * 60_000);
			handle?.unref?.();
			timers.set(key, handle);
			return true;
		},
		/** The request was answered or cancelled: no ring. */
		settle(key) {
			const h = timers.get(key);
			if (h === undefined) return false;
			clearTimer(h);
			timers.delete(key);
			return true;
		},
		get size() {
			return timers.size;
		},
		dispose() {
			for (const h of timers.values()) clearTimer(h);
			timers.clear();
		},
	};
}
