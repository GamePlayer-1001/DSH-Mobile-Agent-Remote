/**
 * 宿主 API 代际探测（ADR 0017）：按结构特征判别任务服务 / 网关 / 设置服务属于哪一代，以及能力状态归类。
 * 从 lib/index.js 原样拆出（行为不变）。
 */

/**
 * 任务服务的代际：0.2.0 同时带来两处差异——`list`/`kill` 改收 SessionId **字符串**
 * （0.1.x 收 **Agent 对象**，实现内部取其 `.id`），以及事件回调
 * `onJobsChanged`/`onJobDone` 被统一的 `events.subscribe(filter, listener)` 取代。
 * 两处同版发生，故共用同一个结构探测（事件流是否存在），避免"用一个特征的版本
 * 去推断另一个特征"。传错 caller 形状不报错，只是恒返回空。
 */
export const jobsNeedsSessionId = (jobs) => typeof jobs?.events?.subscribe === "function";

/**
 * 进程内网关调用的 Peer 来源（issue #34，DSH 0.2.1-rc.2）。
 *
 * 宿主 0.2.1 删除了 `typertGateway.operatorPeer()` / `connection.operator` 兜底，改为
 * **每一个**网关入口（`invoke` / `stream` / `wireStream.open` / `$events/result`）都先
 * `assertPeerLive(peer)`——进程内调用者必须显式传一个活着的 Peer（`InvokeRemoteRequest.peer`
 * 已是必填）。0.2.1 给进程内调用者的入口是 `connection.createPeer({ principal, interactions })`。
 *
 * 返回值即"插件该走哪条 peer 路径"：
 * - `createPeer`   0.2.1+：由 `ctx.connection.createPeer` 现造 owner Peer；
 * - `operatorPeer` 0.2.0：网关自带 operator Peer 兜底，插件继续传 undefined 即可；
 * - `none`         网关入口在、但两条 peer 来源都没有 —— 调用必失败（能力语义漂移）。
 *
 * 按结构特征判别，不按版本号（ADR 0017）。
 */
export const hostPeerSource = (gateway, connection) => {
	if (typeof connection?.createPeer === "function") return "createPeer";
	if (typeof gateway?.operatorPeer === "function") return "operatorPeer";
	return "none";
};

/**
 * 跨代读取一个设置节：0.2.0 走 `describe()` 找同名描述符取其 `value`；
 * 0.1.x 走 `get(ns)`。两代都取不到时返回 undefined（调用方按"无此配置"处理）。
 */
export const readSettingsSection = (settings, ns) => {
	const result = readSettingsSectionStrict(settings, ns);
	return result.ok ? result.value : undefined;
};

/**
 * **严格**读取一个设置节（issue #21 评审 WARNING 3）。
 *
 * `readSettingsSection` 会把"读取抛错""describe 返回形状不合法""方法缺失"全部折叠成
 * undefined，调用方再用 `?? {}` 兜底 —— 于是**读取失败被伪装成"命名空间不存在"**。
 * 对 Codex 代理配置而言这是致命的：插件会据此判定"用户没开代理"、静默改走直连。
 *
 * 本函数把三件事分开：
 * - `{ ok: true, value }` —— 读到了（`value` 可能是 undefined，表示命名空间确实不存在）；
 * - `{ ok: false, reason }` —— **读不到**（方法缺失 / 抛错 / 描述符形状漂移）。
 *
 * @returns {{ok: true, value: unknown} | {ok: false, reason: string}}
 */
export const readSettingsSectionStrict = (settings, ns) => {
	if (!settings) return { ok: false, reason: "settings-service-missing" };
	if (typeof ns !== "string" || ns === "") return { ok: false, reason: "namespace-invalid" };
	// 0.1.x：get(ns)
	if (typeof settings.get === "function") {
		try {
			return { ok: true, value: settings.get(ns) };
		} catch {
			return { ok: false, reason: "settings-get-threw" };
		}
	}
	// 0.2.x：describe() → 描述符数组
	if (typeof settings.describe === "function") {
		let rows;
		try {
			rows = settings.describe();
		} catch {
			return { ok: false, reason: "settings-describe-threw" };
		}
		// 形状漂移（返回对象而非数组、或行结构不认识）属于**读不到**，不是"不存在"
		if (!Array.isArray(rows)) return { ok: false, reason: "settings-describe-shape-invalid" };
		const row = rows.find((candidate) => candidate?.ns === ns);
		if (row === undefined) return { ok: true, value: undefined }; // 命名空间确实不存在
		if (!Object.prototype.hasOwnProperty.call(row, "value")) return { ok: false, reason: "settings-descriptor-without-value" };
		return { ok: true, value: row.value };
	}
	return { ok: false, reason: "settings-has-no-read-method" };
};

/**
 * 任务查询 / 终止的 caller 实参：0.2.0 要 SessionId **字符串**，0.1.x 要 **Agent 对象**。
 * 传错形状不会报参数错误：列表恒返回空（看起来像"这个会话确实没有任务"），
 * 终止则报"任务属于另一个会话"。因此必须按代际给出正确形状。
 * caller 缺失时两代都接受 undefined，原样传 undefined。
 */
export const jobsCallerFor = (jobs, agent, sessionId) => {
	if (!jobsNeedsSessionId(jobs)) return agent;
	if (typeof sessionId === "string" && sessionId !== "") return sessionId;
	const id = agent?.session?.id ?? agent?.id;
	return typeof id === "string" && id !== "" ? id.replace(/^session:/, "") : undefined;
};

/**
 * Live top-level agents (not subagents), in registration order.
 *
 * A host that still has `AgentRegistry.roots()` (DSH ≤ 0.2.2-rc.1) knows its own runtime
 * tree, so its answer is used as is: filtering `list()` there would count a subagent whose
 * session header lacks `origin` as a root. DSH 0.2.2-rc.2 removed `roots()` (upgrade guide
 * `v0.2.1-rc.3/subagent-runtime-ownership`); there only `get()` and `list()` remain, and the
 * migration is to filter `list()` by `session.header.origin !== "subagent"`. User forks keep
 * `parentSession`, so they count as top-level, as they did under `roots()`. Anything else yields [].
 */
export const liveRootAgents = (agents) => {
	if (typeof agents?.roots === "function") {
		const roots = agents.roots();
		return Array.isArray(roots) ? [...roots] : [];
	}
	if (typeof agents?.list === "function") {
		const all = agents.list();
		return Array.isArray(all) ? all.filter((agent) => agent?.session?.header?.origin !== "subagent") : [];
	}
	return [];
};

/** The first live top-level agent, or undefined. */
export const firstRootAgent = (agents) => liveRootAgents(agents)[0];

/**
 * 单项宿主能力的状态（ADR 0017 要求的三态报告）。仅报"服务在不在"不够：
 * 本次四处不兼容**全部**是"服务在、调用不报错、语义已变"，两分法看不见它们。
 *  · `ok`      服务与插件真正调用的成员都在；
 *  · `drift`   服务在，但成员形状不是插件认识的样子（能力语义漂移）；
 *  · `missing` 服务本身不存在。
 * 判定谓词由调用方给出——每项能力"什么算可用"的定义不同（例如 tasks 有两代合法形状）。
 */
export const capabilityState = (service, predicate) => {
	if (!service) return "missing";
	try {
		return predicate(service) ? "ok" : "drift";
	} catch {
		return "drift"; // 探测自身抛错，同样说明形状不符预期
	}
};
