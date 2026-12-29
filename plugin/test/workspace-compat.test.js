// Node 24. All services use synthetic data. No network, profiles or Git commands.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { sendError } from "../lib/http-util.js";
import { buildSeed } from "../lib/session-import.js";
import { createExecHostRoutes } from "../lib/host-exec-host.js";
import { createScheduleRoutes } from "../lib/host-schedule.js";
import { createGitReadService } from "../lib/git-read-service.js";
import { createBundledGitReadProvider } from "../lib/git-read-bundled-provider.js";
import { legacyHeaderDirectory, localSessionDirectory, sessionDirectoryById, sessionForToolEvents, workspacePaths } from "../lib/workspace-compat.js";
import { handleFilesRoutes } from "../lib/routes/files.js";
import { handleGitRoutes } from "../lib/routes/git.js";
import { handleHistoryRoutes } from "../lib/routes/history.js";
import { isVisibleConversationMessage, summarizeEvent } from "../lib/timeline.js";
import { hubEventsOfDsh } from "../lib/acp/dsh-source.js";
import { ResumableUploads, UPLOAD_LIMITS } from "../lib/resumable-upload.js";
import { dshEventAdapter } from "../lib/turn-result.js";
import { classifyApproval, createApprovalRisk } from "../lib/approval-risk.js";

// Path protection resolves metadata relative to the home. Keep even those lookups in the fixture.
const syntheticHome = join(import.meta.dirname, ".fixture-home");
process.env.HOME = syntheticHome;
process.env.USERPROFILE = syntheticHome;
process.env.DSH_HOME = join(syntheticHome, ".dsh");

const checkpointGit = `data:text/javascript,${encodeURIComponent([
	"export const calls = [];",
	"export const fixture = {};",
	"export async function gitLocation(cwd) { calls.push(cwd); if (fixture.locate) return fixture.locate(cwd); throw Object.assign(Error(), { code: 'parallel-not-git' }); }",
	"export function git() { calls.push('unexpected-git'); throw Error('test must not run Git'); }",
].join("\n"))}`;
const hooks = registerHooks({
	resolve(spec, context, next) {
		if (spec === "@deepseek-ai/dsh-llm") return { url: "data:text/javascript,export function createUserMessage(){throw Error()}", shortCircuit: true };
		if (spec === "../card-note.js") return { url: "data:text/javascript,export function markPhoneSession(){}", shortCircuit: true };
		if (spec === "./acp/parallel.js" && context.parentURL?.endsWith("/lib/checkpoints.js?synthetic")) {
			return { url: checkpointGit, shortCircuit: true };
		}
		if (spec === "../protected-paths.js" && context.parentURL?.endsWith("/lib/routes/session-import.js")) {
			return { url: "data:text/javascript,export function isProtectedPath(){return false}", shortCircuit: true };
		}
		if (spec === "../session-import.js" && context.parentURL?.endsWith("/lib/routes/session-import.js")) {
			const source = `export * from ${JSON.stringify(import.meta.resolve("../lib/session-import.js"))}; export const createImportStore = () => new Map();`;
			return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
		}
		return next(spec, context);
	},
});
const { createSession } = await import("../lib/routes/sessions.js");
const { handleSessionImportRoutes } = await import("../lib/routes/session-import.js");
const { createCheckpoints } = await import("../lib/checkpoints.js?synthetic");
const { calls: checkpointGitCalls, fixture: checkpointGitFixture } = await import(checkpointGit);
hooks.deregister();

const root = realpathSync(import.meta.dirname);
const other = dirname(root);
const body = { preset: "standard", provider: "example", model: "m" };
const response = () => ({ on() {}, writeHead(status) { assert(!this.status); this.status = status; }, end(json) { this.body = JSON.parse(json); } });
const url = new URL("https://example.invalid/?sessionId=s");

