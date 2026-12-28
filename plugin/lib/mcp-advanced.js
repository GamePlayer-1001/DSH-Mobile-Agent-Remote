/**
 * T-404: a DSH server's advanced MCP settings, from the phone: the startup, call and shutdown timeouts, reconnecting
 * after a lost connection, and how its tools are loaded. DSH's own pages do not show them; they live in the server's
 * config (checked on DSH 0.3.0-rc.4, @deepseek-ai/dsh-mcp-manager `ServerEntrySchema`, dsh-mcp-client defaults):
 *
 *   startupTimeoutMs   per start attempt (templates, connection, first tool list)      default 30 000
 *   toolCallTimeoutMs  each tool call                                                 default 60 000
 *   closeTimeoutMs     closing the connection and cleaning up                         default  5 000
 *   reconnect          { enabled, initialDelayMs, maxDelayMs, maxAttempts }           default on, 500, 30 000, 10
 *   toolLoading        "eager" (tools in every list) | "on-demand" (an agent loads them when it needs them)
 *
 * Where a server lives: a Connectors row (`@deepseek-ai/dsh-mcp-manager/server`, `config.serverName`, what DSH 0.3's
 * Connectors tab and this phone add) or an entry of the manager's own `servers`. The host's Connectors service keeps
 * these fields on its saves but has no way to set them, and its Settings service shows only the manager's `servers`;
 * so both are written here through the host's config editor, the same one those services write with: it validates
 * the config with the server's own schema, saves it in the profile, and the manager restarts that server.
 *
 * Values are the computer's (read each time); nothing is written before Save. A save names the revision it read (a
 * digest of the server's whole config): anything changed on the computer in between → `changed-on-disk`, nothing is
 * written. `null` for a field removes it, so the server is back on DSH's default. A copy of the server's config goes
 * to `mcp-backups/` first. Credentials never pass: only these fields are read or sent.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpError, pruneBackups } from "./mcp-config.js";
import { cleanError } from "./mcp-manage.js";

export const MCP_MANAGER_MODULE = "@deepseek-ai/dsh-mcp-manager";
export const MCP_ROW_MODULE = "@deepseek-ai/dsh-mcp-manager/server";
/** DSH 0.3.0-rc.4's own defaults, shown while a field is not set (test/real-host/mcp-advanced.test.mjs checks them). */
export const ADVANCED_DEFAULTS = Object.freeze({
	startupTimeoutMs: 30_000, toolCallTimeoutMs: 60_000, closeTimeoutMs: 5_000, toolLoading: "eager",
	reconnect: Object.freeze({ enabled: true, initialDelayMs: 500, maxDelayMs: 30_000, maxAttempts: 10 }),
});
/** The host's timer ceiling (dsh-timeout `MAX_TIMER_DELAY_MS`). */
const MAX_MS = 2_147_483_647;
const TIMEOUTS = ["startupTimeoutMs", "toolCallTimeoutMs", "closeTimeoutMs"];
const RECONNECT_MS = ["initialDelayMs", "maxDelayMs"];
const TOOL_LOADING = ["eager", "on-demand"];

