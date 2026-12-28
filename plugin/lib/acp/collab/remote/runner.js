/**
 * 协同 H3 (T-390, design H3.zh-CN.md §2, §3, §9): the group computer's (A's) seat runner for seats on another
 * computer. It wraps this computer's own runner (./seats.js): a seat with `computerId` is run on that computer
 * (./host.js) over ./link.js, every other seat as before. ./work.js does not know the difference: a remote task
 * comes back as commits fast-forwarded into the task's own worktree here, which the host checks and the computer merges.
 *
 *   turn   POST turn → a job key; then the job is asked about (B waits up to 5 s each time) until it ends.
 *   task   a merge conflict left here is aborted and handed to B (`mergeIn`); B is asked which commits it has; a
 *          bundle of what it lacks goes first; then POST task; when the job is done its result bundle is fetched,
 *          checked (./bundle.js: only the task's branch, only on top of where it started, no hooks) and the worktree
 *          here is fast-forwarded to it. A job is keyed `<task>@<start commit>`: asked again (a retry, a restart), a
 *          running job is waited for and a finished one is collected, never started a second time.
 *   away   B not answering: the task says so (`remote.state: "offline"`) and is tried with back-off; after
 *          `offlineMs` the turn fails with `remote-offline` (the task stops; a retry collects what B did meanwhile).
 *   stop   cancels B's job; when B cannot be reached the cancel is retried every 30 s.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../../parallel.js";
import { dropRefs, makeBundle, takeBundle } from "./bundle.js";

export const OFFLINE_MS = 30 * 60_000;
const failed = (code) => Object.assign(new Error(code), { code });
const text = (out) => out.toString().replace(/\r?\n$/, "");
const remoteOf = (seat) => (typeof seat?.computerId === "string" && seat.computerId ? seat.computerId : null);

export function createRemoteRunner({ local, link, nameOf = (id) => id, onProgress = () => {}, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), offlineMs = OFFLINE_MS, pollWait = 5, logger } = {}) {
	const turns = new Map(); // seat key -> { key, computerId, cancelled, pending }
	const outbox = new Map(); // `${computerId}|${key}` -> { computerId, key }
	const flush = async () => {
		for (const [k, o] of outbox) {
			try {
				const r = await link.call(o.computerId, "POST", "/cancel", { key: o.key });
				if (r.status === 200 || r.status === 404) outbox.delete(k);
			} catch {
				/* still away */
			}
		}
	};
	const timer = setInterval(() => void flush(), 30_000);
	timer.unref?.();
	async function cancelRemote(computerId, key) {
		try {
			const r = await link.call(computerId, "POST", "/cancel", { key });
			if (r.status === 200) return;
		} catch {
			/* away: below */
		}
		outbox.set(`${computerId}|${key}`, { computerId, key });
	}

	/** Asks about job [key] on [computerId] until it ends. `ctx.cancelled` ends the wait; `ctx.onState` sees offline/pending. */
	async function wait(computerId, key, ctx) {
		let away = null;
		for (let backoff = 1000; ; ) {
			if (ctx.cancelled) return { cancelled: true };
			let r;
			const asked = now();
			try {
				r = await link.call(computerId, "GET", `/job?key=${encodeURIComponent(key)}&wait=${pollWait}`);
			} catch {
				away ??= now();
				ctx.onState?.({ state: "offline", since: away });
				if (now() - away > offlineMs) throw failed("remote-offline");
				await sleep(backoff);
				backoff = Math.min(30_000, backoff * 2);
				continue;
			}
			if (away) ctx.onState?.({ state: "working" });
			away = null;
			backoff = 1000;
			const j = r.json ?? {};
			if (r.status === 404) throw failed("remote-job-lost");
			if (r.status !== 200) throw failed(j.error ?? "remote-failed");
			ctx.pending = Array.isArray(j.pending) ? j.pending : [];
			if (j.state === "running") {
				ctx.onState?.({ state: "working", pending: ctx.pending.length });
				if (now() - asked < 1000) await sleep(1000); // B answered at once: do not ask again at once
				continue;
			}
			ctx.pending = [];
			if (j.state === "done") return j;
			if (j.state === "cancelled") return { cancelled: true };
			throw failed(j.error ?? "remote-failed");
		}
	}

	async function runTurn(group, seat, prompt) {
		const computerId = remoteOf(seat);
		const ctx = { cancelled: false, pending: [] };
		const turn = randomBytes(6).toString("hex");
		turns.set(`${group.id}|${seat.seatId}`, ctx);
		try {
			let r;
			try {
				r = await link.call(computerId, "POST", "/turn", { groupId: group.id, seatId: seat.seatId, agentId: seat.agentId, level: seat.permission?.level, model: seat.model ?? null, turn, prompt });
			} catch {
				throw failed("remote-offline");
			}
			if (r.status !== 200) throw failed(r.json?.error ?? "remote-failed");
			ctx.key = r.json.key;
			ctx.computerId = computerId;
			const j = await wait(computerId, ctx.key, ctx);
			if (j.cancelled) return { cancelled: true };
			return { text: String(j.result?.text ?? ""), usage: j.result?.usage ?? {}, sessionId: null };
		} finally {
			turns.delete(`${group.id}|${seat.seatId}`);
		}
	}

	async function runTask(group, seat, task, prompt) {
		const computerId = remoteOf(seat);
		const wt = task.worktree;
		const state = (s) => {
			task.remote = { computerId, computer: nameOf(computerId), ...task.remote, ...s };
			if (s.state !== "offline") delete task.remote.since;
			if (s.state !== "queued") delete task.remote.place;
			if (s.state === "offline") task.remote.since = s.since;
			onProgress(group, task);
		};
		const ctx = { cancelled: false, pending: [], onState: state };
		// Memory only: work.js saves the task, this stays out of it.
		Object.defineProperty(task, "remoteCtx", { value: ctx, enumerable: false, configurable: true, writable: true });
		// A merge conflict left here by work.js `mergeTask`: B does that merge in its own worktree instead.
		const gitDir = text(await git(wt, ["rev-parse", "--path-format=absolute", "--git-dir"]));
		let mergeIn = null;
		if (existsSync(join(gitDir, "MERGE_HEAD"))) {
			mergeIn = readFileSync(join(gitDir, "MERGE_HEAD"), "utf8").trim().split("\n")[0];
			await git(wt, ["merge", "--abort"]).catch(() => {});
		}
		const tip = text(await git(wt, ["rev-parse", "HEAD"]));
		const key = `${group.id}|task|${task.id}@${tip}`;
		task.remote = { computerId, computer: nameOf(computerId), key, state: "starting" };
		onProgress(group, task);
		const ask = async (method, sub, body) => {
			try {
				return await link.call(computerId, method, sub, body);
			} catch {
				throw failed("remote-offline");
			}
		};
		let j = await ask("GET", `/job?key=${encodeURIComponent(key)}`);
		if (j.status === 200 && (j.json.state === "running" || j.json.state === "done")) {
			j = j.json.state === "done" ? j.json : await wait(computerId, key, ctx);
		} else {
			const have = await ask("POST", "/have", { groupId: group.id, commits: [task.from, tip, ...(mergeIn ? [mergeIn] : [])] });
			if (have.status !== 200) throw failed(have.json?.error ?? "remote-failed");
			const dir = mkdtempSync(join(tmpdir(), "dsh-collab-out-"));
			try {
				const b = await makeBundle(wt, { tip, ...(mergeIn ? { merge: mergeIn } : {}) }, have.json.have ?? [], dir);
				let blob = null;
				if (b) {
					blob = { id: randomBytes(16).toString("hex"), path: b.path, size: b.size, sha256: b.sha256 };
					state({ state: "sending", done: 0, size: b.size });
					const via = await link.push(computerId, blob, state);
					state({ state: "sending", via, done: b.size, size: b.size });
				}
				const r = await ask("POST", "/task", { groupId: group.id, taskId: task.id, branch: task.branch, tip, mergeIn, ...(b ? { refs: b.refs, blob: { id: blob.id, size: blob.size, sha256: blob.sha256 } } : {}), agentId: seat.agentId, model: seat.model ?? null, prompt });
				if (r.status !== 200) throw failed(r.json?.error ?? "remote-failed");
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
			state({ state: "working" });
			j = await wait(computerId, key, ctx);
		}
		if (j.cancelled) return { cancelled: true };
		if (j.blob) {
			state({ state: "receiving", done: 0, size: j.blob.size });
			const got = await link.pull(computerId, j.blob, state);
			state({ state: "checking", via: got.via });
			try {
				const t = await takeBundle(wt, got.path, { expect: { [`refs/heads/${task.branch}`]: "head" }, from: tip, sha256: j.blob.sha256, size: j.blob.size });
				if (t.heads.head !== j.head) throw failed("bundle-refs");
				await git(wt, ["merge", "--ff-only", "-q", t.heads.head]);
				await dropRefs(wt, t.refs);
			} finally {
				got.cleanup();
			}
		} else if (j.head && j.head !== tip) {
			throw failed("bundle-missing");
		}
		state({ state: "back" });
		return { text: String(j.result?.text ?? ""), usage: j.result?.usage ?? {}, sessionId: null };
	}

	const runner = Object.create(local);
	return Object.assign(runner, {
		available: (seat) => (remoteOf(seat) ? { ok: true } : local.available(seat)),
		canRead: (seat) => (remoteOf(seat) ? false : local.canRead?.(seat) ?? false),
		run: (group, seat, prompt) => (remoteOf(seat) ? runTurn(group, seat, prompt) : local.run(group, seat, prompt)),
		async runTask(group, seat, task, prompt) {
			if (!remoteOf(seat)) return local.runTask(group, seat, task, prompt);
			try {
				return await runTask(group, seat, task, prompt);
			} catch (err) {
				if (task.remote) {
					task.remote = { ...task.remote, state: "failed", error: String(err?.code ?? err?.message ?? "failed").slice(0, 60) };
					onProgress(group, task);
				}
				throw err;
			}
		},
		async cancelTask(task, opts) {
			if (!task.remote?.key) return local.cancelTask(task, opts);
			if (task.remoteCtx) task.remoteCtx.cancelled = true;
			const n = task.remoteCtx?.pending?.length ?? 0;
			await cancelRemote(task.remote.computerId, task.remote.key);
			return n;
		},
		pendingTask: (task) => (task.remote?.key ? (task.remoteCtx?.pending ?? []).map((p) => ({ ...p, computerId: task.remote.computerId, computer: task.remote.computer, remote: true })) : local.pendingTask?.(task) ?? []),
		pending(seat) {
			if (!remoteOf(seat)) return local.pending(seat);
			const ctx = [...turns.entries()].find(([k]) => k.endsWith(`|${seat.seatId}`))?.[1];
			return (ctx?.pending ?? []).map((p) => ({ ...p, computerId: seat.computerId, remote: true }));
		},
		cancel(seat) {
			if (!remoteOf(seat)) return local.cancel(seat);
			let n = 0;
			for (const [k, ctx] of turns) {
				if (!k.endsWith(`|${seat.seatId}`)) continue;
				ctx.cancelled = true;
				n += ctx.pending.length;
				if (ctx.key) void cancelRemote(ctx.computerId, ctx.key);
			}
			return n;
		},
		/** Stop-all of a group: every job of it on every computer of its seats. */
		async stopGroup(group) {
			for (const id of new Set(group.seats.map(remoteOf).filter(Boolean))) {
				try {
					await link.call(id, "POST", "/cancel", { groupId: group.id });
				} catch {
					/* the per-job cancels above are retried */
				}
			}
		},
		dispose() {
			clearInterval(timer);
		},
		flush,
	});
}
