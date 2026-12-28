/**
 * 配对链接：二维码里编码的内容。
 *
 *   dsh://pair?v=1&room=<32 位十六进制>&pk=<电脑 X25519 公钥 base64url>&otp=<一次性配对码>
 *             &r=<中继 wss 地址>（可多个）&lan=<局域网地址>（可多个，可选）&n=<电脑名称>（可选）
 *
 * 手机只需要这些：去哪个中继、哪个房间、认哪把公钥、拿什么码证明「我是被邀请的」。
 * 解析是严格的：中继必须是 wss://（回环地址的 ws:// 仅供本机测试），其它一律拒绝。
 *
 * lan=（T-25）是电脑 LAN 桥上的局域网加密通道：`ws://<局域网 IPv4>:<端口>`。不用 TLS，因为
 * 通道本身就是 Noise 加密、认电脑的公钥；但只接受局域网地址（10/8、172.16/12、192.168/16、
 * 100.64/10、回环），一个被篡改的二维码不能把手机引去连公网上的任意主机。不合规的 lan 地址丢弃，不报错。
 *
 * T-71 (D-01, C-15): an invite may carry no relay at all, only `lan=`. That is the desktop's
 * default QR: an encrypted pairing on the local network that needs no relay room, no account and
 * no subscription (D5: the LAN is free). It needs 1-4 relays **or** at least one valid LAN
 * address. Such a link is `v=2`: apps before T-71 accept only `v=1`, and they answer an unknown
 * version with "this QR code comes from a newer DSH, please update the app" (their own text), which
 * is the right advice. Links with a relay stay `v=1`, readable by every app. The desktop panel keeps
 * the old token QR for apps that cannot be updated yet, labelled as unencrypted.
 *
 * T-412 (route B): `t=<wss://public host>` (at most 2) is a tunnel of the user's own to this computer's tunnel port
 * (./own-tunnel.js). The phone dials `<t>/v1/lan` and runs the same Noise handshake as on the LAN: no token, no
 * ticket, no relay room in the path. Only `wss://` to a public host name (./own-routes.js isAllowedTunnelUrl).
 * Apps before T-412 ignore the parameter. A link with only `t=` (no relay, no LAN address) is `v=2`.
 */
import { b64u } from "./crypto.js";
import { trimTrailingSlashes } from "../trim-slashes.js";
import { isGlobalIpv6 } from "../net-interfaces.js";
import { isAllowedTunnelUrl } from "./own-routes.js";

const ROOM_RE = /^[0-9a-f]{32}$/;
const MAX_URIS = 4;
/** LAN addresses: up to 4 IPv4 and 2 global IPv6 (T-208). */
const MAX_LAN = 6;
const MAX_TUNNEL = 2;

const isLoopbackHost = (h) => h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";

export function isAllowedRelayUrl(s) {
	try {
		const u = new URL(s);
		if (u.username || u.password || u.search || u.hash) return false;
		if (u.protocol === "wss:") return true;
		return u.protocol === "ws:" && isLoopbackHost(u.hostname);
	} catch {
		return false;
	}
}

