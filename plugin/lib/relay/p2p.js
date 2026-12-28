/**
 * P2P data channel transport, PC side (T-43). Experimental, off by default (`p2p.enabled`).
 *
 * The phone opens a signal connection (T-26, ./signal.js), sends an `offer`; this module answers with
 * a WebRTC peer built on `werift` (pure JS, shipped inside the plugin since 3.4.1 because the desktop app's plugin page refuses non-plugin packages; since T-87 as werift's vendored ESM bundle in vendor/werift/, without the 12 MB `mediabunny` the npm package pulls in; loaded only when p2p is enabled),
 * and trickles ICE both ways over the same Noise-encrypted signal connection. Nothing about the offer,
 * the answer or the candidates is ever logged, and none of it reaches the relay in the clear.
 *
 * When the DataChannel (label "dsh", ordered, reliable) opens, it is handed to
 * `connector.acceptDirect()` through a tiny WebSocket-shaped adapter: from there on it is exactly the
 * LAN path (T-25): a fresh Noise IK handshake over the channel (DTLS alone is not trusted), the same
 * device check (an unknown device is dropped without an answer), the same mux and the same HTTP replay.
 * The first thing on the channel is a text frame `{"t":"hello","host":true}`; the phone starts its
 * Noise handshake when it sees it, then everything is binary.
 *
 * Signal message shapes used (see ./signal.js for the envelope):
 *   offer  {sdp, ice?}                 phone → PC, a data-channel-only SDP; `ice` = STUN/TURN servers to use
 *                                      as well (T-48: a subscriber's short-lived TURN credentials)
 *   answer {sdp}                       PC → phone, SDP without candidates (they are trickled)
 *   ice    {cand:{candidate,sdpMid,sdpMLineIndex}|null}   both ways, null = end of candidates
 *   bye                                either side: no P2P (PC: werift missing / busy / failed)
 *
 * T-412 (route C): the user's own TURN servers (./own-routes.js) join every attempt from this computer's own config,
 * with fresh credentials; the phone gets the same list inside the signal handshake (./connector.js). A link whose
 * relay candidates are all on the user's TURN is "direct" (free, theirs); one through ours stays "turn" (paid).
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { registerFeature } from "../protocol.js";
import { IceCandidateBudget } from "./ice-budget.js";
import { ownTurnHosts, ownTurnIceServers } from "./own-routes.js";

export const P2P_LABEL = "dsh";
export const DEFAULT_STUN = Object.freeze(["stun:stun.cloudflare.com:3478"]);
/** Keep well under the 48-frame signal budget: handshake 1 + answer 1 + candidates + end + bye. */
export const MAX_LOCAL_CANDIDATES = 24;
export const P2P_TIMING = Object.freeze({ openMs: 15_000, maxPeers: 4, stunGatherSec: 3, routeCheckMs: 2_000 });

/** werift's own ESM bundle, vendored without its media dependencies (T-87, tools/vendor-werift.mjs). */
export const loadWerift = () => import("../../vendor/werift/index.mjs");

/**
 * The host name to send as SNI for TURN over TLS (T-48): the first `turns:` URL's host, unless it is an IP.
 * werift opens TURN/TLS with Node's tls.connect, which sends no SNI unless told; the Hong Kong node shares port 443
 * between the relay and coturn and picks by that name (relay/hk/haproxy.cfg). werift takes one name for all TLS
 * TURN servers, which is what dsh-cloud issues (one `turns:` host).
 */
/**
 * Audit 2026-12-02: the TURN host names an offer's `ice` may name. The phone gets its TURN servers from our cloud
 * (relay/cloudflare/src/turn.js, TURN_URLS: hk-turn / hk-relay under dsh.claud.ing); anything else in an offer
 * would make this PC open connections to a host the phone picked (another LAN machine, an arbitrary port), so it
 * is dropped. A name matches itself or any name under it. STUN from the phone is dropped too: the PC has its own.
 */
export const TURN_HOSTS = Object.freeze(["dsh.claud.ing"]);
const TURN_URL_HOST_RE = /^turns?:([A-Za-z0-9.-]+)(?::\d{1,5})?(?:\?transport=(?:udp|tcp))?$/;

