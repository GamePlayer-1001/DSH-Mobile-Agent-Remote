/**
 * T-296: on the very first start of this plugin on a computer (the start that generated the access token), with
 * no phone paired yet, open a pairing QR page in the local browser. A user who had DSH's own agent install the
 * plugin then only has to scan: no settings page to find.
 *
 * The page is a private file (0700 temp folder, 0600 file) that reloads itself every few seconds. The plugin makes
 * the one-use code in-process (`createPairingCode`, the same as `POST /relay/pairing`: hosts with route auth refuse
 * a browser or CLI without a DSH login there) and rewrites the file with a new code before the old one expires, so
 * the page always shows a usable code. When a phone pairs, the file says so; after `maxMs` (30 minutes) it says the
 * QR is no longer renewed. Either way the last file holds no code.
 *
 * In the computer's language (Chinese or English). Off when `openPairPage: false`, when `DSH_MOBILE_NO_PAIR_PAGE`
 * is set, under `node --test` or CI, and on Linux without a desktop session. Never throws; a failure is logged and
 * the settings page still has the QR.
 */
import { spawn as spawnProcess } from "node:child_process";
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPairPage, buildStatusPage, pageLang, renderQrSvg } from "./pair-page.js";
import { langFor } from "./push-copy.js";
import { createPairingCode } from "./routes/pairing.js";

const OPENED_KEY = Symbol.for("dsh-mobile.firstPairPageOpened");
const TICK_MS = 5_000;
const REFRESH_SECONDS = 5;
const RENEW_BEFORE_MS = 90_000; // a new code this long before the shown one expires (the page reloads every 5 s)
const MAX_MS = 30 * 60_000;
const CLEANUP_MS = 10 * 60_000; // the finished status page stays this long, then its folder goes

/** Whether this start should open the page. */
export function shouldOpenFirstPairPage({ config, tokenInfo, pairedPhones, env = process.env, platform = process.platform }) {
	if (config?.openPairPage === false) return false;
	if (tokenInfo?.generated !== true) return false;
	if (pairedPhones > 0) return false;
	if (env.DSH_MOBILE_NO_PAIR_PAGE || env.NODE_TEST_CONTEXT || env.CI) return false;
	if (platform === "linux" || platform === "freebsd" || platform === "openbsd") return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
	return platform === "darwin" || platform === "win32";
}

const phonesOf = (relay) => relay?.devices?.list?.().filter((d) => d.kind !== "computer").length ?? 0;

/** Open the file with the platform's opener, as an argument array (no shell). */
export function openInBrowser(file, { spawn = spawnProcess, platform = process.platform, logger } = {}) {
	// Windows: no cmd.exe (`start` re-parses `&`, `^`, `%` in the path); rundll32 takes the path as one argument.
	const command = platform === "darwin" ? "open" : platform === "win32" ? "rundll32" : "xdg-open";
	const args = platform === "win32" ? ["url.dll,FileProtocolHandler", file] : [file];
	try {
		const child = spawn(command, args, { shell: false, detached: true, stdio: "ignore" });
		child.once?.("error", (e) => logger?.warn?.(`mobile-remote: could not open the pairing page: ${e.message}`));
		child.unref?.();
	} catch (e) {
		logger?.warn?.(`mobile-remote: could not open the pairing page: ${e?.message ?? e}`);
	}
}

/** The LAN QR code; when the LAN path is unavailable (bridge off or failed, no private IPv4) and the relay is allowed, the remote-access one. */
export function makePairCode(deps) {
	try {
		return createPairingCode(deps, { lanOnly: true });
	} catch (e) {
		if (e?.code !== "lan-noise-unavailable" || !deps.relay?.remote) throw e;
		return createPairingCode(deps, { lanOnly: false });
	}
}

const otpOf = (uri) => {
	try {
		return new URL(uri).searchParams.get("otp") || "";
	} catch {
		return "";
	}
};

/**
 * Run the live page. `deps` is the plugin's route deps (relay, lanNoiseUrls); returns `stop()`.
 * Everything with a side effect is injectable for tests.
 */
