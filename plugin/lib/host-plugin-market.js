/**
 * The DSH plugin market on the phone (T-339, D118, D120): browse, search, read details and install. This reverses
 * lib/host-plugins.js refusing installs, under the same rules as this plugin's own update from the phone (T-189,
 * lib/plugin-update.js).
 *
 * Host services (0.2.2-rc.5 and later; a host without them gets no market on the phone). DSH 0.2.1-rc.2 has a
 * market service without `readEntryDetail` and a manager whose installBundle has no `expected` check (checked
 * 2026-12-28): an install could not be held to the package the person confirmed, so the phone hides the market there
 * too (`market: false`, 503 plugin-market-unavailable).
 *   ctx.pluginMarket   listIndexes() → [{ url, title?, error? }]; search(url, { text, category, sort, offset, limit })
 *                      → { title, metadata: { categories }, entries, total, nextOffset, fetchedAt }; entry(url, name);
 *                      readEntryDetail(url, name, version, language) → { status: 'found', markdown } | { status: 'none' }
 *   ctx.pluginManager  installBundle(spec, { requestId, registry, expected, approvedBuilds }) → ChangeResult;
 *                      waitForInstall(requestId); cancelInstall(requestId) → { status: cancelled|too-late|not-running };
 *                      progress on the `plugin-manager/install-state` event ({ requestId, phase }).
 *
 * Threat reasoning. Installing runs a third party's code in-process on the computer, outside the workspace sandbox,
 * with the user's rights: it is as strong as a remote shell. So:
 *   - Who may ask: only a paired phone over an encrypted path (relay, encrypted LAN, P2P), like the terminal and the
 *     self-update (`phoneOnly`). A plain path, a token alone, a browser or another computer gets details only and a
 *     refusal (403 encrypted-only). Reading the market changes nothing and is allowed to any authenticated client.
 *   - What may be installed: the phone never sends a package spec, a registry or a URL. It names an index the host
 *     already has configured, a package name and a version; the install spec and registry come from the host's own
 *     listing of that index (`version.install`), and `expected: { name, version }` makes the host undo an install that
 *     brought anything else. A version must be listed and compatible with the running DSH (or exempted by the user on
 *     the computer).
 *   - Informed consent: the phone unlocks (Face ID / screen lock) and shows a confirmation naming the plugin, the
 *     version and the publisher (the index entry's `author`). An entry without a publisher cannot be installed. The
 *     phone sends back the name, version and publisher it showed; the computer reads the entry again just before it
 *     starts, and if the version is no longer listed or the publisher changed (an index that was swapped between
 *     confirm and install), it refuses with 409 `entry-changed` and the phone asks again.
 *   - Install scripts: pnpm keeps dependency build scripts pending until they are approved. The first attempt never
 *     approves any. When the host reports `pendingBuilds`, the install ends as `needs-build-approval` with the list;
 *     only a second, explicit confirmation on the phone that names every one of them may send `approvedBuilds`, and
 *     the computer accepts only names from that same list for the same package and version. Otherwise the install
 *     stays refused.
 *   - One at a time: a second install while one runs is refused (409 install-running), never queued. Browsing goes on.
 *     The phone sees progress and may cancel (the host restores its files).
 *   - Nothing here removes a third-party package or edits the index list.
 *
 * Routes (under /api, feature `host-plugins`, answered from lib/host-plugins.js):
 *   GET  /host-plugins/market                      { ok, indexes: [{ url, title, error }], canInstall, install }
 *   GET  /host-plugins/market/search?index&q&category&offset&limit
 *                                                  { ok, index, title, categories, entries, total, nextOffset }
 *   GET  /host-plugins/market/detail?index&name&lang
 *                                                  { ok, entry, detail: markdown|null, canInstall, install }
 *   POST /host-plugins/market/install              { index, name, version, publisher, confirm: true,
 *                                                    approvedBuilds?: [...] } → 202 { ok, install }
 *   GET  /host-plugins/market/install              { ok, install: state|null }
 *   POST /host-plugins/market/install/cancel       { ok, status }
 * `canInstall` is true, or the refusal code (encrypted-only, device-not-allowed).
 * install state: { requestId, index, name, version, publisher, state: running|done|restart-required|failed|cancelled|
 *   needs-build-approval, phase, pendingBuilds, error, startedAt, finishedAt }
 */
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeState } from "./proactive.js";
import { SELF_PACKAGE } from "./plugin-update.js";
import { releaseUpdate, requestRestart, updateReceipt, waitForIdle } from "./update-control.js";
import { readBody, sendError, sendJson } from "./http-util.js";

const NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]{0,100}\/)?[a-z0-9][a-z0-9._~-]{0,213}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?(?:\+[0-9A-Za-z.-]{1,40})?$/;
const LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/;
const BUILD_RE = /^[@A-Za-z0-9._/~+-]{1,240}$/;
const DETAIL_MAX = 20000;
const PAGE_MAX = 50;

export class MarketError extends Error {
	constructor(status, code, message) {
		super(message ?? code);
		this.status = status;
		this.code = code;
	}
}

const clip = (s, n = 500) => (typeof s === "string" ? s.slice(0, n) : null);
const text = (t, n = 500) => {
	if (typeof t === "string") return t.slice(0, n);
	if (t && typeof t === "object") {
		const out = {};
		for (const [k, v] of Object.entries(t).slice(0, 20)) if (typeof v === "string") out[k] = v.slice(0, n);
		return Object.keys(out).length ? out : null;
	}
	return null;
};
const usable = (v) => v?.compatibility?.compatible === true || v?.compatibility?.exempted === true;
const publisherOf = (entry) => (typeof entry?.author === "string" && entry.author.trim() ? entry.author.trim().slice(0, 200) : null);

/** What the phone sees of one market entry. The install spec and registry stay on the computer. */
export function entryView(e, { versions = false } = {}) {
	const def = typeof e.defaultVersion === "string" ? e.defaultVersion : null;
	const list = Array.isArray(e.versions) ? e.versions : [];
	const view = {
		name: String(e.name),
		title: text(e.title, 200),
		description: text(e.description, 600),
		publisher: publisherOf(e),
		category: typeof e.metadata?.category === "string" ? e.metadata.category : null,
		icon: typeof e.icon === "string" && /^https:\/\//.test(e.icon) && e.icon.length < 2000 ? e.icon : null,
		homepage: typeof e.homepage === "string" && /^https?:\/\//.test(e.homepage) ? e.homepage.slice(0, 500) : null,
		version: def ?? (typeof list[0]?.version === "string" ? list[0].version : null),
		installable: def !== null,
		installation: typeof e.installation?.status === "string" ? e.installation.status : "not-installed",
		installedVersion: typeof e.installation?.installedVersion === "string" ? e.installation.installedVersion : null,
	};
	if (versions) {
		view.versions = list.slice(0, 30).filter((v) => typeof v?.version === "string").map((v) => ({
			version: v.version,
			publishedAt: Number.isFinite(v.publishTimestamp) ? v.publishTimestamp * 1000 : null,
			compatible: usable(v),
			source: v.source?.type === "git" ? "git" : "npm",
		}));
	}
	return view;
}

/** The state of an install as the phone reads it, from the host's ChangeResult. */
export function settleOf(r) {
	const app = r?.application;
	const error = r?.error ? { code: String(r.error.code ?? "operation-error"), diagnostic: clip(r.error.diagnostic, 300) } : null;
	if (app === "applied" || app === "overridden") return { state: "done", error: null };
	if (app === "restart-required") return { state: "restart-required", restartReason: r.restartReason ?? null, error: null };
	if (app === "cancelled") return { state: "cancelled", error: null };
	const pending = Array.isArray(r?.pendingBuilds) ? r.pendingBuilds.filter((b) => typeof b === "string" && BUILD_RE.test(b)).slice(0, 50) : [];
	if (pending.length) return { state: "needs-build-approval", pendingBuilds: pending, error };
	return { state: "failed", error };
}

