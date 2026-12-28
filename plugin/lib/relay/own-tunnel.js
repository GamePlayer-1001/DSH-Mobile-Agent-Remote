/**
 * T-412 route B: the port a tunnel of the user's own (Cloudflare Tunnel, frp, …) forwards to.
 *
 * It listens on 127.0.0.1 only (the tunnel program runs on this computer) and answers exactly two things:
 *   GET  /v1/lan                 a WebSocket upgrade into the encrypted channel (Noise IK, the same as the LAN path:
 *                                connector.acceptDirect). Unknown devices are dropped there without an answer.
 *   GET  /v1/tunnel-check?n=<hex> HMAC of the nonce under the state file's check key, so `own-routes-cli.js tunnel`
 *                                can prove that the public address reaches this computer's DSH.
 * Everything else is 404: no HTTP API, no token, no QR page, so a public address pointed here cannot carry the plain
 * access token (D44/D62) or reach a desktop-only endpoint (T-379).
 *
 * Started only when a tunnel address is saved (a restart of DSH picks a new one up, as the CLI says).
 */
import { createServer } from "node:http";
import { readOwnRoutes, tunnelCheckAnswer } from "./own-routes.js";
import { acceptWebSocket, rejectUpgrade } from "./ws-server.js";

let active = [];

/** The tunnel address this plugin serves right now (for the pairing code and bootstrap). */
export const activeTunnelUrls = () => [...active];

const send = (res, status, body = "") => {
	res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
	res.end(body);
};

/** Where a phone came from, as the tunnel says (only for the per-source limit; the address is never logged). */
const sourceOf = (req) => {
	const h = req.headers["cf-connecting-ip"] ?? String(req.headers["x-forwarded-for"] ?? "").split(",")[0];
	return `tunnel:${String(h || req.socket.remoteAddress || "").trim().slice(0, 64)}`;
};

/**
 * Starts the tunnel port when routes have one. Returns `{ stop() }`, or null when there is none to start.
 * @param {{ connector: { acceptDirect: Function }, dir?: string, host?: string, log?: (m:string)=>void }} o
 */
export function startOwnTunnel({ connector, dir, host = "127.0.0.1", log = () => {} }) {
	const routes = readOwnRoutes(...(dir ? [dir] : []));
	const url = routes.tunnel?.url;
	if (!connector || !url || !routes.checkKey) return null;
	const sockets = new Set();
	const server = createServer((req, res) => {
		let target;
		try {
			target = new URL(req.url ?? "/", "http://tunnel");
		} catch {
			return send(res, 400);
		}
		if (req.method === "GET" && target.pathname === "/v1/tunnel-check") {
			const n = target.searchParams.get("n") ?? "";
			if (!/^[0-9a-f]{32}$/.test(n)) return send(res, 400);
			return send(res, 200, tunnelCheckAnswer(routes.checkKey, n));
		}
		send(res, 404);
	});
	server.maxConnections = 64;
	server.headersTimeout = 15_000;
	server.requestTimeout = 30_000;
	server.on("connection", (s) => {
		sockets.add(s);
		s.once("close", () => sockets.delete(s));
	});
	server.on("upgrade", (req, socket, head) => {
		let pathname = "";
		try {
			pathname = new URL(req.url ?? "/", "http://tunnel").pathname;
		} catch {
			return rejectUpgrade(socket, 400, "Bad Request");
		}
		if (pathname !== "/v1/lan") return rejectUpgrade(socket, 404, "Not Found");
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		const ws = acceptWebSocket(req, socket, head, { maxPayload: 65_535 + 64 });
		if (ws) connector.acceptDirect(ws, { ip: sourceOf(req) });
	});
	server.on("error", (err) => {
		active = [];
		log(`own tunnel: port ${routes.tunnel.port} unavailable (${err?.code ?? err?.message ?? err})`);
	});
	server.listen(routes.tunnel.port, host, () => {
		active = [url];
		log(`own tunnel: listening on ${host}:${routes.tunnel.port} for ${url}`);
	});
	return {
		port: routes.tunnel.port,
		server,
		stop() {
			active = [];
			server.close();
			for (const s of sockets) s.destroy();
			sockets.clear();
		},
	};
}
