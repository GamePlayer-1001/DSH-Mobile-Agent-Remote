/**
 * T-337 (D120): a conversation from another agent's own session (Agent Hub, ACP `session/load`) or from our export
 * (T-163, dsh-mobile-app/lib/conversation_export.dart) becomes the history of a NEW DSH session.
 *
 * DSH 0.4 takes the log through `sessionData.create` and `agents.createFromData`. Older hosts accept the seed in
 * `agents.create` (test/real-host/session-import.test.mjs). The event shapes follow DSH's own chat import
 * (dsh-deepseek-chat-import): one turn per user message, an empty system head in the first turn (a resumed agent
 * replaces it with its real prompt), the title as a user title. Nothing is written to DSH's files by us, and nothing
 * leaves this computer. This file is pure except the small store of what was imported (lib/routes/session-import.js
 * has the routes).
 */
import { createHash, randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sweepStaleTmp } from "./state-tmp.js";

export const MAX_IMPORT_FILE_BYTES = 128 * 1024 * 1024;
// The user role preserves the conversation shape. Its origin is historical
// content supplied by this importer, never a new instruction from the user.
export const IMPORTED_MESSAGE_SOURCE = "dsh-mobile-import";
const MAX_MARKDOWN_BYTES = 8 * 1024 * 1024;
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_ENTRIES = 2000;
export const MAX_MESSAGES = 4000;
const MAX_TOOL_LINES = 40;

export const importError = (code, status = 422) => Object.assign(new Error(code), { code, status });

// The export's headings in the app's languages (test/session-import.test.mjs keeps them equal to assets/l10n).
export const EXPORT_LABELS = Object.freeze({
	user: ["你", "You", "Du", "Tú", "Vous", "Tu", "あなた", "나", "Вы", "คุณ", "Siz", "Bạn"],
	assistant: ["助手", "Assistant", "Assistent", "Asistente", "Assistente", "アシスタント", "어시스턴트", "Ассистент", "ผู้ช่วย", "Asistan", "Trợ lý"],
	delivered: ["交付文件", "交付檔案", "Delivered files", "Übergebene Dateien", "Archivos entregados", "Fichiers livrés", "File consegnati", "納品ファイル", "전달된 파일", "Переданные файлы", "ไฟล์ที่ส่งมอบ", "Teslim edilen dosyalar", "Tệp đã bàn giao"],
	missing: ["未包含：", "Not included: ", "Nicht enthalten: ", "No incluido: ", "Non inclus : ", "Non incluso: ", "含まれていません：", "포함되지 않음: ", "Не включено: ", "ไม่รวม: ", "Dahil edilmedi: ", "Không bao gồm: "],
});

/** The entries of a ZIP (stored or deflated), bounded; throws `not-an-export` for anything else. */
export function readZip(buf) {
	const bad = () => importError("not-an-export");
	let end = -1;
	for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 65535; i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
	}
	if (end < 0) throw bad();
	const count = buf.readUInt16LE(end + 10);
	let at = buf.readUInt32LE(end + 16);
	if (count > MAX_ENTRIES) throw bad();
	const entries = new Map();
	for (let i = 0; i < count; i++) {
		if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) throw bad();
		const method = buf.readUInt16LE(at + 10);
		const packed = buf.readUInt32LE(at + 20);
		const size = buf.readUInt32LE(at + 24);
		const nameLength = buf.readUInt16LE(at + 28);
		const local = buf.readUInt32LE(at + 42);
		const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
		at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
		entries.set(name, () => {
			if (size > MAX_ENTRY_BYTES || local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw bad();
			const from = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
			const data = buf.subarray(from, from + packed);
			if (data.length !== packed) throw bad();
			if (method === 0) return data;
			if (method !== 8) throw bad();
			try { return inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES }); } catch { throw bad(); }
		});
	}
	return entries;
}

const MEDIA = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
const WHEN = /^- [^\n]*?: \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/m;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const HEADING = new RegExp(`^## (${[...EXPORT_LABELS.user, ...EXPORT_LABELS.assistant, ...EXPORT_LABELS.delivered].map(escapeRe).join("|")})(?: · (\\d{4})-(\\d{2})-(\\d{2}) (\\d{2}):(\\d{2}))?$`, "gm");
const NOT_INCLUDED = new RegExp(`\\n---\\n\\n(?:- (?:${EXPORT_LABELS.missing.map(escapeRe).join("|")})[^\\n]*\\n?)+$`);