/** The offer's ice servers this PC will use: only `turn:`/`turns:` URLs whose host is one of [hosts] (or under one). */
export function offerIceServers(list, hosts = TURN_HOSTS) {
	if (!Array.isArray(list)) return [];
	const allowed = hosts.map((h) => String(h).toLowerCase().replace(/^\.+/, "")).filter(Boolean);
	const hostOk = (u) => {
		const m = TURN_URL_HOST_RE.exec(u);
		if (!m) return false;
		const host = m[1].toLowerCase();
		if (/^[\d.]+$/.test(host)) return false;
		return allowed.some((a) => host === a || host.endsWith(`.${a}`));
	};
	const out = [];
	for (const s of list) {
		const urls = (typeof s?.urls === "string" ? [s.urls] : Array.isArray(s?.urls) ? s.urls : []).filter((u) => typeof u === "string" && hostOk(u));
		if (urls.length === 0) continue;
		out.push({ ...s, urls });
	}
	return out;
}

/**
 * T-204 O1 (D111): P2P over TURN uses our paid Hong Kong coturn, so it is the relay for D90/D96/D97. The route of a
 * channel comes from its selected ICE candidate pair (werift getStats, the same reading as the phone's
 * p2p_network.dart): "turn" when either end is a relay candidate, or when the far end's address is one of our TURN
 * nodes (a modified app that withholds its relay candidate shows up as peer-reflexive from there); "direct" when both
 * ends are host / srflx / prflx; "unknown" otherwise (no selected pair yet, stats unavailable). Only "direct" is free.
 */
