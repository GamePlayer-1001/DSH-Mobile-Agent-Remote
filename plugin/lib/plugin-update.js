/**
 * Update this plugin from the phone (T-189, D79): the phone asks, the computer does everything.
 *
 * The phone never sends code, a package name or a registry: it names one version, which must be one the host's own
 * plugin manager just listed from the registry on this computer as newer than the installed copy, compatible with the
 * running DSH and not deprecated. The install itself is DSH's own `pluginManager.updateBundle` (the same call the
 * desktop's plugin page uses, checked on 0.2.2-rc.5 and 0.2.3-alpha.4): it checks the version on the registry,
 * removes the running copy, installs the new one and, when that fails, installs the old one again. Without HMR it
 * installs over the running copy and reports that DSH has to restart.
 *
 * With HMR the update stops this plugin half-way (the phone loses its connection for a moment), so the outcome is
 * kept in `<state dir>/plugin-update.json` and the next copy that starts (the new one, or the old one put back)
 * reads it and answers `GET /api/plugin-update/status`.
 *
 * Rules on top of the host's:
 *   - only a paired phone over an encrypted path (relay, encrypted LAN, P2P), like the terminal;
 *   - `confirm: true` (the phone showed the version and its note and the user agreed);
 *   - only this package, only a listed version, never a prerelease (betas are installed by hand, owner rule 2026-12-18);
 *   - one update at a time.
 *
 * Routes (under /api, feature `plugin-update`):
 *   GET  /plugin-update          { ok, installed, recommended, versions: [...], hmr }
 *   POST /plugin-update          { version, confirm: true } → 202 { ok, requestId, from, to, hmr }
 *   GET  /plugin-update/status   { ok, version, update: { requestId, from, to, state, step, error, ... } | null }
 * 503 plugin-update-unavailable when the host has no updateBundle; 409 not-updatable when this copy was not installed
 * from a registry under its own name (a local folder, a Git copy, the desktop's bundled list).
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBody, sendError, sendJson } from "./http-util.js";
import { compareSemver } from "./plugin-latest.js";
import { releaseUpdate, requestRestart, updateReceipt, waitForIdle } from "./update-control.js";

export const SELF_PACKAGE = "@dsh-mobile/mobile-remote";
const STATE_FILE = "plugin-update.json";
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/;
const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const NOTE_MAX = 300;
const NOTE_TIMEOUT_MS = 5000;
const STEPS = new Set(["checking", "removing", "installing", "restoring"]);

export class PluginUpdateError extends Error {
	constructor(status, code, message) {
		super(message ?? code);
		this.status = status;
		this.code = code;
	}
}

const isPrerelease = (v) => typeof v === "string" && v.includes("-");
const clip = (s, n = 500) => (typeof s === "string" ? s.slice(0, n) : null);

/** `{ en: "...", "zh-CN": "..." }` from a manifest's `dshMobile.releaseNote`, short strings only; null when absent. */
export function releaseNoteOf(manifest) {
	const raw = manifest?.dshMobile?.releaseNote;
	if (typeof raw === "string") return { en: raw.slice(0, NOTE_MAX) };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const out = {};
	for (const [k, v] of Object.entries(raw).slice(0, 12)) {
		if (/^[a-z]{2}(?:-[A-Za-z]{2,4})?$/.test(k) && typeof v === "string" && v.trim()) out[k] = v.trim().slice(0, NOTE_MAX);
	}
	return Object.keys(out).length ? out : null;
}

/** The version the phone offers: the `latest` one, else the newest release; never a prerelease. */
export function recommendedVersion(installed, versions) {
	const usable = versions.filter((v) => v.usable && !v.prerelease);
	return (usable.find((v) => v.tags.includes("latest")) ?? usable[0])?.version ?? null;
}

