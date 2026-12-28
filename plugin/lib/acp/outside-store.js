/**
 * The outside connections of the Agent Hub (T-317, D115): on/off, the loopback port, and one record per connection
 * (id, name, access level, the SHA-256 of its token). Kept in `<acp dir>/outside.json`, mode 0600, written
 * atomically. Shared by the plugin (lib/acp/outside.js, which serves the endpoint) and the command line
 * (`dsh-mobile-agents outside …`, lib/acp/cli.js), which is how it is turned on and how connections are added:
 * at the computer, never from the phone. The phone may only list and cut (lib/acp/outside.js).
 *
 * The token itself is shown once, when the connection is added, and never stored: only its hash. A connection's
 * level is fixed when it is added; nothing changes it afterwards (to get another level, cut it and add a new one).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const OUTSIDE_FILE = "outside.json";
export const MCP_PATH = "/mcp";
/** The three levels, lowest first: each allows everything the ones before it allow. */
export const LEVELS = Object.freeze(["read", "send", "start"]);
export const DEFAULT_PORT = 47317;
export const MAX_CONNECTIONS = 20;
const TOKEN = /^dshx_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;

export const levelAllows = (have, need) => LEVELS.indexOf(have) >= 0 && LEVELS.indexOf(have) >= LEVELS.indexOf(need);
const hashOf = (token) => createHash("sha256").update(token).digest("hex");
const cleanName = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
const validPort = (p) => Number.isInteger(p) && p >= 0 && p <= 65535;

function stamp(file) {
	try {
		const st = statSync(file);
		return `${st.ino}:${st.size}:${st.mtimeMs}`;
	} catch {
		return "none";
	}
}

export class OutsideStore {
	constructor({ dir, now = Date.now } = {}) {
		this.file = join(dir, OUTSIDE_FILE);
		this.dir = dir;
		this.now = now;
		this.seen = null;
		this.data = { enabled: false, port: DEFAULT_PORT, connections: [] };
		this.refresh();
	}

	/** Re-read the file if it changed since the last read (the command line writes it). True when it changed. */
	refresh() {
		const s = stamp(this.file);
		if (s === this.seen) return false;
		this.seen = s;
		let raw = null;
		try {
			raw = JSON.parse(readFileSync(this.file, "utf8"));
		} catch {
			raw = null; // missing or unreadable: off, no connections (safe default)
		}
		const ok = raw?.v === 1;
		const connections = ok && Array.isArray(raw.connections) ? raw.connections.filter((c) => typeof c?.id === "string" && /^[0-9a-f]{12}$/.test(c.id) && LEVELS.includes(c.level) && typeof c.hash === "string" && /^[0-9a-f]{64}$/.test(c.hash)).map((c) => ({ id: c.id, name: cleanName(c.name) || c.id, level: c.level, hash: c.hash, createdAt: Number(c.createdAt) || 0 })) : [];
		this.data = { enabled: ok && raw.enabled === true, port: ok && validPort(raw.port) ? raw.port : DEFAULT_PORT, connections };
		return true;
	}

	get enabled() {
		return this.data.enabled;
	}
	get port() {
		return this.data.port;
	}
	list() {
		return this.data.connections.map(({ hash, ...c }) => c);
	}

	#save() {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		const tmp = `${this.file}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify({ v: 1, ...this.data }, null, 1)}\n`, { mode: 0o600 });
		renameSync(tmp, this.file);
		this.seen = stamp(this.file);
	}

	setEnabled(enabled, port) {
		this.refresh();
		if (port !== undefined) {
			if (!validPort(port)) throw Object.assign(new Error("port must be 0-65535"), { code: "bad-port" });
			this.data.port = port;
		}
		this.data.enabled = enabled === true;
		this.#save();
		return this.data.enabled;
	}

	/** Adds a connection; answers its record and the token (shown once). */
	add(name, level) {
		this.refresh();
		if (!LEVELS.includes(level)) throw Object.assign(new Error(`level must be one of ${LEVELS.join(", ")}`), { code: "bad-level" });
		if (this.data.connections.length >= MAX_CONNECTIONS) throw Object.assign(new Error(`at most ${MAX_CONNECTIONS} connections`), { code: "too-many" });
		const id = randomBytes(6).toString("hex");
		const token = `dshx_${id}_${randomBytes(32).toString("base64url")}`;
		const rec = { id, name: cleanName(name) || id, level, hash: hashOf(token), createdAt: this.now() };
		this.data.connections.push(rec);
		this.#save();
		const { hash, ...shown } = rec;
		return { connection: shown, token };
	}

	/** Removes a connection; its token stops working at once (the plugin re-reads before every request). */
	cut(id) {
		this.refresh();
		const before = this.data.connections.length;
		this.data.connections = this.data.connections.filter((c) => c.id !== id);
		if (this.data.connections.length === before) return false;
		this.#save();
		return true;
	}

	/** The connection a token belongs to, or null. Constant-time on the hash. */
	match(token) {
		const m = TOKEN.exec(String(token ?? ""));
		if (!m) return null;
		const c = this.data.connections.find((x) => x.id === m[1]);
		if (!c) return null;
		const a = Buffer.from(hashOf(token), "hex");
		const b = Buffer.from(c.hash, "hex");
		return a.length === b.length && timingSafeEqual(a, b) ? { id: c.id, name: c.name, level: c.level } : null;
	}

	has(id) {
		return this.data.connections.some((c) => c.id === id);
	}
}
