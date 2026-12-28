/**
 * Dev-server preview (T-242, D86, D90): a paired phone browses a dev server that runs on this computer's loopback.
 *
 * The phone asks to open a port it saw in the session or the user typed; the plugin hands back a grant (random id,
 * bound to that phone) and then forwards each request of the phone's WebView to `127.0.0.1:<port>`, nothing else:
 * the host is fixed, the path must be origin-form, and the port must be listening, unprivileged, not one of this
 * plugin's own and not a known non-HTTP service. LAN and P2P only (the route refuses the paid relay, D90).
 * Caps: open previews, request and response sizes, requests per minute, bytes per preview, idle and total age.
 * Threat notes: docs/research/t242-dev-preview-security-2026-12-08.md.
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { SHOT_LIMITS, ShotBrowser, checkInput, findBrowser, sideOf } from "./dev-preview-shot.js";

export const DEV_PREVIEW_LIMITS = Object.freeze({
	maxPreviews: 4, // per computer
	idleMs: 10 * 60_000,
	maxAgeMs: 2 * 3_600_000,
	requestBytes: 8 * 1024 * 1024,
	responseBytes: 32 * 1024 * 1024,
	perMinute: 600,
	totalBytes: 1024 * 1024 * 1024,
	timeoutMs: 30_000,
	probeMs: 1500,
});

/** Ports that are not web servers: databases, caches, remote shells, container APIs, and (T-204) the default debug
 *  ports of Chrome (9222) and Node's inspector (9229), which run code for whoever reaches their WebSocket. */
const NOT_HTTP = new Set([1433, 1521, 2375, 2376, 2379, 3306, 3389, 5432, 5900, 5901, 6379, 6380, 9042, 9222, 9229, 11211, 27017, 27018, 28017]);

const fail = (status, code) => Object.assign(new Error(code), { status, code });

/** Request headers the WebView may pass on (lower case). Everything else is dropped. */
const REQ_HEADERS = new Set(["accept", "accept-language", "content-type", "cookie", "if-none-match", "if-modified-since", "range", "cache-control", "authorization", "x-requested-with"]);
/** Response headers the phone gets back. */
const RES_HEADERS = new Set(["content-type", "content-length", "cache-control", "etag", "last-modified", "location", "set-cookie", "content-range", "accept-ranges", "content-disposition", "vary", "expires", "content-language", "content-security-policy"]);

/** null when the port may be previewed, else the reason. */
export function portProblem(port, ownPorts = []) {
	if (!Number.isInteger(port) || port < 1024 || port > 65535) return "bad-port";
	if (NOT_HTTP.has(port)) return "port-not-http";
	if (ownPorts.includes(port)) return "port-is-plugin";
	return null;
}

/** null when [path] is an origin-form request target ("/a/b?c"), else the reason. */
export function pathProblem(path) {
	if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.length > 4096) return "bad-path";
	if (/[\u0000- \u007f\\]/.test(path)) return "bad-path";
	return null;
}

/** The request headers to send upstream, from the phone's list ([[name, value]…]); fixed Host and Origin. */
export function upstreamHeaders(list, port) {
	const out = { host: `localhost:${port}`, "accept-encoding": "identity", connection: "close" };
	if (!Array.isArray(list)) return out;
	for (const pair of list.slice(0, 64)) {
		if (!Array.isArray(pair) || typeof pair[0] !== "string" || typeof pair[1] !== "string") continue;
		const k = pair[0].toLowerCase(), v = pair[1];
		if (v.length > 8192 || /[\r\n\u0000]/.test(v)) continue;
		if (REQ_HEADERS.has(k)) out[k] = v;
		else if (k === "origin" || k === "referer") out[k] = k === "origin" ? `http://localhost:${port}` : `http://localhost:${port}/`;
	}
	return out;
}

