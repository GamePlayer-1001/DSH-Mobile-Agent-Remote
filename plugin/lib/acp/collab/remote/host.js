/**
 * 协同 H3 (T-390, design H3.zh-CN.md §1 to §3, §9): what this computer (B) does for a group that lives on another
 * computer (A) it is mutually paired with. Every call names the caller by the paired device it came from; `peerOf`
 * (lib/routes/intro.js, T-371's mutual check) turns that into A's row in this computer's peers.json, or null (403).
 * Everything A sends is checked here as if hostile: ids and branch names by pattern, bundles by ./bundle.js.
 *
 *   GET  hello                    whether this computer takes remote seats, and the agents its user lets into 协同
 *   POST have {groupId, commits}  which of these commits this computer's copy of the group's repository has
 *   PUT  blob/<id>?offset=&size=&sha=   one chunk of a bundle A sends (at most 256 KiB a chunk)
 *   GET  blob/<id>?offset=&length=      one chunk of a result bundle A fetches
 *   POST blob/<id>/ssh {size, sha256}   A put the bundle in `~/.dsh-incoming/<id>.part` with its own scp
 *   POST blob/<id>/ssh-out              the result bundle is copied to `~/.dsh-incoming/<id>.out` for A's scp
 *   POST turn {groupId, seatId, agentId, level, model, turn, prompt}     a seat's turn in the discussion → {key}
 *   POST task {groupId, taskId, branch, tip, mergeIn, refs, blob, agentId, model, prompt}   a task → {key}
 *   GET  job?key=&wait=           a job's state; `wait` (s, at most 8) waits for it to end
 *   POST cancel {key} | {groupId} one job, or every job of the group (stop-all)
 *
 * The seat's session is this computer's own Hub session (./seats.js), made and kept per (A, group, seat); its
 * approvals reach the phones paired with THIS computer. A task runs in `~/DSH Collab/<A>-<group>/tasks/<T>` on the
 * branch A named, from the commit A named; its result is a bundle of that branch over that commit. A job is keyed by
 * what it does (a task from a commit), so asking again never starts the same work twice. A job nobody asked about
 * for 30 minutes is stopped: A is gone, its tokens are not spent for nothing.
 */
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { git } from "../../parallel.js";
import { handBack } from "../branches.js";
import { dropRefs, haveCommits, takeBundle, sha256File, BUNDLE_LIMITS } from "./bundle.js";

export const HOST_LIMITS = Object.freeze({ chunk: 256 * 1024, blobs: 8, abandonMs: 30 * 60_000, keepMs: 7 * 24 * 3600_000, partMs: 6 * 3600_000, textChars: 64 * 1024, waitMs: 8000 });
const GROUP = /^[A-Za-z0-9:_-]{1,80}$/; // `acp:dsh:group-<uuid>`
const SEAT = /^s\d{1,2}$/;
const TASK = /^T\d{1,3}$/;
const BLOB = /^[0-9a-f]{32}$/;
const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^dsh-collab\/[a-z0-9]{1,16}\/T\d{1,3}-[a-z0-9-]{1,24}$/;
const XFER = /^refs\/dsh-collab-xfer\/[0-9a-f]{16}\/(tip|merge)$/;
const LEVELS = new Set(["read-only", "branch-write"]);
const problem = (code, status = 400) => Object.assign(new Error(code), { code, status });
const text = (out) => out.toString().replace(/\r?\n$/, "");

/**
 * `runner`: this computer's seat runner (./seats.js), `agents()`: [{id, name}] its user lets into 协同 for another
 * computer, `peerOf(device)`: A's peers.json row id and name, or null. `home`: where `DSH Collab` and the SSH inbox are.
 */