/**
 * Our export (a `.md`, or a `.zip` holding `conversation.md` and `attachments/`):
 * `{ title, folder, messages: [{ role, text, time, images: [{ name, mediaType, data }] }] }`.
 * Throws `not-an-export` (422) for anything else.
 */
export function parseExport(buf) {
	let entries = null;
	let markdown;
	if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
		entries = readZip(buf);
		const read = entries.get("conversation.md");
		if (!read) throw importError("not-an-export");
		markdown = read().toString("utf8");
	} else {
		if (buf.length > MAX_MARKDOWN_BYTES) throw importError("not-an-export");
		markdown = buf.toString("utf8");
	}
	markdown = markdown.replace(/\r\n/g, "\n").replace(NOT_INCLUDED, "\n");
	const headings = [...markdown.matchAll(HEADING)];
	const head = markdown.slice(0, headings[0]?.index ?? 0);
	const title = /^# (.*)$/m.exec(head)?.[1]?.trim();
	if (title === undefined || !WHEN.test(head)) throw importError("not-an-export");
	const folder = /^- [^\n]*?: `(.+)`$/m.exec(head)?.[1] ?? "";
	const messages = [];
	for (const [i, h] of headings.entries()) {
		const label = h[1];
		const role = EXPORT_LABELS.user.includes(label) ? "user" : "assistant";
		const body = markdown.slice(h.index + h[0].length, headings[i + 1]?.index ?? markdown.length);
		const time = h[2] ? new Date(+h[2], +h[3] - 1, +h[4], +h[5], +h[6]).getTime() : null;
		if (EXPORT_LABELS.delivered.includes(label)) {
			const last = messages.at(-1);
			if (last) last.text = `${last.text}\n\n${body.trim()}`.trim();
			continue;
		}
		const images = [];
		const lines = [];
		for (const line of body.split("\n")) {
			const image = /^!\[\]\((attachments\/[^)]+)\)$/.exec(line);
			const file = /^- [^\n]*?: \[(.*)\]\(<(attachments\/.+)>\)$/.exec(line);
			if (image) {
				const read = entries?.get(image[1]);
				const mediaType = MEDIA[image[1].split(".").pop().toLowerCase()];
				if (read && mediaType) images.push({ name: image[1].slice("attachments/".length), mediaType, data: read() });
				else lines.push(`[${image[1]}]`);
			} else if (file) lines.push(`[${file[1]}]`); // the file's bytes stay in the ZIP; its name is kept
			else lines.push(line);
		}
		const text = lines.join("\n").trim();
		if (text || images.length) messages.push({ role, text, time, images });
	}
	if (messages.length === 0) throw importError("not-an-export");
	return { title, folder, messages };
}

/**
 * An Agent Hub history (`{ type, data }` events) as messages. One reply holds the text between two user messages, with
 * the tool calls named where they happened: `{ name, failed }`.
 */
export function messagesFromHubEvents(events) {
	const messages = [];
	const tools = new Map(); // callId → the line in its reply
	let reply = null;
	const answer = () => {
		if (!reply) messages.push((reply = { role: "assistant", text: "", parts: [], time: null, images: [] }));
		return reply;
	};
	for (const e of events ?? []) {
		const d = e?.data ?? {};
		if (e?.type === "user/message") {
			reply = null;
			const text = typeof d.text === "string" ? d.text.trim() : "";
			if (text) messages.push({ role: "user", text, time: d.time ?? null, images: [] });
		} else if (e?.type === "assistant/message") {
			const text = typeof d.text === "string" ? d.text.trim() : "";
			if (text) answer().parts.push({ text });
		} else if (e?.type === "tool/call" || e?.type === "tool/result") {
			let line = tools.get(d.callId);
			if (!line) {
				line = { tool: "tool", failed: false };
				tools.set(d.callId, line);
				answer().parts.push(line);
			}
			if (typeof d.name === "string" && d.name.trim()) line.tool = d.name.replace(/\s+/g, " ").trim().slice(0, 120);
			if (e.type === "tool/result") line.failed = d.isError === true;
		}
	}
	return messages;
}

