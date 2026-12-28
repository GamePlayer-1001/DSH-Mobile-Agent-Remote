/**
 * Dev-server preview as screenshots (T-273, D97, D98): what the phone gets when it is on the paid relay.
 *
 * The live preview (lib/dev-preview.js) proxies a WebView through the plugin and never takes the relay (D90). Here the
 * computer opens the declared loopback port in a headless Chrome, Edge or Chromium the user already has (found, never
 * downloaded), and the phone gets small JPEG frames, only when the page changed and at most twice a second; taps,
 * scrolls, text and a few keys go back as numbers and names.
 *
 * Every input path and how it is bounded (threat notes: docs/research/t242-dev-preview-security-2026-12-08.md):
 *  - the browser: found by a fixed list of install paths (or the PATH), never named by the phone; started with fixed
 *    arguments plus one validated integer (the port); a fresh profile folder removed at the end; a trimmed environment;
 *    controlled over a pipe (`--remote-debugging-pipe`), so there is no debugging port for anything else to find.
 *  - the page it loads: only `http://localhost|127.0.0.1|[::1]:<the granted port>/` and what that page asks for on the
 *    same origin. Every request of the page is paused and let through only if it goes to that host and port (CDP Fetch);
 *    the browser also has a dead proxy for everything else, so WebSockets and anything the interception does not see
 *    are cut too. Downloads, new windows and JS dialogs are refused.
 *  - phone to computer: `shot` (a hash it has, a number) and `input` (a small JSON, see `checkInput`): finite
 *    coordinates inside the viewport, a scroll distance cap, text of at most 200 printable characters, and keys from a
 *    list of names. Nothing is passed on as a URL, a path, a script or a flag.
 *  - computer to phone: JPEG bytes of the page, at most FRAME_BYTES each, and a small metadata header.
 *  - budgets: frames per second per preview, bytes per preview, bytes per phone per day, previews open, idle and total
 *    age, requests per minute. All starting values, to be tuned on the real relay (plan T-273).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";

export const SHOT_LIMITS = Object.freeze({
	maxBrowsers: 2, // headless browsers at once, per computer
	minFrameMs: 500, // at most 2 frames a second
	frameBytes: 400 * 1024, // one frame; a bigger one is retried at lower quality, then dropped
	previewBytes: 96 * 1024 * 1024, // frames sent per preview
	dayBytes: 384 * 1024 * 1024, // frames sent per phone per UTC day
	holdMs: 2500, // a `shot` request waits this long for a change before answering "unchanged"
	perMinute: 400, // `shot` and `input` requests per preview
	inputsPerSecond: 20,
	width: 390,
	height: 844,
	minSide: 240,
	maxSide: 1200,
	startMs: 15_000,
	cdpMs: 10_000,
	maxText: 200,
	maxScroll: 3000,
});

const fail = (status, code) => Object.assign(new Error(code), { status, code });

/** Keys the phone may press: names only, no modifiers. */
export const SHOT_KEYS = Object.freeze({
	Enter: [13, "Enter", "\r"], Backspace: [8, "Backspace"], Delete: [46, "Delete"], Tab: [9, "Tab"], Escape: [27, "Escape"],
	ArrowUp: [38, "ArrowUp"], ArrowDown: [40, "ArrowDown"], ArrowLeft: [37, "ArrowLeft"], ArrowRight: [39, "ArrowRight"],
	Home: [36, "Home"], End: [35, "End"], PageUp: [33, "PageUp"], PageDown: [34, "PageDown"],
});