export function startLivePairPage({
	deps, logger, lang = pageLang(langFor(null)), alive = () => true,
	makeCode = () => makePairCode(deps),
	discard = (otp) => deps.relay?.devices?.discardPairing?.(otp),
	removeDir = (d) => rmSync(d, { recursive: true, force: true }),
	phones = () => phonesOf(deps.relay),
	open = (file) => openInBrowser(file, { logger }),
	makeDir = () => mkdtempSync(join(tmpdir(), "dsh-mobile-pair-")),
	write = (file, html) => {
		const tmp = `${file}.tmp`;
		writeFileSync(tmp, html, { mode: 0o600 });
		renameSync(tmp, file);
	},
	now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, tickMs = TICK_MS, maxMs = MAX_MS,
} = {}) {
	let dir;
	try {
		dir = makeDir();
		chmodSync(dir, 0o700);
	} catch (e) {
		logger?.warn?.(`mobile-remote: could not create the pairing page folder: ${e?.message ?? e}`);
		return () => {};
	}
	const file = join(dir, "pair.html");
	const startedAt = now();
	const phonesAtStart = phones();
	let shownExpiry = 0, timer = null, stopped = false, lastError = null;
	const issued = new Set(); // the codes this page made (never the ones the user made in settings)
	const discardIssued = () => {
		for (const otp of issued) {
			try {
				discard(otp);
			} catch {
				// a code that cannot be voided still expires on its own
			}
		}
		issued.clear();
	};

	const put = (html) => {
		try {
			write(file, html);
			return true;
		} catch (e) {
			logger?.warn?.(`mobile-remote: could not write the pairing page: ${e?.message ?? e}`);
			return false;
		}
	};
	const finish = (state) => {
		stopped = true;
		if (timer) clearTimer(timer);
		discardIssued(); // no code outlives the page that showed it
		put(buildStatusPage({ state, lang }));
		const gone = setTimer(() => {
			try {
				removeDir(dir);
			} catch {
				// a temp folder is left; the OS cleans it up
			}
		}, CLEANUP_MS);
		gone?.unref?.();
	};
	const tick = async () => {
		timer = null;
		if (stopped) return;
		if (!alive()) return finish("expired"); // the plugin unloaded (HMR, update, quit): no code is left behind
		if (phones() > phonesAtStart) return finish("paired");
		if (now() - startedAt >= maxMs) return finish("expired");
		if (shownExpiry - now() < RENEW_BEFORE_MS) {
			try {
				const { uri, fingerprint, expiresAt } = makeCode();
				const otp = otpOf(uri);
				if (otp) issued.add(otp);
				const svg = await renderQrSvg(uri);
				if (stopped) {
					if (otp && issued.delete(otp)) { try { discard(otp); } catch { /* expires on its own */ } }
					return; // stopped while the QR was drawn: the status page stays
				}
				put(buildPairPage({ uri, fingerprint, expiresAt: new Date(expiresAt).toISOString(), svg, lang, refreshSeconds: REFRESH_SECONDS }));
				shownExpiry = Number(expiresAt);
				lastError = null;
			} catch (e) {
				// Not ready yet (the LAN bridge or relay identity comes up after the web port): keep waiting.
				const code = e?.code ?? e?.message ?? String(e);
				if (code !== lastError) logger?.info?.(`mobile-remote: pairing page waiting (${code})`);
				lastError = code;
				if (shownExpiry <= now()) put(buildStatusPage({ state: "waiting", lang, refreshSeconds: REFRESH_SECONDS }));
			}
		}
		if (stopped) return;
		timer = setTimer(() => void tick(), tickMs);
		timer?.unref?.();
	};

	if (!put(buildStatusPage({ state: "waiting", lang, refreshSeconds: REFRESH_SECONDS }))) return () => {};
	open(file);
	void tick();
	return () => {
		if (!stopped) finish("expired");
	};
}

/** The one call from lib/index.js, once the web port is known; `alive()` turns false when the plugin unloads. */
export function maybeOpenFirstPairPage({ deps, config, tokenInfo, logger, alive, env, platform, start = startLivePairPage, g = globalThis }) {
	if (!shouldOpenFirstPairPage({ config, tokenInfo, pairedPhones: phonesOf(deps?.relay), env, platform })) return false;
	// A token that cannot be saved is "generated" on every start: open at most once per process (HMR included).
	if (g[OPENED_KEY]) return false;
	g[OPENED_KEY] = true;
	start({ deps, logger, alive });
	return true;
}