function fixture(cwds = [root]) {
	const calls = [];
	const spaces = cwds.map((_, i) => ({ id: `w${i}`, title: "Project", defaultEnvironmentId: `e${i}`, sessionIds: [],
		async attachSession(id) { calls.push(`attach:${this.id}`); this.sessionIds.push(id); },
	}));
	const registry = {
		environments: { mainDirectory: id => cwds[Number(id.slice(1))] },
		list: () => spaces,
		get: id => spaces.find(w => w.id === id),
		resolveByPath: assert.fail,
		resolveBySession: id => spaces.find(w => w.sessionIds.includes(id)),
		findByMainDirectory: async cwd => spaces.filter((w, i) => cwds[i] === cwd),
		create: assert.fail,
	};
	const live = { id: "s", header: { cwd: other } };
	const services = {
		workspaceRegistry: registry,
		workingDirectory: { get: () => root, host: () => undefined },
		sessions: { get: id => id === live.id ? live : undefined },
		agents: {
			create: opts => { calls.push(opts); return handle(opts.sessionId); },
			createFromData: (data, options) => { calls.push({ data, options }); return handle(data.id); },
		},
		sessionData: { create: (id, meta, options) => ({ id, meta, options }) },
		agentPresets: { resolve: id => ({ id }), mount: (c, id) => calls.push(`mount:${id}`) },
	};
	const handle = id => ({ agent: { id, session: { id } }, dispose: () => calls.push("dispose") });
	const ctx = { get: name => services[name], logger: {} };
	const deps = { ctx, error: sendError, apiRpc: method => calls.push(method), failureDetail: () => "failed",
		applyPermissionPreset: (s, name) => calls.push(`permission:${name}`), readJson: async req => req };
	async function create(extra = {}, seed, rememberImport) {
		const res = response();
		const made = await createSession(deps, res, { ...body, ...extra }, { seed, rememberImport });
		return { made, res };
	}
	return { create, calls, services, spaces, ctx, live, registry, deps };
}

test("environment main directories preserve workspace IDs and the mobile path field", async () => {
	const { registry, spaces, deps } = fixture([root, other]);
	spaces[0].sessionIds.push("s");
	assert.deepEqual(workspacePaths(registry), [root, other]);
	const res = response();
	await handleFilesRoutes(deps, {}, res, url, "/workspaces", "GET", {});
	assert.deepEqual(res.body.workspaces[0], { id: "w0", path: root, title: "Project", sessionIds: ["s"] });
	spaces[0].path = other;
	registry.environments.mainDirectory = () => { throw Error("offline"); };
	assert.deepEqual(workspacePaths(registry), []);
	const failed = response();
	await handleFilesRoutes(deps, {}, failed, url, "/workspaces", "GET", {});
	assert.equal(failed.status, 503);
});

test("an explicit workspace ID disambiguates a shared main directory", async () => {
	const { calls, create, spaces } = fixture([root, root]);
	for (const request of [{ cwd: root }, {}, { cwd: other, workspaceId: "w1" }, { workspaceId: "deleted" }, { hostId: "remote" }]) {
		const { res } = await create(request);
		assert([400, 404, 409].includes(res.status));
		assert.deepEqual(calls, []);
	}
	const { made } = await create({ workspaceId: "w1", cwd: root, permissionPreset: "workspace-write" });
	assert.equal(calls[0].meta.cwd, root);
	assert.equal("seed" in calls[0], false);
	assert.deepEqual(calls.slice(1), ["session.selectModel", "permission:workspace-write", "attach:w1"]);
	assert.deepEqual(spaces[0].sessionIds, []);
	assert.deepEqual(spaces[1].sessionIds, [made.sessionId]);
});

test("new directory registration uses the environment and verifies ownership", async () => {
	const { create, registry, calls, spaces } = fixture();
	let created = false;
	registry.findByMainDirectory = async () => created ? spaces : [];
	registry.create = async cwd => { assert.equal(cwd, root); created = true; return spaces[0]; };
	assert((await create({ cwd: root })).made);
	assert.equal(calls.at(-1), "attach:w0");
	registry.resolveBySession = () => ({ id: "another" });
	const { res } = await create({ cwd: root });
	assert.equal(res.status, 409);
	assert.equal(res.body.error, "workspace-attach-failed");
	assert.ok(res.body.sessionId);
});

test("no parent workspace, no fallback after a resolution failure and no false success on attachment failure", async () => {
	const { create, registry, calls, spaces } = fixture();
	const findByMainDirectory = registry.findByMainDirectory;
	registry.findByMainDirectory = async () => { throw Error("missing"); };
	assert.equal((await create({ cwd: other })).res.status, 400);
	assert.deepEqual(calls, []);
	registry.findByMainDirectory = findByMainDirectory;
	spaces[0].attachSession = () => { throw Error("private details"); };
	const { res } = await create({ workspaceId: "w0" });
	assert.equal(res.status, 409);
	assert.equal(res.body.sessionId, calls[0].sessionId);
	assert.doesNotMatch(res.body.detail, /private/);
	assert(!calls.includes("dispose"));
});

test("import transfers the nonempty log exactly once and mounts the selected preset", async () => {
	const { create, calls, services } = fixture();
	const seed = buildSeed({ messages: [{ role: "user", text: "example" }] });
	const { made } = await create({}, seed);
	const [{ data, options }] = calls;
	assert.deepEqual(data, { id: made.sessionId, meta: { cwd: root, agentPreset: body.preset }, options: { seed } });
	assert.deepEqual(options.agentOptions, { provider: body.provider, model: body.model });
	await options.setup({});
	assert.equal(calls.at(-1), "mount:standard");
	services.agents.create = assert.fail;
	services.agents.createFromData = () => { throw Error("failed"); };
	assert.equal((await create({}, seed)).res.status, 500);
	delete services.sessionData;
	assert.equal((await create({}, seed)).res.status, 503);
});