/** Browsers the user may already have, newest convention first. Chrome, Edge and Chromium only (D98). */
export function browserCandidates(platform = process.platform, env = process.env, home = homedir()) {
	if (platform === "darwin") {
		return ["Google Chrome", "Microsoft Edge", "Chromium"].flatMap((n) => [`/Applications/${n}.app/Contents/MacOS/${n}`, join(home, `Applications/${n}.app/Contents/MacOS/${n}`)]);
	}
	if (platform === "win32") {
		// T-204 O6: only absolute roots; a relative one would resolve against the plugin's working folder.
		const roots = [env["ProgramFiles"], env["ProgramFiles(x86)"], env["LOCALAPPDATA"]].filter((r) => typeof r === "string" && /^[A-Za-z]:\\/.test(r));
		return roots.flatMap((r) => [win32.join(r, "Google", "Chrome", "Application", "chrome.exe"), win32.join(r, "Microsoft", "Edge", "Application", "msedge.exe"), win32.join(r, "Chromium", "Application", "chrome.exe")]);
	}
	const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable"];
	// T-204 O6: a relative PATH entry (`.`, `bin`) would resolve against the plugin's working folder: skipped.
	const dirs = [...String(env.PATH ?? "").split(posix.delimiter).filter((d) => posix.isAbsolute(d)), "/usr/bin", "/usr/local/bin", "/snap/bin", "/opt/google/chrome", "/opt/microsoft/msedge"];
	return names.flatMap((n) => dirs.map((d) => posix.join(d, n)));
}

/** The first browser that exists as a regular file, or null (nothing is downloaded: the caller says so). */
export function findBrowser({ platform = process.platform, env = process.env, home = homedir(), isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } } } = {}) {
	for (const p of browserCandidates(platform, env, home)) if (isFile(p)) return p;
	return null;
}

