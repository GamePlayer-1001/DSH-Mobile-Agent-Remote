/**
 * One tap to switch off every third-party plugin on the computer (T-338, D120), for when the computer's DSH
 * misbehaves after a plugin was added. Built on the host's own `pluginManager.setBundleEnabled` /
 * `setPluginEnabled`; it never installs, removes or restarts anything.
 *
 * What counts as third-party (everything else is kept):
 *   - a bundle that is not `official`, is installed by the profile (`availability: 'profile'`), is switched on,
 *     has no `readOnlyReason` and is not this plugin (`@dsh-mobile/mobile-remote`): switching this plugin off would
 *     cut the phone off;
 *   - a plugin entry that is switched on, has no `readOnlyReason`, is not this plugin, does not come from
 *     `@deepseek-ai/*` (DSH's built-in and official modules) and is not a row of any bundle (a bundle row goes with
 *     its bundle: a third-party bundle's rows are switched off with it, an official bundle's rows are kept).
 *
 * Undo (D120): the last bulk action is kept in `<state dir>/host-plugins-bulk.json`, so it survives a restart of DSH
 * until the next bulk action replaces it. Undo switches back on only what this action switched off, and skips an item
 * that is on again (changed by hand since), that is gone, or that the phone switched by hand afterwards (the toggle
 * route calls `forget`). Items that failed are listed apart and can be retried; a retried success joins the same
 * action, so undo covers it too.
 *
 * Every answer carries `restartRequired: true` when a change waits for a restart. T-403: the desktop app can then be
 * restarted from the phone when the user taps it (lib/host-plugins-restart.js, `canRestart` in the preview); the CLI
 * still needs a restart on the computer. `changedAt` says when the record last changed, so the phone can tell a
 * restart since then applied it. When DSH does not start at all the phone cannot help.
 *
 * Routes (under /api; writes need a paired, authenticated phone and `confirm: true`, like the single toggle):
 *   GET  /host-plugins/bulk-off          { ok, candidates: [item], last: record|null }
 *   POST /host-plugins/bulk-off          { confirm, ids: [item.key] } → { ok, record, restartRequired }
 *                                        409 list-changed { candidates } when the computer's list is not the one the
 *                                        phone confirmed (nothing is changed then)
 *   POST /host-plugins/bulk-off/retry    { confirm } → { ok, record, restartRequired } (the failed ones again)
 *   POST /host-plugins/bulk-off/undo     { confirm } → { ok, record, restartRequired }
 * item: { key: "bundle:<name>" | "plugin:<entryId>", kind, id, title, version }
 * record: { id, at, changedAt, off: [item], failed: [item + error], undo: null | { at, restored, skipped, failed } }
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const BULK_STATE_FILE = "host-plugins-bulk.json";
const OFFICIAL_SCOPE = "@deepseek-ai/";
const MAX_ITEMS = 200;

const titleOf = (meta, fallback) => {
	const t = meta?.title;
	if (typeof t === "string" && t) return t.slice(0, 200);
	if (t && typeof t === "object") {
		const out = {};
		for (const [k, v] of Object.entries(t).slice(0, 20)) if (typeof v === "string") out[k] = v.slice(0, 200);
		if (Object.keys(out).length) return out;
	}
	return fallback;
};

/** Whether a host change result switched the item: saved, applied now or after a restart. */
const succeeded = (r) => r && (r.application === "applied" || r.application === "restart-required" || r.application === "overridden");
const errorOf = (r) => ({
	code: String(r?.error?.code ?? (r?.application === "cancelled" ? "cancelled" : "operation-error")),
	diagnostic: typeof r?.error?.diagnostic === "string" ? r.error.diagnostic.slice(0, 300) : null,
});

/**
 * The third-party plugins and bundles that are on now.
 * @param {any[]} plugins listPlugins()
 * @param {any[]} bundles listBundles()
 * @param {(row) => boolean} isSelf
 */
export function thirdPartyItems(plugins, bundles, isSelf) {
	const items = [];
	const bundleRows = new Set();
	const bundleModules = new Set();
	for (const b of bundles ?? []) {
		for (const row of Array.isArray(b?.rows) ? b.rows : []) {
			if (row?.entryId) bundleRows.add(row.entryId);
			if (typeof row?.moduleName === "string") bundleModules.add(row.moduleName);
		}
		if (!b || typeof b.name !== "string" || isSelf(b)) continue;
		if (b.official === true || b.availability !== "profile" || b.enabled !== true || b.readOnlyReason) continue;
		if (b.name.startsWith(OFFICIAL_SCOPE)) continue;
		items.push({ key: `bundle:${b.name}`, kind: "bundle", id: b.name, title: titleOf(b.meta, b.name), version: typeof b.version === "string" ? b.version : null });
	}
	for (const p of plugins ?? []) {
		if (!p || typeof p.entryId !== "string" || isSelf(p)) continue;
		if (p.enabled !== true || p.readOnlyReason || bundleRows.has(p.entryId)) continue;
		const mod = String(p.moduleName ?? "");
		if (!mod || mod.startsWith(OFFICIAL_SCOPE) || bundleModules.has(mod)) continue;
		items.push({ key: `plugin:${p.entryId}`, kind: "plugin", id: p.entryId, title: titleOf(p.meta, mod), version: null });
	}
	return items.slice(0, MAX_ITEMS);
}