test("empty seeds stay on create, legacy workspaces and nonempty seeds stay supported", async () => {
	const { create, calls, services } = fixture();
	await create({}, []);
	assert(!("seed" in calls[0]));
	delete services.agents.createFromData;
	delete services.sessionData;
	services.workspaceRegistry = { resolveByPath: cwd => ({ path: cwd, attachSession: () => calls.push("legacy") }) };
	const seed = [{ seq: 0, type: "turn/start" }];
	await create({ cwd: root }, seed);
	assert.deepEqual(calls.at(-3).seed, seed);
	assert.equal(calls.at(-1), "legacy");
});

test("a known local-only legacy host keeps cold directories and supports creation without a registry", async () => {
	const { create, services, ctx, calls, live } = fixture();
	delete services.workspaceRegistry;
	delete services.workingDirectory;
	services.pluginPackages = { resolution: { entries: [{ name: "@deepseek-ai/dsh", scope: "installation", version: "0.2.2-rc.5" }] } };
	services.sessionQuery = { listSessions: () => [{ header: { id: "cold", cwd: root } }] };
	assert.equal(legacyHeaderDirectory(ctx, live.header), other);
	assert.equal(await sessionDirectoryById(ctx, "cold"), root);
	assert((await create({ cwd: root })).made);
	assert.equal(calls[0].meta.cwd, root);
	services.toolExecHosts = {};
	assert.equal(legacyHeaderDirectory(ctx, live.header), undefined);
	assert.equal(await sessionDirectoryById(ctx, "cold"), undefined);
});

test("primitive requests and invalid destinations never create sessions", async () => {
	const { deps, create, calls } = fixture();
	for (const request of [null, false, 2, "", []]) {
		const res = response();
		await createSession(deps, res, request);
		assert.equal(res.body.error, "bad-request");
	}
	assert.equal((await create({ workspaceId: 3 })).res.body.error, "invalid-workspace-id");
	assert.equal((await create({ cwd: [] })).res.body.error, "cwd-not-a-directory");
	assert.deepEqual(calls, []);
});

test("danger confirmation precedes workspace creation, configuration failure disposes the handle before attachment", async () => {
	const { create, calls, deps, registry } = fixture();
	let registered = false;
	registry.create = () => { registered = true; };
	for (const permissionPreset of ["danger-full-access", {}, ""]) assert.equal((await create({ cwd: other, permissionPreset })).res.status, 400);
	assert(!registered);
	assert.equal(calls.length, 0);
	deps.applyPermissionPreset = () => { throw Object.assign(Error(), { status: 403 }); };
	const { res } = await create({ permissionPreset: "danger-full-access", confirmDanger: true });
	assert.equal(res.status, 403);
	assert.deepEqual(calls.slice(1), ["session.selectModel", "dispose"]);
});

test("Git bindings re-check the session host, current directory, owner and repository containment", async () => {
	const { ctx, spaces, services, registry } = fixture([root, other]);
	spaces[0].sessionIds.push("s");
	let probes = 0;
	const provider = { repositoryRoot: cwd => { probes++; return cwd; } };
	const git = createGitReadService(ctx, { bundledProvider: provider });
	services.subprocess = { spawn: assert.fail };
	assert(createBundledGitReadProvider(ctx).capabilities().available);
	const { repositoryId } = await git.repositoryForSession("s");
	assert.equal(await git.rootFor("s", repositoryId), root);
	services.workingDirectory.host = () => ({ id: "server", cwd: root });
	await assert.rejects(git.rootFor("s", repositoryId), { status: 403 });
	assert.equal(probes, 2);
	services.workingDirectory.host = () => undefined;
	services.workingDirectory.get = () => other;
	await assert.rejects(git.repositoryForSession("s"), { status: 403 });
	services.workingDirectory.get = () => root;
	provider.repositoryRoot = () => other;
	await assert.rejects(git.repositoryForSession("s"), { status: 403 });
	registry.environments.mainDirectory = () => undefined;
	assert.equal(createBundledGitReadProvider(ctx).capabilities().available, false);
});

