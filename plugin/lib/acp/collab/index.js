/**
 * 协同 (T-390, H1): the routes and frames of the group thread (design §12), behind the same two switches as the old
 * team discussion, which this replaces: the plugin's `agentHub.roundtable` (with `agentHub.enabled`) and the app's
 * `feature.roundtable`. Off, nothing here exists: every route is 404 and no frame is sent (lib/acp/wire.js).
 *
 *   GET  /agents/group                         the groups (index rows: title, seats, last message, needs-you count)
 *   POST /agents/group                         make one { title, folder?, seats: [{ agentId, role, permission?, model? }], budget? }
 *   GET  /agents/group/<id>?after=&limit=      a page of messages, the group, its state and what needs the user
 *   POST /agents/group/<id>/send               { text, to: "host" | "all" | [seatId…], refs? }  → 202
 *                                              refs: conversations from the @ picker (T-212's shape), read here
 *   GET  /agents/group/<id>/file-mentions?q=   the @ picker's Files tab: the group's folder (feature `collab-mentions`)
 *   POST /agents/group/<id>/stop               stop everything (no confirmation: nothing is lost)
 *   POST /agents/group/<id>/seat               { seatId, permission? | model? | host: true | remove: true } or { add: {…} }
 *   POST /agents/group/<id>/ask                { askId }: a member's question for the user is settled
 *   POST /agents/group/<id>/archive            { archived }
 * H2 (the work phase, ./work.js; feature `collab-board`):
 *   GET  /agents/group/<id>/board              the tasks and the run (main's commits, what is pending)
 *   POST /agents/group/<id>/plan               { planId, action: "start" | "drop", owners?: { T1: seatId }, remove?: [T…] }
 *                                              Start is the user's approval of the whole plan (owner Q5)
 *   POST /agents/group/<id>/task/<T…>          { action: "cancel" | "retry" | "reassign", owner? }
 *   POST /agents/group/<id>/merge              { action: "undo" | "cleanup" | "ff" }  (ff: try main again)
 *   frames  group/message { groupId, message }, group/state { groupId, speaking, queue, budgetLeft, needsYou, seats },
 *           group/board { groupId, tasks, work }
 *
 * Phones only (a computer device is 403, as for every Hub write: D23). The old `/agents/discussion*` routes answer 410
 * `discussion-replaced` (lib/acp/wire.js). Approvals are answered on the existing `/agents/respond` (the cards carry
 * `groupId` and `seatId`).
 */
import { join } from "node:path";
import { sendJson } from "../../http-util.js";
import { AGENT_ID, DSH_AGENT_ID } from "../switches.js";
import { createCollabEngine, forPhone, limitsOf } from "./engine.js";
import { folderFileMentions } from "../../file-mentions.js";
import { buildConversationReferences, parseConversationRefs } from "../../conversation-mentions.js";
import { createGroupStore, uuidOfGroup } from "./store.js";
import { createDshSeats, createSeatRunner } from "./seats.js";
import { migrateDiscussions } from "./migrate.js";
import { checkSeats, levelOf, projectFolder, SAFEST } from "./permissions.js";
import { createWork, lockSeats } from "./work.js";
import { createGroupRead } from "./group-read.js";

const MAX_SEATS = 8;
const REMOTE_LEVELS = new Set(["read-only", "branch-write"]);
const REMOTE_BODY_MAX = 300 * 1024;
const PAGE = 50;
const isReading = (m) => m === "GET" || m === "HEAD";
const problem = (code, status = 400) => Object.assign(new Error(code), { code, status });
const NAMES = { [DSH_AGENT_ID]: "DSH", "claude-acp": "Claude", "codex-acp": "Codex", "antigravity-acp": "Antigravity" };

