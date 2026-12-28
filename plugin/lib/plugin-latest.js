/**
 * "A new plugin version is on the computer's update list" (T-226, N-38). This computer reads the plugin's dist-tags
 * from npm and tells the phone whether a newer `latest` exists (never a `beta`: owner rule 2026-12-18); the phone
 * shows one card and a tap goes to the T-189 update (lib/plugin-update.js), where the host's own
 * plugin manager checks the version again and installs it. Nothing here installs, and the phone sends nothing.
 *
 * Route (under /api, feature `plugin-update-notice`, paired phones over encrypted paths only, like T-189):
 *   GET /plugin-update/latest   { ok, installed, latest, beta, available, checkedAt }
 * `available` is the version to offer or null. A registry answer is kept for 6 hours (a failure for 30 minutes), so
 * many phones and reopenings ask npm at most a few times a day; the phone itself asks at most once a day per computer.
 */
import { SELF_PACKAGE } from "./plugin-update.js";

const REGISTRY = "https://registry.npmjs.org";
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/;
const OK_TTL_MS = 6 * 60 * 60 * 1000;
const FAIL_TTL_MS = 30 * 60 * 1000;
const TIMEOUT_MS = 8000;

/** Semver order with prereleases (1.2.0-beta.2 < 1.2.0-beta.10 < 1.2.0); null when either is not a version. */
export function compareSemver(a, b) {
	if (!VERSION_RE.test(a ?? "") || !VERSION_RE.test(b ?? "")) return null;
	const split = (v) => {
		const [core, pre] = [v.split("-")[0], v.includes("-") ? v.slice(v.indexOf("-") + 1) : null];
		return { core: core.split(".").map(Number), pre: pre === null ? null : pre.split(".") };
	};
	const x = split(a), y = split(b);
	for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] < y.core[i] ? -1 : 1;
	if (x.pre === null || y.pre === null) return x.pre === y.pre ? 0 : x.pre === null ? 1 : -1;
	for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
		const p = x.pre[i], q = y.pre[i];
		if (p === undefined) return -1;
		if (q === undefined) return 1;
		if (p === q) continue;
		const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
		if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
		if (pn !== qn) return pn ? -1 : 1;
		return p < q ? -1 : 1;
	}
	return 0;
}

/**
 * The version to offer: `latest` when it is newer, else null. A prerelease is never offered, also not to a computer
 * that runs one: betas are installed by hand on the computer (owner rule 2026-12-18).
 */
export function availableVersion(installed, tags) {
	const v = tags?.latest;
	if (typeof v !== "string" || v.includes("-")) return null;
	return compareSemver(v, installed) === 1 ? v : null;
}

/** Reads the dist-tags from npm on this computer; `{ latest, beta }` with only well-formed versions kept. */
export async function fetchDistTags({ fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
	const url = `${REGISTRY}/-/package/${SELF_PACKAGE.replace("/", "%2f")}/dist-tags`;
	const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
	if (!res.ok) throw new Error(`registry HTTP ${res.status}`);
	const body = await res.json();
	const keep = (v) => (typeof v === "string" && VERSION_RE.test(v) ? v : null);
	return { latest: keep(body?.latest), beta: keep(body?.beta) };
}

/**
 * @param {{ version: () => string, allowed: (req) => (true | string), fetchTags?: () => Promise<{latest, beta}>,
 *   now?: () => number }} deps
 */
export function createPluginLatest(deps) {
	const now = deps.now ?? (() => Date.now());
	const fetchTags = deps.fetchTags ?? (() => fetchDistTags());
	let cache = null; // { at, tags, error }
	let inflight = null;

	async function tags() {
		const t = now();
		if (cache && t - cache.at < (cache.error ? FAIL_TTL_MS : OK_TTL_MS)) {
			if (cache.error) throw cache.error;
			return cache;
		}
		inflight ??= (async () => {
			try {
				cache = { at: now(), tags: await fetchTags(), error: null };
			} catch (err) {
				cache = { at: now(), tags: null, error: Object.assign(new Error("registry-unreachable"), { cause: err }) };
			} finally {
				inflight = null;
			}
			return cache;
		})();
		const c = await inflight;
		if (c.error) throw c.error;
		return c;
	}

	async function check() {
		const installed = deps.version();
		const c = await tags();
		return { installed, latest: c.tags.latest, beta: c.tags.beta, available: availableVersion(installed, c.tags), checkedAt: c.at };
	}

	return { check };
}
