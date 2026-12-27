import assert from "node:assert/strict";
import test from "node:test";
import { autoIsCurrent, selectPermission, withPermissions } from "../lib/session-permissions.js";

function fixture() {
	const session = { id: "test-session" };
	const option = { value: "workspace-write", name: "Workspace" };
	const service = {
		catalog: () => ({ options: [option, { value: "auto" }], defaultOptions: [option], defaultPreset: option.value }),
		current: target => target.mode,
	};
	const sessions = { get: id => id === session.id ? session : undefined };
	const ctx = { get: name => ({ permissionPresets: service, sessions })[name] };
	return { ctx, service, session };
}

test("Auto follows host availability even when reusing a cached model response", () => {
	const { ctx, service } = fixture();
	const cached = { defaults: { model: "example" }, models: [] };
	const catalog = withPermissions(ctx, cached);
	assert.deepEqual(catalog.permissionPresets.map(p => p.id), ["read-only", "workspace-write", "auto"]);
	assert.deepEqual(catalog.defaults, { model: "example", permissionPreset: "workspace-write" });
	service.catalog = () => ({ options: [{ value: "read-only" }, { value: "custom" }] });
	assert.deepEqual(withPermissions(ctx, cached).permissionPresets.map(p => p.id), ["read-only"]);
	assert.deepEqual(cached, { defaults: { model: "example" }, models: [] });
});

test("legacy and failed lookups preserve other choices and never invent Auto", () => {
	const { ctx, service } = fixture();
	delete service.catalog;
	service.presets = { limited: { name: "Limited" }, auto: {} };
	service.defaultSettings = () => ({ defaultPreset: "limited" });
	assert.equal(withPermissions(ctx, {}).defaults.permissionPreset, "limited");
	service.catalog = () => { throw new Error("service unavailable"); };
	assert.deepEqual(withPermissions(ctx, {}).permissionPresets.map(p => p.id), ["read-only", "limited"]);
	delete service.presets;
	assert.deepEqual(withPermissions(ctx, {}).permissionPresets.map(p => p.id), ["read-only"]);
});

test("explicit Auto uses the target live session and checks the result", async () => {
	const { ctx, session } = fixture();
	const apiRpc = async (method, payload) => {
		assert.equal(method, "permissionPresets.set");
		assert.deepEqual(payload, { sessionId: session.id, preset: "auto" });
		session.mode = "auto";
		return { currentValue: "auto" };
	};
	await selectPermission({ ctx, apiRpc }, session, "auto");
	assert.equal(autoIsCurrent(ctx, session.id), true);
	assert.equal(autoIsCurrent(ctx, "other"), false);
	session.mode = "workspace-write";
	assert.equal(autoIsCurrent(ctx, session.id), false);
});

test("unavailable, denied and unconfirmed selections never fall back or retry", async () => {
	const { ctx, service, session } = fixture();
	let calls = 0;
	const deps = { ctx, applyPermissionPreset: assert.fail, apiRpc() { calls++; throw new Error("denied"); } };
	await assert.rejects(selectPermission(deps, session, "auto"), /denied/);
	assert.equal(calls, 1);
	deps.apiRpc = async () => ({ currentValue: "auto" });
	await assert.rejects(selectPermission(deps, session, "auto"), { status: 409 });
	session.mode = "auto";
	deps.apiRpc = async () => ({ currentValue: "workspace-write" });
	await assert.rejects(selectPermission(deps, session, "auto"), { status: 409 });
	delete service.catalog;
	deps.apiRpc = assert.fail;
	await assert.rejects(selectPermission(deps, session, "auto"), { status: 409 });
});

test("ordinary selections retain the existing permission handler", async () => {
	const { ctx, session } = fixture();
	const applyPermissionPreset = (target, preset) => { target.mode = preset; };
	await selectPermission({ ctx, apiRpc: assert.fail, applyPermissionPreset }, session, "read-only");
	assert.equal(session.mode, "read-only");
});
