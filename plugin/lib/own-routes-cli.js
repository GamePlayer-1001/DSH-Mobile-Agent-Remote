#!/usr/bin/env node
/**
 * T-412: the user's own routes, for the DSH agent on this computer (the phone's "用自己的中继" guide hands it one
 * prompt per route). The logic is in lib/relay/own-routes.js, ./relay/own-tunnel.js and ./relay/turn-probe.js.
 *
 *   dsh-mobile-routes vnet                        A: this computer's virtual-network addresses, and whether DSH's
 *                                                 pairing code carries one
 *   dsh-mobile-routes tunnel port [--port <n>]    B: the local port a tunnel must forward to (127.0.0.1, encrypted only)
 *   dsh-mobile-routes tunnel set <wss://host>     B: save the tunnel's public address, then check it reaches DSH here
 *   dsh-mobile-routes tunnel check | remove
 *   dsh-mobile-routes turn new <public IP or host> C: a coturn config with a new shared secret (a 0600 file; the secret
 *                                                 is never printed) and the one Docker command that runs it
 *   dsh-mobile-routes turn set <turn:host:port> --secret-stdin | --user <name> --password-stdin
 *                                                 C: an existing TURN server; the secret or password comes on stdin
 *   dsh-mobile-routes turn check | remove
 *   dsh-mobile-routes status
 *
 * Output lines start with a word the prompt names: vnet-found, vnet-none, vnet-not-in-pairing, port, saved,
 * restart-needed, not-reaching, tunnel-ok, turn-file, turn-ok, turn-failed, not saved, active.
 * Exit 0 done, 1 a check failed (the reason is printed), 2 usage. Never prints a secret, password or credential, and
 * never sends one anywhere but the user's own TURN server.
 */
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mobileRemoteStateDir } from "./auto-config.js";
import {
	DEFAULT_TUNNEL_PORT, describeOwnRoutes, isAllowedTunnelUrl, isAllowedTurnUrl, isOurHost, normalizeTurn, ownTurnIceServers,
	readOwnRoutes, tunnelCheckAnswer, writeOwnRoutes,
} from "./relay/own-routes.js";
import { probeTurn } from "./relay/turn-probe.js";
import { trimTrailingSlashes } from "./trim-slashes.js";

const USAGE = [
	"usage: dsh-mobile-routes vnet",
	"       dsh-mobile-routes tunnel port [--port <n>] | tunnel set <wss://host> | tunnel check | tunnel remove",
	"       dsh-mobile-routes turn new <public IP or host> | turn set <turn:host:port> (--secret-stdin | --user <name> --password-stdin) | turn check | turn remove",
	"       dsh-mobile-routes status",
].join("\n");
export const TURN_PORT = 3478;
export const TURN_RELAY_PORTS = [49160, 49200];
export const TURN_IMAGE = "coturn/coturn";

/** Virtual-network addresses on this computer: Tailscale's ranges, or a ZeroTier / WireGuard / tunnel interface. */
export function vnetAddresses(table = networkInterfaces()) {
	const out = [];
	for (const [name, list] of Object.entries(table)) {
		for (const a of list ?? []) {
			if (a.internal) continue;
			const v4 = a.family === "IPv4" || a.family === 4;
			const m = v4 ? /^(\d+)\.(\d+)\./.exec(a.address) : null;
			const cgnat = m !== null && Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127;
			const tsV6 = !v4 && /^fd7a:115c:a1e0:/i.test(a.address);
			const byName = v4 && /^(tailscale|zt|feth|wg|utun|tun|ztn)/i.test(name) && !a.address.startsWith("169.254.");
			if (cgnat || tsV6 || byName) out.push({ name, address: a.address, family: v4 ? 4 : 6 });
		}
	}
	return out;
}

/** What the running plugin says (`GET /m/api/relay/status` on loopback), or null when DSH is not running here. */
async function running({ fetch, env, readPort }) {
	let port = env.DSH_MOBILE_PORT;
	if (!port) {
		try {
			port = String(await readPort()).trim();
		} catch {
			return null;
		}
	}
	if (!/^\d+$/.test(String(port))) return null;
	try {
		const res = await fetch(`http://127.0.0.1:${Number(port)}/m/api/relay/status`, { signal: AbortSignal.timeout(5000), redirect: "error" });
		const data = await res.json().catch(() => null);
		if (!res.ok || !data?.ok) return { unknown: true };
		// A relay identity without `ownRoutes`: the DSH running here predates T-412 (null: restart). No identity at all
		// (no LAN path, no relay): nothing can be paired, so no routes.
		const none = { lan: [], tunnel: [], turn: false, p2p: false };
		return { routes: data.ownRoutes ?? (data.roomId ? null : none), lanNoise: data.lanNoise === true };
	} catch {
		return null;
	}
}