test("local file operations fail closed for unknown or remote hosts, even with a valid local header", async () => {
	const { services, live, ctx, deps } = fixture();
	assert.equal(localSessionDirectory(ctx, live), root);
	services.agents.get = () => ({ session: live });
	for (const host of [() => ({ id: "server", cwd: root }), () => { throw Error(); }, undefined]) {
		services.workingDirectory.host = host;
		assert.equal(await sessionDirectoryById(ctx, "s"), undefined);
		const res = response();
		await handleFilesRoutes(deps, {}, res, url, "/code-search", "GET", {});
		assert.equal(res.status, 409);
	}
	services.workingDirectory.host = () => undefined;
	services.execHostPolicy = { currentHost: () => ({ kind: "local" }), allowedHosts: () => [{ kind: "exec-host" }] };
	assert.equal(localSessionDirectory(ctx, live), undefined);
});

test("a cold upload check disposes each observation and never reuses a stale local directory", async () => {
	const { ctx, services } = fixture();
	let disposed = 0;
	for (const host of [null, { id: "server", cwd: root }, undefined]) {
		services.sessionQuery = { observeSession: async id => ({ header: { id, cwd: other },
			projections: { values: { workingDirectoryHost: host, workingDirectory: root } }, [Symbol.dispose]() { disposed++; } }) };
		assert.equal(await sessionDirectoryById(ctx, "cold"), host === null ? root : undefined);
	}
	assert.equal(disposed, 3);
});

test("the 0.4 execution-host route is read-only, unsupported switches cannot reach the gateway", async () => {
	const { live } = fixture();
	let write = false;
	const values = { workingDirectoryHost: { id: "server", cwd: "/tmp" } };
	const handler = createExecHostRoutes({ sessions: () => ({ get: () => live }), projections: () => ({ snapshot: () => ({ values }) }),
		workspaceHosts: () => true, apiRpc: assert.fail, readJson: async req => req, writeAllowed: () => write });
	const res = response();
	await handler({}, res, "/exec-host", "GET", url);
	assert.deepEqual(res.body.selection, { host: "server", cwd: "/tmp" });
	assert.equal(res.body.available, false);
	for (const confirm of [false, true]) {
		const denied = response();
		await handler({ sessionId: "s", host: null, confirm }, denied, "/exec-host/select", "POST", url);
		assert.equal(denied.status, 403);
	}
	write = true;
	const unsupported = response();
	await handler({ sessionId: "s", host: null, confirm: true }, unsupported, "/exec-host/select", "POST", url);
	assert.equal(unsupported.status, 503);
	delete values.workingDirectoryHost;
	const unknown = response();
	await handler({}, unknown, "/exec-host", "GET", url);
	assert.equal(unknown.status, 503);
});

test("old host selection requires a confirmed result from the original gateway", async () => {
	const calls = [];
	const handler = createExecHostRoutes({ readJson: async req => req, writeAllowed: () => true,
		apiRpc: (method, args) => { calls.push([method, args]); return { host: args.handle, cwd: args.cwd }; } });
	const res = response();
	await handler({ sessionId: "s", host: "server", cwd: "/tmp", confirm: true }, res, "/exec-host/select", "POST", url);
	assert.equal(res.status, 200);
	assert.deepEqual(calls, [["execHostOption.setSelection", { sessionId: "s", handle: "server", cwd: "/tmp" }]]);
});

test("schedule updates send a unique workspace ID and refuse ambiguous directories before editing", async () => {
	const { registry, spaces } = fixture([root, root]);
	const edits = [];
	const handler = createScheduleRoutes({ registry: () => registry, service: () => ({ catalog() {}, edit: spec => { edits.push(spec); return spec; } }) });
	async function schedule(target) {
		const res = response();
		await handler(Readable.from([Buffer.from(JSON.stringify({ target }))]), res, "/schedules/s", "PATCH", url);
		return res.status;
	}
	assert.equal(await schedule({ kind: "session", sessionId: "s", workspaceId: "w0" }), 400);
	assert.equal(await schedule({ kind: "new", cwd: root, hostId: "other" }), 400);
	assert.equal(await schedule({ kind: "new", cwd: root, sessionId: "s" }), 400);
	assert.equal(await schedule({ kind: "new", cwd: root }), 409);
	assert.equal(edits.length, 0);
	assert.equal(await schedule({ kind: "new", workspaceId: "w1" }), 200);
	spaces.pop();
	assert.equal(await schedule({ kind: "new_once", cwd: root }), 200);
	assert.deepEqual(edits.map(e => e.patch.target.create), [{ workspaceId: "w1" }, { workspaceId: "w0" }]);
});

