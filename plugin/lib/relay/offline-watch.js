/**
 * Relay outage watch (0.31).
 *
 * A customer stayed connected to their computer all day; then the phone was told "computer offline"
 * (4503/4504) and could not get back in, although the computer itself was fine. The plugin's own link
 * to the relay was down and nothing said so: the panel read "暂不可用" and no push went out.
 *
 * While remote access is wanted (a phone paired for the relay exists and the on-demand connector is
 * active) and no relay link has been `online` for SHOW_AFTER_MS, this reports an outage with its
 * start time (`outage()`); once that has lasted OUTAGE_AFTER_MS it sends ONE sealed push through `phonePush` (kind "failed"; no session
 * text, titles or paths). It is silent otherwise. Reading only: it never starts, stops or retries a link.
 *
 * Push rules: at most one per outage; at most one per 6 hours; and a new one only after the link was
 * back online for at least 10 minutes since the last one. Clock and timers are injectable.
 * T-183: each phone gets the text in its own language (`copy`); the two-language constants stay for callers without it.
 */
import { offlineCopy } from "../push-copy.js";

export const OUTAGE_AFTER_MS = 5 * 60_000;
export const CHECK_EVERY_MS = 30_000;
export const SHOW_AFTER_MS = 2 * 60_000; // the status field appears once the outage has lasted this long
export const PUSH_GAP_MS = 6 * 3_600_000;
export const RECOVERED_MS = 10 * 60_000;

export const OFFLINE_TITLE = "DSH relay disconnected · 中继连接已断开";
export const offlineBody = (n) =>
	`This computer has been off the relay for ${n} minutes, so your phone cannot reach it. Check its network, or restart DSH with the latest plugin. 这台电脑与中继断开了 ${n} 分钟，手机暂时连不上。请检查它的网络，或把 DSH 重启到最新插件。`;

/**
 * @param {{ connector: { status(): { state: string }[] },
 *           devices: { relayPaired(): number },
 *           demand?: { active: boolean },
 *           phonePush?: { active: boolean, notify(n: object): Promise<unknown> },
 *           log?: (m: string) => void, now?: () => number,
 *           setTimer?: typeof setInterval, clearTimer?: typeof clearInterval }} o
 */
export function createOfflineWatch({ connector, devices, demand, phonePush, log = () => {}, now = Date.now, setTimer = setInterval, clearTimer = clearInterval }) {
	let timer = null;
	let lastOnline = null; // last time a link was seen online (or since when we have been watching)
	let onlineSince = null; // start of the current unbroken online stretch
	let outageSince = null;
	let pushedThisOutage = false;
	let lastPushAt = null;
	let armed = true; // false after a push until the link has been online for RECOVERED_MS

	const wanted = () => (demand ? demand.active : true) && (typeof devices.relayPaired === "function" ? devices.relayPaired() : 0) > 0;
	const anyOnline = () => {
		try { return connector.status().some((l) => l?.state === "online"); } catch { return false; }
	};

	const tick = () => {
		const t = now();
		if (!wanted()) { // nothing to reach: forget everything
			lastOnline = null; onlineSince = null; outageSince = null; pushedThisOutage = false;
			return;
		}
		if (lastOnline === null) lastOnline = t;
		if (anyOnline()) {
			lastOnline = t;
			if (onlineSince === null) onlineSince = t;
			if (outageSince !== null) { log("relay: link back online"); outageSince = null; pushedThisOutage = false; }
			if (!armed && t - onlineSince >= RECOVERED_MS) armed = true;
			return;
		}
		onlineSince = null;
		// The status (outage()) shows from SHOW_AFTER_MS; the push waits for OUTAGE_AFTER_MS (audit 2026-12-02:
		// outageSince used to be set only at 5 minutes, so the 2-minute display never happened).
		if (outageSince === null && t - lastOnline >= SHOW_AFTER_MS) {
			outageSince = lastOnline;
			log(`relay: no relay link online since ${new Date(outageSince).toISOString()}`);
		}
		if (outageSince !== null && t - outageSince >= OUTAGE_AFTER_MS && !pushedThisOutage && armed && phonePush?.active && (lastPushAt === null || t - lastPushAt >= PUSH_GAP_MS)) {
			pushedThisOutage = true; lastPushAt = t; armed = false;
			const minutes = Math.max(1, Math.floor((t - outageSince) / 60_000));
			void Promise.resolve(phonePush.notify({ kind: "failed", title: OFFLINE_TITLE, body: offlineBody(minutes), copy: offlineCopy(minutes) })).catch(() => 0);
		}
	};

	return {
		tick,
		/** `{ since, minutes }` while an outage has lasted 2 minutes or more, else null. */
		outage() {
			if (outageSince === null || !wanted()) return null;
			const ms = now() - outageSince;
			return ms >= SHOW_AFTER_MS ? { since: outageSince, minutes: Math.floor(ms / 60_000) } : null;
		},
		start() {
			if (timer) return;
			lastOnline = null; onlineSince = null; outageSince = null; pushedThisOutage = false;
			timer = setTimer(tick, CHECK_EVERY_MS);
			timer.unref?.();
		},
		stop() {
			if (timer) clearTimer(timer);
			timer = null;
			lastOnline = null; onlineSince = null; outageSince = null; pushedThisOutage = false;
		},
	};
}
