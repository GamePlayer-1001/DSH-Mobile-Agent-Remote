/**
 * 手机 API → 内核 RPC 的端点改名 / 载荷适配表，以及 RPC 失败到 HTTP 错误三元组的统一映射。
 * 从 lib/index.js 原样拆出（行为不变）。
 */
import { randomUUID } from "node:crypto";
import { redactPathText } from "./api-helpers.js";

// v3.1.2(适配 DSH 0.1.2-rc.1)——内核 RPC 契约变化：
// ① 端点命名 namespace.method → namespace/method（session.models → session/modelCatalog、
//    session.history → session/control、goal.create → goals/create、subagent.* → subagents.*）；
// ② 载荷按新参数形态适配（单 request 包装 / 多参数平铺 / 零参数，见网关 typert 定义）；
// ③ 桌面 2.0.5 起 /api HTTP 通道被浏览器访问门禁+会话 Cookie 鉴权关闭（插件 fetch 必 403），
//    统一改走进程内 ctx.typertGateway（@Remote 网关，与宿主同域直通服务层；T-51 起只用其公开契约，见 createHostGateway）。
// v3.1.5（PR #11 P0）：goal/subagent 的命名空间在内核注册表里是**复数**且参数是命名 wire 字段。
// 网关按 `<namespace>/<method>` 严格查表并在 assertExactArguments 里逐字段比对
// （@deepseek-ai/dsh-api-gateway/lib/index.js:738-762、1040-1051：endpoint 缺失报
// gateway/invocation-unavailable、字段不符报 gateway/arguments-invalid），
// 旧值 "subagent/list"、"subagent/interrupt"（单数命名空间 + 错方法名）与 goal/* 必然失败 →
// 手机「子代理」「目标」面板恒报错。注册表事实（dsh-api-remotes/lib/client.js）：
// subagents/list(parentSessionId)、subagents/interruptByParent(childSessionId,parentSessionId,mode)、
// goals/create(agentId,request{objective,maxGoalRounds?})、goals/{pause,resume,complete}(agentId,ref{id,revision})。
// mode 在内核里是 z.literal("continuable")，故缺省即该唯一合法值。
// T-02: DSH 0.2.1-rc.2 replaced interruptByParent(childSessionId, parentSessionId, mode) with
// interruptByUser(childSessionId) (upgrade guide v0.2.1-rc.2/subagent-user-controls); hosts from
// 0.2.2-rc.2 on have only the new one. "subagent.interrupt" now names the new endpoint and
// "subagent.interruptByParent" the old one, which /subagents/interrupt tries only when the host
// reports the new endpoint as missing (isEndpointUnavailable).
// DSH 0.3.0 (stable feed 0.3.0-rc.1, checked 2026-12-13 against @deepseek-ai/dsh-api-remotes): the model catalog moved
// from the session controller (`session/modelCatalog`) to the settings controller (`models/catalog`), same empty
// parameters and the same result shape ({ default, routableProviders, groups }). The new name is asked first; a host
// without it (0.2.x) gets the old one (RPC_ENDPOINT_FALLBACKS), and the endpoint that answered is remembered.
const goalRefArgs = (p) => ({ agentId: p.sessionId, ref: p.ref });
export const RPC_ENDPOINT_RENAMES = {
	"session.models": "models/catalog",
	"session.history": "session/control",
	"subagent.list": "subagents/list",
	"subagent.interrupt": "subagents/interruptByUser",
	"subagent.interruptByParent": "subagents/interruptByParent",
	"goal.create": "goals/create",
	"goal.pause": "goals/pause",
	"goal.resume": "goals/resume",
	"goal.complete": "goals/complete",
};
export const RPC_PAYLOAD_ADAPTER = {
	"session.prompt": (p) => ({ request: { requestId: randomUUID(), sessionId: p.sessionId, mode: p.mode, content: p.content } }),
	"session.attachment": (p) => ({ request: p }),
	"session.updateQueue": (p) => ({ request: p }),
	"session.selectModel": (p) => ({ request: p }),
	"session.cancel": (p) => ({ request: p }),
	"session.fork": (p) => ({ request: p }),
	"session.rename": (p) => ({ request: p }),
	"session.models": () => ({}),
	"settings.describe": () => ({}), // T-335: no parameters
	"session.history": () => ({}),
	"session.control": () => ({}),
	"workspace.archiveSession": (p) => ({ request: p }),
	"settings.update": (p) => ({ ns: p.ns, patch: p.patch, ...(p.expectedRevision === undefined ? {} : { expectedRevision: p.expectedRevision }) }),
	"subagent.list": (p) => ({ parentSessionId: p.parentSessionId }),
	"subagent.interrupt": (p) => ({ childSessionId: p.childSessionId }),
	"subagent.interruptByParent": (p) => ({ childSessionId: p.childSessionId, parentSessionId: p.parentSessionId, mode: p.mode ?? "continuable" }),
	"goal.create": (p) => ({ agentId: p.sessionId, request: { objective: p.objective, ...(p.maxGoalRounds === undefined ? {} : { maxGoalRounds: p.maxGoalRounds }) } }),
	"goal.pause": goalRefArgs,
	"goal.resume": goalRefArgs,
	"goal.complete": goalRefArgs,
	// T-330: `agentTeams/setEnabled(agentId, enabled)`; the agent id of a session is its session id.
	"agentTeams.setEnabled": (p) => ({ agentId: p.sessionId, enabled: p.enabled }),
	// T-336: the desktop's "execHostOption" endpoints take their wire arguments flat (sessionId, handle, path, cwd).
	"execHostOption.state": (p) => p,
	"execHostOption.listDirectories": (p) => p,
	"execHostOption.setSelection": (p) => p,
	"execHostOption.clearSelection": (p) => p,
	// T-423 (DSH 0.4): `createWorkspace(handle, cwd)`; `watchHosts` and `connect(handle)` are streams (hostGateway.stream).
	"execHostOption.createWorkspace": (p) => p,
};
/**
 * Gateway error codes that mean "this host has no such endpoint" (as opposed to a failed call):
 * an unknown endpoint, a withdrawn definition, or a service without the method. Only these may
 * trigger a fallback to an older endpoint; any other failure is the real answer.
 */
