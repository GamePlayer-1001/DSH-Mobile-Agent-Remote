/**
 * 协同 (T-390, design §13.1, owner Q7): the old team discussions become archived groups, once. They only ever kept a
 * topic, a plan and each member's permission (lib/acp/discussion-store.js, D42): never what was said. So a migrated
 * group holds a notice with the topic and, when there was one, the plan as the host's message.
 *
 *   - this computer's members become seats (permission checked again against ./permissions.js; a level an agent no
 *     longer takes, or a project level whose folder is gone, falls to read-only); members on other computers are
 *     left out (H3); the first member hosts; with no member left, DSH hosts alone;
 *   - at most MAX_MIGRATED (20, the old MAX_FINISHED_DISCUSSIONS), the newest;
 *   - the discussions' rows leave `board.json`; the old files move to `discussions.migrated/`, never deleted. A
 *     folder that is gone means it ran already. A damaged file is skipped and moved with the others.
 */
import { existsSync, readdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { createDiscussionStore } from "../discussion-store.js";
import { DSH_AGENT_ID } from "../switches.js";
import { levelOf, projectFolder, SAFEST, usesFolder } from "./permissions.js";

export const MAX_MIGRATED = 20;
const FILE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/;
const NAMES = { [DSH_AGENT_ID]: "DSH", "claude-acp": "Claude", "codex-acp": "Codex", "antigravity-acp": "Antigravity" };

function seatsOf(members) {
	const seats = [];
	let folder = null;
	for (const [key, p] of Object.entries(members ?? {})) {
		const [computer, agentId] = key.split(":");
		if (computer !== "local" || seats.some((s) => s.agentId === agentId)) continue;
		let level = SAFEST;
		try {
			level = levelOf(agentId, p.level);
			if (usesFolder(level)) folder ??= projectFolder(p.cwd);
		} catch {
			level = SAFEST;
		}
		seats.push({ seatId: `s${seats.length + 1}`, agentId, name: NAMES[agentId] ?? agentId, role: seats.length ? "member" : "host", permission: { level } });
	}
	if (!seats.length) seats.push({ seatId: "s1", agentId: DSH_AGENT_ID, name: "DSH", role: "host", permission: { level: SAFEST } });
	if (!folder) for (const s of seats) s.permission.level = SAFEST;
	return { seats, folder };
}

const runOf = (rows) => rows.flatMap((r) => [r.parentSessionId, r.sessionId]).find((id) => /^acp:dsh:discussion-/.test(id ?? ""));
const planText = (p) => [p.plan, ...p.tasks.map((t, i) => `${i + 1}. ${t.title} (${t.assignee.agentId})${t.description ? `: ${t.description}` : ""}`)].join("\n");

/**
 * @param {{ acpDir: string, board: import("../team.js").TeamBoard | null, engine: ReturnType<import("./engine.js").createCollabEngine>, logger?: object }} opts
 * @returns {number} groups made
 */
export function migrateDiscussions({ acpDir, board, engine, logger }) {
	const dir = join(acpDir, "discussions");
	if (!existsSync(dir)) return 0;
	const old = createDiscussionStore(dir);
	let names = [];
	try {
		names = readdirSync(dir).filter((n) => FILE.test(n));
	} catch {
		return 0;
	}
	const titles = new Map((board?.discussionRows() ?? []).map((rows) => [runOf(rows), rows.find((r) => r.title)?.title]));
	const dated = names.map((n) => {
		try {
			return { n, t: statSync(join(dir, n)).mtimeMs };
		} catch {
			return { n, t: 0 };
		}
	}).sort((a, b) => b.t - a.t).slice(0, MAX_MIGRATED);
	let made = 0;
	for (const { n } of dated) {
		const runId = `acp:dsh:discussion-${FILE.exec(n)[1]}`;
		const saved = old.read(runId);
		if (!saved) continue;
		try {
			const { seats, folder } = seatsOf(saved.members);
			const title = (titles.get(runId) || saved.topic).replace(/\s+/g, " ").trim().slice(0, 80);
			const g = engine.create({ title, folder, seats, archived: true, migrated: true });
			engine.append(g.group.id, { from: "system", to: null, kind: "notice", code: "migrated", args: {}, text: `Moved here from an old collaboration discussion. The topic:\n${saved.topic}` });
			if (saved.proposal) engine.append(g.group.id, { from: g.group.hostSeat, to: null, kind: "plan", text: planText(saved.proposal) });
			made++;
		} catch (err) {
			logger?.warn?.(`mobile-remote: collab: discussion ${runId} not migrated: ${err?.message ?? err}`);
		}
	}
	try {
		board?.dropDiscussions(board.discussionRows().map(runOf).filter(Boolean));
	} catch {
		/* the rows are only an index */
	}
	try {
		renameSync(dir, join(acpDir, existsSync(join(acpDir, "discussions.migrated")) ? `discussions.migrated-${Date.now()}` : "discussions.migrated"));
	} catch (err) {
		logger?.warn?.(`mobile-remote: collab: old discussions not moved aside: ${err?.message ?? err}`);
	}
	return made;
}