/** The text of one message: its words, and the tool calls summed up as short lists under `toolsLabel`. */
export function textOfMessage(message, { toolsLabel = "Tool calls", failedLabel = "failed" } = {}) {
	if (!message.parts) return message.text;
	const blocks = [];
	let run = [];
	const flush = () => {
		if (!run.length) return;
		const shown = run.slice(0, MAX_TOOL_LINES).map((t) => `- ${t.tool}${t.failed ? ` (${failedLabel})` : ""}`);
		if (run.length > MAX_TOOL_LINES) shown.push(`- +${run.length - MAX_TOOL_LINES}`);
		blocks.push(`> ${toolsLabel} (${run.length})\n${shown.map((l) => `> ${l}`).join("\n")}`);
		run = [];
	};
	for (const part of message.parts) {
		if (part.tool !== undefined) run.push(part);
		else {
			flush();
			blocks.push(part.text);
		}
	}
	flush();
	return blocks.join("\n\n");
}

/** What the preview shows: how many messages, and the last one. */
export function summaryOf(conversation, labels) {
	const messages = conversation.messages;
	const last = messages.length ? textOfMessage(messages.at(-1), labels) : "";
	return { messageCount: messages.length, lastMessage: last.length > 600 ? `${last.slice(0, 600)}…` : last };
}

/** One id per exported conversation: the same words exported again (another time of export) are the same source. */
export function fileSourceId(conversation) {
	const h = createHash("sha256").update(conversation.title);
	for (const m of conversation.messages) h.update(`\0${m.role}\0${m.time ?? ""}\0${m.text}`);
	return `file:${h.digest("hex")}`;
}

/**
 * The seed log of the new session. `images(message)` answers the stored references of a user message's pictures.
 * Events are contiguous from seq 0 with non-decreasing times.
 */
export function buildSeed(conversation, { labels, images = () => [], createId = randomUUID, now = Date.now() } = {}) {
	const events = [];
	let time = 0;
	const add = (type, data, extra) => events.push({ type, data, ...extra, seq: events.length, time });
	const at = (t) => { time = Math.max(time, Number.isFinite(t) && t > 0 ? t : time || now); };
	const turns = [];
	for (const m of conversation.messages.slice(-MAX_MESSAGES)) {
		if (m.role === "user" || !turns.length) turns.push({ user: m.role === "user" ? m : null, replies: [] });
		if (m.role !== "user") turns.at(-1).replies.push(m);
	}
	for (const [i, { user, replies }] of turns.entries()) {
		const turn = i + 1;
		at(user?.time ?? replies[0]?.time);
		add("turn/start", { turn });
		add("step/start", { turn, step: 1 });
		if (turn === 1) add("system/message", { turn, step: 1, message: { id: createId(), role: "system", content: [], source: { kind: "system-prompt" } } }, { surfaceOp: "append" });
		const content = user ? images(user).map((attachment) => ({ type: "image", attachment })) : [];
		const words = user?.text ?? "";
		if (words || !content.length) content.push({ type: "text", text: words });
		add("user/message", { id: createId(), role: "user", content, source: { kind: IMPORTED_MESSAGE_SOURCE } }, { surfaceOp: "append" });
		if (turn === 1 && conversation.title) add("session/title", { title: conversation.title, messageSeqs: [], source: { kind: "user" } });
		const text = replies.map((r) => textOfMessage(r, labels)).filter(Boolean).join("\n\n");
		if (text) {
			at(replies.at(-1).time);
			add("assistant/message", { turn, step: 1, message: { id: createId(), role: "assistant", content: [{ type: "text", text }], source: { kind: "model", provider: "dsh-mobile-import", model: "dsh-mobile-import" } }, stream: [] }, { surfaceOp: "append" });
		}
		add("step/end", { turn, step: 1 });
		add("turn/end", { turn, reason: { kind: "completed" } });
	}
	return events;
}

/** Which source became which session (`<stateDir>/imports.json`), so a repeated import is offered, not merged. */
export function createImportStore(dir) {
	const file = join(dir, "imports.json");
	sweepStaleTmp(file);
	const load = () => {
		try {
			const saved = JSON.parse(readFileSync(file, "utf8"));
			return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
		} catch {
			return {};
		}
	};
	const save = (map) => {
		mkdirSync(dir, { recursive: true });
		const tmp = `${file}.${randomUUID()}.tmp`;
		writeFileSync(tmp, JSON.stringify(map), { mode: 0o600 });
		renameSync(tmp, file);
	};
	return {
		get: (sourceId) => {
			const map = load();
			return Object.hasOwn(map, sourceId) ? map[sourceId] : null;
		},
		set: (sourceId, sessionId) => {
			const map = load();
			delete map[sourceId];
			map[sourceId] = sessionId;
			const keys = Object.keys(map);
			for (const k of keys.slice(0, Math.max(0, keys.length - 2000))) delete map[k];
			save(map);
		},
	};
}