const ENDPOINT_UNAVAILABLE_CODES = new Set([
	"gateway/invocation-unavailable",
	"gateway/definition-unavailable",
	"gateway/method-unavailable",
]);
export const isEndpointUnavailable = (err) => ENDPOINT_UNAVAILABLE_CODES.has(err?.code);

/** Older names to try when the host has no endpoint under the current one. */
export const RPC_ENDPOINT_FALLBACKS = {
	"session.models": ["session/modelCatalog"],
};
const answeredBy = new WeakMap(); // gateway → Map(method → endpoint that answered)

/** Unary call of plugin method [method] through [gateway]: the current endpoint name, then its fallbacks. */
export async function invokeRpc(gateway, method, adapted) {
	const names = [RPC_ENDPOINT_RENAMES[method] ?? method.replace(".", "/"), ...(RPC_ENDPOINT_FALLBACKS[method] ?? [])];
	let known = answeredBy.get(gateway);
	if (!known) answeredBy.set(gateway, (known = new Map()));
	const first = known.get(method);
	const order = first ? [first, ...names.filter((n) => n !== first)] : names;
	for (let i = 0; ; i++) {
		try {
			const value = await gateway.invoke(order[i], adapted);
			if (names.length > 1) known.set(method, order[i]);
			return value;
		} catch (err) {
			if (i === order.length - 1 || !isEndpointUnavailable(err)) throw err;
		}
	}
}

// 流式端点：只取首帧（如 session/control 基线流），unary invoke 会被网关拒绝
export const RPC_STREAM_METHODS = new Set(["session.control"]);
/** v3.1.2：session/control（baseline）中取某会话的投影值（modelSelection/imageLimits 等）。 */
export const projectionOf = (control, sessionId) =>
	control?.type === "baseline" ? control.value?.projections?.[sessionId]?.values : undefined;

// Phase 1(S3)：apiRpc 失败统一映射——传输层 502、超时/中止 504、内核错误透传 status（默认 400），
// 错误码兜底 fallbackCode。返回 [status, code, message] 元组，展开进 error()：
//   error(res, ...rpcError(err, "xxx-failed")) → { error: code, detail: message }
// v2.8.2 修复：调用展开 f(...obj) 走迭代器协议，要求 obj 为 iterable——普通对象字面量与
// Object.create(null) 均非 iterable，会抛 "Spread syntax requires ...iterable[Symbol.iterator]"：
// 2.8.1 起全部 11 处 API 错误路径因此退化为 HTTP 500 { error: "internal" }，真实 status/code/detail
// 全部丢失（该 TypeError 上抛到 handleApi 外层 catch）。数组是唯一同时满足展开与三元组表达的形态。
// code 仅接受非空 string：内核自定义错误码是文档字符串（queue-item-not-found 等），
// DOMException.code 等数字码不在契约内 → 落 fallbackCode（行为收窄，见 docs 契约）。
export const rpcError = (err, fallbackCode) => {
	const rawCode = typeof err?.code === "string" && err.code !== "" ? err.code : fallbackCode;
	const code = rawCode === "session/not-found" ? "session-not-found" : rawCode;
	const status = code === "session-not-found"
		? 404
		: err?.status === 502
			? 502
			: err?.name === "TimeoutError" || err?.name === "AbortError"
				? 504
				: err?.status ?? 400;
	// v3.1.5 S7：内核错误原文只进日志；回客户端的 detail 一律脱敏（宿主 message 常带
	// 会话/工作区/设置文件绝对路径）。这里覆盖全部 rpcError 调用点。
	let message;
	try {
		message = redactPathText(err?.message ?? String(err));
	} catch {
		message = String(fallbackCode);
	}
	return [status, code, message];
};