/** 局域网 IPv4（含组网常用的 100.64/10 与回环）。 */
function isLanIPv4(host) {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (!m) return false;
	const [a, b] = [Number(m[1]), Number(m[2])];
	if ([m[1], m[2], m[3], m[4]].some((x) => Number(x) > 255)) return false;
	return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** T-208: a global IPv6 address in brackets (`[2001:470::5]`, as URL.hostname gives it). */
function isGlobalIPv6Host(host) {
	const m = /^\[([0-9a-f:]+)\]$/i.exec(host);
	return m !== null && isGlobalIpv6(m[1]);
}

/**
 * 局域网加密通道的地址是否可接受：`ws://<局域网 IPv4>:<端口>`，或（T-208）`ws://[<全局 IPv6>]:<端口>`；
 * 不带账号、路径、查询串、片段。全局 IPv6 与 wss 中继地址同等风险：通道是 Noise，只认二维码里的公钥。
 * Apps before T-208 drop the IPv6 entries (they filter, then take 4), so they still see their IPv4 ones.
 */
export function isAllowedLanUrl(s) {
	try {
		const u = new URL(s);
		if (u.protocol !== "ws:" || u.username || u.password || u.search || u.hash) return false;
		if (u.pathname !== "/" && u.pathname !== "") return false;
		if (!/^ws:\/\/[^/]+\/?$/.test(s)) return false; // URL 会把空路径补成 "/"，原文里不能有路径
		return (isLanIPv4(u.hostname) || isGlobalIPv6Host(u.hostname)) && u.port !== "";
	} catch {
		return false;
	}
}

export function buildPairingUri({ relays, roomId, pcPub, otp, name, lan = [], tunnel = [] }) {
	if (!ROOM_RE.test(roomId)) throw new Error("bad room id");
	if (pcPub.length !== 32) throw new Error("bad public key");
	if (!Array.isArray(relays) || relays.length > MAX_URIS) throw new Error("need 0-4 relay urls");
	for (const r of relays) if (!isAllowedRelayUrl(r)) throw new Error(`relay url must be wss:// : ${r}`);
	const lanOk = (Array.isArray(lan) ? lan : []).filter(isAllowedLanUrl).slice(0, MAX_LAN);
	const tunnelOk = (Array.isArray(tunnel) ? tunnel : []).filter(isAllowedTunnelUrl).map((t) => trimTrailingSlashes(t)).slice(0, MAX_TUNNEL);
	if (relays.length === 0 && lanOk.length === 0 && tunnelOk.length === 0) throw new Error("need a relay url or a LAN address");
	const q = new URLSearchParams();
	q.set("v", relays.length === 0 ? "2" : "1");
	q.set("room", roomId);
	q.set("pk", b64u.enc(pcPub));
	q.set("otp", otp);
	for (const r of relays) q.append("r", trimTrailingSlashes(r));
	for (const l of lanOk) q.append("lan", trimTrailingSlashes(l));
	for (const t of tunnelOk) q.append("t", t);
	if (name) q.set("n", String(name).slice(0, 40));
	return `dsh://pair?${q.toString()}`;
}

export function parsePairingUri(uri) {
	let u;
	try {
		u = new URL(uri);
	} catch {
		throw new Error("not a url");
	}
	if (u.protocol !== "dsh:" || u.hostname !== "pair") throw new Error("not a DSH pairing link");
	const p = u.searchParams;
	const v = p.get("v");
	if (v !== "1" && v !== "2") throw new Error("unsupported version");
	const room = p.get("room") ?? "";
	if (!ROOM_RE.test(room)) throw new Error("bad room id");
	const pk = b64u.dec(p.get("pk") ?? "");
	if (pk.length !== 32) throw new Error("bad public key");
	const otp = p.get("otp") ?? "";
	if (otp.length < 16 || otp.length > 64 || !/^[A-Za-z0-9_-]+$/.test(otp)) throw new Error("bad pairing code");
	const relays = p.getAll("r").map((r) => trimTrailingSlashes(r));
	if (relays.length > MAX_URIS || (v === "1" && relays.length === 0)) throw new Error(v === "1" ? "need 1-4 relay urls" : "need 0-4 relay urls");
	for (const r of relays) if (!isAllowedRelayUrl(r)) throw new Error("relay url must be wss://");
	const lan = p.getAll("lan").filter(isAllowedLanUrl).map((l) => trimTrailingSlashes(l)).slice(0, MAX_LAN);
	const tunnel = p.getAll("t").filter(isAllowedTunnelUrl).map((t) => trimTrailingSlashes(t)).slice(0, MAX_TUNNEL);
	if (relays.length === 0 && lan.length === 0 && tunnel.length === 0) throw new Error("need a relay url or a LAN address");
	return { room, pk, otp, relays, lan, tunnel, name: p.get("n") ?? "" };
}