/**
 * @param {{ manager: () => any, isSelf: (row) => boolean, stateDir?: string, logger?: any, now?: () => number }} deps
 */
export function createBulkOff({ manager, isSelf, stateDir, logger, now = () => Date.now() }) {
	const file = stateDir ? join(stateDir, BULK_STATE_FILE) : null;
	let memory = null; // when there is no state dir (tests)
	let busy = false;

	const read = () => {
		if (!file) return memory;
		try {
			const v = JSON.parse(readFileSync(file, "utf8"));
			return v && typeof v === "object" && Array.isArray(v.off) ? v : null;
		} catch {
			return null;
		}
	};
	const write = (record) => {
		if (!file) { memory = record; return; }
		try {
			mkdirSync(stateDir, { recursive: true });
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
			renameSync(tmp, file);
		} catch (err) {
			logger?.warn?.(`mobile-remote: bulk plugin state: ${err?.message ?? err}`);
		}
	};

	const lists = async (m) => {
		const plugins = await m.listPlugins();
		const bundles = typeof m.listBundles === "function" ? await m.listBundles() : [];
		return { plugins: Array.isArray(plugins) ? plugins : [], bundles: Array.isArray(bundles) ? bundles : [] };
	};
	const set = async (m, item, enabled) => {
		try {
			const r = item.kind === "bundle" ? await m.setBundleEnabled(item.id, enabled) : await m.setPluginEnabled(item.id, enabled);
			return r ?? { application: "failed" };
		} catch (err) {
			return { application: "failed", error: { code: "operation-error", diagnostic: String(err?.message ?? err) } };
		}
	};
	const restartOf = (r) => r?.application === "restart-required";
	const exclusive = async (fn) => {
		if (busy) {
			const e = new Error("bulk-running");
			e.status = 409;
			throw e;
		}
		busy = true;
		try { return await fn(); } finally { busy = false; }
	};

	async function preview() {
		const m = manager();
		const { plugins, bundles } = await lists(m);
		return { candidates: thirdPartyItems(plugins, bundles, isSelf), last: read() };
	}

	/** Switch everything in `keys` off; refuses (changes nothing) unless they are exactly today's candidates. */
	const switchOff = (keys) => exclusive(async () => {
		const m = manager();
		const { plugins, bundles } = await lists(m);
		const candidates = thirdPartyItems(plugins, bundles, isSelf);
		const want = new Set(keys);
		if (want.size !== candidates.length || candidates.some((c) => !want.has(c.key))) return { changed: candidates };
		const at = now();
		const record = { id: randomUUID(), at, changedAt: at, off: [], failed: [], undo: null };
		let restart = false;
		for (const item of candidates) {
			const r = await set(m, item, false);
			if (succeeded(r)) {
				record.off.push(item);
				restart ||= restartOf(r);
			} else record.failed.push({ ...item, error: errorOf(r) });
		}
		write(record);
		logger?.info?.(`mobile-remote: bulk plugin switch-off: ${record.off.length} off, ${record.failed.length} failed`);
		return { record, restartRequired: restart };
	});

	const retry = () => exclusive(async () => {
		const record = read();
		if (!record || record.undo || !record.failed.length) return { record, restartRequired: false, nothing: true };
		const m = manager();
		const failed = [];
		let restart = false;
		for (const { error: _e, ...item } of record.failed) {
			const r = await set(m, item, false);
			if (succeeded(r)) {
				record.off.push(item);
				restart ||= restartOf(r);
			} else failed.push({ ...item, error: errorOf(r) });
		}
		record.failed = failed;
		record.changedAt = now();
		write(record);
		return { record, restartRequired: restart };
	});

	const undo = () => exclusive(async () => {
		const record = read();
		if (!record || record.undo) return { record, restartRequired: false, nothing: true };
		const m = manager();
		const { plugins, bundles } = await lists(m);
		const restored = [];
		const skipped = [];
		const failed = [];
		let restart = false;
		for (const item of record.off) {
			const now_ = item.kind === "bundle" ? bundles.find((b) => b?.name === item.id) : plugins.find((p) => p?.entryId === item.id);
			if (!now_) { skipped.push({ ...item, reason: "gone" }); continue; }
			if (now_.enabled === true) { skipped.push({ ...item, reason: "changed-since" }); continue; }
			if (item.kind === "bundle" && now_.availability === "missing") { skipped.push({ ...item, reason: "gone" }); continue; }
			const r = await set(m, item, true);
			if (succeeded(r)) {
				restored.push(item);
				restart ||= restartOf(r);
			} else failed.push({ ...item, error: errorOf(r) });
		}
		for (const item of record.handChanged ?? []) skipped.push({ ...item, reason: "changed-since" });
		record.undo = { at: now(), restored, skipped, failed };
		record.changedAt = record.undo.at;
		write(record);
		logger?.info?.(`mobile-remote: bulk plugin undo: ${restored.length} back on, ${skipped.length} skipped, ${failed.length} failed`);
		return { record, restartRequired: restart };
	});

	/** The phone switched one item by hand: the last action's undo leaves it alone from now on. */
	function forget(kind, id) {
		const record = read();
		if (!record || record.undo) return;
		const key = `${kind}:${id}`;
		const hit = record.off.find((i) => i.key === key);
		if (!hit) return;
		record.off = record.off.filter((i) => i.key !== key);
		record.handChanged = [...(record.handChanged ?? []), hit];
		write(record);
	}

	return { preview, switchOff, retry, undo, forget, read };
}
