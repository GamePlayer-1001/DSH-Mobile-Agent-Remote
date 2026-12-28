/**
 * 协同 H3 (T-390, design H3.zh-CN.md): seats on another computer. Behind feature `collab-remote` and the plugin switch
 * `agentHub.collabRemote` (off by default until checked on two real computers); off, nothing here exists.
 *
 * On the phone's side (this computer hosts the group, A):
 *   GET  /agents/collab-remote/computers          the computers a seat may be on: mutually paired ones that answer
 *                                                 `hello`, with the agents their users let in (or why not)
 *   POST /agents/collab-remote/ssh {computerId, alias}   the ~/.ssh/config alias bundles to that computer may use
 * On the other computer's side (B): ./host.js, computer devices only, mutually paired only.
 */
import { createRemoteHost } from "./host.js";
import { createLink } from "./link.js";
import { createRelayLease } from "./relay-lease.js";
import { createRemoteRunner } from "./runner.js";

const HELLO_MS = 6000;
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms, null).unref?.())]).catch(() => null);

/**
 * `peers()`: lib/peer/index.js of this computer. `peerOf(device)`: the mutual peers.json row of a computer device
 * (lib/routes/intro.js `mutualPeerOfDevice`). `agents()`: the agents this computer's user lets into 协同 for another
 * computer. `base()`: the other computers' API prefix.
 */
export function createCollabRemote({ dir, peers, peerOf, agents, base = () => "/api", lease = createRelayLease(), link: injectedLink = null, logger, now = Date.now, offlineMs, home }) {
	let host = null;
	let link = injectedLink;
	const linkOf = () => (link ??= createLink({ peers: peers(), lease, base: base() }));
	// Made on first use: at startup the plugin's relay (and so the peers) is not there yet.
	const lazy = { call: (...a) => linkOf().call(...a), push: (...a) => linkOf().push(...a), pull: (...a) => linkOf().pull(...a), routesOf: (id) => linkOf().routesOf(id) };
	const names = new Map();
	const nameOf = (id) => names.get(id) ?? peers().info?.(id)?.name ?? id;
	let progress = () => {};

	async function computers() {
		const list = peers().list();
		return Promise.all(list.map(async (p) => {
			names.set(p.id, p.name);
			const r = await within(linkOf().call(p.id, "GET", "/hello"), HELLO_MS);
			if (!r) return { id: p.id, name: p.name, state: "offline", agents: [] };
			if (r.status === 404) return { id: p.id, name: p.name, state: "needs-update", agents: [] };
			if (r.status === 403) return { id: p.id, name: p.name, state: "not-mutual", agents: [] };
			if (r.status !== 200 || !Array.isArray(r.json?.agents)) return { id: p.id, name: p.name, state: "offline", agents: [] };
			return { id: p.id, name: p.name, state: "ready", via: r.via, agents: r.json.agents.slice(0, 32).map((a) => ({ id: String(a.id).slice(0, 64), name: String(a.name ?? a.id).slice(0, 40) })), routes: linkOf().routesOf(p.id) };
		}));
	}

	return {
		computers,
		/** The agent [agentId] is one the user of [computerId] lets in (asked now, so a seat is never made blind). */
		async agentOn(computerId, agentId) {
			const r = await within(linkOf().call(computerId, "GET", "/hello"), HELLO_MS);
			if (!r) throw Object.assign(new Error("remote-offline"), { code: "remote-offline", status: 503 });
			if (r.status !== 200) throw Object.assign(new Error("remote-unavailable"), { code: r.status === 404 ? "remote-needs-update" : "remote-unavailable", status: 409 });
			const a = (r.json.agents ?? []).find((x) => x.id === agentId);
			if (!a) throw Object.assign(new Error("agent-not-found"), { code: "agent-not-found", status: 404 });
			names.set(computerId, peers().info?.(computerId)?.name ?? computerId);
			return { name: String(a.name ?? agentId).slice(0, 40), computerName: nameOf(computerId) };
		},
		/** Wraps this computer's seat runner (./runner.js). `onProgress(groupId)` sends the board frame again. */
		wrap(local, onProgress) {
			progress = onProgress;
			return createRemoteRunner({ local, link: lazy, nameOf, onProgress: (group) => progress(group.id), now, ...(offlineMs ? { offlineMs } : {}), logger });
		},
		/** B's side; made on first use with this computer's own (unwrapped) runner. */
		host(runner) {
			host ??= createRemoteHost({ dir, runner, agents, peerOf, logger, now, ...(home ? { home } : {}) });
			return host;
		},
		/** The phone's two routes (`sub` without `/collab-remote`); null when the path is not one of them. */
		async phoneRoute(method, sub, body) {
			if (sub === "/computers" && (method === "GET" || method === "HEAD")) return { status: 200, json: { ok: true, computers: await computers() } };
			if (sub === "/ssh" && method === "POST") {
				const r = peers().setSsh(String(body?.computerId ?? ""), body?.alias ?? null);
				return { status: 200, json: { ok: true, computer: r } };
			}
			return null;
		},
		dispose() {
			host?.dispose();
			link?.dispose?.();
		},
	};
}
