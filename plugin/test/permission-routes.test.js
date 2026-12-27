// Run with Node 24. Route tests use an in-memory host and no profile storage.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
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
const { handleSessionsRoutes } = await import("../lib/routes/sessions.js");
const { handleUsageRoutes } = await import("../lib/routes/usage.js");
const { handleModelsRoutes } = await import("../lib/routes/models.js");
hooks.deregister();

async function post(route, path, body, deps) {
	const res = { on() {}, writeHead(status) { this.status = status; }, end(raw) { this.body = JSON.parse(raw); } };
	await route({ ...deps, readJson: async () => body, error: sendError }, {}, res, new URL(path, "https://example.invalid"), path, "POST", {});
	return res;
}

test("mixed default requests fail before writing any settings", async () => {
	const body = { agentPreset: "standard", permissionPreset: "auto" };
	const res = await post(handleUsageRoutes, "/defaults", body, { apiRpc: assert.fail });
	assert.equal(res.status, 400);
	assert.equal(res.body.error, "session-only-permission");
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
	const body = { preset: "standard", provider: "test", model: "test", permissionPreset: "auto" };
	const res = await post(handleSessionsRoutes, "/sessions", body, deps);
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