const DIRECT_TYPES = new Set(["host", "srflx", "prflx"]);
const ipKey = (a) => String(a ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");

export async function p2pRoute(pc, turnAddresses = null, ownTurnAddresses = null) {
	let all;
	try {
		const report = await pc.getStats();
		all = [...(report?.values?.() ?? [])];
	} catch {
		return "unknown";
	}
	const byId = new Map(all.filter((s) => typeof s?.id === "string").map((s) => [s.id, s]));
	const selected = new Set(all.filter((s) => s?.type === "transport" && typeof s.selectedCandidatePairId === "string").map((s) => s.selectedCandidatePairId));
	if (selected.size !== 1) return "unknown";
	const pair = byId.get([...selected][0]);
	if (pair?.type !== "candidate-pair" || pair.state !== "succeeded") return "unknown";
	const local = byId.get(pair.localCandidateId), remote = byId.get(pair.remoteCandidateId);
	const types = [local?.candidateType, remote?.candidateType];
	// T-412: every relay end on the user's own TURN (and none on ours) is the user's route: free, "direct".
	if (types.includes("relay")) return (await onOwnTurn([local, remote], turnAddresses, ownTurnAddresses)) ? "direct" : "turn";
	if (!types.every((t) => DIRECT_TYPES.has(t))) return "unknown";
	if (turnAddresses) {
		try {
			if ((await turnAddresses()).has(ipKey(remote.address))) return "turn";
		} catch {
			/* no answer: the candidate types decide */
		}
	}
	return "direct";
}

/** T-412: whether every relay candidate of the pair has an address of the user's TURN, and none one of ours. */
async function onOwnTurn(ends, turnAddresses, ownTurnAddresses) {
	if (!ownTurnAddresses) return false;
	try {
		const own = await ownTurnAddresses();
		if (!own || own.size === 0) return false;
		const ours = turnAddresses ? await turnAddresses().catch(() => new Set()) : new Set();
		const relays = ends.filter((c) => c?.candidateType === "relay").map((c) => ipKey(c.address));
		return relays.length > 0 && relays.every((a) => own.has(a) && !ours.has(a));
	} catch {
		return false;
	}
}

/** T-412: the addresses of the user's own TURN hosts (IPs as they are, names looked up; a failed lookup: none). */
export async function ownTurnAddresses({ hosts = ownTurnHosts(), resolve = (n) => lookup(n, { all: true }), timeoutMs = 3_000 } = {}) {
	const late = (ms) => new Promise((_, no) => { const t = setTimeout(no, ms); t.unref?.(); });
	const rows = await Promise.all(hosts.map((h) => (isIP(h) ? [{ address: h }] : Promise.race([resolve(h), late(timeoutMs)]).catch(() => null))));
	return new Set(rows.flat().filter(Boolean).map((r) => ipKey(r.address)));
}

/** Our TURN nodes (relay/cloudflare/src/turn.js TURN_URLS): hk-turn and hk-relay share the Hong Kong node. */
export const TURN_NODE_NAMES = Object.freeze(["hk-turn.dsh.claud.ing", "hk-relay.dsh.claud.ing"]);
let turnNodeCache = null;
/** The addresses of [TURN_NODE_NAMES], looked up at most every 10 minutes (a failed lookup: an empty set for a minute). */
export function turnNodeAddresses({ names = TURN_NODE_NAMES, resolve = (n) => lookup(n, { all: true }), now = Date.now, timeoutMs = 3_000 } = {}) {
	if (turnNodeCache && turnNodeCache.until > now()) return turnNodeCache.set;
	const entry = { until: now() + 600_000, set: null };
	const late = (ms) => new Promise((_, no) => { const t = setTimeout(no, ms); t.unref?.(); });
	entry.set = Promise.all(names.map((n) => Promise.race([resolve(n), late(timeoutMs)]).catch(() => null))).then((rows) => {
		const set = new Set(rows.flat().filter(Boolean).map((r) => ipKey(r.address)));
		if (set.size === 0) entry.until = now() + 60_000;
		return set;
	});
	turnNodeCache = entry;
	return entry.set;
}

export function turnTlsServername(iceServers) {
	for (const s of iceServers) {
		for (const u of typeof s?.urls === "string" ? [s.urls] : (s?.urls ?? [])) {
			const m = /^turns:([^:?/\[\]]+)/i.exec(u);
			if (m && !/^[\d.]+$/.test(m[1])) return m[1].toLowerCase();
		}
	}
	return undefined;
}

/**
 * A WebSocket-shaped view of a DataChannel — only what DirectLink in ./connector.js uses.
 * A slow channel is not a dead one: it is closed when nothing drains for `stallMs`. The queue bounds are
 * only a memory backstop above what mux flow control can have in flight (32 streams x 256 KiB).
 */
export class ChannelSocket {
	constructor(channel, { onClose, maxQueuedBytes = 16 * 1024 * 1024, maxQueuedFrames = 32_768, highWater = 512 * 1024, stallMs = 10_000, now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
		this.channel = channel;
		this.readyState = 1;
		this.handlers = { message: [], close: [] };
		this.onClose = onClose;
		this.queue = [];
		this.queuedBytes = 0;
		this.sentBytes = 0;
		this.deliveredBytes = 0;
		Object.assign(this, { maxQueuedBytes, maxQueuedFrames, highWater, stallMs, now, setTimer, clearTimer });
		this.progressAt = now();
		this.timer = null;
		channel.onMessage.subscribe((data) => {
			if (this.readyState === 1) for (const h of this.handlers.message) h(typeof data === "string" ? data : new Uint8Array(data));
		});
		channel.stateChanged.subscribe((s) => {
			if (s === "closed" || s === "closing") this.#closed(1006);
		});
	}
	on(type, fn) {
		this.handlers[type]?.push(fn);
	}
	send(data) {
		if (this.readyState !== 1) return false;
		const size = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
		if (this.queuedBytes + size > this.maxQueuedBytes || this.queue.length >= this.maxQueuedFrames) {
			this.close(1006);
			return false;
		}
		if (this.timer === null) this.progressAt = this.now();
		this.queue.push({ data: typeof data === "string" ? data : Buffer.from(data), size });
		this.queuedBytes += size;
		this.#drain();
		return this.readyState === 1;
	}
	#drain() {
		if (this.readyState !== 1) return;
		try {
			const pending = () => this.channel.bufferedAmount ?? 0;
			const delivered = this.sentBytes - pending();
			if (delivered > this.deliveredBytes) { this.deliveredBytes = delivered; this.progressAt = this.now(); }
			while (this.queue.length && pending() <= this.highWater) {
				const item = this.queue.shift();
				this.queuedBytes -= item.size;
				this.channel.send(item.data);
				if (this.readyState !== 1) return;
				this.sentBytes += item.size;
			}
			if (!this.queue.length && pending() === 0) { this.progressAt = this.now(); return; }
			if (this.now() - this.progressAt >= this.stallMs) { this.close(1006); return; }
			if (this.timer === null) {
				this.timer = this.setTimer(() => { this.timer = null; this.#drain(); }, 50);
				this.timer?.unref?.();
			}
		} catch { this.close(1006); }
	}
	close(code = 1000) {
		if (this.readyState !== 1) return;
		this.#closed(code);
		try {
			this.channel.close();
		} catch {
			/* already closed */
		}
	}
	#closed(code) {
		if (this.readyState === 3) return;
		this.readyState = 3;
		if (this.timer !== null) this.clearTimer(this.timer);
		this.timer = null;
		this.queue.length = 0;
		this.queuedBytes = 0;
		for (const h of this.handlers.close) h(code);
		this.onClose?.(code);
	}
}

class Attempt {
	constructor(host, peer) {
		this.host = host;
		this.peer = peer;
		this.deviceId = peer.deviceId;
		this.pc = null;
		this.opened = false;
		this.disposed = false;
		this.answerSent = false;
		this.pending = [];
    this.candidateBudget = new IceCandidateBudget(MAX_LOCAL_CANDIDATES);
		this.chain = Promise.resolve();
		this.timer = setTimeout(() => {
			if (!this.opened) this.dispose("no data channel in time");
		}, host.timing.openMs);
		this.timer.unref?.();
	}
	/** Operations run one after another: an `ice` that arrives while the offer is still being handled waits. */
	run(fn) {
		this.chain = this.chain.then(() => (this.disposed ? undefined : fn())).catch((err) => this.fail(err));
		return this.chain;
	}
	fail(err) {
		this.host.log(`p2p: 失败（${err?.name ?? "error"}）`); // the error text is left out on purpose
		this.bye();
		this.dispose("error");
	}
	bye() {
		try {
			this.peer.send({ k: "bye" });
		} catch {
			/* signal connection already gone */
		}
	}
	async offer(sdp, werift, extraIce = []) {
		const { RTCPeerConnection } = werift;
		const iceServers = [...this.host.iceServers, ...extraIce];
		const servername = turnTlsServername(iceServers);
		const pc = (this.pc = new RTCPeerConnection({ iceServers, stunGatherTimeout: this.host.timing.stunGatherSec, iceUseDefaultStunServer: false, iceUseIpv4: true, iceUseIpv6: true, ...(servername ? { turnTlsOptions: { servername } } : {}) }));
		pc.onIceCandidate.subscribe((c) => this.#local(c));
		pc.connectionStateChange.subscribe((s) => {
			if (s === "failed" || s === "closed") this.dispose(`connection ${s}`);
		});
		pc.onDataChannel.subscribe((ch) => this.#channel(ch));
		await pc.setRemoteDescription({ type: "offer", sdp });
		const answer = await pc.createAnswer();
		pc.setLocalDescription(answer).catch((err) => this.fail(err)); // not awaited: it waits for STUN gathering
		this.peer.send({ k: "answer", sdp: answer.sdp });
		this.answerSent = true;
		for (const c of this.pending.splice(0)) this.#local(c);
	}
	async remoteCandidate(cand) {
		if (!this.pc || cand === null) return;
		await this.pc.addIceCandidate(cand);
	}
	#local(c) {
		if (this.disposed) return;
		if (!this.answerSent) return void this.pending.push(c);
		if (c === undefined || c === null) {
      if (this.candidateBudget.ended) return;
      for (const cand of this.candidateBudget.finish()) this.peer.send({ k: "ice", cand });
      return void this.peer.send({ k: "ice", cand: null });
    }
		const { candidate, sdpMid, sdpMLineIndex } = c.toJSON ? c.toJSON() : c;
    const cand = { candidate, sdpMid, sdpMLineIndex };
    if (this.candidateBudget.offer(cand)) this.peer.send({ k: "ice", cand });
	}
	#channel(ch) {
		if (ch.label !== P2P_LABEL || this.channel) return void ch.close();
		this.channel = ch;
		const start = () => {
			if (this.opened || this.disposed) return;
			this.opened = true;
			clearTimeout(this.timer);
			const sock = new ChannelSocket(ch, { onClose: () => this.dispose("channel closed") });
			// T-204 O1: not direct until the selected ICE pair says so (TURN = the paid relay, D111).
			const link = this.host.connector.acceptDirect(sock, { ip: "p2p", route: "unknown" });
			if (!link) return void this.dispose("busy");
			this.host.log("p2p: 数据通道已建立，开始 Noise 握手");
			this.#watchRoute(link);
		};
		if (ch.readyState === "open") start();
		else ch.stateChanged.subscribe((s) => s === "open" && start());
	}
	/** T-204 O1: reads the selected pair now, on every ICE state change and every `routeCheckMs`; tags the link. */
	#watchRoute(link) {
		this.route = "unknown";
		this.routeGen = 0;
		const apply = (route) => {
			if (this.disposed || route === this.route) return;
			this.route = route;
			link.setRoute?.(route);
			if (route === "turn") this.host.log("p2p: 经 TURN 中转，按中继对待（实时预览与文件传输不走这条路）");
		};
		const check = () => {
			if (this.disposed || !this.pc) return;
			const gen = ++this.routeGen;
			p2pRoute(this.pc, this.host.turnAddresses, this.host.ownTurnAddresses).then((r) => gen === this.routeGen && apply(r), () => {});
		};
		this.pc?.iceConnectionStateChange?.subscribe?.((s) => {
			if (s !== "connected" && s !== "completed") { this.routeGen++; apply("unknown"); }
			check();
		});
		check();
		this.routeTimer = setInterval(check, this.host.timing.routeCheckMs);
		this.routeTimer.unref?.();
	}
	dispose(reason = "closed") {
		if (this.disposed) return;
		this.disposed = true;
		clearTimeout(this.timer);
		clearInterval(this.routeTimer);
		if (this.host.attempts.get(this.deviceId) === this) this.host.attempts.delete(this.deviceId);
		const pc = this.pc;
		this.pc = null;
		Promise.resolve(pc?.close()).catch(() => {});
		this.host.log(`p2p: 结束（${reason}）`);
	}
}

export class P2pHost {
	/**
	 * @param {{ connector:object, importer?:()=>Promise<object>, stun?:string[], log?:(m:string)=>void, timing?:object,
	 *           feature?:boolean }} o  `feature` = register `p2p` in lib/protocol.js once werift loaded (default true).
	 */
	constructor({ connector, importer = loadWerift, stun = DEFAULT_STUN, log = () => {}, timing = {}, feature = true, turnHosts = TURN_HOSTS, turnAddresses = () => turnNodeAddresses(), ownTurn = () => ownTurnIceServers(), ownTurnAddresses: ownAddrs = () => ownTurnAddresses() }) {
		this.connector = connector;
		this.turnAddresses = turnAddresses;
		/** T-412: the user's own TURN servers (fresh credentials per attempt) and their addresses. */
		this.ownTurn = ownTurn;
		this.ownTurnAddresses = ownAddrs;
		this.turnHosts = turnHosts;
		this.importer = importer;
		this.iceServers = stun.length > 0 ? [{ urls: [...stun] }] : [];
		this.log = log;
		this.timing = { ...P2P_TIMING, ...timing };
		this.useFeature = feature;
		this.werift = null;
		this.attempts = new Map();
		this.unsubscribe = null;
		this.unregister = null;
		this.loading = null;
	}
	/** Loads werift (once) in the background; `p2p` becomes a plugin feature only when that worked. */
	start() {
		if (this.unsubscribe) return this.loading;
		this.unsubscribe = this.connector.onSignal((e) => this.#event(e));
		this.loading = this.#load().then((ok) => {
			if (ok && this.unsubscribe && this.useFeature && !this.unregister) this.unregister = registerFeature("p2p");
			return ok;
		});
		return this.loading;
	}
	stop() {
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.unregister?.();
		this.unregister = null;
		for (const a of [...this.attempts.values()]) a.dispose("stopped");
	}
	get available() {
		return this.werift !== null;
	}
	async #load() {
		if (this.werift) return true;
		try {
			const mod = await this.importer();
			if (typeof mod?.RTCPeerConnection !== "function") throw new Error("no RTCPeerConnection");
			this.werift = mod;
			return true;
		} catch (err) {
			this.log(`p2p: werift 不可用，P2P 关闭：${err?.code ?? err?.message ?? err}`);
			return false;
		}
	}
	#event(e) {
		if (e.type === "close") {
			const a = this.attempts.get(e.deviceId);
			if (a && !a.opened) a.dispose("signal closed");
			return;
		}
		if (e.type !== "message") return;
		const { msg, peer, deviceId } = e;
		if (msg.k === "offer") return void this.#offer(deviceId, peer, msg.sdp, msg.ice);
		const a = this.attempts.get(deviceId);
		if (!a) return;
		if (msg.k === "ice") a.run(() => a.remoteCandidate(msg.cand));
		else if (msg.k === "bye" && !a.opened) a.dispose("bye");
	}
	async #offer(deviceId, peer, sdp, ice = []) {
		this.attempts.get(deviceId)?.dispose("replaced by a new offer");
		if (this.attempts.size >= this.timing.maxPeers) return void peer.send({ k: "bye" });
		const a = new Attempt(this, { ...peer, deviceId });
		this.attempts.set(deviceId, a);
		if (!(await this.#load())) {
			a.bye();
			return a.dispose("werift unavailable");
		}
		const ours = offerIceServers(ice, this.turnHosts);
		if (Array.isArray(ice) && ours.length < ice.length) this.log(`p2p: 忽略手机提供的 ${ice.length - ours.length} 个非本服务的 ICE 服务器`);
		let own = [];
		try {
			own = this.ownTurn?.() ?? []; // T-412: this computer's own config, never the phone's word
		} catch {
			own = [];
		}
		a.run(() => a.offer(sdp, this.werift, [...ours, ...own]));
	}
}
