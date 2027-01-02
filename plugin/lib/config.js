/**
 * 插件配置 schema 与两个会随配置一起被读取的默认预算常量。
 * 从 lib/index.js 原样拆出（行为不变）；index.js 重新导出，对外导入路径不变。
 */
import z from "@deepseek-ai/schemastery";

/**
 * 会话枚举预算的默认值（毫秒，issue #27）。
 *
 * **必须小于客户端的请求超时**：App 对 `/sessions` 用的是 `getJson` 的默认超时 **15 秒**
 * （`dsh-mobile-app/lib/api.dart`）。若服务端预算更大，冷首轮落在 15–30 秒时会出现
 * 「服务端最终返回 200、客户端已经先放弃」——用户既拿不到列表、也拿不到明确失败。
 * 取 12 秒 = 15 秒 − 3 秒余量（网络往返 + ~110KB JSON 序列化）。
 *
 * 与 `Config.enumerationBudgetMs` 的 schema 默认保持一致；运行时另有兜底：宿主把**原始**
 * config 传给 `apply()`（schema 默认值不在这里生效），缺字段时必须回落到本常量，
 * 否则 `undefined - elapsed` 会得到 NaN、`setTimeout(NaN)` 立即触发 → 冷启动误判超时。
 */
export const DEFAULT_ENUMERATION_BUDGET_MS = 12_000;

/**
 * 启动预热里标题折叠的**有限生命期**（毫秒，issue #28 复核 BLOCKING 2）。
 *
 * 它**不是**响应路径的 1.5 秒预算：预热要跑完整轮折叠才有意义，但绝不能像响应路径那样在
 * 预算到点后把 run 提升为「永久后台」——一次挂住的预热会让之后健康的请求一直 join 这个坏 run、
 * 只拿到短码。到点即由 `release()` 退休该 run（若无其它等待者），健康请求随后可重新开始。
 */
export const DEFAULT_WARM_UP_TITLE_BUDGET_MS = 10_000;
/**
 * The project's public relays (T-48): Cloudflare and the Hong Kong node (relay/hk/). The order here is the
 * configured one (lock-screen answers use the first, lib/phone-push.js replyTarget); which one is dialled first is
 * [relayDialOrder]'s: Hong Kong (D87, T-246).
 */
export const DEFAULT_RELAY_URLS = Object.freeze(["wss://dsh.claud.ing", "wss://hk-relay.dsh.claud.ing"]);

/** Our main relay's host; our other nodes are hosts under it (`hk-relay.dsh.claud.ing`). */
const MAIN_RELAY_HOST = "dsh.claud.ing";
const hostOf = (url) => {
	try {
		return new URL(url).hostname.toLowerCase().replace(/\.+$/, "");
	} catch {
		return "";
	}
};

/** The main relay (Cloudflare): the one link a PC always keeps, and where knocks for the others arrive (T-419). */
export function isMainRelay(url) {
	return hostOf(url) === MAIN_RELAY_HOST && /^wss:\/\//i.test(String(url ?? ""));
}
/**
 * One of our other nodes, as a knock may name it (T-419): exactly `wss://<name>.dsh.claud.ing`, nothing after the
 * host. Returns the URL in lower case, or null. A PC dials nothing else on a relay's word.
 */
export function ourNodeUrl(url) {
	// The value arrives in a relay's message. A real one is short; a long one is refused before any pattern runs on it
	// (trimming the trailing slashes of a megabyte of them would take the process minutes: CodeQL js/polynomial-redos).
	if (typeof url !== "string" || url.length > 256) return null;
	const u = url.trim().toLowerCase();
	const m = /^(wss:\/\/[a-z0-9-]+\.dsh\.claud\.ing)\/{0,8}$/.exec(u);
	return m ? m[1] : null;
}

/**
 * T-246 (D87): the order the PC dials its relays in. Our other nodes (Hong Kong) come before the main Cloudflare
 * relay, which is the fallback; anything else keeps its place relative to the rest. Nothing is dropped.
 */