/** What the phone sees of one listed version. */
function versionView(v) {
	const prerelease = v.prerelease === true || isPrerelease(v.version);
	const incompatible = v.incompatible != null;
	const deprecated = typeof v.deprecated === "string" && v.deprecated.length > 0;
	return {
		version: String(v.version),
		tags: Array.isArray(v.tags) ? v.tags.filter((t) => typeof t === "string").slice(0, 10) : [],
		publishedAt: typeof v.publishedAt === "string" ? v.publishedAt : null,
		prerelease,
		deprecated: deprecated ? clip(v.deprecated, 300) : null,
		incompatible,
		usable: v.bundle !== false && !incompatible && !deprecated && !prerelease,
	};
}

/** The state of an update as the phone reads it, from a host result. */
export function outcomeOf(answer) {
	const r = answer?.result;
	const app = r?.application;
	const error = r?.error ? { code: String(r.error.code ?? "operation-error"), diagnostic: clip(r.error.diagnostic, 300) } : null;
	if (app === "applied" || app === "overridden") return { state: "done", error: null };
	if (app === "restart-required") return { state: "restart-required", restartReason: r.restartReason ?? null, error: null };
	if (answer?.step === "check") return { state: "refused", error };
	if (answer?.restore) {
		const back = answer.restore.application;
		return { state: back === "applied" || back === "restart-required" ? "restored" : "broken", error };
	}
	// A failed removal leaves the old copy in place; a failed install with no reinstall (no HMR) never removed it.
	return { state: answer?.step === "remove" ? "refused" : "failed", error };
}

/**
 * @param {{
 *   manager: () => any, version: () => string, stateDir: string,
 *   allowed: (req) => (true | string), hasHmr?: () => boolean, onProgress?: (listener) => (() => void) | undefined,
 *   fetchManifest?: (registry: string|null, version: string) => Promise<any>, logger?: any, now?: () => number,
 * }} deps
 */