function checkpointFixture() {
	const { ctx, live, services, deps } = fixture([root, other]);
	const checkpoints = createCheckpoints({ enabled: () => true });
	const tracker = { start() {}, end() {}, cancel() {}, toolCall: assert.fail };
	let start, end;
	const observe = dshEventAdapter(tracker, { checkpoints: {
		...checkpoints,
		turnStart: data => { start = checkpoints.turnStart(data); },
		turnEnd: data => { end = checkpoints.turnEnd(data); },
	} });
	let authorizations = 0;
	deps.checkpoints = checkpoints;
	deps.gitRead = { authorizeFolder() { authorizations++; } };
	const event = (type, turn = 1) => observe(sessionForToolEvents(ctx, live), { type, data: { turn } });
	async function restore(previewId = "none") {
		const res = response();
		await handleGitRoutes(deps, { sessionId: live.id, previewId, confirm: true, newSession: true }, res, new URL("/git/checkpoints/restore", url),
			"/git/checkpoints/restore", "POST", {});
		return [res.status, res.body.error];
	}
	return { checkpoints, deps, event, live, restore, services, settleStart: () => start, settleEnd: () => end, authorizations: () => authorizations };
}

test("mixed-host turns stay busy while ineligible for checkpoints, even after switching to local-only", async () => {
	const { checkpoints, event, live, services, restore, settleStart, settleEnd, authorizations } = checkpointFixture();
	const firstCall = checkpointGitCalls.length;
	const local = { kind: "local" };
	const remote = { kind: "exec-host", id: "server", cwd: "/srv" };
	const policy = { currentHost: () => local, allowedHosts: () => [local, remote] };
	services.execHostPolicy = policy;
	event("turn/start");
	await settleStart();
	assert.equal(checkpoints.isRunning(live.id), true);
	assert.deepEqual(await restore(), [409, "turn-running"]);
	assert.equal(authorizations(), 0);
	policy.allowedHosts = () => [local];
	event("turn/end");
	assert.equal(await settleEnd(), null);
	assert.equal(checkpoints.isRunning(live.id), false);
	assert.equal(checkpoints.cwdOf(live.id), null);
	assert.deepEqual(checkpointGitCalls.slice(firstCall), []);
	assert.deepEqual(await restore(), [404, "checkpoint-preview-not-found"]);
});

test("a local directory change retains the restore lock until turn/end and leaves the following turn eligible", async (t) => {
	const { checkpoints, event, live, services, restore, settleStart, settleEnd, authorizations } = checkpointFixture();
	const firstCall = checkpointGitCalls.length;
	let releaseBaseline;
	checkpointGitFixture.locate = () => new Promise(resolve => { releaseBaseline = resolve; });
	t.after(() => { delete checkpointGitFixture.locate; });
	event("turn/start");
	assert.deepEqual(checkpointGitCalls.slice(firstCall), [root]);
	assert.equal(checkpoints.cwdOf(live.id), root);
	services.workingDirectory.get = () => other;
	event("workspace-root/change");
	assert.equal(checkpoints.cwdOf(live.id), null);
	assert.equal(checkpoints.isRunning(live.id), true);
	assert.deepEqual(await restore(), [409, "turn-running"]);
	assert.equal(authorizations(), 0);
	event("turn/end");
	assert.equal(await settleEnd(), null);
	releaseBaseline({ root });
	await settleStart();
	delete checkpointGitFixture.locate;
	assert.equal(checkpoints.isRunning(live.id), false);
	assert.deepEqual(checkpointGitCalls.slice(firstCall), [root]);
	assert.deepEqual(await restore(), [404, "checkpoint-preview-not-found"]);
	event("turn/start", 2);
	await settleStart();
	assert.equal(checkpoints.cwdOf(live.id), other);
	event("turn/end", 2);
	await settleEnd();
	assert.deepEqual(checkpointGitCalls.slice(firstCall), [root, other, other]);
});

test("restore consults the host when no start event was observed, including a turn started during authorization", async () => {
	const { checkpoints, deps, live, services, restore } = checkpointFixture();
	const firstCall = checkpointGitCalls.length;
	const agent = { status: "running" };
	services.agents.get = () => agent;
	assert.equal(checkpoints.isRunning(live.id), false);
	assert.deepEqual(await restore(), [409, "turn-running"]);
	await assert.rejects(checkpoints.restore({ sessionId: live.id, cwd: root, confirm: true, isSessionRunning: () => agent.status === "running" }),
		{ status: 409, code: "turn-running" });
	agent.status = "idle";
	deps.gitRead.authorizeFolder = () => { agent.status = "busy"; };
	assert.deepEqual(await restore(), [409, "turn-running"]);
	assert.deepEqual(checkpointGitCalls.slice(firstCall), []);
});