/** The response headers for the phone: whitelisted, `Location` on this dev server made relative, cookies without Domain. */
export function phoneHeaders(raw, port) {
	const out = [];
	for (const [k0, v0] of Object.entries(raw ?? {})) {
		const k = k0.toLowerCase();
		if (!RES_HEADERS.has(k) || v0 === undefined) continue;
		for (let v of Array.isArray(v0) ? v0 : [String(v0)]) {
			if (k === "location") {
				if (/^(?:http:)?\/\//i.test(v)) {
					const u = URL.parse(v, `http://localhost:${port}/`);
					if (!u) continue;
					if (u.protocol === "http:" && !u.username && !u.password && Number(u.port || 80) === port &&
						["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].includes(u.hostname)) {
						v = u.pathname + u.search + u.hash;
						if (pathProblem(v)) continue;
					}
				}
			}
			if (k === "set-cookie") v = v.split(";").filter((p) => !/^\s*domain\s*=/i.test(p)).join(";");
			out.push([k, v]);
		}
	}
	return out;
}

const probe = (port, ms) => new Promise((resolve) => {
	const s = net.connect({ host: "127.0.0.1", port });
	const done = (ok) => { s.destroy(); clearTimeout(t); resolve(ok); };
	const t = setTimeout(() => done(false), ms);
	s.once("connect", () => done(true));
	s.once("error", () => done(false));
});

export class DevPreviews {
	constructor({ ownPorts = () => [], now = () => Date.now(), probe: probeFn = probe, limits = DEV_PREVIEW_LIMITS, shotLimits = SHOT_LIMITS, findBrowser: find = findBrowser, launch = (o) => new ShotBrowser(o) } = {}) {
		this.shotLimits = shotLimits; this.findBrowser = find; this.launch = launch; this.days = new Map(); // device → {day, bytes}
		this.ownPorts = ownPorts;
		this.now = now;
		this.probe = probeFn;
		this.limits = limits;
		this.grants = new Map();
		this.probing = 0;
		this.probingShots = 0;
		this.disposed = false;
		this.timer = null;
	}
	#sweep() {
		const t = this.now();
		for (const [id, g] of this.grants) if (t - g.last > this.limits.idleMs || t - g.created > this.limits.maxAgeMs) this.#drop(id);
		this.#watch();
	}
	/** A headless browser must stop when its preview expires even if the phone never calls again: while one runs, sweep on a timer. */
	#watch() {
		const browsers = [...this.grants.values()].some((g) => g.browser);
		if (browsers && !this.timer && !this.disposed) {
			const every = Math.max(5, Math.min(30_000, this.limits.idleMs / 2, this.limits.maxAgeMs / 2));
			this.timer = setInterval(() => this.#sweep(), every);
			this.timer.unref?.();
		} else if (!browsers && this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}
	#drop(id) {
		const g = this.grants.get(id);
		if (!g) return;
		this.grants.delete(id);
		for (const cancel of g.forwards) cancel();
		g.browser?.close();
	}
	async open({ port, sessionId, mode, width, height } = {}, device) {
		if (!device) throw fail(403, "dev-preview-not-paired");
		const bad = portProblem(port, this.ownPorts().filter(Number.isInteger));
		if (bad) throw fail(400, bad);
		if (sessionId !== undefined && (typeof sessionId !== "string" || sessionId.length > 200)) throw fail(400, "bad-request");
		this.#sweep();
		if (mode !== undefined && mode !== "live" && mode !== "shot") throw fail(400, "bad-request");
		const shot = mode === "shot";
		const w = shot ? sideOf(width, this.shotLimits.width, this.shotLimits) : 0, h = shot ? sideOf(height, this.shotLimits.height, this.shotLimits) : 0;
		for (const g of this.grants.values()) if (g.device === device && g.port === port && Boolean(g.browser) === shot) { g.last = this.now(); return this.view(g); }
		if (this.grants.size + this.probing >= this.limits.maxPreviews) throw fail(429, "dev-preview-too-many");
		let exe = null;
		if (shot) {
			// T-273: the user's own browser, or an honest "none found" (the app then offers the same network or P2P)
			exe = this.findBrowser();
			if (!exe) throw fail(424, "dev-preview-no-browser");
			if (this.probingShots + [...this.grants.values()].filter((g) => g.browser).length >= this.shotLimits.maxBrowsers) throw fail(429, "dev-preview-too-many");
		}
		this.probing++;
		if (shot) this.probingShots++;
		try {
			if (!(await this.probe(port, this.limits.probeMs))) throw fail(404, "dev-preview-port-closed");
		} finally {
			this.probing--;
			if (shot) this.probingShots--;
		}
		// Disposed while the port was being checked: start nothing that nobody would ever stop.
		if (this.disposed) throw fail(404, "dev-preview-closed");
		const t = this.now();
		const g = { id: randomBytes(16).toString("hex"), port, sessionId: sessionId ?? null, device, created: t, last: t, bytes: 0, minute: t, count: 0, shotBytes: 0, width: w, height: h, forwards: new Set() };
		if (shot) {
			g.browser = this.launch({ exe, port, width: w, height: h, limits: this.shotLimits, onExit: () => { if (this.grants.get(g.id) === g) this.grants.delete(g.id); } });
			this.grants.set(g.id, g); // counted while it starts, so two opens cannot start more browsers than the cap
			try { await g.browser.start(); } catch (e) { this.#drop(g.id); throw e; }
			if (this.disposed) { this.#drop(g.id); throw fail(404, "dev-preview-closed"); }
			this.#watch();
			return this.view(g);
		}
		this.grants.set(g.id, g);
		return this.view(g);
	}
	view(g) { return { id: g.id, port: g.port, sessionId: g.sessionId, expiresAt: g.created + this.limits.maxAgeMs, mode: g.browser ? "shot" : "live", ...(g.browser ? { width: g.width, height: g.height } : {}) }; }
	list(device) { this.#sweep(); return [...this.grants.values()].filter((g) => g.device === device).map((g) => this.view(g)); }
	close(id, device) {
		const g = this.grants.get(id);
		if (g && g.device === device) this.#drop(id);
		return { ok: true };
	}
	/** Closes every preview tied to [sessionId] (the session ended or was removed). */
	closeSession(sessionId) { for (const [id, g] of this.grants) if (g.sessionId === sessionId) this.#drop(id); }
	/** The grant for one request: same phone, not expired, within the rate. Throws otherwise. */
	use(id, device) {
		this.#sweep();
		const g = typeof id === "string" ? this.grants.get(id) : undefined;
		if (!g || g.device !== device) throw fail(404, "dev-preview-closed");
		const t = this.now();
		if (t - g.minute >= 60_000) { g.minute = t; g.count = 0; }
		if (++g.count > this.limits.perMinute) throw fail(429, "dev-preview-rate");
		if (g.bytes >= this.limits.totalBytes) { this.#drop(id); throw fail(429, "dev-preview-quota"); }
		g.last = t;
		return g;
	}
	dispose() {
		this.disposed = true;
		if (this.timer) { clearInterval(this.timer); this.timer = null; }
		for (const id of this.grants.keys()) this.#drop(id);
	}

	/** The grant for a screenshot request: `use`, but of a screenshot preview, within its own rate. */
	#useShot(id, device) {
		const g = this.use(id, device);
		if (!g.browser) throw fail(400, "dev-preview-not-shot");
		if (g.count > this.shotLimits.perMinute) throw fail(429, "dev-preview-rate");
		return g;
	}
	/**
	 * T-273: the next frame, when the page differs from the one the phone has (`since` = its hash), else, after holding
	 * up to `holdMs`, "unchanged". Frames are at most `minFrameMs` apart however often it asks. Bytes are counted per
	 * preview and per phone and day; a frame that would pass either is not sent.
	 */
	async shot(id, device, since = "") {
		const g = this.#useShot(id, device), L = this.shotLimits;
		if (typeof since !== "string" || since.length > 64) throw fail(400, "bad-request");
		const end = this.now() + L.holdMs;
		let f;
		do { f = await g.browser.frame(since); } while (!f.changed && this.now() < end && !g.browser.closed);
		const meta = { hash: f.hash, seq: f.seq, width: g.width, height: g.height };
		if (!f.changed) return { changed: false, meta };
		const day = new Date(this.now()).toISOString().slice(0, 10), d = this.days.get(device);
		const today = d?.day === day ? d : { day, bytes: 0 };
		if (g.shotBytes + f.bytes.length > L.previewBytes) { this.#drop(id); throw fail(429, "dev-preview-quota"); }
		if (today.bytes + f.bytes.length > L.dayBytes) throw fail(429, "dev-preview-day-quota");
		g.shotBytes += f.bytes.length; today.bytes += f.bytes.length; this.days.set(device, today);
		if (this.days.size > 256) this.days.delete(this.days.keys().next().value);
		return { changed: true, bytes: f.bytes, meta };
	}
	/** T-273: one tap, scroll, text or key from the phone (`checkInput` decides what is allowed). */
	async input(id, body, device) {
		const g = this.#useShot(id, device), L = this.shotLimits, t = this.now();
		const i = checkInput(body, { width: g.width, height: g.height }, L);
		if (t - (g.inputSecond ?? 0) >= 1000) { g.inputSecond = t; g.inputs = 0; }
		if (++g.inputs > L.inputsPerSecond) throw fail(429, "dev-preview-rate");
		await g.browser.input(i);
		return { ok: true };
	}

	/**
	 * Forwards one request to the grant's port. [meta] = {method, path, headers}; the body is [req] itself.
	 * Answers 200 with the dev server's status and headers in `x-dsh-preview-meta` (base64 JSON), so neither the
	 * relay replayer nor the phone's HTTP client acts on redirects or cookies meant for the WebView.
	 */
	forward(g, meta, req, res) {
		if (g.browser) throw fail(403, "dev-preview-shot-only"); // a screenshot grant is never a live proxy (D90, D97)
		const L = this.limits;
		const bad = pathProblem(meta.path);
		if (bad) throw fail(400, bad);
		if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(meta.method)) throw fail(405, "method-not-allowed");
		const declared = Number(req.headers["content-length"] ?? 0);
		if (declared > L.requestBytes) throw fail(413, "dev-preview-request-too-large");
		const headers = upstreamHeaders(meta.headers, g.port);
		if (req.headers["content-length"]) headers["content-length"] = String(declared);
		return new Promise((resolve) => {
			let sent = 0, finished = false;
			const end = (status, code) => {
				if (finished) return; finished = true;
				clearTimeout(deadline);
				g.forwards.delete(cancel);
				res.off("close", cancel);
				req.unpipe(up);
				up.destroy();
				req.resume();
				if (status && !res.headersSent) { res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify({ ok: false, error: code })); }
				else if (status) res.destroy();
				resolve();
			};
			const up = http.request({ host: "127.0.0.1", port: g.port, method: meta.method, path: meta.path, headers, agent: false });
			const deadline = setTimeout(() => end(504, "dev-preview-timeout"), L.timeoutMs);
			const cancel = () => {
				if (!res.destroyed) res.destroy();
				end();
			};
			g.forwards.add(cancel);
			up.on("error", () => end(502, "dev-preview-upstream"));
			res.once("close", cancel);
			up.on("response", (r) => {
				if (finished) return r.destroy();
				const len = Number(r.headers["content-length"] ?? 0);
				if (len > L.responseBytes) { r.destroy(); up.destroy(); return end(413, "dev-preview-response-too-large"); }
				const m = Buffer.from(JSON.stringify({ status: r.statusCode ?? 502, headers: phoneHeaders(r.headers, g.port) })).toString("base64");
				res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store", "x-dsh-preview-meta": m });
				r.on("data", (c) => {
					sent += c.length; g.bytes += c.length;
					if (sent > L.responseBytes || g.bytes > L.totalBytes) { r.destroy(); up.destroy(); return end(500, "cap"); }
					if (!res.write(c)) {
						r.pause();
						res.once("drain", () => r.resume());
					}
				});
				r.on("end", () => { if (!finished) { res.end(); end(); } });
				r.on("error", () => end(500, "upstream"));
			});
			let got = 0;
			req.on("data", (c) => {
				if (finished) return;
				got += c.length;
				const quota = g.bytes + c.length > L.totalBytes;
				if (got > L.requestBytes || quota) {
					end(quota ? 429 : 413, quota ? "dev-preview-quota" : "dev-preview-request-too-large");
					if (quota) this.#drop(g.id);
					return;
				}
				g.bytes += c.length;
			});
			req.pipe(up);
		});
	}
}
