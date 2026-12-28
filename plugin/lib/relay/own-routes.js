/**
 * T-412 (replaces T-397's own relay): the free routes of the user's own, for a phone away from the computer's Wi-Fi.
 * None of them uses DSH's relay source or servers for the user's traffic:
 *
 *   A  a virtual network the user runs (Tailscale, ZeroTier, WireGuard and the like): the phone reaches the computer's
 *      address on it over the normal encrypted LAN path. Nothing to store here: the pairing code already carries such
 *      addresses (./pairing.js accepts 100.64/10; lib/api-helpers.js ranks them). `vnetAddresses` lists them.
 *   B  a tunnel the user owns (Cloudflare Tunnel, frp and the like) from a public `wss://` address to this computer's
 *      tunnel port (./own-tunnel.js): a loopback-only port that speaks the encrypted (Noise) channel and nothing else,
 *      so the public address can never carry the plain access token (D44/D62). Stored: `tunnel: {url, port}`.
 *   C  a TURN server the user runs (coturn): P2P relays through it when a direct link fails. Stored: `turn: {urls,
 *      username, credential}` or `turn: {urls, secret}` (coturn's shared secret: this computer makes credentials that
 *      last [TURN_TTL_SEC], the secret itself never leaves it). The phone gets the servers inside the Noise-encrypted
 *      handshake of each P2P signal connection (./connector.js), never in clear and never through our cloud. A user's
 *      TURN is free: ./p2p.js counts a link through it as direct, not as our paid TURN.
 *
 * Everything lives in `<state dir>/own-routes.json`, written 0600 (write, then rename). Nothing here logs a secret,
 * a password or a credential; `describeOwnRoutes` is the only text form, and it leaves them out.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { mobileRemoteStateDir } from "../auto-config.js";
import { trimTrailingSlashes } from "../trim-slashes.js";

export const OWN_ROUTES_FILE = "own-routes.json";
export const DEFAULT_TUNNEL_PORT = 3089;
/** How long a credential made from a shared secret lasts: a P2P link keeps refreshing its allocation with it. */
export const TURN_TTL_SEC = 24 * 3600;
const OUR_HOST = "dsh.claud.ing";
const TEXT_MAX = 256;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i;