const NOT_RUNNING = "DSH is not running here. Open DeepSeek Harness, then run this command again.";
const RESTART = "restart-needed: quit DeepSeek Harness completely and open it again, then run this command again.";

/** `GET <base>/v1/tunnel-check` with a fresh nonce: "ok", or why not. */
async function tunnelAnswers(base, checkKey, { fetch, timeoutMs = 8000 }) {
	const nonce = randomBytes(16).toString("hex");
	try {
		const res = await fetch(`${base}/v1/tunnel-check?n=${nonce}`, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
		const body = (await res.text()).trim();
		if (res.ok && body === tunnelCheckAnswer(checkKey, nonce)) return { ok: true };
		if (res.ok) return { ok: false, why: "answers, but not as this computer's DSH (another computer, or another program on that port)" };
		return { ok: false, why: `HTTP ${res.status}${res.status === 502 || res.status === 530 ? " (the tunnel has no connection to this computer: is its program running here?)" : res.status === 404 ? " (the address reaches something that is not DSH's tunnel port)" : ""}` };
	} catch (e) {
		return { ok: false, why: `no answer (${e?.cause?.code ?? e?.name ?? "error"})` };
	}
}

async function tunnelCheck(routes, { fetch, out, err }) {
	const { url, port } = routes.tunnel ?? {};
	if (!url) {
		err("not saved: no tunnel address yet. Run: tunnel set <wss://host>");
		return 1;
	}
	const local = await tunnelAnswers(`http://127.0.0.1:${port}`, routes.checkKey, { fetch, timeoutMs: 3000 });
	if (!local.ok) {
		out(RESTART);
		return 0;
	}
	const pub = await tunnelAnswers(url.replace(/^wss:/i, "https:"), routes.checkKey, { fetch });
	if (!pub.ok) {
		err(`not-reaching: ${url} ${pub.why}. The tunnel must forward to http://127.0.0.1:${port} (WebSocket on).`);
		return 1;
	}
	out(`tunnel-ok: ${url} reaches DSH on this computer, encrypted only. Show a new pairing QR code (lib/pair-cli.js) and scan it with DSH Mobile.`);
	return 0;
}

/** The coturn config of `turn new` (the secret is only in this file). */
export function coturnConfig({ secret, host }) {
	return [
		"# The user's own TURN server for DSH Mobile (T-412). Made by `own-routes-cli.js turn new`.",
		"# Keep this file private: it holds the shared secret.",
		`listening-port=${TURN_PORT}`,
		`min-port=${TURN_RELAY_PORTS[0]}`,
		`max-port=${TURN_RELAY_PORTS[1]}`,
		"fingerprint",
		"use-auth-secret",
		`static-auth-secret=${secret}`,
		"realm=dsh-mobile",
		...(isIP(host) ? [`external-ip=${host}`] : []),
		"no-tls",
		"no-dtls",
		"no-cli",
		"no-multicast-peers",
		"no-tcp-relay",
		"stale-nonce=600",
		"total-quota=60",
		"user-quota=12",
		// never relay into the server's own private networks
		"denied-peer-ip=0.0.0.0-0.255.255.255",
		"denied-peer-ip=10.0.0.0-10.255.255.255",
		"denied-peer-ip=100.64.0.0-100.127.255.255",
		"denied-peer-ip=127.0.0.0-127.255.255.255",
		"denied-peer-ip=169.254.0.0-169.254.255.255",
		"denied-peer-ip=172.16.0.0-172.31.255.255",
		"denied-peer-ip=192.168.0.0-192.168.255.255",
		"",
	].join("\n");
}

const readStdin = (stdin) => new Promise((resolve, reject) => {
	let data = "";
	stdin.setEncoding?.("utf8");
	stdin.on("data", (d) => (data += d));
	stdin.on("end", () => resolve(data));
	stdin.on("error", reject);
});

async function turnCheck(stateDir, { out, err, probe, resolve }) {
	const [server] = ownTurnIceServers(stateDir);
	if (!server) {
		err("not saved: no TURN server yet. Run: turn new <public IP or host>, or turn set <turn:host:port> …");
		return 1;
	}
	const r = await probe(server, { resolve });
	if (r.ok) {
		out(`turn-ok: ${server.urls[0]} answers from this computer and accepts the credentials. DSH Mobile uses it for P2P on its own; nothing to scan.`);
		return 0;
	}
	const hint = {
		unreachable: `open ${TURN_PORT} UDP and TCP and ${TURN_RELAY_PORTS.join("-")} UDP on the server's firewall, and check that the container runs (docker ps)`,
		auth: "the server's secret or password differs from the one saved here: run turn new again and copy the new file, or turn set with the right one",
		refused: "the server refused the request: read its log (docker logs dsh-turn)",
		unsupported: "use a turn: address (UDP or TCP) here",
	}[r.reason] ?? "";
	err(`turn-failed: ${r.reason}: ${r.detail}${hint ? `. ${hint}` : ""}`);
	return 1;
}

export async function main(argv, {
	fetch = globalThis.fetch, env = process.env, out = console.log, err = console.error, stdin = process.stdin,
	stateDir = mobileRemoteStateDir(env), interfaces = networkInterfaces, probe = probeTurn,
	resolve = async (h) => (await lookup(h)).address,
	readPort = () => readFileSync(join(mobileRemoteStateDir(env), "web-port"), "utf8"),
} = {}) {
	const [command, sub, ...rest] = argv;
	const routes = readOwnRoutes(stateDir);
	const usage = () => (err(USAGE), 2);

	if (command === "vnet" && sub === undefined) {
		const found = vnetAddresses(interfaces());
		if (found.length === 0) {
			out("vnet-none: this computer is on no virtual network. Install the same network app (Tailscale, ZeroTier, …) here and on the phone, sign in to the same network on both, then run this again.");
			return 1;
		}
		for (const f of found) out(`vnet-found: ${f.address} (${f.name})`);
		const now = await running({ fetch, env, readPort });
		if (now === null) {
			out(NOT_RUNNING);
			return 0;
		}
		const lan = now.routes?.lan ?? [];
		const carried = found.filter((f) => lan.some((u) => u.includes(f.family === 6 ? `[${f.address}]` : `//${f.address}:`)));
		if (!now.unknown && !now.lanNoise) out("vnet-not-in-pairing: the encrypted LAN path is off (lanBridge.enabled: false), so no address can be paired. Turn lanBridge back on in the mobile-remote settings.");
		else if (now.unknown || now.routes === null) out("restart-needed: DSH did not say which addresses it pairs with. Quit DeepSeek Harness completely, open it again, then run this again.");
		else if (carried.length === 0) out(`vnet-not-in-pairing: DSH pairs with ${lan.join(" ") || "no address"} only. Restart DeepSeek Harness (the network came up after it started), then run this again.`);
		else out(`active: the pairing code carries ${carried.map((c) => c.address).join(", ")}. Show a new pairing QR code (lib/pair-cli.js) and scan it with DSH Mobile.`);
		return 0;
	}

	if (command === "tunnel") {
		if (sub === "port") {
			let port = routes.tunnel?.port ?? DEFAULT_TUNNEL_PORT;
			if (rest.length === 2 && rest[0] === "--port" && /^\d{4,5}$/.test(rest[1]) && Number(rest[1]) >= 1024 && Number(rest[1]) <= 65535) port = Number(rest[1]);
			else if (rest.length !== 0) return usage();
			writeOwnRoutes({ ...routes, tunnel: { ...routes.tunnel, port } }, stateDir);
			out(`port: ${port}. Point the tunnel at http://127.0.0.1:${port} (WebSocket on). It answers only the encrypted channel: no web page, no token.`);
			return 0;
		}
		if (sub === "set") {
			if (rest.length !== 1) return usage();
			const url = trimTrailingSlashes(rest[0].trim());
			if (!isAllowedTunnelUrl(url)) {
				err("not saved: the address must be wss://<a public host name you own>, without a path (for example wss://dsh.example.com)");
				return 1;
			}
			const saved = writeOwnRoutes({ ...routes, tunnel: { port: routes.tunnel?.port ?? DEFAULT_TUNNEL_PORT, url } }, stateDir);
			out(`saved: ${url} -> http://127.0.0.1:${saved.tunnel.port}`);
			return tunnelCheck(readOwnRoutes(stateDir), { fetch, out, err });
		}
		if (sub === "check" && rest.length === 0) return tunnelCheck(routes, { fetch, out, err });
		if (sub === "remove" && rest.length === 0) {
			const { tunnel: _gone, ...left } = routes;
			writeOwnRoutes(left, stateDir);
			out("Removed. DSH closes the tunnel port after its next restart; new pairing codes no longer carry the address.");
			return 0;
		}
		return usage();
	}

	if (command === "turn") {
		if (sub === "new") {
			if (rest.length !== 1) return usage();
			const host = rest[0].trim().toLowerCase();
			const url = `turn:${isIP(host) === 6 ? `[${host}]` : host}:${TURN_PORT}`;
			if (!isAllowedTurnUrl(url) || isOurHost(host)) {
				err("not saved: give the server's public IP address or host name");
				return 2;
			}
			const secret = randomBytes(32).toString("hex");
			const dir = join(stateDir, "own-turn");
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const file = join(dir, "turnserver.conf");
			writeFileSync(file, coturnConfig({ secret, host }), { mode: 0o600 });
			writeOwnRoutes({ ...routes, turn: { urls: [`${url}?transport=udp`, `${url}?transport=tcp`], secret } }, stateDir);
			out(`turn-file: ${file}`);
			out(`Next: copy that file to the server as /etc/dsh-turn/turnserver.conf (for example scp), then on the server run: docker run -d --name dsh-turn --restart unless-stopped --network host -v /etc/dsh-turn/turnserver.conf:/etc/coturn/turnserver.conf:ro ${TURN_IMAGE} -c /etc/coturn/turnserver.conf`);
			out(`Open ${TURN_PORT} UDP and TCP and ${TURN_RELAY_PORTS.join("-")} UDP in the server's firewall. Then run: turn check`);
			return 0;
		}
		if (sub === "set") {
			const [url, ...opts] = rest;
			if (!url || !isAllowedTurnUrl(url)) {
				err("not saved: the address must look like turn:<host>:3478 (or turns:, ?transport=udp|tcp), and not be DSH's own");
				return 2;
			}
			let turn;
			if (opts.length === 1 && opts[0] === "--secret-stdin") turn = { urls: [url], secret: (await readStdin(stdin)).trim() };
			else if (opts.length === 3 && opts[0] === "--user" && opts[2] === "--password-stdin") turn = { urls: [url], username: opts[1], credential: (await readStdin(stdin)).trim() };
			else return usage();
			const ok = normalizeTurn(turn);
			if (!ok) {
				err("not saved: the secret, user or password is empty, too long or has control characters");
				return 2;
			}
			writeOwnRoutes({ ...routes, turn: ok }, stateDir);
			out(`saved: ${url} (${ok.secret ? "shared secret" : "user and password"}, kept on this computer only)`);
			return turnCheck(stateDir, { out, err, probe, resolve });
		}
		if (sub === "check" && rest.length === 0) return turnCheck(stateDir, { out, err, probe, resolve });
		if (sub === "remove" && rest.length === 0) {
			const { turn: _gone, ...left } = routes;
			writeOwnRoutes(left, stateDir);
			out("Removed. The next P2P attempt no longer uses it.");
			return 0;
		}
		return usage();
	}

	if (command === "status" && sub === undefined) {
		const lines = describeOwnRoutes(routes);
		for (const l of lines.length ? lines : ["No route of your own is saved."]) out(l);
		const now = await running({ fetch, env, readPort });
		if (now === null) out(NOT_RUNNING);
		else if (now.unknown || now.routes === null) out("restart-needed: DSH did not say which routes it uses. Quit DeepSeek Harness completely and open it again.");
		else {
			if (routes.tunnel?.url && !(now.routes.tunnel ?? []).includes(routes.tunnel.url)) out(RESTART);
			if (routes.turn && !now.routes.p2p) out("P2P is off on this computer (p2p.enabled: false), so the TURN server is not used. Turn it back on in the mobile-remote settings.");
		}
		return 0;
	}
	return usage();
}

try {
	if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main(process.argv.slice(2));
} catch { /* imported, not run */ }
