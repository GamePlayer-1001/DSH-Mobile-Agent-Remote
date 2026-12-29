import assert from "node:assert/strict";
import test from "node:test";
import { createHostGateway, invokeRpc } from "../lib/rpc-adapter.js";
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
	service.defaultSettings = () => { throw new Error("default unavailable"); };
	assert.deepEqual(withPermissions(ctx, {}).permissionPresets.map(p => p.id), ["read-only", "limited"]);
	assert.equal(withPermissions(ctx, {}).defaults.permissionPreset, undefined);
	delete service.presets;
	assert.deepEqual(withPermissions(ctx, {}).permissionPresets.map(p => p.id), ["read-only"]);
});

test("explicit Auto uses the gateway's named request and checks the target live session", async () => {
	const { ctx, service, session } = fixture();
	const gateway = createHostGateway({ get: name => name === "typertGateway" ? {
		stream: assert.fail,
		invoke({ namespace, method, args }) {
			assert.equal(namespace, "permissionPresets");
			assert.equal(method, "set");
			assert.deepEqual(args, { request: { sessionId: session.id, preset: "auto" } });
			session.mode = "auto";
			return { currentValue: "auto" };
		},
	} : undefined });
	// Mirror the plugin apiRpc default adapter for one named request argument.
	const apiRpc = (method, payload) => invokeRpc(gateway, method, { request: payload });
	assert.equal(await selectPermission({ ctx, apiRpc }, session, "auto"), true);
	assert.equal(autoIsCurrent(ctx, session.id), true);
	assert.equal(autoIsCurrent(ctx, "other"), false);
	const currentCatalog = service.catalog;
	service.catalog = () => ({ options: [] });
	assert.equal(autoIsCurrent(ctx, session.id), false, "a stale host selection does not outlive its catalog option");
	service.catalog = currentCatalog;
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
	assert.equal(await selectPermission(deps, session, "auto"), false);
	session.mode = "auto";
	deps.apiRpc = async () => ({ currentValue: "workspace-write" });
	assert.equal(await selectPermission(deps, session, "auto"), false);
	deps.apiRpc = async () => {
		calls++;
		throw Object.assign(new Error("missing"), { code: "gateway/method-unavailable" });
	};
	await assert.rejects(selectPermission(deps, session, "auto"), { code: "auto-unavailable", status: 409 });
	assert.equal(calls, 2);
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