const cleanHost = (h) => String(h ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");

/** One of the project's own hosts (`dsh.claud.ing` or under it): never "the user's own". */
export function isOurHost(host) {
	const h = cleanHost(host);
	return h === OUR_HOST || h.endsWith(`.${OUR_HOST}`);
}

/**
 * A tunnel address: `wss://<public host name>[:port]`, nothing else (no user, path, query or fragment), not one of
 * ours, not an IP literal, not `localhost` / `.local` / `.lan`. The phone dials `<it>/v1/lan`.
 */
export function isAllowedTunnelUrl(s) {
	if (typeof s !== "string" || !/^wss:\/\/[^/?#@]+\/?$/i.test(s)) return false;
	try {
		const u = new URL(s);
		if (u.protocol !== "wss:" || u.username || u.password) return false;
		const host = cleanHost(u.hostname);
		if (isIP(host) || !HOST_RE.test(host) || isOurHost(host)) return false;
		return !/(^|\.)(localhost|local|lan|internal|home\.arpa)$/.test(host);
	} catch {
		return false;
	}
}

const TURN_URL_RE = /^(turns?):(\[[0-9a-f:]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?(?:\?transport=(udp|tcp))?$/i;

/** `turn:` / `turns:` host[:port][?transport=udp|tcp], not one of ours. */
export function isAllowedTurnUrl(s) {
	const m = typeof s === "string" ? TURN_URL_RE.exec(s) : null;
	if (!m) return false;
	if (m[3] && (Number(m[3]) < 1 || Number(m[3]) > 65535)) return false;
	const host = cleanHost(m[2]);
	return !isOurHost(host) && (isIP(host) !== 0 || HOST_RE.test(host));
}

/** The host of a TURN url (no brackets), or "". */
export function turnUrlHost(s) {
	const m = typeof s === "string" ? TURN_URL_RE.exec(s) : null;
	return m ? cleanHost(m[2]) : "";
}

const goodText = (v) => typeof v === "string" && v.length > 0 && v.length <= TEXT_MAX && !/[\u0000-\u001f]/.test(v);

/** A stored `turn` entry, or null when it is not a usable one. */
export function normalizeTurn(t) {
	if (!t || typeof t !== "object") return null;
	const urls = (Array.isArray(t.urls) ? t.urls : [t.urls]).filter(isAllowedTurnUrl).slice(0, 4);
	if (urls.length === 0) return null;
	if (goodText(t.secret)) return { urls, secret: t.secret };
	if (goodText(t.username) && goodText(t.credential)) return { urls, username: t.username, credential: t.credential };
	return null;
}

/** The stored routes; a missing or broken file is no routes (and a fresh check key). */
export function readOwnRoutes(dir = mobileRemoteStateDir()) {
	let doc = {};
	try {
		doc = JSON.parse(readFileSync(join(dir, OWN_ROUTES_FILE), "utf8")) ?? {};
	} catch {
		doc = {};
	}
	const out = {};
	if (typeof doc.checkKey === "string" && /^[0-9a-f]{64}$/.test(doc.checkKey)) out.checkKey = doc.checkKey;
	const url = doc.tunnel?.url;
	const port = Number(doc.tunnel?.port);
	if (Number.isInteger(port) && port >= 1024 && port <= 65535) out.tunnel = { port, ...(isAllowedTunnelUrl(url) ? { url: trimTrailingSlashes(url) } : {}) };
	const turn = normalizeTurn(doc.turn);
	if (turn) out.turn = turn;
	return out;
}

/** Saves the routes (0600, write then rename). A check key is made the first time. Returns what was written. */
export function writeOwnRoutes(routes, dir = mobileRemoteStateDir()) {
	const doc = { checkKey: routes.checkKey ?? randomBytes(32).toString("hex") };
	if (routes.tunnel) doc.tunnel = routes.tunnel;
	if (routes.turn) doc.turn = routes.turn;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = join(dir, OWN_ROUTES_FILE);
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, file);
	return doc;
}

/** The tunnel's public address while it is set up (`[]` otherwise). */
export function ownTunnelUrls(dir = mobileRemoteStateDir()) {
	const url = readOwnRoutes(dir).tunnel?.url;
	return url ? [url] : [];
}

/**
 * coturn's time-limited credentials (`use-auth-secret`, the "TURN REST API"): username `<expiry>:<name>`, password
 * base64(HMAC-SHA1(secret, username)).
 */
export function turnRestCredential(secret, { now = Date.now(), ttlSec = TURN_TTL_SEC, name = "dsh" } = {}) {
	const username = `${Math.floor(now / 1000) + ttlSec}:${name}`;
	return { username, credential: createHmac("sha1", secret).update(username).digest("base64") };
}

/** The ICE servers of the user's TURN, ready for WebRTC (`[]` without one). Fresh credentials on every call. */
export function ownTurnIceServers(dir = mobileRemoteStateDir(), { now = Date.now() } = {}) {
	const turn = readOwnRoutes(dir).turn;
	if (!turn) return [];
	if (turn.secret) return [{ urls: [...turn.urls], ...turnRestCredential(turn.secret, { now }) }];
	return [{ urls: [...turn.urls], username: turn.username, credential: turn.credential }];
}

/** The host names / addresses of the user's TURN servers (for telling a link through them from one through ours). */
export function ownTurnHosts(dir = mobileRemoteStateDir()) {
	return [...new Set((readOwnRoutes(dir).turn?.urls ?? []).map(turnUrlHost).filter(Boolean))];
}

/** The tunnel port's answer to `GET /v1/tunnel-check?n=<nonce>`: proves a public address reaches this computer. */
export function tunnelCheckAnswer(checkKey, nonce) {
	return createHmac("sha256", Buffer.from(checkKey, "hex")).update(`dsh-tunnel-check:${nonce}`).digest("hex");
}

/** A short, non-secret fingerprint of a secret (to say "the same secret" without showing it). */
export const secretTag = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 8);

/** What is set up, in words, without any secret, password or credential. */
export function describeOwnRoutes(routes) {
	const lines = [];
	if (routes.tunnel?.url) lines.push(`tunnel: ${routes.tunnel.url} -> 127.0.0.1:${routes.tunnel.port}`);
	else if (routes.tunnel) lines.push(`tunnel: port 127.0.0.1:${routes.tunnel.port} reserved, no public address yet`);
	if (routes.turn) lines.push(`turn: ${routes.turn.urls.join(" ")} (${routes.turn.secret ? "shared secret" : "user and password"})`);
	return lines;
}
