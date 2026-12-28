/**
 * 协同 (T-390): the `@` a seat writes (design §4.2). The phone sends the user's addressees explicitly (`to`), so
 * nothing here reads the user's text. For a seat's answer only a line that STARTS with `@name` counts: name is a seat's
 * display name (longest match, case ignored), 主持人 / host, 全体 / all, or 用户 / user; a quoted line (`>`) and lines
 * inside a fenced code block do not. "问用户：…" / "Ask the user: …" at the start of a line is a question for the user.
 * The rest of the line is what is asked.
 */

const HOST = ["主持人", "host", "moderator"];
const ALL = ["全体", "all", "everyone"];
const USER = ["用户", "user"];
const ASK_USER = /^(?:问用户|ask the user|ask user)\s*[:：]\s*(.+)$/i;
const strip = (s) => s.replace(/^[\s,，:：]+/, "").trim();

/**
 * @param {string} text the seat's answer
 * @param {{ seats: { seatId: string, name: string }[], self?: string }} opts
 * @returns {{ mentions: { target: string, text: string }[], asks: string[], ignored: { name: string, reason: string }[] }}
 *   `target`: a seatId, "host", "all" or "user".
 */
export function parseMentions(text, { seats, self } = {}) {
	const names = [...(seats ?? [])].map((s) => ({ seatId: s.seatId, name: String(s.name ?? "").toLowerCase() })).filter((s) => s.name).sort((a, b) => b.name.length - a.name.length);
	const mentions = [];
	const asks = [];
	const ignored = [];
	let fenced = false;
	for (const raw of String(text ?? "").split(/\r?\n/)) {
		const line = raw.trim();
		if (/^(```|~~~)/.test(line)) {
			fenced = !fenced;
			continue;
		}
		if (fenced || line.startsWith(">")) continue;
		const ask = ASK_USER.exec(line);
		if (ask) {
			asks.push(ask[1].trim().slice(0, 2000));
			continue;
		}
		if (!line.startsWith("@") && !line.startsWith("＠")) continue;
		const after = line.slice(1);
		const lower = after.toLowerCase();
		const word = (list) => list.find((w) => lower.startsWith(w.toLowerCase()) && !/[\p{L}\p{N}_-]/u.test(after.charAt(w.length) || " "));
		let target = null;
		let rest = "";
		const seat = names.find((s) => lower.startsWith(s.name) && !/[\p{L}\p{N}_-]/u.test(after.charAt(s.name.length) || " "));
		if (seat) {
			target = seat.seatId;
			rest = after.slice(seat.name.length);
		} else {
			for (const [list, t] of [[HOST, "host"], [ALL, "all"], [USER, "user"]]) {
				const w = word(list);
				if (w) {
					target = t;
					rest = after.slice(w.length);
					break;
				}
			}
		}
		if (!target) {
			ignored.push({ name: (/^[^\s,，:：]+/.exec(after)?.[0] ?? "").slice(0, 80), reason: "not-in-group" });
			continue;
		}
		if (target === self) {
			ignored.push({ name: seats.find((s) => s.seatId === self)?.name ?? "", reason: "self" });
			continue;
		}
		if (mentions.some((m) => m.target === target)) continue;
		mentions.push({ target, text: strip(rest).slice(0, 2000) });
	}
	return { mentions, asks, ignored };
}