test("disposal clears an unfinished turn and a stale terminal event cannot unlock its replacement", async () => {
	const { checkpoints, live, event, settleStart, settleEnd } = checkpointFixture();
	event("turn/start");
	await settleStart();
	checkpoints.forgetSession(live.id);
	assert.equal(checkpoints.isRunning(live.id), false);
	assert.equal(checkpoints.cwdOf(live.id), null);
	event("turn/start", 2);
	await settleStart();
	event("turn/end", 1);
	assert.equal(await settleEnd(), null);
	assert.equal(checkpoints.isRunning(live.id), true);
	event("turn/end", 2);
	await settleEnd();
	assert.equal(checkpoints.isRunning(live.id), false);
});

test("remote approvals retain the warning and preview without generating a local diff", () => {
	let extraReads = 0;
	const risk = createApprovalRisk({ extras: () => { extraReads++; } });
	const observe = dshEventAdapter({}, { onToolCall: risk.noteCall, checkpoints: null });
	observe({ id: "s", header: {} }, { type: "tool/call", data: { callId: "call", name: "delete", arguments: { path: "/tmp/example" } } });
	const frame = risk.frame("r", "s", "a", { callId: "call", toolName: "delete" });
	assert.ok(frame.risk.reasons.includes("delete"));
	assert.ok(frame.preview);
	assert.equal(extraReads, 0);
});

test("an imported session is remembered before attachment can fail", async () => {
	const { spaces, create } = fixture();
	let remembered;
	spaces[0].attachSession = id => { assert.equal(remembered, id); throw Error(); };
	const { res } = await create({}, [{ seq: 0 }], id => { remembered = id; });
	assert.equal(res.status, 409);
	assert.ok(remembered);
	assert.equal(res.body.sessionId, remembered);
});

test("missing directories, missing registries and failed projections never become the process directory", async () => {
	const { create, services, calls, live, ctx } = fixture([]);
	assert.equal((await create()).res.status, 503);
	delete services.workspaceRegistry;
	assert.equal((await create({ cwd: root })).res.status, 503);
	assert.equal(calls.length, 0);
	delete services.workingDirectory;
	assert.equal(localSessionDirectory(ctx, live), undefined);
	const values = { workingDirectory: root, workingDirectoryHost: null };
	services.sessionProjections = { getProjections: () => ({ values, meta: { workingDirectoryHost: { error: true } } }) };
	assert.equal(localSessionDirectory(ctx, live), undefined);
	services.sessionProjections.getProjections = () => ({ values });
	assert.equal(localSessionDirectory(ctx, live), root);
	services.sessionQuery = { observeSession: async id => ({ header: { id }, projections: { values, error: Error() } }) };
	assert.equal(await sessionDirectoryById(ctx, "cold"), undefined);
});

test("a changing environment is detected during creation before linking or reporting success", async () => {
	const { registry, deps, spaces, create } = fixture();
	deps.apiRpc = () => { registry.environments.mainDirectory = () => other; };
	assert.equal((await create({ workspaceId: "w0" })).res.status, 409);
	assert.deepEqual(spaces[0].sessionIds, []);
	registry.environments.mainDirectory = () => root;
	deps.apiRpc = () => {};
	spaces[0].attachSession = function (id) { this.sessionIds.push(id); registry.environments.mainDirectory = () => other; };
	const { res } = await create({ workspaceId: "w0" });
	assert.equal(res.status, 409);
	assert.equal(res.body.sessionId, spaces[0].sessionIds[0]);
});

test("remote file coordinates are refused before reads and session resolution", async () => {
	const { deps } = fixture();
	const res = response();
	await handleFilesRoutes(deps, {}, res, new URL("https://example.invalid/files?hostId=srv&path=/dummy"), "/files", "GET", {});
	assert.equal(res.status, 400);
	assert.equal(res.body.error, "unsupported-host");
});

test("mixed hosts suppress event-driven local reads while session Git stays on the current local host", async () => {
	const { ctx, services, live, spaces } = fixture();
	spaces[0].sessionIds.push(live.id);
	const local = { kind: "local" };
	const remote = { kind: "exec-host", id: "other", cwd: "/srv" };
	const policy = { currentHost: () => local, allowedHosts: () => [local, remote] };
	services.execHostPolicy = policy;
	const git = createGitReadService(ctx, { bundledProvider: { repositoryRoot: cwd => cwd } });
	const { repositoryId } = await git.repositoryForSession(live.id);
	assert.equal(await git.rootFor(live.id, repositoryId), root);
	const view = sessionForToolEvents(ctx, live);
	assert.equal(view.header.cwd, undefined);
	let probes = 0, diffs = 0;
	const risk = createApprovalRisk({
		classify: (call, options) => classifyApproval(call, { protectedCheck: () => { probes++; }, ...options }),
		extras: () => { diffs++; return { diff: "unexpected" }; },
	});
	const observe = dshEventAdapter({ start: assert.fail, toolCall: assert.fail, end: assert.fail }, {
		onToolCall: risk.noteCall, checkpoints: {
			turnStart({ cwd }) { assert.equal(cwd, undefined); },
			turnEnd({ cwd }) { assert.equal(cwd, undefined); },
		},
	});
	observe(view, { type: "turn/start" });
	for (const name of ["delete", "write"]) {
		const args = { host: "other", file_path: join(root, "same-name.txt"), content: "new text" };
		observe(view, { type: "tool/call", data: { callId: name, name, arguments: args } });
		const frame = risk.frame("r", live.id, "a", { callId: name, toolName: name });
		assert.equal(frame.diff, undefined);
		assert.match(frame.preview, /same-name/);
		if (name === "delete") assert.ok(frame.risk.reasons.includes("delete"));
	}
	observe(view, { type: "turn/end" });
	assert.deepEqual([probes, diffs], [0, 0]);
	policy.allowedHosts = () => [local];
	assert.equal(sessionForToolEvents(ctx, live).header.cwd, root);
	policy.allowedHosts = () => { throw Error("policy offline"); };
	assert.equal(sessionForToolEvents(ctx, live).header.cwd, undefined);
});

