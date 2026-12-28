/**
 * What a team discussion needs to go on after the plugin restarts (D42, owner 2026-12-02): its topic and, once the
 * moderator concluded, the plan and its task split. They stay on the hosting computer, next to `board.json`, in
 * `<acp dir>/discussions/<uuid>.json` (folder 0700, file 0600, written atomically). Never the contributions or the
 * prompts: the transcript stays in memory, and the phone stores none of it. Since T-95 (b) (owner D79, 2026-12-06)
 * also each member's permission level and, for this computer's agents, its project folder, so a restart does not
 * drop them to read-only; ./roundtable.js checks them again when it reads them back.
 *
 * One file per discussion, at most MAX_BYTES; a file that is larger, damaged or of another shape is ignored (the
 * discussion then asks for the topic again, as before D42). The file goes when the discussion is dropped.
 */
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_BYTES = 128 * 1024;
const FILE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/;
const uuidOf = (runId) => /^acp:dsh:discussion-([0-9a-f-]{36})$/.exec(runId ?? "")?.[1] ?? null;
const isText = (v) => typeof v === "string";
const MEMBER = /^(?:local|[0-9a-f]{16}):[a-z0-9][a-z0-9._-]{0,79}$/i;
const LEVEL = new Set(["read-only", "project-read", "project-write"]);

/** `memberKey -> { level, cwd? }` as written, or {} (unknown keys and levels dropped). */
function membersOf(m) {
	const out = {};
	if (!m || typeof m !== "object") return out;
	for (const [key, p] of Object.entries(m).slice(0, 256)) {
		if (MEMBER.test(key) && LEVEL.has(p?.level)) out[key] = { level: p.level, ...isText(p.cwd) && p.cwd.length <= 4096 ? { cwd: p.cwd } : {} };
	}
	return out;
}

/** A plan as `collectPlan` makes it, or null. */
function planOf(p) {
	if (!p || !isText(p.plan) || !Array.isArray(p.tasks) || !p.tasks.length) return null;
	const ok = p.tasks.every((t) => t && isText(t.title) && isText(t.description) && Array.isArray(t.paths) && t.paths.every(isText) &&
		t.assignee && isText(t.assignee.agentId) && (t.assignee.computerId === null || isText(t.assignee.computerId)));
	return ok ? { plan: p.plan, tasks: p.tasks.map((t) => ({ title: t.title, assignee: { computerId: t.assignee.computerId, agentId: t.assignee.agentId }, description: t.description, paths: [...t.paths] })) } : null;
}

export function createDiscussionStore(dir) {
	const fileOf = (runId) => {
		const id = uuidOf(runId);
		return id ? join(dir, `${id}.json`) : null;
	};
	return {
		dir,
		/** `{ topic, proposal, members }` saved for [runId], or null. */
		read(runId) {
			const file = fileOf(runId);
			try {
				if (!file || statSync(file).size > MAX_BYTES) return null;
				const raw = JSON.parse(readFileSync(file, "utf8"));
				if (raw?.v !== 1 || !isText(raw.topic) || !raw.topic.trim()) return null;
				return { topic: raw.topic, proposal: planOf(raw.proposal), members: membersOf(raw.members) };
			} catch {
				return null;
			}
		},
		/** Saves the topic and the plan (null: none yet). False when it could not be written; nothing else depends on it. */
		write(runId, { topic, proposal, members }) {
			const file = fileOf(runId);
			if (!file || !isText(topic) || !topic.trim()) return false;
			const kept = membersOf(members);
			let text = `${JSON.stringify({ v: 1, topic, proposal: planOf(proposal), members: kept })}\n`;
			// Too long with the plan: keep the topic (and the permissions) alone, so the discussion can still continue.
			if (Buffer.byteLength(text) > MAX_BYTES) text = `${JSON.stringify({ v: 1, topic, proposal: null, members: kept })}\n`;
			if (Buffer.byteLength(text) > MAX_BYTES) return false;
			const tmp = `${file}.${process.pid}.tmp`;
			try {
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				writeFileSync(tmp, text, { mode: 0o600 });
				renameSync(tmp, file);
				try {
					chmodSync(file, 0o600);
				} catch {
					/* Windows */
				}
				return true;
			} catch {
				try { rmSync(tmp, { force: true }); } catch {}
				return false;
			}
		},
		remove(runId) {
			const file = fileOf(runId);
			if (file) rmSync(file, { force: true });
		},
		/** Removes the files of discussions that are no longer kept (`keep`: the run ids that are). */
		prune(keep) {
			const kept = new Set([...keep].map(uuidOf));
			let names = [];
			try {
				names = readdirSync(dir);
			} catch {
				return;
			}
			for (const name of names) {
				const m = FILE.exec(name);
				if (m && !kept.has(m[1]) || /\.tmp$/.test(name)) rmSync(join(dir, name), { force: true });
			}
		},
	};
}
