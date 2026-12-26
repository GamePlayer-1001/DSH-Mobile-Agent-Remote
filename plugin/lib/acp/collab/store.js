/**
 * 协同 (T-390, H1): where a group lives on this computer (design §2, owner Q1 2026-12-23). The phone stores none of
 * it: it holds an index in memory and asks for pages of messages.
 *
 *   <acp dir>/groups/<uuid>/group.json   the seats, the host, the limits, `archived` (written atomically)
 *   <acp dir>/groups/<uuid>/log.jsonl    the messages, one per line, appended only
 *
 * Folders 0700, files 0600. Only what was said goes in the log (users' words, the seats' answers, the computer's
 * notices); tool calls and thinking stay in each seat's own session. A group.json that is damaged, too big or of
 * another shape is skipped (the plugin starts anyway); a damaged log line is skipped. A group takes at most
 * MAX_MESSAGES messages or MAX_LOG_BYTES; past that `append` refuses (`group-full`) and the phone says to start a new one.
 */
import { appendFileSync, chmodSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_MESSAGES = 5000;
export const MAX_LOG_BYTES = 8 * 1024 * 1024;
export const MAX_GROUP_BYTES = 256 * 1024;
export const MAX_TEXT = 20_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const GROUP_ID = /^acp:dsh:group-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
export const uuidOfGroup = (id) => GROUP_ID.exec(String(id ?? ""))?.[1] ?? null;
export const groupIdOf = (uuid) => `acp:dsh:group-${uuid}`;

const chmod = (p, m) => {
	try {
		chmodSync(p, m);
	} catch {
		/* Windows */
	}
};

/** A group.json as written by `write`, or null. Unknown fields are dropped. */
function groupOf(raw) {
	if (!raw || raw.v !== 1 || !uuidOfGroup(raw.id) || !Array.isArray(raw.seats) || !raw.seats.length || typeof raw.hostSeat !== "string") return null;
	const seats = raw.seats.slice(0, 16).filter((s) => s && typeof s.seatId === "string" && typeof s.agentId === "string" && typeof s.name === "string");
	if (!seats.some((s) => s.seatId === raw.hostSeat)) return null;
	return {
		v: 1, id: raw.id, title: typeof raw.title === "string" ? raw.title.slice(0, 200) : "", createdAt: Number(raw.createdAt) || 0, updatedAt: Number(raw.updatedAt) || 0,
		folder: typeof raw.folder === "string" ? raw.folder : null, deviceId: typeof raw.deviceId === "string" ? raw.deviceId : null,
		hostSeat: raw.hostSeat, archived: raw.archived === true, migrated: raw.migrated === true,
		budget: raw.budget && typeof raw.budget === "object" ? { ...raw.budget } : {},
		seats: seats.map((s) => ({
			seatId: s.seatId, agentId: s.agentId, name: s.name.slice(0, 80),
			permission: { level: typeof s.permission?.level === "string" ? s.permission.level : "read-only" },
			model: typeof s.model === "string" ? s.model : null, sessionId: typeof s.sessionId === "string" ? s.sessionId : null,
			cwd: typeof s.cwd === "string" ? s.cwd : null, cursor: Number.isSafeInteger(s.cursor) ? s.cursor : 0, joined: s.joined === true,
		})),
		asks: Array.isArray(raw.asks) ? raw.asks.filter((a) => a && typeof a.id === "string" && typeof a.text === "string").slice(-50) : [],
		// H2 (./work.js): the host's proposed task tables and the run on the board. Shapes are checked where they are used.
		plans: Array.isArray(raw.plans) ? raw.plans.filter((p) => p && typeof p.id === "string" && Array.isArray(p.tasks)).slice(-5) : [],
		work: raw.work && typeof raw.work === "object" && Array.isArray(raw.work.board) ? raw.work : null,
	};
}

export function createGroupStore(dir) {
	const folderOf = (id) => {
		const uuid = uuidOfGroup(id);
		return uuid ? join(dir, uuid) : null;
	};
	const ensure = (folder) => {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmod(dir, 0o700);
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		chmod(folder, 0o700);
	};
	return {
		dir,
		/** Every readable group, newest first. */
		list() {
			let names = [];
			try {
				names = readdirSync(dir);
			} catch {
				return [];
			}
			const out = [];
			for (const name of names) {
				if (!UUID.test(name)) continue;
				const g = this.read(groupIdOf(name));
				if (g) out.push(g);
			}
			return out.sort((a, b) => b.updatedAt - a.updatedAt);
		},
		read(id) {
			const folder = folderOf(id);
			if (!folder) return null;
			try {
				const file = join(folder, "group.json");
				if (statSync(file).size > MAX_GROUP_BYTES) return null;
				return groupOf(JSON.parse(readFileSync(file, "utf8")));
			} catch {
				return null;
			}
		},
		/** Atomic. Throws when it cannot write (the caller answers 500). */
		write(group) {
			const folder = folderOf(group.id);
			if (!folder) throw Object.assign(new Error("bad group id"), { code: "bad-request", status: 400 });
			const text = `${JSON.stringify(group)}\n`;
			if (Buffer.byteLength(text) > MAX_GROUP_BYTES) throw Object.assign(new Error("group too big"), { code: "group-full", status: 409 });
			ensure(folder);
			const file = join(folder, "group.json");
			const tmp = `${file}.${process.pid}.tmp`;
			try {
				writeFileSync(tmp, text, { mode: 0o600 });
				renameSync(tmp, file);
				chmod(file, 0o600);
			} catch (err) {
				try { rmSync(tmp, { force: true }); } catch {}
				throw err;
			}
		},
		/** The messages, oldest first. A damaged line is skipped. */
		readLog(id) {
			const folder = folderOf(id);
			if (!folder) return [];
			let text = "";
			try {
				const file = join(folder, "log.jsonl");
				if (statSync(file).size > MAX_LOG_BYTES + 64 * 1024) return [];
				text = readFileSync(file, "utf8");
			} catch {
				return [];
			}
			const out = [];
			for (const line of text.split("\n")) {
				if (!line) continue;
				try {
					const m = JSON.parse(line);
					if (Number.isSafeInteger(m?.seq) && typeof m.from === "string" && typeof m.text === "string") out.push(m);
				} catch {
					/* a torn last line after a crash */
				}
			}
			return out;
		},
		/** Appends one message (already given its `seq`). `count`: the messages already there. */
		append(id, message, count) {
			const folder = folderOf(id);
			if (!folder) throw Object.assign(new Error("bad group id"), { code: "bad-request", status: 400 });
			if (count >= MAX_MESSAGES) throw Object.assign(new Error("group full"), { code: "group-full", status: 409 });
			ensure(folder);
			const file = join(folder, "log.jsonl");
			const line = `${JSON.stringify(message)}\n`;
			const fd = openSync(file, "a", 0o600);
			try {
				if (fstatSync(fd).size + Buffer.byteLength(line) > MAX_LOG_BYTES) throw Object.assign(new Error("group full"), { code: "group-full", status: 409 });
				appendFileSync(fd, line);
			} finally {
				closeSync(fd);
			}
			chmod(file, 0o600);
		},
	};
}