const plain = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const get = (ctx, name) => { try { return ctx?.get?.(name); } catch { return undefined; } };
const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(",")}]` : plain(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : JSON.stringify(v ?? null));
const revisionOf = (config) => createHash("sha256").update(stable(config)).digest("hex").slice(0, 24);

/** The editor and where [name] lives: `{ ed, kind: "row"|"entry", entry, config }`, or null. */
export function findServer(ctx, name) {
	const ed = get(ctx, "configEditor");
	if (typeof ed?.configuration !== "function") return null;
	let rows = [];
	try { rows = ed.configuration() ?? []; } catch { return null; }
	for (const r of Array.isArray(rows) ? rows : []) {
		const c = r?.entry?.options?.config;
		if (r?.entry?.options?.name === MCP_ROW_MODULE && plain(c) && c.serverName === name) return { ed, kind: "row", entry: r.entry, config: c };
	}
	const manager = (Array.isArray(rows) ? rows : []).find((r) => r?.entry?.options?.name === MCP_MANAGER_MODULE);
	const servers = manager?.entry?.options?.config?.servers;
	if (plain(servers) && Object.hasOwn(servers, name) && plain(servers[name])) return { ed, kind: "entry", entry: manager.entry, config: servers[name] };
	return null;
}

/** Only the advanced fields a config sets (well-formed ones; anything else is the computer's business). */
export function valuesOf(config) {
	const out = {};
	for (const k of TIMEOUTS) if (Number.isSafeInteger(config?.[k])) out[k] = config[k];
	if (TOOL_LOADING.includes(config?.toolLoading)) out.toolLoading = config.toolLoading;
	if (plain(config?.reconnect)) {
		const r = {};
		if (typeof config.reconnect.enabled === "boolean") r.enabled = config.reconnect.enabled;
		for (const k of [...RECONNECT_MS, "maxAttempts"]) if (Number.isSafeInteger(config.reconnect[k])) r[k] = config.reconnect[k];
		out.reconnect = r;
	}
	return out;
}

/** The phone's view of one server, or `{ available: false }` (a host without this, or no such server here). */
export function readAdvanced(ctx, name) {
	const s = findServer(ctx, name);
	if (!s) return { available: false };
	const editable = typeof (s.kind === "row" ? s.ed.editRow : s.ed.edit) === "function";
	return { available: true, editable, values: valuesOf(s.config), defaults: ADVANCED_DEFAULTS, revision: revisionOf(s.config) };
}

const ms = (key, v) => {
	if (v === null) return null;
	if (!Number.isSafeInteger(v) || v < 1 || v > MAX_MS) throw new McpError(400, "out-of-range", `"${key}" must be a whole number of milliseconds from 1 to ${MAX_MS}`);
	return v;
};

/** The server config after [changes] (`null` = back to the default), validated as DSH validates it. */
export function applyChanges(config, changes) {
	if (!plain(changes) || Object.keys(changes).length === 0) throw new McpError(400, "bad-request", "nothing to change");
	const next = { ...config };
	for (const [key, value] of Object.entries(changes)) {
		if (TIMEOUTS.includes(key)) {
			const v = ms(key, value);
			if (v === null) delete next[key];
			else next[key] = v;
		} else if (key === "toolLoading") {
			if (value === null) delete next.toolLoading;
			else if (TOOL_LOADING.includes(value)) next.toolLoading = value;
			else throw new McpError(400, "out-of-range", `"toolLoading" is "eager" or "on-demand"`);
		} else if (key === "reconnect") {
			if (value === null) { delete next.reconnect; continue; }
			if (!plain(value)) throw new McpError(400, "bad-request", "reconnect");
			const r = plain(config.reconnect) ? { ...config.reconnect } : {};
			for (const [k, v] of Object.entries(value)) {
				if (k === "enabled") {
					if (v === null) delete r.enabled;
					else if (typeof v === "boolean") r.enabled = v;
					else throw new McpError(400, "bad-request", "reconnect.enabled");
				} else if (RECONNECT_MS.includes(k)) {
					const n = ms(`reconnect.${k}`, v);
					if (n === null) delete r[k];
					else r[k] = n;
				} else if (k === "maxAttempts") {
					if (v === null) delete r.maxAttempts;
					else if (Number.isSafeInteger(v) && v >= 1) r.maxAttempts = v;
					else throw new McpError(400, "out-of-range", `"reconnect.maxAttempts" is a whole number from 1`);
				} else throw new McpError(400, "unknown-setting", `reconnect.${String(k).slice(0, 40)}`);
			}
			const first = r.initialDelayMs ?? ADVANCED_DEFAULTS.reconnect.initialDelayMs;
			const ceiling = r.maxDelayMs ?? ADVANCED_DEFAULTS.reconnect.maxDelayMs;
			if (first > ceiling) throw new McpError(400, "out-of-range", "the first reconnect delay is longer than the longest");
			if (Object.keys(r).length === 0) delete next.reconnect;
			else next.reconnect = r;
		} else throw new McpError(400, "unknown-setting", String(key).slice(0, 40));
	}
	return next;
}

/**
 * Save [changes] for [name] if its config is still the one at [revision]. Returns `{ backup, view }`.
 * @param {{ ctx: any, backupDir: string, now?: () => number }} o
 */
export async function writeAdvanced({ ctx, backupDir, now = Date.now }, name, { revision, changes }) {
	const s = findServer(ctx, name);
	if (!s) throw new McpError(404, "unknown-server");
	const write = s.kind === "row" ? s.ed.editRow : s.ed.edit;
	if (typeof write !== "function") throw new McpError(503, "config-editor-unavailable");
	if (typeof revision !== "string" || revision !== revisionOf(s.config)) throw new McpError(409, "changed-on-disk", "the server changed on the computer; read it again");
	const next = applyChanges(s.config, changes);
	mkdirSync(backupDir, { recursive: true, mode: 0o700 });
	const backup = `${new Date(now()).toISOString().replace(/[:.]/g, "-")}-dsh-advanced.json`;
	writeFileSync(join(backupDir, backup), JSON.stringify({ name, kind: s.kind, config: s.config }, null, 2), { mode: 0o600 });
	pruneBackups(backupDir);
	const stale = new McpError(409, "changed-on-disk", "the server changed on the computer; read it again");
	try {
		await write.call(s.ed, s.entry, (current) => {
			if (s.kind === "row") {
				if (revisionOf(current) !== revision) throw stale;
				return next;
			}
			const servers = plain(current?.servers) ? current.servers : {};
			if (!plain(servers[name]) || revisionOf(servers[name]) !== revision) throw stale;
			return { ...current, servers: { ...servers, [name]: next } };
		});
	} catch (err) {
		if (err === stale) throw err;
		throw new McpError(422, "host-refused", cleanError(String(err?.message ?? err)) ?? undefined);
	}
	return { backup, view: readAdvanced(ctx, name) };
}