/** True only for a request to this port on the machine itself (and the blank page and inline data the page makes). */
export function allowedRequestUrl(raw, port) {
	let u;
	try { u = new URL(String(raw)); } catch { return false; }
	if (u.protocol === "about:") return u.href === "about:blank";
	if (u.protocol === "data:" || u.protocol === "blob:") return true;
	if (u.protocol !== "http:" && u.protocol !== "ws:") return false;
	if (u.username || u.password) return false;
	if (!["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return false;
	return Number(u.port || 80) === port;
}

/** The arguments of the browser: fixed, plus the validated port and size. */
export function browserArgs({ profile, port, width, height }) {
	const origin = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
	return [
		"--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`,
		"--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--disable-component-update",
		"--disable-background-networking", "--disable-default-apps", "--mute-audio", "--hide-scrollbars", "--block-new-web-contents",
		"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
		"--disable-breakpad", "--disable-crash-reporter", "--password-store=basic", "--use-mock-keychain",
		`--window-size=${width},${height}`,
		// everything but the granted origin goes to a proxy that is not there (loopback is no longer bypassed implicitly)
		"--proxy-server=http://127.0.0.1:9", `--proxy-bypass-list=<-loopback>;${origin.join(";")}`,
		"about:blank",
	];
}

/** The input the phone sent, checked and made into protocol calls; throws a 400 for anything else. */
export function checkInput(body, { width, height } = SHOT_LIMITS, limits = SHOT_LIMITS) {
	if (!body || typeof body !== "object" || Array.isArray(body)) throw fail(400, "bad-request");
	const num = (v, lo, hi) => { if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) throw fail(400, "bad-input"); return v; };
	switch (body.type) {
		case "tap": return { type: "tap", x: num(body.x, 0, width), y: num(body.y, 0, height) };
		case "scroll": return { type: "scroll", x: num(body.x, 0, width), y: num(body.y, 0, height), dx: num(body.dx ?? 0, -limits.maxScroll, limits.maxScroll), dy: num(body.dy ?? 0, -limits.maxScroll, limits.maxScroll) };
		case "text": {
			const t = body.text;
			if (typeof t !== "string" || t.length === 0 || t.length > limits.maxText || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(t)) throw fail(400, "bad-input");
			return { type: "text", text: t };
		}
		case "key": if (typeof body.key === "string" && Object.hasOwn(SHOT_KEYS, body.key)) return { type: "key", key: body.key }; throw fail(400, "bad-input");
		default: throw fail(400, "bad-input");
	}
}

/** A minimal DevTools-protocol client over the browser's two pipes (messages end with a NUL byte). */
export class Cdp {
	constructor(write, timeoutMs) {
		this.write = write; this.timeoutMs = timeoutMs; this.id = 0; this.pending = new Map(); this.handlers = new Set(); this.buf = Buffer.alloc(0);
	}
	feed(chunk) {
		this.buf = Buffer.concat([this.buf, chunk]);
		if (this.buf.length > 64 * 1024 * 1024) { this.buf = Buffer.alloc(0); return; } // never an unbounded buffer
		for (let i; (i = this.buf.indexOf(0)) !== -1; ) {
			const raw = this.buf.subarray(0, i).toString("utf8");
			this.buf = this.buf.subarray(i + 1);
			let m;
			try { m = JSON.parse(raw); } catch { continue; }
			if (m.id !== undefined) {
				const p = this.pending.get(m.id);
				if (p) { this.pending.delete(m.id); clearTimeout(p.timer); if (m.error) p.reject(Object.assign(new Error(`${p.method}: ${String(m.error.message).slice(0, 200)}`), { code: "cdp" })); else p.resolve(m.result ?? {}); }
			} else for (const h of this.handlers) h(m);
		}
	}
	send(method, params = {}, sessionId) {
		const id = ++this.id;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => { this.pending.delete(id); reject(fail(504, "dev-preview-browser-timeout")); }, this.timeoutMs);
			this.pending.set(id, { resolve, reject, timer, method });
			try { this.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`); } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
		});
	}
	on(h) { this.handlers.add(h); }
	closeAll() { for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(fail(502, "dev-preview-browser-closed")); } this.pending.clear(); }
}

/** One headless browser showing one port. */
export class ShotBrowser {
	/**
	 * @param {{ exe: string, port: number, width: number, height: number, limits?: object, spawnImpl?: Function, onExit?: Function }} o
	 */
	constructor({ exe, port, width, height, limits = SHOT_LIMITS, spawnImpl = spawn, onExit = () => {} }) {
		Object.assign(this, { exe, port, width, height, limits, spawnImpl, onExit });
		this.profile = null; this.child = null; this.cdp = null; this.session = null; this.closed = false;
		this.last = { hash: "", bytes: null, at: 0, seq: 0 }; this.capturing = null;
	}

	async start() {
		const L = this.limits;
		this.profile = mkdtempSync(join(tmpdir(), "dsh-preview-"));
		const keep = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LOCALAPPDATA", "APPDATA", "XDG_RUNTIME_DIR", "DISPLAY"];
		const env = Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
		this.child = this.spawnImpl(this.exe, browserArgs({ profile: this.profile, port: this.port, width: this.width, height: this.height }), { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], env, windowsHide: true });
		const out = this.child.stdio[3], inn = this.child.stdio[4];
		this.cdp = new Cdp((s) => out.write(s), L.cdpMs);
		inn.on("data", (c) => this.cdp.feed(c));
		out.on("error", () => {});
		this.child.on("exit", () => this.#gone());
		this.child.on("error", () => this.#gone());
		const timer = setTimeout(() => this.close(), L.startMs);
		try {
			const cdp = this.cdp;
			cdp.on((m) => this.#event(m));
			await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" });
			const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
			const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
			this.session = sessionId;
			await cdp.send("Page.enable", {}, sessionId);
			await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);
			await cdp.send("Emulation.setDeviceMetricsOverride", { width: this.width, height: this.height, deviceScaleFactor: 1, mobile: true }, sessionId);
			const loaded = new Promise((r) => { this.onLoad = r; setTimeout(r, 4000).unref?.(); });
			await cdp.send("Page.navigate", { url: `http://localhost:${this.port}/` }, sessionId);
			await loaded; // the first frame is of the loaded page (or of whatever has come in 4 seconds)
		} catch (e) {
			this.close();
			throw e?.status ? e : fail(502, "dev-preview-browser-failed");
		} finally { clearTimeout(timer); }
	}

	#event(m) {
		if (m.sessionId !== this.session) return;
		if (m.method === "Page.loadEventFired") this.onLoad?.();
		if (m.method === "Fetch.requestPaused") {
			const id = m.params.requestId;
			const ok = allowedRequestUrl(m.params.request?.url, this.port);
			const p = ok ? this.cdp.send("Fetch.continueRequest", { requestId: id }, this.session) : this.cdp.send("Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" }, this.session);
			p.catch(() => {});
		} else if (m.method === "Page.javascriptDialogOpening") {
			this.cdp.send("Page.handleJavaScriptDialog", { accept: false }, this.session).catch(() => {});
		}
	}
	#gone() { if (!this.closed) { this.closed = true; this.cdp?.closeAll(); this.#cleanup(); this.onExit(); } }
	#cleanup() {
		const dir = this.profile;
		if (!dir) return;
		this.profile = null;
		const sweep = () => { try { if (existsSync(dir)) rmSync(dir, { recursive: true, force: true }); } catch { /* a later sweep, else the OS cleans the temp folder */ } };
		sweep();
		// The browser's helper processes end a moment after it and may still write there: the first removal fails or is undone.
		for (const ms of [500, 2000, 6000]) setTimeout(sweep, ms).unref();
	}
	close() {
		if (this.closed) return;
		this.closed = true;
		this.cdp?.closeAll();
		try { this.child?.kill("SIGKILL"); } catch { /* gone */ }
		this.#cleanup();
	}

	/** A frame no more often than `minFrameMs`: `{hash, bytes, seq, changed}`; `changed` only when it differs from `since`. */
	async frame(since = "") {
		if (this.closed) throw fail(410, "dev-preview-closed");
		if (!this.session) throw fail(503, "dev-preview-browser-starting");
		const L = this.limits, t = Date.now();
		const wait = this.last.at + L.minFrameMs - t;
		if (wait > 0) await new Promise((r) => setTimeout(r, wait));
		if (!this.capturing) this.capturing = this.#capture().finally(() => { this.capturing = null; });
		await this.capturing;
		return { ...this.last, changed: this.last.hash !== since };
	}
	async #capture() {
		const L = this.limits;
		this.last.at = Date.now();
		for (const quality of [60, 40, 25]) {
			const r = await this.#screenshot(quality);
			const bytes = Buffer.from(String(r.data ?? ""), "base64");
			if (bytes.length === 0) throw fail(502, "dev-preview-browser-failed");
			if (bytes.length > L.frameBytes && quality !== 25) continue;
			if (bytes.length > L.frameBytes) throw fail(413, "dev-preview-frame-too-large");
			const hash = createHash("sha1").update(bytes).digest("hex").slice(0, 16);
			if (hash !== this.last.hash) { this.last.seq++; this.last.bytes = bytes; this.last.hash = hash; }
			return;
		}
	}

	/** A page that is mid-navigation answers "not attached to an active page": try again shortly (three times). */
	async #screenshot(quality) {
		for (let i = 0; ; i++) {
			try { return await this.cdp.send("Page.captureScreenshot", { format: "jpeg", quality, optimizeForSpeed: true }, this.session); }
			catch (e) { if (i >= 3 || !/active page/i.test(String(e?.message))) throw e; await new Promise((r) => setTimeout(r, 250)); }
		}
	}

	/** One checked input (`checkInput`). */
	async input(i) {
		if (this.closed) throw fail(410, "dev-preview-closed");
		if (!this.session) throw fail(503, "dev-preview-browser-starting");
		const s = this.session, c = this.cdp;
		if (i.type === "tap") {
			const p = { x: i.x, y: i.y, button: "left", clickCount: 1 };
			await c.send("Input.dispatchMouseEvent", { ...p, type: "mouseMoved" }, s);
			await c.send("Input.dispatchMouseEvent", { ...p, type: "mousePressed" }, s);
			await c.send("Input.dispatchMouseEvent", { ...p, type: "mouseReleased" }, s);
		} else if (i.type === "scroll") {
			await c.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: i.x, y: i.y, deltaX: i.dx, deltaY: i.dy }, s);
		} else if (i.type === "text") {
			await c.send("Input.insertText", { text: i.text }, s);
		} else {
			const [code, key, text] = SHOT_KEYS[i.key];
			const k = { key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
			await c.send("Input.dispatchKeyEvent", { ...k, type: text ? "keyDown" : "rawKeyDown", ...(text ? { text } : {}) }, s);
			await c.send("Input.dispatchKeyEvent", { ...k, type: "keyUp" }, s);
		}
	}
}

/** `width` or `height` the phone asked for, within bounds; undefined gives the default. */
export function sideOf(v, dflt, L = SHOT_LIMITS) {
	if (v === undefined) return dflt;
	if (!Number.isInteger(v) || v < L.minSide || v > L.maxSide) throw fail(400, "bad-request");
	return v;
}