export function relayDialOrder(urls) {
	const list = [...(urls ?? [])];
	const rank = (u) => {
		const h = hostOf(u);
		if (h.endsWith(`.${MAIN_RELAY_HOST}`)) return 0;
		if (h === MAIN_RELAY_HOST) return 1;
		return 2;
	};
	return list.map((u, i) => ({ u, i, r: rank(u) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.u);
}

/** Where push goes unless the configuration says otherwise (owner decision 2026-12-01): our Worker. */
export const DEFAULT_PUSH_ENDPOINT = "https://dsh.claud.ing";

/**
 * The Live Activity push address as configured; "" or null = off. Not written at all: our server, unless the
 * relay is switched off (`relay.enabled: false` asked for nothing to go to our servers). Resolved here, not by
 * a schema default: DSH hands apply() the raw config.
 */
export function liveActivityEndpoint(config) {
	const own = config?.liveActivityPush?.endpoint;
	if (own !== undefined) return own ?? "";
	return config?.relay?.enabled === false ? "" : DEFAULT_PUSH_ENDPOINT;
}

/** The notification push address: `phonePush.endpoint` when written ("" = off), else the Live Activity's. */
export function notifyEndpoint(config) {
	const own = config?.phonePush?.endpoint;
	return own !== undefined ? own ?? "" : liveActivityEndpoint(config);
}

/** 插件配置 schema。 */
export const Config = z.object({
	/** 移动页挂载路径：单段、以 / 开头。禁止 "/"（会劫持桌面 SPA fallback）。 */
	path: z.string().pattern(/^\/[a-zA-Z0-9_-]+$/).default("/m"),
	/**
	 * 访问口令。建议 ≥16 字符随机串。
	 * 空 = 关闭认证，但**只在服务只有本机可达时**生效（webserver 只听回环，且没有 LAN 桥、trustedHosts、中继）；
	 * 否则空口令按 `"@auto"` 处理（T-03 / E6：空口令不再把带 shell 权限的 agent 暴露给整个局域网）。
	 * 写 `"@auto"`（v3.2.4，随插件自带的 cordis.patch.yml 使用）= 首次启动自动生成强口令并保存到
	 * `~/.dsh/mobile-remote/auth-token`，之后复用；启动日志与 DSH 设置页「连接移动端设备」都会显示它。
	 */
	authToken: z.string().default(""),
	/** 认证 cookie 名。 */
	cookieName: z.string().default("dsh_mobile_token"),
	/**
	 * 额外可信主机（Host 校验白名单扩展）：内网穿透/中继场景显式声明。
	 * 例如 frp 中转时 App 通过 `http://<VPS地址>:3080` 访问，请求的 Host 头是 VPS 地址，
	 * 默认 Host 校验会拒绝；把 VPS 地址（IP 或域名，不带端口）加进此列表即可放行。
	 * 注意：仅在确信中继通道安全（加密隧道）+ 开启 authToken 的前提下配置。
	 */
	trustedHosts: z.array(z.string()).default([]),
	/**
	 * 配置了 `trustedHosts`（= 经隧道/中继对外提供服务）时，是否仍允许 `/qr-config`（含口令）与
	 * `/qr.png` 应答。默认 `false`：中继形态下，转发到本机的连接在 TCP 层也来自 127.0.0.1，
	 * 与桌面设置页的真实本机请求无法区分，放行等于把口令发给任何能触达中继的人。
	 * 关闭后桌面设置页的二维码不可用，改为从 cordis.patch.yml 手动取口令输入 App。
	 * 仅当隧道/反代终结在**另一台机器**、本机服务只被本机访问时才可置 `true`。
	 */
	qrConfigBehindRelay: z.boolean().default(false),
	/**
	 * 启动时把「手机 App 要填的地址 + 口令」打印到终端（stderr）。默认开启。
	 * 口令只在 `authToken: "@auto"` 自动生成时才会打印；你自己写进配置的口令永远不进日志。
	 * 走 stderr 而不是 `ctx.logger.info`：宿主默认把 info 级别日志藏起来，这条信息本来就是给人看的。
	 */
	printConnectionInfo: z.boolean().default(true),
	/**
	 * T-296: on the first start on this computer (the access token was just generated) with no phone paired,
	 * open the pairing QR page in the local browser. `false` turns it off; so does `DSH_MOBILE_NO_PAIR_PAGE=1`.
	 */
	openPairPage: z.boolean().default(true),
	/** 登录会话有效期（毫秒），默认 30 天。 */
	sessionTtlMs: z.number().default(30 * 24 * 3600 * 1000),
	/**
	 * 会话枚举（`sessionQuery.listSessions`）自己的时间预算（毫秒，默认 12 秒）。
	 *
	 * issue #27：枚举是端点的**核心数据**，不能用标题折叠的 1.5s 预算去掐——宿主刚重启时
	 * 内核语料状态是冷的（维护者 note 793 实测全量 `persistence.stat()` 约 22 秒），枚举必然
	 * 超过 1.5s，于是冷启动首次请求直接 504，用户拿不到列表。标题折叠仍保留 ≤1.5s 预算
	 * （超预算的会话先用短码兜底、随后后台预热）。此预算只用于**兜底**：真慢到这个量级
	 * 仍显式 504，不会无限挂住唯一入口。
	 *
	 * **取值必须小于客户端超时**（App 对 `/sessions` 是 15 秒）：服务端要先于客户端给出结论，
	 * 否则会出现「服务端最终 200、客户端已放弃」。理由与余量见 `DEFAULT_ENUMERATION_BUDGET_MS`。
	 */
	enumerationBudgetMs: z.number().min(0).default(DEFAULT_ENUMERATION_BUDGET_MS),
	/**
	 * 是否在插件初始化时预热会话列表路径（默认 `true`，issue #28）。
	 *
	 * 冷路径（语料枚举 + revision 扫描 + 标题折叠）会长时间占住宿主的事件循环——实测同一窗口内
	 * 不碰语料的 `/m/api/bootstrap` 被推迟 **8.48 秒**，宿主重启后第一次 `/sessions` 要等
	 * 10–60 秒，远超 App 的 15 秒请求超时；而且预算/定时器在这种阻塞下**无法准时触发**。
	 * 预热把这份冷代价挪到用户请求之前：初始化后主动跑一遍与请求**同一条**路径（枚举 +
	 * 标题折叠，复用同一套缓存与 single-flight），用户即使恰好撞上也只是加入同一轮工作。
	 * 置 `false` 则完全不预热，行为与不开启时一致。
	 */
	warmUpOnStart: z.boolean().default(true),
	/**
	 * T-209 (D88, changes D55): personal secrets on this computer (`~/.ssh`, `~/.aws`, `.env`, `id_*`, `*.pem` ...;
	 * lib/secret-paths.js) are refused for the phone's file routes, search, preview and transfer. Default on; only
	 * someone at this computer can turn it off here. The agent's own reads on the computer are not affected.
	 */
	protectPersonalSecrets: z.boolean().default(true),
	/** 启动预热里标题折叠的生命期（毫秒，默认 10 秒，issue #28）；语义见 `DEFAULT_WARM_UP_TITLE_BUDGET_MS`。 */
	warmUpTitleBudgetMs: z.number().min(0).default(DEFAULT_WARM_UP_TITLE_BUDGET_MS),
	/**
	 * `/turn-outline` 的有界等待上限（毫秒，默认 5000）。
	 *
	 * 该值来自 issue #25 的性能前置实测（单会话冷折叠最坏 1.8 s，见
	 * `reports/25-cold-fold-20261009.md`），从**请求到达**时开始计时、包含排队时间；
	 * 超时即向活连接回明确的降级结果，而真正未结束的观察仍占住执行槽直到结束。
	 * 暴露成配置只为在契约门禁里用更短的截止时间做**端点级**定时测试。
	 */
	turnOutlineTimeoutMs: z.number().default(5000),
	/** SSE 连接数上限。 */
	maxConnections: z.number().default(16),
	/**
	 * 推送桥（Phase 2）：agent 完成/需要回答/失败 → 手机系统通知。
	 * 每个条目一个通道；format:
	 *   serverchan — POST url（形如 https://sctapi.ftqq.com/<SendKey>.send 或
	 *   Server酱³ 官方 https://<uid>.push.ft07.com/send/<sendkey>.send），form: title/desp
	 *   ntfy        — 配置填主题地址（形如 https://ntfy.sh/<topic>）；实际请求为
	 *                 json POST 到服务器根地址 + body 内带 topic（v3.1.4 修正，
	 *                 见 ntfyPublish：发到主题地址会被当纯文本，标题丢失）
	 *   bark        — POST url（形如 https://api.day.app/<key>），json: { title, body }
	 *   generic     — POST url，json: { kind, title, detail, sessionId, time }
	 */
	pushUrls: z
		.array(z.object({ name: z.string().default("push"), url: z.string().required(), format: z.string().default("generic") }))
		.default([]),
	/** 推送节流：同会话同类型的最小间隔（毫秒），默认 60 秒。 */
	pushCooldownMs: z.number().default(60_000),
	/**
	 * 真结束判定宽限（毫秒，v2.8.0）：agent 转为 idle 后需稳定此时长、
	 * 且无 active goal，才判定"对话真正结束"并通知——多轮大任务不再
	 * 每完成一个子轮次就推一次"任务完成"。
	 */
	doneGraceMs: z.number().default(15_000),
	/**
	 * 推送内容级别（v2.6.0）：
	 *   minimal  — 默认。只推事件类型 + 会话短码，会话标题/错误详情等核心内容
	 *              不进第三方推送通道（Server酱/ntfy/Bark 等）。
	 *   standard — 含会话标题与事件详情（旧行为）。第三方服务会看到这些内容，
	 *              仅在信任通道时开启。
	 */
	pushContent: z.string().default("minimal"),
	/**
	 * 登录失败限流（v2.6.0，仅 authToken 启用时生效）：
	 * 窗口内失败次数 ≥ maxFailures → 429，窗口过后自动恢复；认证成功重置计数。
	 */
	rateLimit: z
		.object({
			maxFailures: z.number().default(10),
			windowMs: z.number().default(60_000),
			blockMs: z.number().default(60_000),
		})
		.default({}),
	/**
	 * LAN 桥（v2.9.0）：桌面版（dsh-plugin-desktop）强制 webserver 只听回环，手机无法直连；
	 * 插件在 DSH 进程内自建第二个 HTTP 监听，把 `${path}` 前缀请求流式转发到回环 webserver。
	 * 仅暴露移动端面（不转发 /api 网关、qr-config/qr.png）；口令短于 16 字符时拒绝启动（口令为空时按 `@auto` 自动生成，见 authToken）。
	 * 默认关闭；启用后手机访问 `http://<电脑局域网IP>:<port>/m`（App 扫码/手动填均可）。
	 *
	 * `enabled` 除了 true/false，还可写 `"auto"`（v3.2.4，随插件自带的 cordis.patch.yml 使用）：
	 * 只在 webserver 只听回环（桌面版）时才开桥；web 版 webserver 已听 0.0.0.0，不需要也不会开。
	 */
	lanBridge: z
		.object({
			enabled: z.union([z.boolean(), z.const("auto")]).default(false),
			// v2.9.0 review(M#7)：port 合法区间 1-65535（0=随机端口会与上报地址错位），host 非空
			port: z.number().min(1).max(65535).default(3080),
			host: z.string().min(1).default("0.0.0.0"),
			// T-208: with host 0.0.0.0, the encrypted LAN path also listens on the global IPv6 addresses (only the
			// Noise upgrade, never the plaintext bridge) and the phone is told them. false = IPv4 only, as before.
			ipv6: z.boolean().default(true),
			// D44 / T-127: no setting for the token in clear from another device any more; it is always refused (403
			// lan-encrypted-required). An old `plainToken` key in a profile is ignored.
		})
		.default({}),
	/**
	 * 端到端加密中继（v3.3）：让手机在**任何网络**下连到这台电脑，手机与电脑都不用装 VPN 软件。
	 * 电脑只**出站**连接 `urls` 里的中继（不开任何入站端口）；中继只转发密文，看不到内容。
	 * `enabled` 默认 true，指向项目公共中继：意思是**允许使用**中继，不是「一启动就连」。
	 * **按需连接**：只有配对过手机之后电脑才去连中继（或者刚在桌面「远程访问」里生成了配对码、正等手机来）；
	 * 全新安装、没配对过手机的电脑不产生任何中继连接。撤销最后一台手机后连接随之断开。
	 * 完全不想用中继时设 relay.enabled: false。
	 * **开启不改变局域网地址与口令**：电脑仍以原来的地址与 authToken 提供 LAN 直连；中继只是额外的出站连接。
	 * 设备用桌面设置页里的一次性二维码配对，可单独撤销。
	 * 设计与威胁模型见 docs/CONSOLIDATED-DOCUMENTATION.en.md Part 00 §4，中继服务见 relay/。
	 */
	relay: z
		.object({
			enabled: z.boolean().default(true),
			/**
			 * 中继地址（必须 wss://；仅本机测试允许回环地址的 ws://），可配多个做备份（最多 4 个）。
			 * 默认是项目的两台公共中继（T-48）：Cloudflare，加香港节点。T-246（D87）：先连香港，Cloudflare 是后备，
			 * 只在香港满了（4434）或卡住时手机才换过去（云端也能单方面把香港节点从 App 里撤掉）。电脑先连香港，
			 * 香港就绪（或失败、超时）之后再连 Cloudflare 并一直留着空闲连接：手机随时可能换过去，那时电脑得在那儿。
			 */
			urls: z.array(z.string()).default([...DEFAULT_RELAY_URLS]),
			/**
			 * T-419: keep an idle connection only on the main relay (Cloudflare) and dial our other nodes (Hong Kong, the
			 * United States) when a phone wants this computer there: the main relay passes the knock on. A node then holds
			 * only the computers in use. false = the behaviour before T-419 (always connected to every relay in `urls`).
			 */
			nodesOnDemand: z.boolean().default(true),
			/** 配对时显示给手机的电脑名称；空则用主机名。 */
			name: z.string().default(""),
		})
		.default({}),
	/**
	 * P2P 直连（T-43，免费；3.4.1 起默认打开）：手机经加密信令连接发来 offer，电脑用 werift 应答，
	 * 数据通道上再跑一遍全新的 Noise IK 会话（不信任 DTLS）。werift 随插件安装（桌面版的插件页
	 * 不接受非插件包，可选 peer 依赖让桌面版用户无从安装；T-87 起只带它自带的 ESM 打包文件 vendor/werift/，不带 12 MB 的 mediabunny）；万一加载失败自动保持关闭，插件照常加载。
	 * 只有手机发起时才用到：没开 P2P 的 App 不会发 offer，打开它只是让电脑在信令里声明支持。
	 * `stun` 只用来发现公网地址；候选地址只在加密信令里传，不经我们的服务器明文。
	 */
	p2p: z
		.object({
			enabled: z.boolean().default(true),
			stun: z.array(z.string()).default(["stun:stun.cloudflare.com:3478"]),
		})
		.default({}),
	/**
	 * Live Activity pushes (T-36, lib/live-activity.js): the phone registers its Live Activity's push token and the
	 * plugin keeps it current through the DSH Worker (`<endpoint>/api/push/live-activity`, which holds the APNs key).
	 * Not written: DEFAULT_PUSH_ENDPOINT (see liveActivityEndpoint). The content (state, session title) is not
	 * end-to-end encrypted. `endpoint: ""` turns it off, and with it the notifications unless `phonePush` says
	 * otherwise; the Live Activity then updates only while the app is open. Nothing is sent before a phone
	 * registers a push token.
	 */
	liveActivityPush: z
		.object({
			endpoint: z.string(),
			/** T-84: send the session title in Live Activity updates (they cannot be sealed: Apple and our server can read it). Off by default. */
			titles: z.boolean(),
		})
		.default({}),
	/**
	 * Phone notifications (T-42, lib/phone-push.js), end-to-end encrypted, through
	 * `<endpoint>/api/push/notify`. Not written: the same address as `liveActivityPush`. `endpoint: ""`: off.
	 */
	phonePush: z
		.object({
			endpoint: z.string(),
			/** T-314: ring through silent mode (Critical Alerts). Stays off until Apple's entitlement is in the app (D115, D120). */
			criticalRing: z.boolean(),
		})
		.default({}),
	/**
	 * T-315: the "push to my phone" address (lib/notify-phone.js): loopback only, with a token. `enabled: false` does
	 * not open the port; `host` other than 127.0.0.1 / ::1 also answers the network (a warning is logged); `port`
	 * defaults to 17351 (any free port when taken).
	 */
	notifyPhone: z
		.object({
			enabled: z.boolean(),
			host: z.string(),
			port: z.natural(),
		})
		.default({}),
	/**
	 * 审批/问询呈现策略（v3.1.3，issue #9——手机在线时桌面端不再弹审批框）：
	 *   both（默认）——桌面 GUI 与手机同时收到审批/问询待办，任一端先答即生效、另一端
	 *     自动收卡（对齐 v3.1.1 帧桥广播体验）。要求内核 0.1.2-rc.1+（桌面 v2.0.5+，
	 *     即 approval/request 瀑布 + $events 远程事件通道）；旧宿主自动降级 mobile。
	 *   mobile —— 手机在线时由手机独占应答（v3.1.2 行为），离线交桌面 GUI。外出远程用。
	 *   desktop —— 一律交给桌面 GUI（手机不弹审批/问询卡）。常驻电脑前、不远程审批用。
	 * 桌面端/手机端均无应答时保持超时 fail-close（FAQ「问询/审批弹窗类」+ docs/CONSOLIDATED-DOCUMENTATION.en.md Part 09 §2.1）。
	 */
	approvalMode: z
		.union([z.const("both"), z.const("mobile"), z.const("desktop")])
		.default("both"),
	/**
	 * 手机离线时仍由手机侧接管审批/问询的等待上限（毫秒；0 = 关闭，恢复 v3.2.0 的
	 * "离线一律交桌面 GUI"行为）。默认 5 分钟。
	 *
	 * 为什么需要（v3.2.x 跑在 DSH 0.2.x 上的实测缺陷）：$events 通道不可用时 approvalMode
	 * 降级为 mobile 语义，而手机离线时 answerer 直接 next() 把审批让给桌面；人不在电脑前
	 * 时桌面无人应答，内核 approval promise 永久悬挂——会话一直 running、手机端既无卡片
	 * 也无待办、连"停止"都因网关签名变化而 400。开启本项后离线也建条目并写回放帧，打开
	 * App 时卡片会被补发；超过上限则 fail-close 成 unavailable，让内核继续走。
	 */
	offlineHoldMs: z.number().min(0).max(3_600_000).default(300_000),
	/**
	 * 手机离线时是否**同时**让桌面 GUI 弹卡（默认 true）。
	 * 关掉后回到"离线即由手机独占、桌面不弹"；需要在家用桌面审批时保持默认。
	 */
	offlineAlsoDesktop: z.boolean().default(true),
	/**
	 * 审批/问询推送的宽限期（毫秒，0 = 立即推送）。默认 5000。
	 *
	 * 审批/问询到达时先挂起这么久再决定要不要推送：期间条目若被结算（桌面先答、另一端
	 * 已处理、自动批准），整条通知都不再发出。否则"人就坐在电脑前秒点一下"，手机照样
	 * 会响一次 —— 纯噪音。与 zen-remote 的同名策略一致（它的默认值也是 5 秒）。
	 */
	pushApprovalGraceMs: z.number().min(0).max(60_000).default(5_000),
	/**
	 * 长期记忆库（v3.3.0，T7）。默认关闭：它会往磁盘写用户的原话片段，
	 * 必须由用户显式打开，不能在升级时悄悄开始记录。
	 *
	 * 打开后数据放在 `<状态目录>/memory.db`（SQLite），**只在本机**，不上传任何服务器；
	 * 入库前自动脱敏（手机号 / 证件号 / 密钥 / 长数字串）。生活模式按 scope 硬过滤，
	 * 看不到工作记忆——那是隐私边界，靠 SQL 条件实现，不靠提示词。
	 */
	memory: z
		.object({
			enabled: z.boolean().default(false),
		})
		.default({ enabled: false }),
	/**
	 * 主动汇报与通知的角色口吻（v3.3.0，T9/T10）。
	 *
	 * `colleague`   —— 克制的同事：说事实、说下一步，不寒暄（默认）
	 * `character`   —— 有性格的角色：可以带一点情绪与口癖，但事实部分与前者完全一致
	 *
	 * 人格只换说法，不改变事实与判断——两套人格回答同一个问题时结论必须一样。
	 *
	 * Only the tone of notifications. It never picks a persona card (T-31): no card text reaches
	 * the model until the user picks a card in the app (owner decision 2026-11-24).
	 */
	persona: z.union([z.const("colleague"), z.const("character")]).default("colleague"),
	/**
	 * 安静时段（v3.3.0，T12）。默认 23:30–08:30，按**电脑本地时间**判断。
	 *
	 * 只拦「任务完成」与「余额提醒」这两类；「等你回答」与「失败」不受影响——
	 * 它们卡在那里等人，憋到早上才是真的坏了。
	 * 写非法时间（如 `25:00`）时不静默：宁可多吵一次，也不要因为配置写错把通知全吞掉。
	 */
	quietHours: z
		.object({
			start: z.string().default("23:30"),
			end: z.string().default("08:30"),
		})
		.default({ start: "23:30", end: "08:30" }),
	/**
	 * 工作 / 生活模式（v3.3.0，T9）。`work` 同时加载工作记忆与长期记忆；
	 * `life` **只**加载长期记忆（工作记忆在检索层就被过滤掉）。
	 */
	mode: z.union([z.const("work"), z.const("life")]).default("work"),
	/**
	 * 主动消息调度器（v3.4.0，P0-5/P0-6）。
	 *
	 * 与推送的区别：推送是"任务状态变了，告诉你一声"；主动消息是"它自己想起来要说话"。
	 * 后者必须有上限与闸门，否则很快变成骚扰，用户第一件事就是永久关掉它。
	 *
	 * Reminders the user created (/api/reminders) are not covered by this switch (T-179): they go
	 * out when due even with it off; quiet hours and typing still hold them.
	 *
	 * `enabled` 默认 **false**：功能存在但默认不自己开口。用户没答应过"你可以主动找我"，
	 * 就不该在升级后突然开始收到消息——与记忆库默认关闭同理。
	 */
	proactive: z
		.object({
			enabled: z.boolean().default(false),
			/** 每日上限，按**电脑本地日历日**算；0 等于关闭。取值时按整数截断。 */
			dailyLimit: z.number().min(0).max(20).default(3),
			/** 两条之间至少隔多久（毫秒），默认 90 分钟。 */
			minGapMs: z.number().min(0).default(90 * 60_000),
			/** tick 间隔（毫秒），默认 60 秒；每次 tick 重算，不依赖长定时器。 */
			tickMs: z.number().min(1_000).default(60_000),
			/**
			 * 用户这么久没有任何操作才算「空闲」，才可能收到主动消息（毫秒，默认 30 分钟，§5.7）。
			 * T-32 起材料只来自真实的事：到期的提醒（/api/reminders）、在等你的审批或问题、
			 * 回到手机时的任务结果、每天一次的早间概览；3 天没回应就少说，7 天没回应就停。
			 */
			activeWindowMs: z.number().min(0).default(30 * 60_000),
		})
		.default({
			enabled: false,
			dailyLimit: 3,
			minGapMs: 90 * 60_000,
			tickMs: 60_000,
			activeWindowMs: 30 * 60_000,
		}),
	/**
	 * Result card at the end of a turn (T-104, plan §5.18; lib/turn-result.js). On: at turn start the plugin notes the
	 * working tree (git status, or the files the agent's tools write), and at turn end sends the `turn/result` frame
	 * (changed files, test/build commands with their exit status, the agent's last reply). Off: nothing is noted or
	 * sent and `/bootstrap` does not list `turn-result`, exactly as 3.5.x. Results stay in memory, never on disk.
	 */
	/**
	 * Image thumbnails in chat (T-129, lib/attachment-serve.js). On: `/attachment?variant=thumb` answers an image above
	 * 200 KB with a JPEG of at most 480 px made by the computer's own image tool. Off: the original is always sent.
	 */
	attachmentThumbs: z
		.object({
			enabled: z.boolean().default(true),
		})
		.default({}),
	turnResult: z
		.object({
			enabled: z.boolean().default(true),
		})
		.default({}),
	/** T-239: deterministic compaction recovery, persisted locally; no model call. Off disables all tracking. */
	contextRestore: z.object({ enabled: z.boolean().default(true) }).default({}),
	/** T-342 (D119): the card-format note in sessions started from the phone (the phone's switch overrides it). */
	cardNote: z.object({ enabled: z.boolean().default(true) }).default({}),
	/** T-239: cache translations supplied by the phone, locally on the computer. */
	translationCache: z.object({ enabled: z.boolean().default(true) }).default({}),
	/**
	 * Token history (T-135): token use by day, agent and model in `<state dir>/usage-history.json`, for the phone's
	 * usage page (`GET /api/usage/history`, feature `usage-history`). Off: nothing is recorded or read, the route
	 * answers 404 and the feature is not listed. Nothing is sent anywhere but the phone.
	 */
	usageHistory: z
		.object({
			enabled: z.boolean().default(true),
		})
		.default({}),
	/**
	 * Session folders (T-192, D81): the user's own folders for this computer's sessions in
	 * `<state dir>/session-folders.json` (`GET|POST /api/session-folders`, feature `session-folders`). Off: the route
	 * answers 404, the feature is not listed and the phone groups sessions by project path only.
	 */
	sessionFolders: z.object({ enabled: z.boolean().default(true) }).default({}),
	/**
	 * Quota per agent (T-134, lib/quota/): `GET /api/quota/agents`, feature `agent-quota`, 20% / 5% pushes. Read
	 * only through each agent's own official program or documented API (docs/research/quota-sources-2026-12-03.md).
	 * `codexConnect`: also read Codex through dsh-codex-connect's undocumented route (owner's call; off).
	 * `magpie` (T-184 option 3, D79): also list magpie's kept readings from its local `GET /v1/magpie/quotas?kept=1`,
	 * labelled "from magpie" (off; the phone's switch on the usage page, once used, wins over this).
	 * `accountSwitch` (T-258, D100): "Allow the phone to switch accounts", so the phone may ask Cockpit Tools on this
	 * computer to switch an agent's account (`POST /api/quota/switch`). Off; only the person at the computer turns it on
	 * (the phone has no route that changes it).
	 * `accountDirs` (T-316): an agent's accounts kept as config folders on this computer, [{ agent: "claude-acp" |
	 * "codex-acp", dir: absolute `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, name? }]. With 2 or more for an agent, each has its
	 * own quota row and `accountSwitch` may switch between them (lib/quota/account-dirs.js); the phone never sees a path.
	 */
	quota: z.object({ enabled: z.boolean().default(true), codexConnect: z.boolean().default(false), magpie: z.boolean().default(false), accountSwitch: z.boolean().default(false),
		accountDirs: z.array(z.object({ agent: z.union([z.const("claude-acp"), z.const("codex-acp")]), dir: z.string(), name: z.string() })).default([]) }).default({}),
	/**
	 * Templates synced per computer (T-187, D79, lib/templates-sync.js): the phone's own prompt templates and hidden
	 * marks in `<state dir>/templates.json` (0600), so another phone paired with this computer sees them. Plain text
	 * only, never keys or tokens. Off: `/api/templates` answers 404, feature `template-sync` is not listed, and each
	 * phone keeps its templates to itself.
	 */
	templateSync: z.object({ enabled: z.boolean().default(true) }).default({}),
	/**
	 * Break reminder (T-15, plan §5.7, D10). After 2 hours of continuous activity from any client
	 * (a gap of 10 minutes or more starts the count again) the PC sends one reminder: an SSE
	 * `break/reminder` event for the app, plus a push when no app is connected. At most once per
	 * 2 hours, never in quiet hours. A-13 (3.3.1): it runs once the app has sent its own switch
	 * (`breakReminder` in `/api/assistant`; store apps up to 3.2.7 have none, and the reminder's
	 * text points at that switch). `enabled: true` turns it on for this PC without that switch,
	 * `enabled: false` turns it off for this PC whatever the app says.
	 */
	breakReminder: z
		.object({
			enabled: z.boolean(),
		})
		.default({}),
	/**
	 * Agent Hub (R5, T-88–T-90, plan §5.13): the phone drives the coding agents already installed on this computer
	 * (Claude, Codex, Gemini … from the official ACP registry) as well as DSH. Off by default: with it off every
	 * `/api/agents*` route answers 404 and nothing else changes (3.5.x behaviour). Turning it on lists the agents;
	 * each one still needs its own "allowed to connect to the phone" switch (`~/.dsh/acp/switches.json`, off by
	 * default; `npx dsh-mobile-agents allow <agent>` or the phone).
	 *   `roundtable`  the team discussion across computers (T-95); off by default.
	 *   `npmRegistry` an npm mirror for the one-off adapter install of Claude / Codex (empty: npm's own setting).
	 *   `idleMinutes` an agent process with no turn running ends after this long (its session stays on the computer).
	 *   `handoffTokens` T-310: how much of the earlier session (request, latest turns, command results) goes with work
	 *                 handed to another agent, in tokens (about 4 characters each); the rest the agent reads on demand.
	 *                 T-356: also how much of a team discussion goes to each speaker.
	 *   `acpV2`       T-313: offer ACP v2 to the agents (v1 is the fallback); off: v2 is a Preview (lib/acp/client.js).
	 *   `maxProcesses` agent processes the Hub runs at once (sessions and short reads); one more is refused (429).
	 *   `team`        delegation between agents (T-93): each session gets the `dsh-team` MCP tools; false = none.
	 *   `maxDelegations` delegated sub-sessions that may run at once.
	 */
	agentHub: z
		.object({
			enabled: z.boolean().default(false),
			roundtable: z.boolean().default(false),
			npmRegistry: z.string().default(""),
			idleMinutes: z.number().min(1).max(24 * 60).default(15),
			handoffTokens: z.number().min(500).max(60_000).default(6000),
			acpV2: z.boolean().default(false),
			maxProcesses: z.number().min(1).max(64).default(8),
			team: z.boolean().default(true),
			maxDelegations: z.number().min(1).max(16).default(2),
		})
		.default({ enabled: false, roundtable: false, npmRegistry: "", idleMinutes: 15, handoffTokens: 6000, acpV2: false, maxProcesses: 8, team: true, maxDelegations: 2 }),
	/**
	 * Keep the computer awake while a task runs (T-106, plan §5.18): while any session is running,
	 * and 5 minutes after, the plugin blocks system sleep (the display may still sleep). On unless
	 * set to false here. The switch in the phone's settings for this computer wins over this value.
	 */
	keepAwake: z
		.object({
			enabled: z.boolean(),
		})
		.default({}),	/**
	 * "Seems stuck" alert (T-130): a session whose turn runs but which has produced nothing for `minutes` gets one
	 * notification, at most one per session per hour. On unless `enabled` is false; `minutes` defaults to 15.
	 */
	stallAlert: z
		.object({
			enabled: z.boolean(),
			minutes: z.number().min(2).max(24 * 60),
		})
		.default({}),
});