test("remote import requests fail before preview, source reads or attachment writes", async () => {
	const { deps, services, calls } = fixture();
	let reads = 0, writes = 0;
	deps.agentHub = { enabled: true, historyForImport() { reads++; }, importFailure: assert.fail };
	services.attachments = { saveImage() { writes++; } };
	for (const path of ["/sessions/import", "/sessions/import/preview"]) {
		for (const field of ["host", "hostId", "execHost"]) {
			const coord = { [field]: "server" };
			const source = { kind: "agent", sessionId: "acp:example" };
			for (const req of [{ source, ...coord }, { source: { ...source, ...coord } }]) {
				const res = response();
				await handleSessionImportRoutes(deps, req, res, url, path, "POST", {});
				assert.equal(res.body.error, "unsupported-host");
			}
		}
	}
	assert.deepEqual([reads, writes, calls.length], [0, 0, 0]);
});

test("attachment storage waits for an unambiguous import destination", async () => {
	const { deps, services } = fixture([root, root]);
	let writes = 0;
	deps.stateDir = root;
	deps.agentHub = { enabled: true, historyForHandoff: async () => ({ cwd: root, messages: [
		{ role: "user", text: "synthetic", images: [{ name: "file.png", mediaType: "image/png" }] },
	] }), importFailure: assert.fail };
	services.agentPresets.defaultId = "standard";
	services.attachments = { saveImage() { writes++; return { attachmentId: "test" }; } };
	deps.apiRpc = () => ({ default: { provider: "test", model: "sample" } });
	const source = { kind: "agent", sessionId: "acp:example", handoff: true };
	const conflict = response();
	await handleSessionImportRoutes(deps, { source }, conflict, url, "/sessions/import", "POST", {});
	assert.equal(conflict.body.error, "workspace-ambiguous");
	assert.equal(writes, 0);
	const ok = response();
	await handleSessionImportRoutes(deps, { source, workspaceId: "w1" }, ok, url, "/sessions/import", "POST", {});
	assert.equal(ok.status, 200);
	assert.equal(writes, 1);
});

test("ID-only import refuses a stored but unavailable or redirected main directory before attachment or session writes", async () => {
	const { create, calls, registry, services } = fixture([root, other]);
	let attachments = 0, writers = 0, starts = 0;
	services.attachments = { saveImage() { attachments++; } };
	services.sessionData.create = () => { writers++; };
	services.agents.createFromData = () => { starts++; };
	const prepare = () => {
		services.attachments.saveImage();
		return [{ seq: 0, type: "turn/start" }];
	};
	const resource = { kind: "dir", path: root };
	registry.environments.unavailable = async resources => {
		assert.deepEqual(resources, [resource]);
		return resources;
	};
	assert.equal((await create({ workspaceId: "w0" }, prepare)).res.body.error, "workspace-directory-unavailable");
	registry.environments.unavailable = async () => [];
	registry.findByMainDirectory = async path => {
		assert.equal(path, root);
		return [{ id: "w1" }];
	};
	assert.equal((await create({ workspaceId: "w0" }, prepare)).res.body.error, "workspace-mismatch");
	assert.deepEqual([attachments, writers, starts, calls.length], [0, 0, 0, 0]);
});