/**
 * T-51: the one door from this plugin into DSH. It uses only the gateway's PUBLIC contract
 * (@deepseek-ai/dsh-api-gateway `TypertGateway`: `invoke`, `stream`, `wireStream.open` / `wireStream.failure`,
 * the same in every DSH our peer range admits, 0.2.1-rc.2 … 0.2.3-alpha.3) and, for the one call the gateway has
 * no public method for (answering a forwarded event, `$events/result`, which the gateway takes on the shared
 * `/api` channel), `connection.createSharedFetchHandler("/api")`. The private `invokeRpc` / `dispatchRpc` /
 * `openWireStream` and their 0.1.x / 0.2.0 arities are no longer called.
 *
 * Every call speaks as one in-process owner Peer (`connection.createPeer`, required since 0.2.1-rc.2), cached while
 * it lives: `$events/result` must come from the Peer that opened `$events`. `dispose()` releases it on unload.
 */
export function createHostGateway(ctx) {
	let peer = null;
	const service = (name) => {
		try {
			return ctx.get(name);
		} catch {
			return undefined;
		}
	};
	/** The gateway service when it has the public contract, else undefined. */
	const gateway = () => {
		const g = service("typertGateway");
		return typeof g?.invoke === "function" && typeof g.stream === "function" ? g : undefined;
	};
	const ownerPeer = () => {
		const connection = service("connection");
		if (typeof connection?.createPeer !== "function") return undefined;
		if (peer !== null && !(peer.signal instanceof AbortSignal && peer.signal.aborted)) return peer;
		try {
			peer = connection.createPeer({ principal: { kind: "owner" }, interactions: "answer" });
		} catch (err) {
			peer = null;
			ctx.logger.warn?.(`mobile-remote: connection.createPeer 失败（${err?.message ?? err}）——网关调用会失败；诊断 gateway.eventsPeer 可归因`);
		}
		return peer ?? undefined;
	};
	const need = () => gateway() ?? (() => { throw Object.assign(new Error("the host has no in-process gateway"), { status: 502 }); })();
	const request = (endpoint, args, extra) => {
		const p = ownerPeer();
		const [namespace, method] = endpoint.split("/");
		return { namespace, method, args, peer: p, signal: p?.signal, ...extra };
	};
	/**
	 * Unary call. Resolves to the business value; a failure becomes an Error with the gateway's stable code and the
	 * status 400, as the old envelope did (`wireStream.failure` is the gateway's own mapping of a thrown error).
	 */
	const invoke = async (endpoint, args) => {
		const g = need();
		try {
			return await g.invoke(request(endpoint, args));
		} catch (err) {
			const f = typeof g.wireStream?.failure === "function" ? g.wireStream.failure(err) : err;
			throw Object.assign(new Error(f?.message ?? `${endpoint} failed`), { status: 400, code: f?.code });
		}
	};
	/** Stream call (`extra`: `signal`, `uplink`). Errors are the host's own, as before. */
	const stream = async (endpoint, args, extra) => need().stream(request(endpoint, args, extra));
	/** Open the forwarded-event stream (`$events`, owned by the gateway, so through its carrier adapter). */
	const openEvents = async (signal) => {
		const p = ownerPeer();
		return { peer: p, stream: await need().wireStream.open("$events", { args: {} }, (async function* () {})(), p, signal) };
	};
	/** Answer one forwarded event as `as` (the Peer that opened `$events`). Resolves to the result envelope. */
	const answerEvent = async (args, as) => {
		const handler = service("connection")?.createSharedFetchHandler?.("/api");
		if (typeof handler?.fetch !== "function") return { ok: false, error: { code: "connection-unavailable" } };
		const body = JSON.stringify({ type: "client-request", rpcId: randomUUID(), method: "$events/result", payload: { args } });
		const res = await handler.fetch(new Request("http://127.0.0.1/api/$events/result", { method: "POST", headers: { "content-type": "application/json" }, body }), as);
		const reply = await res.json().catch(() => undefined);
		return reply?.result ?? { ok: false, error: { code: `http-${res.status}` } };
	};
	const dispose = () => {
		const p = peer;
		peer = null;
		try {
			Promise.resolve(p?.dispose?.()).catch(() => {});
		} catch { /* unloading */ }
	};
	return { gateway, ownerPeer, get peer() { return peer; }, invoke, stream, openEvents, answerEvent, dispose };
}