export function createCollab({ readConversation = null, dir, hub, catalog, canSee, isPaired, error, readJson, phones, board, deps = () => null, createSession = null, handoffTokens, logger, runner: injected, now = Date.now, branches = null, remote = null }) {
	const dsh = createSession ? createDshSeats({ deps, createSession }) : null;
	const local = injected ?? createSeatRunner({ hub, canSee, dsh, logger });
	// H3 (./remote/): seats on another computer run there; this computer also runs seats for another computer's groups.
	const runner = lockSeats(remote ? remote.wrap(local, (id) => work.touch(id)) : local);
	const remoteHost = remote ? remote.host(lockSeats(local)) : null;
	const store = createGroupStore(join(dir, "groups"));
	const hooks = { answer: (...a) => work.answer(...a), needs: (g) => work.needs(g), stop: (g) => work.stop(g), canWork: (group) => work.canWork(group) };
	const engine = createCollabEngine({ store, runner, onFrame: phones, now, budgetTokens: handoffTokens, logger, work: hooks });
	const work = createWork({ engine, runner, onFrame: phones, now, budgetTokens: handoffTokens, logger, ...(branches ? { branches } : {}) });
	const groupRead = createGroupRead({ engine });
	hub?.setGroupTools?.(groupRead); // T-390: seat sessions get group_read
	try {
		migrateDiscussions({ acpDir: dir, board, engine, logger });
	} catch (err) {
		logger?.warn?.(`mobile-remote: collab: migration failed: ${err?.message ?? err}`);
	}

	const seatView = (g, s) => ({ seatId: s.seatId, agentId: s.agentId, name: s.name, role: s.seatId === g.hostSeat ? "host" : "member", permission: { level: s.permission.level }, model: s.model, sessionId: s.sessionId, ...(s.computerId ? { computerId: s.computerId, computerName: s.computerName ?? null } : {}) });
	const view = (g) => ({ id: g.id, title: g.title, folder: g.folder, hostSeat: g.hostSeat, archived: g.archived, migrated: g.migrated, createdAt: g.createdAt, updatedAt: g.updatedAt, budget: limitsOf(g.budget), seats: g.seats.map((s) => seatView(g, s)), plans: (g.plans ?? []).map((p) => ({ id: p.id, state: p.state })), canWork: work.canWork(g), working: Boolean(g.work?.active), taskSessions: (g.work?.board ?? []).map((t) => t.sessionId).filter(Boolean) });
	function row(id) {
		const g = engine.load(id);
		const last = g.log.findLast((m) => m.kind !== "notice") ?? g.log.at(-1);
		const st = engine.stateOf(id);
		return { ...view(g.group), last: last ? { from: last.from, kind: last.kind, text: last.text.slice(0, 200), at: last.at } : null, needsYou: st.needsYou, running: st.speaking.length > 0 || st.queue > 0 };
	}

	async function agentOk(device, agentId) {
		if (agentId === DSH_AGENT_ID) return true;
		return AGENT_ID.test(agentId) && canSee(device.kind, agentId) && (await catalog.has(agentId));
	}
	async function seatsOf(device, raw, folder) {
		if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_SEATS) throw problem("seats-invalid");
		if (raw.filter((s) => s?.role === "host").length !== 1) throw problem("one-host");
		const seats = [];
		for (const [i, s] of raw.entries()) {
			const agentId = typeof s?.agentId === "string" ? s.agentId : "";
			const computerId = typeof s?.computerId === "string" && s.computerId ? s.computerId : null;
			let away = null;
			if (computerId) {
				// H3 §1: only with the feature on, never DSH, only the two levels a copy of the project allows, only an agent
				// the other computer's user lets in (asked now).
				if (!remote || agentId === DSH_AGENT_ID || !AGENT_ID.test(agentId)) throw problem("remote-unavailable", 409);
				if (!REMOTE_LEVELS.has(levelOf(agentId, s.permission))) throw problem("remote-level-unavailable");
				away = await remote.agentOn(computerId, agentId);
			} else if (!(await agentOk(device, agentId))) throw problem("agent-not-found", 404);
			const base = NAMES[agentId] ?? away?.name ?? (typeof s.name === "string" && s.name.trim() ? s.name.trim().slice(0, 40) : agentId);
			let name = base;
			for (let n = 2; seats.some((x) => x.name.toLowerCase() === name.toLowerCase()); n++) name = `${base} ${n}`;
			seats.push({ seatId: `s${i + 1}`, agentId, name, role: s.role === "host" ? "host" : "member", permission: { level: levelOf(agentId, s.permission) }, model: typeof s.model === "string" && s.model ? s.model.slice(0, 120) : null, ...(computerId ? { computerId, computerName: away.computerName } : {}) });
		}
		checkSeats(seats, folder);
		return seats;
	}

	async function handle(req, res, url, sub, method, device) {
		if (device.kind !== "phone") return error(res, 403, "device-not-allowed");
		try {
			if (sub === "/group") {
				if (isReading(method)) return sendJson(res, 200, { ok: true, groups: store.list().map((g) => row(g.id)) });
				if (method !== "POST") return error(res, 405, "method-not-allowed");
				const body = await readJson(req, res);
				if (body === undefined) return;
				const folder = body?.folder ? projectFolder(body.folder) : null;
				const seats = await seatsOf(device, body?.seats, folder);
				if (!isPaired(device)) return error(res, 404, "not-found");
				const title = typeof body?.title === "string" && body.title.trim() ? body.title.trim().slice(0, 80) : seats.map((s) => s.name).join(", ");
				const g = engine.create({ title, folder, seats, budget: body?.budget, deviceId: device.id });
				return sendJson(res, 200, { ok: true, group: view(g.group) });
			}
			const m = /^\/group\/([^/]+)(\/[a-z-]+)?(?:\/(T\d{1,3}))?$/.exec(sub);
			if (!m) return error(res, 404, "not-found");
			const id = decodeURIComponent(m[1]);
			if (!uuidOfGroup(id) || !engine.load(id)) return error(res, 404, "group-not-found");
			const g = engine.load(id);
			const action = m[2] ?? "";
			if (m[3] && action !== "/task") return error(res, 404, "not-found");
			if (action === "/board") {
				if (!isReading(method)) return error(res, 405, "method-not-allowed");
				return sendJson(res, 200, { ok: true, ...work.boardView(id), plans: work.plans(g) });
			}
			if (action === "/file-mentions") {
				// The @ picker's Files tab: the group's project folder, protected paths left out (lib/file-mentions.js).
				if (!isReading(method)) return error(res, 405, "method-not-allowed");
				if (!g.group.folder) return error(res, 404, "no-folder");
				const r = await folderFileMentions(g.group.folder, url.searchParams.get("q") ?? "");
				return r.error ? error(res, r.status, r.error) : sendJson(res, 200, { ok: true, items: r.items, ...(r.skipped ? { skipped: r.skipped } : {}) });
			}
			if (action === "") {
				if (!isReading(method)) return error(res, 405, "method-not-allowed");
				const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
				const before = Number(url.searchParams.get("before")) || Infinity;
				const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || PAGE));
				const page = g.log.filter((x) => x.seq > after && x.seq < before);
				const messages = url.searchParams.has("after") ? page.slice(0, limit) : page.slice(-limit);
				return sendJson(res, 200, { ok: true, group: view(g.group), messages: messages.map(forPhone), more: url.searchParams.has("after") ? page.length > limit : page.length > messages.length, state: engine.stateOf(id), needsYou: engine.needsYou(id), board: work.boardView(id) });
			}
			if (method !== "POST") return error(res, 405, "method-not-allowed");
			const body = (await readJson(req, res)) ?? undefined;
			if (body === undefined) return;
			if (!isPaired(device)) return error(res, 404, "not-found");
			switch (action) {
				case "/send": {
					// The @ picker's Conversations tab (T-212's refs): read here as for a chat, never by the phone.
					const refs = parseConversationRefs(body?.refs).filter((r) => !g.group.seats.some((s) => s.sessionId === r.id));
					const refBlocks = refs.length && readConversation ? await buildConversationReferences(refs, (ref) => readConversation(ref, device)) : "";
					const sent = engine.send(id, { text: body?.text, to: body?.to, refs: refs.map((r) => ({ id: r.id, title: r.title })), refBlocks });
					return sendJson(res, 202, { ok: true, seq: sent.seq, state: engine.stateOf(id) });
				}
				case "/stop":
					void runner.stopGroup?.(g.group); // H3: the other computers' jobs of this group too
					return sendJson(res, 200, { ok: true, ...engine.stop(id) });
				case "/plan": {
					const planId = typeof body?.planId === "string" ? body.planId : "";
					if (body?.action === "drop") return sendJson(res, 200, work.drop(id, planId));
					if (body?.action !== "start") return error(res, 400, "bad-request");
					return sendJson(res, 200, { ok: true, ...(await work.start(id, { planId, owners: body.owners, remove: body.remove })) });
				}
				case "/task": {
					const tid = m[3];
					if (!tid) return error(res, 404, "not-found");
					if (body?.action === "cancel") return sendJson(res, 200, { ok: true, ...(await work.cancel(id, tid)) });
					if (body?.action === "retry") return sendJson(res, 200, { ok: true, ...work.retry(id, tid) });
					if (body?.action === "reassign" && typeof body.owner === "string") return sendJson(res, 200, { ok: true, ...(await work.reassign(id, tid, body.owner)) });
					return error(res, 400, "bad-request");
				}
				case "/merge": {
					if (!["undo", "cleanup", "ff"].includes(body?.action)) return error(res, 400, "bad-request");
					return sendJson(res, 200, { ok: true, ...(await work.mainAction(id, body.action)) });
				}
				case "/ask": {
					const before = g.group.asks.length;
					g.group.asks = g.group.asks.filter((a) => a.id !== body?.askId);
					if (g.group.asks.length === before) return error(res, 404, "ask-not-found");
					engine.save(id);
					return sendJson(res, 200, { ok: true, state: engine.stateOf(id) });
				}
				case "/archive":
					g.group.archived = body?.archived !== false;
					engine.save(id);
					return sendJson(res, 200, { ok: true, group: view(g.group) });
				case "/seat":
					await changeSeat(device, g, body);
					engine.save(id);
					return sendJson(res, 200, { ok: true, group: view(g.group) });
				default:
					return error(res, 404, "not-found");
			}
		} catch (err) {
			if (err?.status) return error(res, err.status, err.code);
			logger?.warn?.(`mobile-remote: collab: ${err?.message ?? err}`);
			return error(res, 500, "collab-failed");
		}
	}

	/** Per seat: permission, model, host; add or remove. A seat that is speaking is not changed (409). */
	async function changeSeat(device, g, body) {
		const group = g.group;
		if (body?.add) {
			const [seat] = (await seatsOf(device, [{ ...body.add, role: "member" }, { agentId: DSH_AGENT_ID, role: "host" }], group.folder)).slice(0, 1);
			let n = group.seats.length + 1;
			while (group.seats.some((s) => s.seatId === `s${n}`)) n++;
			seat.seatId = `s${n}`;
			for (let k = 2, base = seat.name; group.seats.some((s) => s.name.toLowerCase() === seat.name.toLowerCase()); k++) seat.name = `${base} ${k}`;
			if (group.seats.length >= MAX_SEATS) throw problem("seats-invalid");
			const { role, ...rest } = seat;
			const next = [...group.seats, { ...rest, cursor: 0, joined: false, sessionId: null, cwd: null }];
			checkSeats(next, group.folder);
			group.seats = next;
			return;
		}
		const seat = group.seats.find((s) => s.seatId === body?.seatId);
		if (!seat) throw problem("seat-not-found", 404);
		if (engine.stateOf(group.id).speaking.includes(seat.seatId)) throw problem("seat-speaking", 409);
		if (body.remove === true) {
			if (seat.seatId === group.hostSeat || group.seats.length <= 2) throw problem("seats-invalid");
			runner.cancel(seat);
			group.seats = group.seats.filter((s) => s !== seat);
			return;
		}
		if (body.host === true) {
			group.hostSeat = seat.seatId;
			for (const s of group.seats) s.joined = false; // everyone's role changed: the rules go once more
			return;
		}
		if (body.permission !== undefined) {
			const level = levelOf(seat.agentId, body.permission ?? SAFEST);
			if (seat.computerId && !REMOTE_LEVELS.has(level)) throw problem("remote-level-unavailable");
			checkSeats(group.seats.map((s) => (s === seat ? { ...s, permission: { level } } : s)), group.folder);
			if (level !== seat.permission.level) {
				runner.cancel(seat);
				seat.permission = { level };
				seat.sessionId = null; // the next call opens a session in the folder and mode of the new level
				seat.cwd = null;
				seat.joined = false;
			}
		}
		if (typeof body.model === "string") {
			seat.model = body.model.slice(0, 120) || null;
			const s = seat.sessionId ? hub?.sessions?.get(seat.sessionId) : null;
			const opt = (s?.configOptions ?? []).find((o) => o?.category === "model" || o?.id === "model");
			if (s && opt && seat.model) {
				try {
					const r = await s.client.setConfigOption(s.agentSessionId, opt.id, seat.model);
					if (Array.isArray(r?.configOptions)) s.configOptions = r.configOptions;
				} catch {
					/* taken on the next new session */
				}
			}
		}
	}

	/** After a restart: every run that was under way carries on (./work.js `resume`). */
	function resumeAll() {
		for (const row of store.list()) {
			if (!row.work?.active) continue;
			const g = engine.load(row.id);
			if (g) work.resume(g);
		}
	}
	if (!injected) setImmediate(() => {
		try {
			resumeAll();
		} catch (err) {
			logger?.warn?.(`mobile-remote: collab: runs not resumed: ${err?.message ?? err}`);
		}
	});

	/** H3: `/agents/collab-remote/*`: the phone's two routes here, everything else another computer's (./remote/host.js). */
	async function handleRemote(req, res, url, sub, method, device) {
		if (!remote) return error(res, 404, "not-found");
		const rest = sub.slice("/collab-remote".length);
		try {
			if (device.kind === "phone") {
				const body = method === "POST" ? await readJson(req, res) : undefined;
				if (method === "POST" && body === undefined) return;
				if (!isPaired(device)) return error(res, 404, "not-found");
				const r = await remote.phoneRoute(method, rest, body);
				return r ? sendJson(res, r.status, r.json) : error(res, 404, "not-found");
			}
			if (device.kind !== "computer") return error(res, 403, "device-not-allowed");
			const raw = await new Promise((resolve) => {
				const parts = [];
				let n = 0;
				req.on("data", (c) => {
					n += c.length;
					if (n <= REMOTE_BODY_MAX) parts.push(c);
				});
				req.on("end", () => resolve(n > REMOTE_BODY_MAX ? null : Buffer.concat(parts)));
				req.on("error", () => resolve(null));
			});
			if (!raw) return error(res, 413, "too-large");
			const r = await remoteHost.call({ method, sub: rest, query: url.searchParams, body: raw, device });
			if (r.bytes) {
				res.writeHead(r.status, { "content-type": "application/octet-stream", "content-length": r.bytes.length, "cache-control": "no-store" });
				return res.end(r.bytes);
			}
			return r.status === 200 ? sendJson(res, 200, r.json) : error(res, r.status, r.json?.error ?? "failed");
		} catch (err) {
			if (err?.status) return error(res, err.status, err.code);
			logger?.warn?.(`mobile-remote: collab-remote: ${err?.message ?? err}`);
			return error(res, 500, "collab-remote-failed");
		}
	}

	return {
		handle,
		handleRemote,
		remoteHost,
		engine,
		work,
		resumeAll,
		busy: () => engine.busy() || work.busy(),
		/** Every DSH session event (lib/index.js): a DSH seat's answer. */
		dshEvent: (session, event) => dsh?.onEvent(session, event),
		groupRead,
		dispose() {
			remote?.dispose();
			runner.dispose?.();
			hub?.setGroupTools?.(null);
			for (const g of engine.groups.values()) if (g.round) g.round.queue.length = 0;
		},
	};
}
