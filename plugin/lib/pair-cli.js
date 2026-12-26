#!/usr/bin/env node
/** T-203: show an encrypted pairing QR locally, or save its PNG. */
import { spawn as spawnProcess } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mobileRemoteStateDir } from "./auto-config.js";
import { buildPairPage, pageLang, renderQrSvg } from "./pair-page.js";
import { hostLang, langFor } from "./push-copy.js";

const USAGE = "usage: dsh-mobile-pair [--png <file>] [--no-open] [--url <base>|--port <n>] [--path /m]";

export async function main(argv, {
	fetch = globalThis.fetch, spawn = spawnProcess,
	makeTempDir = () => mkdtempSync(join(tmpdir(), "dsh-mobile-pair-")),
	now = Date.now, out = console.log, err = console.error, env = process.env, platform = process.platform,
	readPort = () => readFileSync(join(mobileRemoteStateDir(env), "web-port"), "utf8"),
} = {}) {
	let endpoint;
	const options = {};
	try {
		for (let i = 0; i < argv.length; i++) {
			const arg = argv[i];
			if (arg === "--no-open") { options[arg] = true; continue; }
			if (!["--png", "--url", "--port", "--path"].includes(arg) || options[arg] !== undefined || !argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error(USAGE);
			options[arg] = argv[++i];
		}
		if (options["--url"] && options["--port"]) throw new Error(USAGE);
		let base = options["--url"];
		if (!base) {
			let port = options["--port"] ?? env.DSH_MOBILE_PORT;
			if (port === undefined || port === "") {
				try { port = String(await readPort()).trim(); } catch { /* no saved port */ }
			}
			if (!port) throw new Error("No web server port found. Start DSH, or pass --port <n> or --url <base>.");
			if (!/^\d+$/.test(String(port)) || Number(port) < 1 || Number(port) > 65535) throw new Error("Invalid web server port (expected 1–65535).");
			base = `http://127.0.0.1:${Number(port)}`;
		}
		// Check the literal authority too: URL normalizes alternate IPv4 spellings.
		if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(base) || /[\\\s]/.test(base)) throw new Error("Pairing requires a loopback URL (127.0.0.1, localhost or [::1]).");
		endpoint = new URL(base);
		if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error("The base URL must not contain credentials, a query or a fragment.");
		const path = options["--path"] ?? (endpoint.pathname === "/" ? "/m" : endpoint.pathname);
		if (!path.startsWith("/") || /[?#\\\s]/.test(path)) throw new Error("--path must be an absolute URL path, such as /m.");
		endpoint.pathname = `${path.replace(/\/+$/, "")}/api/relay/pairing`;
	} catch (e) {
		err(e.message);
		return 2;
	}
	try {
		const response = await fetch(endpoint.href, {
			method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "lan" }),
			signal: AbortSignal.timeout(10_000), redirect: "error",
		});
		const data = await response.json();
		if (!response.ok || !data.ok) throw new Error(data.detail || data.error || `Pairing request failed (${response.status}).`);
		const expiry = new Date(data.expiresAt);
		if (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= now()) throw new Error("The pairing code has expired; request a new one.");
		const expiresAt = expiry.toISOString();
		let file;
		if (options["--png"]) {
			const match = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(data.qr);
			const png = match && Buffer.from(match[1], "base64");
			if (!png || !png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw new Error("The server returned an invalid PNG.");
			file = resolve(options["--png"]);
			// Exclusive creation avoids following a symlink or retaining an existing file's permissions.
			writeFileSync(file, png, { mode: 0o600, flag: "wx" });
		} else {
			if (typeof data.uri !== "string" || typeof data.fingerprint !== "string") throw new Error("Invalid pairing response.");
			const html = buildPairPage({ ...data, expiresAt, svg: await renderQrSvg(data.uri), lang: pageLang(langFor(null, () => hostLang(env))) }); // T-296: the computer's language
			const dir = await makeTempDir();
			chmodSync(dir, 0o700);
			file = join(dir, "pair.html");
			writeFileSync(file, html, { mode: 0o600, flag: "wx" });
		}
		out(file);
		out(`The code expires at ${expiresAt}; the file stays on this computer.`);
		if (!options["--png"] && !options["--no-open"]) {
			const command = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
			const args = platform === "win32" ? ["/c", "start", "", file] : [file];
			const child = spawn(command, args, { shell: false, detached: true, stdio: "ignore" });
			child.once?.("error", (e) => err(`Could not open the page: ${e.message}. Open the printed path manually.`));
			child.unref?.();
		}
		return 0;
	} catch (e) {
		err(`Could not create pairing QR: ${e.message}`);
		return 1;
	}
}

try {
	if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main(process.argv.slice(2));
} catch { /* imported, not run */ }
