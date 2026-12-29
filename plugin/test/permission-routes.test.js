// Run with Node 24. Route tests use an in-memory host and no profile storage.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { sendError } from "../lib/http-util.js";

// Keep these HTTP tests runnable without any installed DSH peer packages.
const stubs = new Map([
	["@deepseek-ai/dsh-llm", "export function createUserMessage() { throw Error('unexpected message') }"],
	["@deepseek-ai/dsh-credentials", "export function credentialRef() { throw Error('unexpected credential') }"],
	["../card-note.js", "export function markPhoneSession() {}"],
]);
const hooks = registerHooks({
	resolve(spec, context, next) {
		if (!stubs.has(spec)) return next(spec, context);
		return { url: `data:text/javascript,${encodeURIComponent(stubs.get(spec))}`, shortCircuit: true };
	},
});
const { createSession, handleSessionsRoutes } = await import("../lib/routes/sessions.js");
const { handleUsageRoutes } = await import("../lib/routes/usage.js");
const { handleModelsRoutes } = await import("../lib/routes/models.js");
hooks.deregister();

const response = () => ({ on() {}, writeHead(status) { this.status = status; }, end(raw) { this.body = JSON.parse(raw); } });
const sessionBody = { cwd: process.cwd(), preset: "standard", provider: "test", model: "test" };
const autoBody = { ...sessionBody, permissionPreset: "auto" };

async function request(route, path, deps, { method = "GET", body } = {}) {
	const res = response();
	const url = new URL(path, "https://example.invalid");
	await route(Object.assign(deps, { readJson: async () => body, error: sendError }), {}, res, url, url.pathname, method, {});
	return res;
}

const post = (route, path, body, deps) => request(route, path, deps, { method: "POST", body });

test("the HTTP catalog refreshes public permission options on a model-cache hit", async () => {
	const workspace = { value: "workspace-write", name: "Workspace" };
	let options = [workspace, { value: "auto" }, { value: "custom" }];
	const primary = { default: { provider: "p", model: "m" }, groups: [{ id: "p", models: [{ id: "m" }] }] };
	const service = { catalog: () => ({ options, defaultOptions: [workspace], defaultPreset: workspace.value }), current() {} };
	let modelLookups = 0;
	const deps = {
		ctx: { get: key => key === "permissionPresets" ? service : undefined },
		firstAgent: () => ({ id: "test-session" }),
		apiRpc(method) {
			if (method !== "session.models") return;
			modelLookups++;
			return primary;
		},
	};
	const initial = await request(handleModelsRoutes, "/catalog", deps);
	assert.equal(initial.status, 200);
	assert.deepEqual(initial.body.permissionPresets.map(p => p.id), ["read-only", "workspace-write", "auto"]);
	assert.match(initial.body.permissionPresets[2].description, /无沙箱/);
	assert.deepEqual(initial.body.defaults, { provider: "p", model: "m", permissionPreset: "workspace-write" });
	options = [workspace];
	const cached = await request(handleModelsRoutes, "/catalog", deps);
	assert.deepEqual(cached.body.permissionPresets.map(p => p.id), ["read-only", "workspace-write"]);
	assert.deepEqual(cached.body.models, initial.body.models);
	assert.equal(modelLookups, 1);
});

test("mixed default requests fail before writing any settings", async () => {
	const body = { agentPreset: "standard", permissionPreset: "auto" };
	const writes = [];
	const res = await post(handleUsageRoutes, "/defaults", body, {
		ctx: { get: () => ({ names: ["auto"] }) }, apiRpc: (...args) => { writes.push(args); },
	});
	assert.deepEqual(writes, []);
	assert.equal(res.status, 400);
	assert.equal(res.body.error, "session-only-permission");
});

test("an unavailable reviewer rejects new and existing sessions before any write", async () => {
	const session = { id: "test-session" };
	const services = {
		permissionPresets: { presets: { auto: {} }, catalog: () => ({ options: [] }), current: () => "workspace-write" },
		sessions: new Map([[session.id, session]]),
		agents: { create: assert.fail },
	};
	const deps = { ctx: { get: key => services[key] }, failureDetail: String, apiRpc: assert.fail, applyPermissionPreset: assert.fail };
	const fresh = await post(handleSessionsRoutes, "/sessions", autoBody, deps);
	assert.equal(fresh.status, 409);
	assert.equal(fresh.body.error, "auto-unavailable");
	const edit = await post(handleModelsRoutes, "/session-config", { ...autoBody, sessionId: session.id }, deps);
	assert.equal(edit.status, 409);
	assert.equal(edit.body.error, "auto-unavailable");
});