test("Git refuses remote or competing coordinates before constructing a writer", async () => {
	const { deps } = fixture();
	const plain = new URL("https://example.invalid/git/isolate");
	let opened = 0;
	Object.defineProperty(deps, "gitWrite", { get() { opened++; return { isolate: () => ({}) }; } });
	for (const extra of [{ hostId: "other" }, { host: "other" }, { execHost: "other" }, { sessionId: "s" }, { workspaceId: "w0" }, { repositoryId: "repo" }]) {
		const res = response();
		await handleGitRoutes(deps, { cwd: root, ...extra }, res, plain, "/git/isolate", "POST", {});
		assert.equal(res.status, 400);
	}
	const read = response();
	await handleGitRoutes(deps, {}, read, new URL("?host=other", plain), "/git/repository", "GET", {});
	assert.equal(read.body.error, "unsupported-host");
	assert.equal(opened, 0);
	const ok = response();
	await handleGitRoutes(deps, { cwd: root }, ok, plain, "/git/isolate", "POST", {});
	assert.equal(ok.status, 200);
});

test("resumable uploads reject mixed and remote targets before locks or staging, keeping explicit local folders", async () => {
	let locks = 0;
	const uploads = Object.assign(Object.create(ResumableUploads.prototype), {
		limits: UPLOAD_LIMITS, locked() { locks++; return "admitted"; },
	});
	const metadata = { id: "b".repeat(32), sha256: "c".repeat(64), name: "example", size: 1, folder: root };
	for (const extra of [{ host: "other" }, { hostId: "other" }, { execHost: "other" }, { sessionId: "s" }, { workspaceId: "w0" }, { cwd: root }]) {
		await assert.rejects(uploads.create({ ...metadata, ...extra }, "owner"), { status: 400 });
	}
	assert.equal(locks, 0);
	assert.equal(await uploads.create(metadata, "owner"), "admitted");
});

test("imported prompts remain historical facts in the log and visible in the phone history", async () => {
	const { deps } = fixture();
	const seed = buildSeed({ messages: [{ role: "user", text: "past message", source: { kind: "user" } }] });
	const imported = seed.find(e => e.type === "user/message");
	const fresh = { ...imported, seq: seed.length, data: { ...imported.data, id: "fresh", source: { kind: "user" }, content: [{ type: "text", text: "live message" }] } };
	const events = [...seed, fresh];
	assert.equal(imported.data.source.kind, "dsh-mobile-import");
	assert.equal(isVisibleConversationMessage(imported), true);
	assert.equal(summarizeEvent(imported).data.sourceKind, "dsh-mobile-import");
	assert.deepEqual(hubEventsOfDsh(events).filter(e => e.type === "user/message").map(e => e.data.text), ["live message"]);
	const res = response();
	await handleHistoryRoutes({ ...deps, eventsOf: () => events }, {}, res, url, "/history", "GET", {});
	const prompts = res.body.events.filter(e => e.type === "user/message").map(e => e.data);
	assert.deepEqual(prompts.map(p => [p.sourceKind, p.text, p.imported]), [["user", "past message", true], ["user", "live message", undefined]]);
	assert.equal(prompts[0].importedSource, "dsh-mobile-import");
	assert.equal(imported.data.source.kind, "dsh-mobile-import");
	assert.equal(fresh.data.source.kind, "user");
});

test("a failed startup after data creation reports the ID without retrying or reclaiming the writer", async () => {
	const { services, create } = fixture();
	const seen = [];
	services.agents.create = assert.fail;
	services.sessionData.create = id => ({ id, close: assert.fail });
	services.agents.createFromData = data => { seen.push(data.id); throw Error("startup failed"); };
	const { res } = await create({}, [{ seq: 0 }], id => seen.push(id));
	assert.equal(res.status, 500);
	assert.equal(res.body.error, "session-import-start-failed");
	assert.match(res.body.detail, /请勿重复导入/);
	assert.ok(res.body.sessionId);
	assert.deepEqual(seen, [res.body.sessionId, res.body.sessionId]);
});

test("a host with legacy workspaces retains the 3.8.1 import fallback only for a seed rejection", async () => {
	const { calls, services, create } = fixture();
	services.workspaceRegistry = { resolveByPath: cwd => ({ path: cwd, attachSession: () => calls.push("legacy") }) };
	const seed = [{ seq: 0, type: "turn/start" }];
	services.agents.create = options => {
		calls.push(options);
		throw Object.assign(Error(), { code: "AGENT_INVALID_OPTIONS" });
	};
	const { made } = await create({ cwd: root }, seed);
	assert.deepEqual(calls[0].seed, seed);
	assert.deepEqual(calls[1].data.options, { seed });
	assert.equal(calls[1].data.id, made.sessionId);
	assert.deepEqual(calls.slice(2), ["session.selectModel", "legacy"]);

	calls.length = 0;
	services.agents.create = () => { throw Error("startup failed"); };
	assert.equal((await create({ cwd: root }, seed)).res.body.error, "session-create-failed");
	assert.deepEqual(calls, []);
});