/**
 * @param {{
 *   market: () => any, manager: () => any, allowed: (req) => (true | string), onProgress?: (listener) => (() => void) | undefined,
 *   logger?: any, now?: () => number,
 * }} deps
 */
export function createPluginMarket(deps) {
	const now = deps.now ?? (() => Date.now());
	let install = null; // the running or last install
	const { control } = deps;
	const file = deps.stateDir && join(deps.stateDir, "market-restart.json");
	let restoring;
	let firstProbe;
	async function restore() {
		if (!file || install || !control) return;
		try {
			const saved = JSON.parse(readFileSync(file, "utf8"));
			if (!saved?.requestId || saved.boot === control.boot || now() - saved.at > 7200000) return;
			firstProbe ??= now();
			const bundles = await deps.manager().listBundles();
			const ok = bundles.some((bundle) => bundle.name === saved.name && bundle.version === saved.version && (saved.update ? bundle.installed : bundle.enabled) && !bundle.error && bundle.availability !== "missing");
			if (install || (!ok && now() - firstProbe < 30000)) return;
			install = { requestId: saved.requestId, ...updateReceipt(saved.clientId), name: saved.name, version: saved.version, restarted: true, state: ok ? "done" : "failed", error: ok ? null : { code: "unexpected-version" }, finishedAt: now() };
			if (JSON.parse(readFileSync(file, "utf8")).requestId === saved.requestId) unlinkSync(file);
		} catch { return; }
	}

	const get = (fn) => {
		try { return fn(); } catch { return undefined; }
	};
	const svc = () => {
		const m = get(deps.market);
		return m && typeof m.listIndexes === "function" && typeof m.search === "function" ? m : undefined;
	};
	const mgr = () => {
		const m = get(deps.manager);
		return m && typeof m.installBundle === "function" && typeof m.waitForInstall === "function" && typeof m.cancelInstall === "function" ? m : undefined;
	};
	/** Browse, details and install all present: otherwise the phone hides the market. */
	const available = () => svc() !== undefined && typeof svc()?.readEntryDetail === "function" && mgr() !== undefined;
	const need = () => {
		const s = svc();
		if (!s || !available()) throw new MarketError(503, "plugin-market-unavailable", "this computer's DSH has no plugin market (DSH 0.3 or later)");
		return s;
	};
	const gate = (req) => {
		try { return deps.allowed(req); } catch { return "encrypted-only"; }
	};
	const indexes = (s) => (Array.isArray(s.listIndexes()) ? s.listIndexes() : []).filter((i) => typeof i?.url === "string");
	/** The configured index the phone named, or the first usable one. */
	const pickIndex = (s, url) => {
		const all = indexes(s);
		if (url) {
			const hit = all.find((i) => i.url === url);
			if (!hit) throw new MarketError(404, "unknown-index");
			return hit.url;
		}
		const first = all.find((i) => !i.error) ?? all[0];
		if (!first) throw new MarketError(404, "no-index", "no plugin market is set up on the computer");
		return first.url;
	};
	const hostError = (err) => {
		if (err instanceof MarketError) return err;
		const code = String(err?.code ?? err?.name ?? "");
		if (code.includes("unknown-plugin")) return new MarketError(404, "unknown-plugin");
		if (code.includes("unknown-index")) return new MarketError(404, "unknown-index");
		if (code.includes("invalid-query")) return new MarketError(400, "bad-request");
		return new MarketError(502, "market-unreachable", clip(String(err?.message ?? err), 300) ?? undefined);
	};
	const installView = () => (install ? { ...install, ...(deps.streamEpoch ? { streamEpoch: deps.streamEpoch } : {}) } : null);

	async function overview(req) {
		const s = need();
		return {
			indexes: indexes(s).slice(0, 20).map((i) => ({ url: i.url, title: text(i.title, 200), error: clip(i.error, 300) })),
			canInstall: gate(req),
			install: installView(),
		};
	}

	async function search(params) {
		const s = need();
		const index = pickIndex(s, params.get("index"));
		const q = (params.get("q") ?? "").slice(0, 200);
		const category = params.get("category");
		const offset = Math.max(0, Math.min(10000, Number.parseInt(params.get("offset") ?? "0", 10) || 0));
		const limit = Math.max(1, Math.min(PAGE_MAX, Number.parseInt(params.get("limit") ?? "30", 10) || 30));
		let page;
		try {
			page = await s.search(index, {
				...(q.trim() ? { text: q } : {}),
				...(category && category.length <= 100 ? { category } : {}),
				sort: { kind: q.trim() ? "relevance" : "index" },
				offset,
				limit,
			});
		} catch (err) {
			throw hostError(err);
		}
		const categories = {};
		for (const [id, d] of Object.entries(page?.metadata?.categories ?? {}).slice(0, 50)) categories[id] = text(d?.title, 100);
		return {
			index,
			title: text(page?.title, 200),
			categories,
			entries: (Array.isArray(page?.entries) ? page.entries : []).filter((e) => typeof e?.name === "string").map((e) => entryView(e)),
			total: Number.isFinite(page?.total) ? page.total : 0,
			nextOffset: Number.isFinite(page?.nextOffset) ? page.nextOffset : null,
		};
	}

	const readEntry = async (s, index, name) => {
		let e;
		try {
			e = typeof s.entry === "function" ? await s.entry(index, name) : (await s.search(index, { text: name, sort: { kind: "relevance" }, offset: 0, limit: 20 }))?.entries?.find((x) => x?.name === name);
		} catch (err) {
			throw hostError(err);
		}
		if (!e || e.name !== name) throw new MarketError(404, "unknown-plugin");
		return e;
	};

	async function detail(req, params) {
		const s = need();
		const index = pickIndex(s, params.get("index"));
		const name = params.get("name") ?? "";
		if (!NAME_RE.test(name)) throw new MarketError(400, "bad-request", "name");
		const lang = LANG_RE.test(params.get("lang") ?? "") ? params.get("lang") : "en";
		const e = await readEntry(s, index, name);
		const view = entryView(e, { versions: true });
		let markdown = null;
		let detailError = null;
		if (view.version) {
			try {
				const d = await s.readEntryDetail(index, name, view.version, lang);
				if (d?.status === "found" && typeof d.markdown === "string") markdown = d.markdown.slice(0, DETAIL_MAX);
			} catch (err) {
				detailError = hostError(err).code;
			}
		}
		return { index, entry: view, detail: markdown, detailError, canInstall: gate(req), autoRestart: Boolean(control?.plan), install: installView() };
	}

	/** Checks everything, then starts the install in the background. */
	async function start(req, body) {
		const allowed = gate(req);
		if (allowed !== true) throw new MarketError(403, allowed, "installing needs a paired phone over an encrypted path");
		if (body?.confirm !== true) throw new MarketError(400, "confirmation-required", "confirm on the phone first");
		const s = need();
		const m = mgr();
		const { name, version, publisher } = body;
		if (typeof name !== "string" || !NAME_RE.test(name) || typeof version !== "string" || !VERSION_RE.test(version) || typeof publisher !== "string" || !publisher.trim()) {
			throw new MarketError(400, "bad-request", "name, version and publisher as the phone showed them");
		}
		let approvedBuilds;
		if (body.approvedBuilds !== undefined) {
			const asked = install && install.state === "needs-build-approval" && install.name === name && install.version === version ? install.pendingBuilds : null;
			if (!Array.isArray(body.approvedBuilds) || !body.approvedBuilds.length || !asked) throw new MarketError(400, "builds-not-pending", "approve only the install scripts the computer listed");
			if (body.approvedBuilds.some((b) => typeof b !== "string" || !asked.includes(b))) throw new MarketError(400, "builds-not-pending", "approve only the install scripts the computer listed");
			approvedBuilds = [...new Set(body.approvedBuilds)];
		}
		if (install?.state === "running") throw new MarketError(409, "install-running", install.name);
		const index = pickIndex(s, typeof body.index === "string" ? body.index : null);
		// Read the entry again now: what the phone confirmed must still be what the index lists.
		const e = await readEntry(s, index, name);
		const current = publisherOf(e);
		if (!current) throw new MarketError(409, "no-publisher", "the market names no publisher for this plugin");
		const v = (Array.isArray(e.versions) ? e.versions : []).find((x) => x?.version === version);
		if (current !== publisher.trim() || !v) {
			const err = new MarketError(409, "entry-changed", "the plugin changed after you confirmed; check it again");
			err.entry = entryView(e, { versions: true });
			throw err;
		}
		if (!usable(v)) throw new MarketError(409, "incompatible-version", "this version does not run on this computer's DSH");
		const spec = typeof v.install?.spec === "string" ? v.install.spec : null;
		if (!spec || name === SELF_PACKAGE) throw new MarketError(409, "not-installable");
		const update = e.installation?.status === "update-available";
		if (update) {
			if (typeof body.installedVersion !== "string" || body.installedVersion !== e.installation.installedVersion || version !== e.defaultVersion) throw new MarketError(409, "entry-changed");
			if (typeof m.updateBundle !== "function" || version.includes("-") || approvedBuilds || (v.source?.type === "git" && !v.update)) throw new MarketError(409, "not-installable");
		} else if (body.installedVersion != null || (e.installation && e.installation.status !== "not-installed")) throw new MarketError(409, "entry-changed");
		if (install?.state === "running") throw new MarketError(409, "install-running", install.name);
		const requestId = `phone-${randomUUID()}`;
		if (control?.owner) throw new MarketError(409, "install-running");
		const authorized = deps.authorize?.(req) ?? (() => gate(req) === true);
		if (!authorized()) throw new MarketError(403, "device-not-allowed");
		if (control) control.owner = requestId;
		install = { requestId, ...updateReceipt(body.clientId), index, name, version, publisher: current, state: "running", phase: "starting", pendingBuilds: [], approvedBuilds: approvedBuilds ?? [], error: null, startedAt: now(), finishedAt: null };
		const mine = install;
		const off = (() => {
			try {
				return deps.onProgress?.((p) => {
					if (install !== mine || p?.requestId !== requestId || install.state !== "running") return;
					if (typeof p.phase === "string") mine.phase = p.phase;
				});
			} catch {
				return undefined;
			}
		})();
		const options = {
			requestId,
			enabled: true,
			expected: { name, version },
			...(typeof v.install?.registry === "string" ? { registry: v.install.registry } : {}),
			...(approvedBuilds ? { approvedBuilds } : {}),
		};
		setImmediate(async () => {
			let result;
			const progress = (phase) => { mine.phase = phase; };
			try {
				const allowed = () => authorized() && mine.phase !== "cancelling";
				await waitForIdle(control, allowed, progress);
				if (mine.phase === "waiting-idle") {
					const fresh = await readEntry(s, index, name);
					const target = fresh.versions?.find((item) => item.version === version);
					if (!usable(target) || publisherOf(fresh) !== current || target.install?.spec !== spec ||
						target.install?.registry !== options.registry || fresh.installation?.status !== e.installation?.status ||
						(update && (fresh.installation.installedVersion !== body.installedVersion || fresh.defaultVersion !== version))) throw new Error("entry-changed");
					if (!allowed()) throw new Error("device-not-allowed");
					await waitForIdle(control, allowed, progress);
				}
				progress("installing");
				try {
					if (update) {
						const answer = await m.updateBundle(name, version, {
							requestId,
							...(options.registry ? { registry: options.registry } : {}),
							...(v.update ? { spec } : {}),
						});
						result = { ...answer.result, pendingBuilds: [] };
					} else result = await m.installBundle(spec, options);
				} catch (err) {
					if (!update) {
						try { result = await m.waitForInstall(requestId); } catch { result = null; }
					}
					if (!result) result = { application: "failed", error: { code: "operation-error", diagnostic: String(err?.message ?? err) } };
				}
				if (result?.application === "restart-required" && body.restartIfNeeded === true && control?.plan && file) {
					writeState(file, { boot: control.boot, requestId, clientId: mine.clientId, name, version, update, at: now() });
					await requestRestart(control, allowed, progress);
				}
			} catch (err) {
				result ??= mine.phase === "cancelling" ? { application: "cancelled" } : { application: "failed", error: { code: err.message } };
			} finally {
				releaseUpdate(control, requestId);
			}
			try { off?.(); } catch { /* ignore */ }
			Object.assign(mine, { pendingBuilds: [], ...settleOf(result), phase: null, finishedAt: now() });
			deps.logger?.info?.(`mobile-remote: phone install ${name}@${version}: ${mine.state}`);
		});
		return installView();
	}

	async function cancel(req) {
		const allowed = gate(req);
		if (allowed !== true) throw new MarketError(403, allowed);
		const m = mgr();
		if (!m) throw new MarketError(503, "plugin-market-unavailable");
		if (install?.state !== "running") return { status: "not-running" };
		if (install.phase === "restarting") return { status: "not-running" };
		if (install.phase === "waiting-idle") {
			install.phase = "cancelling";
			return { status: "cancelling" };
		}
		install.phase = "cancelling";
		const r = await m.cancelInstall(install.requestId);
		return { status: typeof r?.status === "string" ? r.status : "not-running" };
	}

	async function handle(req, res, rest, method, url) {
		try {
			const params = url?.searchParams ?? new URLSearchParams();
			if (!install && (method === "GET" || method === "HEAD")) await (restoring ??= restore().finally(() => { restoring = null; }));
			if (rest === "/host-plugins/market") {
				if (method !== "GET" && method !== "HEAD") throw new MarketError(405, "method-not-allowed");
				sendJson(res, 200, { ok: true, ...(await overview(req)) });
				return true;
			}
			if (rest === "/host-plugins/market/search") {
				if (method !== "GET" && method !== "HEAD") throw new MarketError(405, "method-not-allowed");
				sendJson(res, 200, { ok: true, ...(await search(params)) });
				return true;
			}
			if (rest === "/host-plugins/market/detail") {
				if (method !== "GET" && method !== "HEAD") throw new MarketError(405, "method-not-allowed");
				sendJson(res, 200, { ok: true, ...(await detail(req, params)) });
				return true;
			}
			if (rest === "/host-plugins/market/install" && (method === "GET" || method === "HEAD")) {
				sendJson(res, 200, { ok: true, install: installView() });
				return true;
			}
			if (rest === "/host-plugins/market/install" || rest === "/host-plugins/market/install/cancel") {
				if (method !== "POST") throw new MarketError(405, "method-not-allowed");
				let body;
				try {
					body = JSON.parse(await readBody(req)) ?? {};
				} catch (err) {
					throw new MarketError(err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "bad-request");
				}
				if (rest.endsWith("/cancel")) sendJson(res, 200, { ok: true, ...(await cancel(req)) });
				else sendJson(res, 202, { ok: true, install: await start(req, body) });
				return true;
			}
			throw new MarketError(404, "not-found");
		} catch (err) {
			const e = hostError(err);
			if (e.entry) sendJson(res, e.status, { ok: false, error: e.code, message: e.message, entry: e.entry });
			else sendError(res, e.status, e.code, e.message === e.code ? undefined : e.message);
			return true;
		}
	}

	return { handle, available, state: installView };
}