export function createPluginUpdate(deps) {
	const { control } = deps;
	const now = deps.now ?? (() => Date.now());
	const file = join(deps.stateDir, STATE_FILE);
	let running = null;

	const read = () => {
		try {
			const v = JSON.parse(readFileSync(file, "utf8"));
			return v && typeof v === "object" ? v : null;
		} catch {
			return null;
		}
	};
	const write = (record) => {
		try {
			mkdirSync(deps.stateDir, { recursive: true });
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
			renameSync(tmp, file);
			return true;
		} catch (err) {
			deps.logger?.warn?.(`mobile-remote: plugin-update state: ${err?.message ?? err}`);
		}
	};

	// A copy that starts while a record says "running" starts after that update ended (with HMR the update stops the
	// old copy first; without HMR nothing restarts until the user does). Its own version tells how it ended.
	const settleStale = () => {
		const rec = read();
		if (!rec || !["running", "restart-required"].includes(rec.state)) return;
		const mine = deps.version();
		if (rec.boot && rec.boot === control?.boot && mine !== rec.to) return;
		if (mine === rec.to) write({ ...rec, state: "done", error: null, step: null, finishedAt: now() });
		else if (rec.state === "restart-required" && !rec.boot) return;
		else if (mine === rec.from) write({ ...rec, state: "restored", step: null, finishedAt: now(), error: rec.error ?? { code: "update-not-finished", diagnostic: null } });
		else write({ ...rec, state: "failed", step: null, finishedAt: now(), error: { code: "unexpected-version", diagnostic: mine } });
	};
	settleStale();

	const mgr = () => {
		let m;
		try { m = deps.manager(); } catch { m = undefined; }
		if (!m || typeof m.listVersions !== "function" || typeof m.updateBundle !== "function") {
			throw new PluginUpdateError(503, "plugin-update-unavailable", "this computer's DSH cannot update plugins (update DSH, or run the command on the computer)");
		}
		return m;
	};

	const fetchNote = async (registry, version) => {
		if (!deps.fetchManifest) return null;
		try {
			return releaseNoteOf(await deps.fetchManifest(registry, version));
		} catch {
			return null;
		}
	};

	/** The host's list, shaped for the phone. Throws PluginUpdateError. */
	async function list() {
		const m = mgr();
		const installed = deps.version();
		const answer = await m.listVersions(SELF_PACKAGE, {});
		if (answer?.status !== "listed") {
			if (answer?.problem === "not-updatable") throw new PluginUpdateError(409, "not-updatable", clip(answer.reason, 300) ?? undefined);
			throw new PluginUpdateError(502, `registry-${answer?.problem ?? "unknown"}`, clip(answer?.reason, 300) ?? undefined);
		}
		const base = typeof answer.installed === "string" ? answer.installed : installed;
		const versions = (Array.isArray(answer.versions) ? answer.versions : [])
			.filter((v) => v && typeof v.version === "string" && VERSION_RE.test(v.version))
			.map((v) => versionView(v));
		const recommended = recommendedVersion(base, versions);
		const registry = typeof answer.registry === "string" ? answer.registry : null;
		return { installed: base, versions, recommended, registry };
	}

	async function start(version, restart = false, allowed = () => true, clientId) {
		if (running) throw new PluginUpdateError(409, "update-running");
		const m = mgr();
		const listed = await list();
		const target = listed.versions.find((v) => v.version === version);
		if (!target) throw new PluginUpdateError(409, "version-not-listed", "pick a version the computer listed");
		if (!target.usable) throw new PluginUpdateError(409, target.incompatible ? "incompatible-version" : target.deprecated ? "deprecated-version" : "prerelease-version");
		// T-380: the host lists newer versions only; this does not rest on that (a phone never downgrades the plugin).
		if (compareSemver(version, listed.installed) !== 1) throw new PluginUpdateError(409, "not-newer", "pick a version newer than the installed one");
		if (running || control?.owner) throw new PluginUpdateError(409, "update-running");
		if (!allowed()) throw new PluginUpdateError(403, "device-not-allowed");
		const requestId = `phone-${randomUUID()}`;
		const record = { requestId, ...updateReceipt(clientId), from: listed.installed, to: version, boot: control?.boot, state: "running", step: "checking", startedAt: now(), finishedAt: null, error: null };
		if (!write(record)) throw new PluginUpdateError(500, "update-state-unavailable");
		const ownsRecord = () => {
			const saved = read();
			return saved?.requestId === requestId && saved.state === "running";
		};
		if (control) control.owner = requestId;
		running = record;
		const progress = (step) => {
			running = { ...running, step };
			if (!ownsRecord() || !write(running)) throw new Error("update-state-unavailable");
		};
		const off = (() => {
			try {
				return deps.onProgress?.((p) => {
					if (!running || p?.requestId !== requestId || !STEPS.has(p?.step) || !ownsRecord()) return;
					running = { ...running, step: p.step };
					write(running);
				});
			} catch {
				return undefined;
			}
		})();
		// Started after the answer went out: with HMR this call stops this copy before it returns.
		setImmediate(async () => {
			let answer;
			try {
				await waitForIdle(control, allowed, progress);
				if (running.step === "waiting-idle") {
					const fresh = await list();
					if (fresh.installed !== listed.installed || fresh.registry !== listed.registry || !fresh.versions.some((item) => item.usable && item.version === version)) throw new Error("update-offer-changed");
					await waitForIdle(control, allowed, progress);
					progress("checking");
				}
				if (!allowed() || !ownsRecord()) throw new Error("update-aborted");
				answer = await m.updateBundle(SELF_PACKAGE, version, { ...(listed.registry ? { registry: listed.registry } : {}), requestId });
			} catch (err) {
				const code = /^(update-|device-not-allowed)/.test(err?.message) ? err.message : "operation-error";
				answer = { step: "install", result: { application: "failed", error: { code, diagnostic: String(err?.message ?? err) } } };
			}
			try { off?.(); } catch { /* the event bus went away with this copy */ }
			const o = outcomeOf(answer);
			if (restart && o.state === "restart-required" && control?.plan && ownsRecord()) {
				try {
					await requestRestart(control, allowed, progress);
					o.error = { code: "restart-unavailable" };
				} catch (err) { o.error = { code: err.message }; }
			}
			const done = { ...record, ...o, step: null, finishedAt: now() };
			if (ownsRecord()) write(done);
			running = null;
			releaseUpdate(control, requestId);
			deps.logger?.info?.(`mobile-remote: plugin update ${record.from} → ${version}: ${o.state}`);
		});
		return { requestId, from: listed.installed, to: version };
	}

	const status = () => {
		const update = running ?? read();
		if (!update) return { version: deps.version(), update: null };
		const { boot, ...visible } = update;
		return { version: deps.version(), ...(deps.streamEpoch ? { streamEpoch: deps.streamEpoch } : {}), update: visible };
	};

	/**
	 * `over` (owner, 2026-12-24): the computer's own settings page asks through `/relay/plugin-update` with its own
	 * gate (this computer's desktop only, lib/routes/plugin-update.js) in place of the paired-phone rule. Everything
	 * else is the same: a listed version, newer than the installed one, never a prerelease, `confirm: true`.
	 */
	async function handle(req, res, rest, method, over = {}) {
		const allowedOf = over.allowed ?? deps.allowed;
		const authorizeOf = over.authorize ?? deps.authorize;
		try {
			if (rest === "/plugin-update/status") {
				if (method !== "GET" && method !== "HEAD") throw new PluginUpdateError(405, "method-not-allowed");
				const gate = allowedOf(req);
				if (gate !== true) throw new PluginUpdateError(403, gate);
				sendJson(res, 200, { ok: true, ...status() });
				return true;
			}
			if (rest !== "/plugin-update") throw new PluginUpdateError(404, "not-found");
			const gate = allowedOf(req);
			if (gate !== true) throw new PluginUpdateError(403, gate);
			const hmr = deps.hasHmr?.() ?? null;
			if (method === "GET" || method === "HEAD") {
				const l = await list();
				const note = l.recommended ? await fetchNote(l.registry, l.recommended) : null;
				const versions = l.versions.map((v) => (v.version === l.recommended ? { ...v, note } : v));
				sendJson(res, 200, { ok: true, installed: deps.version(), recommended: l.recommended, versions, hmr, running: running !== null, autoRestart: Boolean(control?.plan), ...status() });
				return true;
			}
			if (method === "POST") {
				let body;
				try {
					body = JSON.parse(await readBody(req)) ?? {};
				} catch (err) {
					throw new PluginUpdateError(err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "bad-request");
				}
				if (body.confirm !== true) throw new PluginUpdateError(400, "confirmation-required", "confirm on the phone first");
				if (typeof body.version !== "string" || !VERSION_RE.test(body.version)) throw new PluginUpdateError(400, "bad-request", "version");
				const started = await start(body.version, body.restartIfNeeded === true, authorizeOf?.(req) ?? (() => allowedOf(req) === true), body.clientId);
				sendJson(res, 202, { ok: true, ...started, hmr });
				return true;
			}
			throw new PluginUpdateError(405, "method-not-allowed");
		} catch (err) {
			if (err instanceof PluginUpdateError) sendError(res, err.status, err.code, err.message === err.code ? undefined : err.message);
			else sendError(res, 500, "plugin-update-failed", clip(String(err?.message ?? err), 300));
			return true;
		}
	}

	return { handle, list, start, status, settleStale };
}

/** Reads a version's manifest from the registry the host answered from (npm when it named none), on this computer. */
export async function fetchRegistryManifest(registry, version, { fetchImpl = globalThis.fetch, timeoutMs = NOTE_TIMEOUT_MS } = {}) {
	if (typeof fetchImpl !== "function" || !VERSION_RE.test(version)) return null;
	let base = typeof registry === "string" && /^https?:\/\//.test(registry) ? registry : DEFAULT_REGISTRY;
	// A registry address that carries a login is not used for the note (the update itself still uses it, on the host).
	if (/^https?:\/\/[^/]*@/.test(base)) return null;
	base = base.replace(/\/+$/, "");
	const url = `${base}/${SELF_PACKAGE.replace("/", "%2f")}/${encodeURIComponent(version)}`;
	const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
	if (!res.ok) return null;
	return await res.json();
}
