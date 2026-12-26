/**
 * 协同 H3 (T-390, design H3.zh-CN.md §8): this computer's side of the relays' one-transfer-channel-per-account rule.
 * `hold` asks the Cloudflare relay (`POST https://dsh.claud.ing/v1/lease`, with the paid ticket for B's room that a
 * phone handed over) for the account's transfer lease, saying which relay node the transfer connection will use (the
 * one B's room is on), and keeps it renewed every 30 s until `release`. The lease for every node lives there, so the
 * account has one channel across all our relays. While another computer of the same account holds it, the relay
 * answers 423 with this one's place in the queue; `onQueued(place)` says so and the ask is repeated after `retryAfter`.
 *
 * For our other node (Hong Kong) each grant carries a short signed token, the proof that node checks; each renewal's
 * newer token is shown to that node too (`POST https://<node>/v1/lease/renew`), so a live connection there is not
 * closed at the first token's expiry. `proof()` is what goes in the transfer connection's lease header: the holder
 * id on Cloudflare, the latest token elsewhere. Only our own relays are ever asked (lib/peer/index.js `isPaidRelay`).
 */
import { randomBytes } from "node:crypto";
import { isPaidRelay } from "../../../peer/index.js";

const fail = (code, status = 502) => Object.assign(new Error(code), { code, status });
export const RENEW_MS = 30_000;
export const QUEUE_MAX_MS = 30 * 60_000;
/** Where the lease is kept for every node (relay/cloudflare/src/transfer-lease.js CF_NODE). */
export const LEASE_HOST = "dsh.claud.ing";

export function createRelayLease({ fetchImpl = globalThis.fetch, renewMs = RENEW_MS, queueMaxMs = QUEUE_MAX_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
	async function ask(url, headers, body) {
		const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10_000) });
		let json = null;
		try {
			json = await res.json();
		} catch {
			/* not JSON */
		}
		return { status: res.status, json };
	}
	return {
		/**
		 * `relayUrl`: the relay the transfer connection will use. `ticket`: a function giving the current ticket (they
		 * last 10 minutes; a phone may hand over a new one).
		 */
		async hold({ relayUrl, room, ticket, onQueued = () => {} }) {
			if (!isPaidRelay(relayUrl)) throw fail("relay-needs-paid-phone", 402);
			const node = new URL(relayUrl).hostname.toLowerCase().replace(/\.+$/, "");
			const away = node !== LEASE_HOST;
			const url = `https://${LEASE_HOST}/v1/lease`;
			const renewUrl = `https://${node}/v1/lease/renew`;
			const holder = randomBytes(16).toString("hex");
			const t0 = now();
			let token = null;
			for (;;) {
				const t = ticket();
				if (!t) throw fail("relay-needs-paid-phone", 402);
				const r = await ask(url, { "x-dsh-relay-ticket": t }, { room, holder, ...(away ? { node } : {}) });
				if (r.status === 200 && r.json?.ok && (!away || typeof r.json.token === "string")) {
					token = r.json.token ?? null;
					break;
				}
				if (r.status === 423 && r.json?.code === "transfer-channel-busy") {
					onQueued(Number(r.json.place) || 1);
					if (now() - t0 > queueMaxMs) throw fail("transfer-queue-timeout", 503);
					await sleep(Math.min(30_000, Math.max(1000, (Number(r.json.retryAfter) || 5) * 1000)));
					continue;
				}
				throw fail(r.json?.code ?? r.json?.error?.code ?? "relay-lease-refused", r.status || 502);
			}
			let stopped = false;
			const renew = async () => {
				const t = ticket();
				if (stopped || !t) return;
				const r = await ask(url, { "x-dsh-relay-ticket": t }, { room, holder, ...(away ? { node } : {}) });
				if (!away || stopped || r.status !== 200 || typeof r.json?.token !== "string") return;
				token = r.json.token;
				await ask(renewUrl, { "x-dsh-relay-lease": token }); // no live connection there yet: a 404, harmless
			};
			const timer = setInterval(() => void renew().catch(() => {}), renewMs);
			timer.unref?.();
			return {
				holder,
				node,
				proof: () => (away ? token : holder),
				release() {
					if (stopped) return;
					stopped = true;
					clearInterval(timer);
					const t = ticket();
					if (t) void ask(url, { "x-dsh-relay-ticket": t }, { room, holder, release: true }).catch(() => {});
				},
			};
		},
	};
}
