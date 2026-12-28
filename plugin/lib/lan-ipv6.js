/**
 * T-208: the encrypted LAN path (T-25) on the computer's global IPv6 addresses.
 *
 * The LAN bridge listens on 0.0.0.0, which is IPv4 only. A phone on mobile data often has a global IPv6
 * address, and so does a computer at home on most fibre and cable lines, so the two can reach each other
 * directly, without the relay, when the home router lets the connection in. This is a second listener on
 * `::` (IPv6 only, same port) that does exactly one thing: hand a WebSocket upgrade to the bridge's own
 * upgrade handler, which accepts nothing but `/v1/lan`, the Noise IK path (the phone proves its device key,
 * or brings a one-time pairing code, inside an encrypted handshake to this computer's key). Every plain
 * HTTP request gets 404: the token-based bridge is never reachable on a public address.
 *
 * Whether the router or the computer's firewall lets it in is not something the plugin can know: when there
 * are IPv6 addresses to advertise, the log says which port to allow (`ipv6FirewallHint`). If it stays
 * closed, the phone's attempt fails within its LAN timeout while the relay or P2P carries on, as before.
 */
import { createServer } from "node:http";

/**
 * @param {{ port: number, upgrade: (req: import("node:http").IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => void,
 *   onListening?: () => void, onStop?: (err?: Error) => void }} options
 */
export function startLanIpv6({ port, upgrade, onListening, onStop }) {
	let listening = false;
	const sockets = new Set();
	const server = createServer((_req, res) => {
		res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
		res.end("Not Found");
	});
	server.maxConnections = 64;
	server.headersTimeout = 15_000;
	server.requestTimeout = 30_000;
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	server.on("upgrade", upgrade);
	server.on("error", (err) => {
		listening = false;
		onStop?.(err);
	});
	server.listen({ port, host: "::", ipv6Only: true }, () => {
		listening = true;
		onListening?.();
	});
	return {
		get listening() {
			return listening;
		},
		/** The port it listens on (tests pass port 0). */
		get port() {
			return server.address()?.port ?? 0;
		},
		close() {
			listening = false;
			try {
				server.close();
			} catch {}
			for (const s of sockets) s.destroy();
			sockets.clear();
		},
	};
}

/** The log line for the computer: what to allow so that a phone can use the IPv6 direct path. */
export const ipv6FirewallHint = (port) =>
	`mobile-remote: IPv6 direct path on port ${port}: phones with IPv6 can connect without the relay if the firewall and router allow inbound TCP ${port} over IPv6 (only the end-to-end encrypted path answers there). / IPv6 直连：手机有 IPv6 时可不经中继直接连这台电脑，需在防火墙和路由器上放行 IPv6 入站 TCP ${port}（该端口只接受端到端加密通道）。`;