export function createRemoteHost({ dir, runner, agents, peerOf, home = homedir(), now = Date.now, limits = {}, logger } = {}) {
	const lim = { ...HOST_LIMITS, ...limits };
	const root = join(dir, "collab-remote");
	const blobDir = join(root, "blobs");
	mkdirSync(blobDir, { recursive: true, mode: 0o700 });
	const file = join(root, "jobs.json");
	const jobs = new Map();
	const seats = new Map(); // `${peer}|${group}|${seat}` -> shadow seat
	const blobs = new Map(); // id -> { peer, size, sha256, offset, path, at, out }
	const live = new Map(); // key -> { promise, cancel }
	const waiters = new Map(); // key -> [resolve]
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		for (const j of raw.jobs ?? []) {
			// A job that was running when this computer stopped did not finish: it says so, and the next ask starts it again.
			if (j.state === "running") Object.assign(j, { state: "stopped", error: "remote-restarted" });
			jobs.set(j.key, j);
		}
		for (const s of raw.seats ?? []) seats.set(s.key, s);
		for (const b of raw.blobs ?? []) if (b.out && existsSync(b.path)) blobs.set(b.id, b);
	} catch {
		/* none yet */
	}
	const save = () => {
		try {
			writeFileSync(`${file}.tmp`, JSON.stringify({ v: 1, jobs: [...jobs.values()], seats: [...seats.values()], blobs: [...blobs.values()].filter((b) => b.out) }), { mode: 0o600 });
			renameSync(`${file}.tmp`, file);
		} catch (err) {
			logger?.warn?.(`mobile-remote: collab-remote: jobs not saved: ${err?.message ?? err}`);
		}
	};
	const settle = (key) => {
		for (const w of waiters.get(key) ?? []) w();
		waiters.delete(key);
	};
	const shadowGroup = (peer, groupId) => ({ id: `${peer}-${groupId}`.slice(0, 80), deviceId: null, folder: null, remote: true });
	const view = (j) => ({ key: j.key.split("|").slice(1).join("|"), state: j.state, ...(j.error ? { error: j.error } : {}), ...(j.result ? { result: j.result } : {}), ...(j.head ? { head: j.head } : {}), ...(j.blob ? { blob: j.blob } : {}) });

	function sweep() {
		const t = now();
		for (const j of jobs.values()) {
			if (j.state === "running" && t - j.polledAt > lim.abandonMs) cancelJob(j, "abandoned");
			if (j.state !== "running" && t - (j.endedAt ?? j.startedAt) > lim.keepMs) {
				jobs.delete(j.key);
				if (j.blob) dropBlob(j.blob.id);
			}
		}
		for (const [id, b] of blobs) if (!b.out && t - b.at > lim.partMs) dropBlob(id);
	}
	const timer = setInterval(sweep, 60_000);
	timer.unref?.();
	function dropBlob(id) {
		const b = blobs.get(id);
		blobs.delete(id);
		if (b) rmSync(b.path, { force: true });
	}

	// ── the group's copy of the repository ─────────────────────────────────────────────────────────────────────────
	const mirrorOf = (peer, groupId) => join(home, "DSH Collab", `${peer.slice(0, 8)}-${groupId.replace(/[^A-Za-z0-9]/g, "").slice(-12)}`);
	async function mirror(peer, groupId) {
		const base = mirrorOf(peer, groupId);
		const repo = join(base, "repo");
		if (!existsSync(join(repo, ".git"))) {
			mkdirSync(repo, { recursive: true, mode: 0o700 });
			await git(repo, ["init", "-q"]);
		}
		return { base, repo };
	}

	// ── jobs ───────────────────────────────────────────────────────────────────────────────────────────────────────
	function start(peer, key, kind, fields, work) {
		const old = jobs.get(key);
		if (old && (old.state === "running" || old.state === "done")) return old; // the same work is never started twice
		const j = { key, peer, kind, ...fields, state: "running", startedAt: now(), polledAt: now(), endedAt: null, error: null, result: null };
		jobs.set(key, j);
		save();
		const run = { cancelled: false, cancel: null };
		live.set(key, run);
		run.promise = (async () => {
			try {
				const out = await work(j, run);
				if (run.cancelled || out?.cancelled) Object.assign(j, { state: "cancelled" });
				else Object.assign(j, { state: "done", result: { text: String(out.text ?? "").slice(0, lim.textChars), usage: out.usage ?? {} }, ...(out.head ? { head: out.head } : {}), ...(out.blob ? { blob: out.blob } : {}) });
			} catch (err) {
				Object.assign(j, { state: run.cancelled ? "cancelled" : "failed", error: String(err?.code ?? err?.message ?? "failed").slice(0, 80) });
			} finally {
				j.endedAt = now();
				live.delete(key);
				save();
				settle(key);
			}
		})();
		return j;
	}
	function cancelJob(j, why = "cancelled") {
		const run = live.get(j.key);
		if (!run) return false;
		run.cancelled = true;
		j.error = why;
		try {
			run.cancel?.();
		} catch {
			/* already over */
		}
		return true;
	}

	function seatOf(peer, groupId, seatId, agentId, level, model) {
		const k = `${peer}|${groupId}|${seatId}`;
		let s = seats.get(k);
		if (!s || s.agentId !== agentId || s.level !== level) {
			s = { key: k, seatId, agentId, level, permission: { level }, model: model ?? null, sessionId: null, cwd: null, joined: false };
			seats.set(k, s);
		}
		s.permission = { level };
		if (model !== undefined) s.model = model;
		return s;
	}

	async function turnJob(peer, body) {
		const { groupId, seatId, agentId, level, model, turn, prompt } = body ?? {};
		if (!GROUP.test(String(groupId)) || !SEAT.test(String(seatId)) || !LEVELS.has(level) || typeof prompt !== "string" || !/^[0-9a-f]{12}$/.test(String(turn))) throw problem("bad-request");
		if (!(await agents()).some((a) => a.id === agentId)) throw problem("agent-not-allowed", 403);
		const key = `${peer}|${groupId}|turn|${seatId}|${turn}`;
		// A remote seat talks read-only in a folder of its own: it has no copy of A's project to read (H3 §1).
		const seat = seatOf(peer, groupId, seatId, agentId, "read-only", typeof model === "string" ? model.slice(0, 120) : null);
		const group = shadowGroup(peer, groupId);
		return start(peer, key, "turn", { groupId, seatId }, async (j, run) => {
			run.cancel = () => runner.cancel(seat);
			const r = await runner.run(group, seat, prompt);
			save(); // the seat's session id
			return r;
		});
	}

	async function taskJob(peer, body) {
		const { groupId, taskId, branch, tip, mergeIn = null, refs = {}, blob = null, agentId, model, prompt } = body ?? {};
		if (!GROUP.test(String(groupId)) || !TASK.test(String(taskId)) || !BRANCH.test(String(branch)) || !SHA.test(String(tip)) || (mergeIn !== null && !SHA.test(String(mergeIn))) || typeof prompt !== "string") throw problem("bad-request");
		if (!(await agents()).some((a) => a.id === agentId)) throw problem("agent-not-allowed", 403);
		const key = `${peer}|${groupId}|task|${taskId}@${tip}`;
		const old = jobs.get(key);
		if (old && (old.state === "running" || old.state === "done")) return old;
		// The bundle (what this computer lacks) must have arrived whole first; its refs are the ones A named.
		let expect = null;
		let b = null;
		if (blob) {
			b = BLOB.test(String(blob.id)) ? blobs.get(blob.id) : null;
			if (!b || b.peer !== peer || b.out || b.offset !== b.size) throw problem("blob-incomplete", 409);
			expect = {};
			for (const [name, ref] of Object.entries(refs ?? {})) {
				if (!XFER.test(String(ref)) || !ref.endsWith(`/${name}`)) throw problem("bundle-refs", 422);
				expect[ref] = name;
			}
		}
		const seat = seatOf(peer, groupId, `${taskId}`, agentId, "branch-write", typeof model === "string" ? model.slice(0, 120) : null);
		const group = shadowGroup(peer, groupId);
		return start(peer, key, "task", { groupId, taskId }, async (j, run) => {
			const { base, repo } = await mirror(peer, groupId);
			if (b) {
				try {
					const got = await takeBundle(repo, b.path, { expect, from: null, sha256: b.sha256, size: b.size, limits: { paths: false, maxCommits: Infinity, maxFiles: Infinity } });
					for (const [name, c] of Object.entries(got.heads)) await git(repo, ["update-ref", `refs/dsh-collab/${taskId}-${name}`, c]);
					await dropRefs(repo, got.refs);
				} finally {
					dropBlob(b.id);
				}
			}
			if ((await haveCommits(repo, [tip, ...(mergeIn ? [mergeIn] : [])])).length !== (mergeIn ? 2 : 1)) throw problem("remote-missing-base", 409);
			const wt = join(base, "tasks", taskId);
			let reuse = false;
			if (existsSync(wt)) {
				try {
					reuse = text(await git(wt, ["rev-parse", "HEAD"])) === tip && text(await git(wt, ["rev-parse", "--abbrev-ref", "HEAD"])) === branch;
				} catch {
					reuse = false;
				}
				if (!reuse) {
					await git(repo, ["worktree", "remove", "--force", "--", wt]).catch(() => rmSync(wt, { recursive: true, force: true }));
					await git(repo, ["worktree", "prune"]).catch(() => {});
				}
			}
			if (!reuse) {
				mkdirSync(join(base, "tasks"), { recursive: true });
				await git(repo, ["branch", "-f", "--", branch, tip]);
				await git(repo, ["worktree", "add", "-q", "--", wt, branch]);
			}
			if (mergeIn) {
				const who = ["-c", "user.name=DSH Mobile", "-c", "user.email=collab@dsh-mobile.invalid"];
				await git(wt, [...who, "merge", "--no-ff", "--no-edit", "-m", `Merge ${mergeIn.slice(0, 7)} into ${branch}`, mergeIn]).catch(() => {}); // conflicts stay for the member
			}
			const task = { id: taskId, worktree: wt, from: tip, sessionId: seat.sessionId };
			run.cancel = () => runner.cancelTask(task);
			run.task = task;
			const r = await runner.runTask(group, seat, task, prompt);
			seat.sessionId = task.sessionId ?? seat.sessionId;
			save();
			if (r?.cancelled || run.cancelled) return { cancelled: true };
			const hb = await handBack(task, `dsh-collab: ${taskId}`);
			if (hb.commit === tip) return { ...r, head: tip };
			const id = randomBytes(16).toString("hex");
			const path = join(blobDir, `${id}.bundle`);
			await git(repo, ["bundle", "create", "-q", path, `refs/heads/${branch}`, "--not", tip], { timeout: 120_000 });
			const size = statSync(path).size;
			const out = { id, peer, size, sha256: sha256File(path), offset: size, path, at: now(), out: true };
			blobs.set(id, out);
			return { ...r, head: hb.commit, blob: { id, size, sha256: out.sha256 } };
		});
	}

	function pendingOf(j) {
		const run = live.get(j.key);
		if (!run) return [];
		const seat = j.kind === "turn" ? seats.get(`${j.peer}|${j.groupId}|${j.seatId}`) : null;
		const list = j.kind === "turn" ? (seat ? runner.pending(seat) : []) : run.task ? runner.pendingTask?.(run.task) ?? [] : [];
		// What the group's computer needs to list the card (it is answered here, on this computer's own card).
		const short = (v) => (typeof v === "string" && v ? { value: v.slice(0, 300) } : null);
		return list.slice(0, 20).map((f) => ({ type: f.type, sessionId: f.sessionId, agent: f.agent, approvalId: f.approvalId ?? null, questionId: f.questionId ?? null, ...Object.fromEntries(["preview", "reason", "toolName"].map((k) => [k, short(f[k])?.value]).filter(([, v]) => v)) }));
	}

	async function jobState(peer, key, wait) {
		const j = jobs.get(`${peer}|${key}`);
		if (!j) throw problem("job-not-found", 404);
		j.polledAt = now();
		if (j.state === "running" && wait > 0) await new Promise((resolve) => {
			const t = setTimeout(resolve, Math.min(lim.waitMs, wait * 1000));
			waiters.set(j.key, [...(waiters.get(j.key) ?? []), () => (clearTimeout(t), resolve())]);
		});
		return { ...view(j), pending: pendingOf(j) };
	}

	// ── bundles in and out ─────────────────────────────────────────────────────────────────────────────────────────
	function putChunk(peer, id, offset, size, sha, body) {
		if (!BLOB.test(id) || !Number.isInteger(offset) || !Number.isInteger(size) || !/^[0-9a-f]{64}$/.test(sha)) throw problem("bad-request");
		if (size > BUNDLE_LIMITS.maxBytes) throw problem("bundle-too-big", 413);
		if (body.length > lim.chunk) throw problem("chunk-too-large", 413);
		let b = blobs.get(id);
		if (!b) {
			if (offset !== 0) throw problem("blob-not-found", 404);
			if ([...blobs.values()].filter((x) => !x.out).length >= lim.blobs) throw problem("too-many-transfers", 429);
			b = { id, peer, size, sha256: sha, offset: 0, path: join(blobDir, `${id}.part`), at: now(), out: false };
			writeFileSync(b.path, "", { mode: 0o600, flag: "wx" });
			blobs.set(id, b);
		}
		if (b.peer !== peer || b.out || b.size !== size || b.sha256 !== sha) throw problem("blob-not-found", 404);
		if (offset !== b.offset) return { offset: b.offset }; // resume: the sender starts again from here
		if (b.offset + body.length > b.size) throw problem("chunk-too-large", 413);
		const fd = openSync(b.path, "r+");
		try {
			writeSync(fd, body, 0, body.length, b.offset);
		} finally {
			closeSync(fd);
		}
		b.offset += body.length;
		b.at = now();
		if (b.offset === b.size && sha256File(b.path) !== b.sha256) {
			dropBlob(id);
			throw problem("bundle-tampered", 422);
		}
		return { offset: b.offset };
	}
	function getChunk(peer, id, offset, length) {
		const b = BLOB.test(id) ? blobs.get(id) : null;
		if (!b || !b.out || b.peer !== peer) throw problem("blob-not-found", 404);
		const n = Math.max(0, Math.min(lim.chunk, length, b.size - offset));
		const buf = Buffer.alloc(n);
		const fd = openSync(b.path, "r");
		try {
			readSync(fd, buf, 0, n, offset);
		} finally {
			closeSync(fd);
		}
		return buf;
	}
	const inbox = (id, ext) => join(home, ".dsh-incoming", `${id}.${ext}`);
	function sshIn(peer, id, body) {
		if (!BLOB.test(id) || !Number.isInteger(body?.size) || !/^[0-9a-f]{64}$/.test(String(body?.sha256))) throw problem("bad-request");
		const src = inbox(id, "part");
		let st;
		try {
			st = lstatSync(src);
		} catch {
			throw problem("ssh-file-missing", 409);
		}
		if (!st.isFile() || st.nlink !== 1 || st.size !== body.size || st.size > BUNDLE_LIMITS.maxBytes) throw problem("ssh-inbox-unusable", 409);
		const path = join(blobDir, `${id}.part`);
		renameSync(src, path);
		if (sha256File(path) !== body.sha256) {
			rmSync(path, { force: true });
			throw problem("bundle-tampered", 422);
		}
		blobs.set(id, { id, peer, size: body.size, sha256: body.sha256, offset: body.size, path, at: now(), out: false });
		return { offset: body.size };
	}
	function sshOut(peer, id) {
		const b = BLOB.test(id) ? blobs.get(id) : null;
		if (!b || !b.out || b.peer !== peer) throw problem("blob-not-found", 404);
		mkdirSync(join(home, ".dsh-incoming"), { recursive: true, mode: 0o700 });
		copyFileSync(b.path, inbox(id, "out"));
		return { path: `.dsh-incoming/${id}.out` };
	}

	/** One call from computer [device]: `{ status, json }` or `{ status, bytes }`. */
	async function call({ method, sub, query = new URLSearchParams(), body = Buffer.alloc(0), device }) {
		try {
			const peer = device?.kind === "computer" ? await peerOf(device) : null;
			if (!peer) return { status: 403, json: { error: "not-mutually-paired" } };
			const p = peer.id;
			const json = () => {
				try {
					return JSON.parse(Buffer.from(body).toString("utf8") || "{}");
				} catch {
					throw problem("bad-json");
				}
			};
			const blobM = /^\/blob\/([0-9a-f]{32})(\/ssh|\/ssh-out)?$/.exec(sub);
			if (sub === "/hello" && method === "GET") return { status: 200, json: { ok: true, v: 1, agents: (await agents()).map((a) => ({ id: a.id, name: a.name })) } };
			if (sub === "/have" && method === "POST") {
				const b = json();
				if (!GROUP.test(String(b.groupId)) || !Array.isArray(b.commits)) throw problem("bad-request");
				const { repo } = await mirror(p, b.groupId);
				return { status: 200, json: { ok: true, have: await haveCommits(repo, b.commits.slice(0, 8)) } };
			}
			if (blobM && !blobM[2] && method === "PUT") return { status: 200, json: { ok: true, ...putChunk(p, blobM[1], Number(query.get("offset")), Number(query.get("size")), String(query.get("sha") ?? ""), Buffer.from(body)) } };
			if (blobM && !blobM[2] && method === "GET") return { status: 200, bytes: getChunk(p, blobM[1], Math.max(0, Number(query.get("offset")) || 0), Number(query.get("length")) || lim.chunk) };
			if (blobM?.[2] === "/ssh" && method === "POST") return { status: 200, json: { ok: true, ...sshIn(p, blobM[1], json()) } };
			if (blobM?.[2] === "/ssh-out" && method === "POST") return { status: 200, json: { ok: true, ...sshOut(p, blobM[1]) } };
			if (sub === "/turn" && method === "POST") return { status: 200, json: { ok: true, ...view(await turnJob(p, json())) } };
			if (sub === "/task" && method === "POST") return { status: 200, json: { ok: true, ...view(await taskJob(p, json())) } };
			if (sub === "/job" && method === "GET") return { status: 200, json: { ok: true, ...(await jobState(p, String(query.get("key") ?? ""), Number(query.get("wait")) || 0)) } };
			if (sub === "/cancel" && method === "POST") {
				const b = json();
				let n = 0;
				for (const j of jobs.values()) if (j.peer === p && (b.key ? j.key === `${p}|${b.key}` : j.groupId === b.groupId) && cancelJob(j)) n++;
				return { status: 200, json: { ok: true, cancelled: n } };
			}
			return { status: 404, json: { error: "not-found" } };
		} catch (err) {
			if (err?.status) return { status: err.status, json: { error: err.code } };
			logger?.warn?.(`mobile-remote: collab-remote: ${err?.message ?? err}`);
			return { status: 500, json: { error: "collab-remote-failed" } };
		}
	}

	return {
		call,
		/** For tests: settle every running job. */
		idle: () => Promise.all([...live.values()].map((r) => r.promise)),
		jobs,
		mirrorOf,
		dispose() {
			clearInterval(timer);
			for (const j of jobs.values()) cancelJob(j, "plugin-stopped");
		},
	};
}