test("a changed permission during workspace attachment returns the created session ID", async () => {
	const session = {};
	let disposed = false;
	const services = {
		permissionPresets: { catalog: () => ({ options: [{ value: "auto" }] }), current: s => s.mode },
		sessions: { get: id => id === session.id ? session : undefined },
		agents: { create: ({ sessionId }) => {
			session.id = sessionId;
			return { agent: { id: sessionId, session }, dispose() { disposed = true; } };
		} },
		workspaceRegistry: { resolveByPath: path => ({ path, attachSession: () => { session.mode = "workspace-write"; } }) },
	};
	const deps = {
		ctx: { get: key => services[key] },
		apiRpc(method, { sessionId, preset }) {
			assert.equal(sessionId, session.id);
			if (method === "session.selectModel") return;
			assert.equal(method, "permissionPresets.set");
			assert.equal(preset, "auto");
			session.mode = preset;
			return { currentValue: preset };
		},
	};
	const res = await post(handleSessionsRoutes, "/sessions", autoBody, deps);
	assert.equal(res.status, 409);
	assert.equal(res.body.error, "auto-changed");
	assert.ok(session.id);
	assert.equal(res.body.sessionId, session.id);
	assert.match(res.body.detail, /请勿重复新建/);
	assert.equal(disposed, false);
	assert.equal(session.mode, "workspace-write");

	deps.readSessionConfig = () => ({ permissionPreset: "workspace-write" });
	const edit = await post(handleModelsRoutes, "/session-config", { sessionId: session.id, permissionPreset: "auto" }, deps);
	assert.equal(edit.status, 409);
	assert.equal(edit.body.error, "auto-changed");
});

test("a concurrent switch after the host call keeps the created session attached", async () => {
	const session = {};
	let attached;
	const services = {
		permissionPresets: { catalog: () => ({ options: [{ value: "auto" }] }), current: s => s.mode },
		sessions: { get: id => id === session.id ? session : undefined },
		agents: { create: ({ sessionId }) => {
			session.id = sessionId;
			return { agent: { id: sessionId, session }, dispose: assert.fail };
		} },
		workspaceRegistry: { resolveByPath: path => ({ path, attachSession: id => { attached = id; } }) },
	};
	const resolvers = Promise.withResolvers();
	const entered = Promise.withResolvers();
	const deps = {
		ctx: { get: key => services[key] },
		applyPermissionPreset: assert.fail,
		apiRpc(method) {
			if (method === "session.selectModel") return;
			assert.equal(method, "permissionPresets.set");
			entered.resolve();
			return resolvers.promise;
		},
	};
	const pending = post(handleSessionsRoutes, "/sessions", autoBody, deps);
	await Promise.race([entered.promise, pending.then(() => assert.fail("request never reached the host switch"))]);
	session.mode = "workspace-write";
	resolvers.resolve({ currentValue: "auto" });
	const res = await pending;
	assert.equal(res.status, 409);
	assert.equal(res.body.error, "auto-changed");
	assert.equal(res.body.sessionId, session.id);
	assert.equal(attached, session.id);
	assert.equal(session.mode, "workspace-write");
});

test("a DSH 0.4 history import can still create a session and select Auto", async () => {
	const seed = [{ type: "message/create", data: { id: "imported" } }];
	const sessions = new Map();
	const events = [];
	const services = {
		permissionPresets: { catalog: () => ({ options: [{ value: "auto" }] }), current: s => s.mode },
		sessions,
		agents: {
			create({ seed: supplied }) {
				assert.equal(supplied, seed);
				throw Object.assign(new Error("seed unsupported"), { code: "AGENT_INVALID_OPTIONS" });
			},
			createFromData({ sessionId }, start) {
				events.push("start");
				assert.deepEqual(start.agentOptions, { provider: "test", model: "test" });
				const session = { id: sessionId };
				sessions.set(sessionId, session);
				return { agent: { id: sessionId, session } };
			},
		},
		workspaceRegistry: { resolveByPath: path => ({ path, attachSession() {} }) },
		sessionData: {
			create(sessionId, meta, options) {
				events.push("data");
				assert.equal(resolve(meta.cwd), resolve(sessionBody.cwd));
				assert.equal(meta.agentPreset, "standard");
				assert.equal(options.seed, seed);
				return { sessionId };
			},
		},
	};
	const deps = {
		ctx: { get: key => services[key] }, error: sendError, failureDetail: String,
		applyPermissionPreset: assert.fail,
		apiRpc(method, { sessionId, preset }) {
			events.push(method);
			if (method === "session.selectModel") return;
			assert.equal(method, "permissionPresets.set");
			assert.equal(preset, "auto");
			sessions.get(sessionId).mode = preset;
			return { currentValue: preset };
		},
	};
	const res = response();
	const made = await createSession(deps, res, autoBody, { seed });
	assert.ok(made, JSON.stringify(res.body));
	assert.equal(sessions.get(made.sessionId).mode, "auto");
	assert.deepEqual(events, ["data", "start", "session.selectModel", "permissionPresets.set"]);
});
