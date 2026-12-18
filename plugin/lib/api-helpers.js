/**
 * HTTP/文本层的纯辅助：路径脱敏、请求头读取、截断、MIME、二维码地址排序、发送回执 TTL、服务端路径归一、问答校验、抓取失败归类。
 * 从 lib/index.js 原样拆出（行为不变）。
 */
import { extname } from "node:path";
import { redactUrlSecrets } from "./url-secrets.js";

/** 主机绝对路径脱敏（v3.1.5 S7）：抹掉 POSIX 多段路径与 Windows 盘符路径。
 *  宿主错误 message 常带工作区/会话/设置文件路径。此前只在服务端日志与推送里用过，
 *  结果 `/files`、`/directories`、`rpcError` 等把主机绝对路径原样回给了客户端——
 *  现在日志、HTTP 错误详情、推送正文统一走这里（原文只进服务端日志）。
 *  刻意保留单段 `/foo`（如 URL 的路径段不会被整段吞掉）。 */
const REDACT_PATH_PATTERN = /(?:\/[\p{L}\p{N}\p{M}_.~@+-]+){2,}|[A-Za-z]:\\[^\s"']*/gu;
/** A-45: a quoted absolute path (how Node's fs errors print it) is removed whole, spaces and all. */
const REDACT_QUOTED_PATH = /(['"`])(?:\/|[A-Za-z]:\\)[^'"`\n]*\1/g;

/** T-182: removes the API key just submitted, any Bearer token and keys inside URL paths from an error text. Host and
 *  fetch errors can quote the whole request header or address. */
export function redactSecretText(value, secret = "") {
	let text = String(value ?? "");
	if (secret.length >= 4) text = text.split(secret).join("<redacted>");
	return redactUrlSecrets(text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer <redacted>"));
}

export function redactPathText(value) {
	return String(value ?? "")
		.replace(REDACT_QUOTED_PATH, "$1<redacted>$1")
		.replace(REDACT_PATH_PATTERN, "<redacted>");
}

/**
 * 普通文件下载能力：Range / HEAD / ETag（v3.2.3）。
 *
 * App 用它决定能不能"只取前 256 KiB 预览"和"大文件断点续传"；不存在该能力位时
 * 自动退回整文件 GET（旧插件行为）。
 */
export const FILE_RANGE_CAPABILITIES = {
	version: 1,
	supported: true,
};

/** 读请求头单值文本（防御数组/非字符串）。 */
export function requestHeaderText(req, name) {
	const raw = req?.headers?.[name];
	const value = Array.isArray(raw) ? raw[0] : raw;
	return typeof value === "string" ? value : "";
}

/** 截断字符串到上限（超出加省略号），避免移动端流量/渲染膨胀。
 * P2：截断提示本身计入上限——输出总长严格 ≤ max（对齐文档的"≤ N 字符"语义）。 */
export function clampText(text, max) {
	text = text === undefined || text === null ? "" : String(text);
	if (text.length <= max) return text;
	const suffix = "\n…（已截断）";
	const keep = max - suffix.length;
	return keep > 0 ? `${text.slice(0, keep)}${suffix}` : text.slice(0, max);
}

/** v3.1.2：文件下载 MIME（扩展名映射，兜底 octet-stream）。 */
const FILE_MIME = {
	".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8", ".json": "application/json",
	".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".webp": "image/webp", ".zip": "application/zip", ".gz": "application/gzip",
	".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".csv": "text/csv; charset=utf-8", ".yaml": "text/yaml; charset=utf-8", ".yml": "text/yaml; charset=utf-8",
	".js": "text/javascript; charset=utf-8", ".ts": "text/plain; charset=utf-8", ".py": "text/plain; charset=utf-8",
	".html": "text/html; charset=utf-8", ".mp4": "video/mp4", ".apk": "application/vnd.android.package-archive",
};

export const fileMimeOf = (name) => FILE_MIME[extname(name).toLowerCase()] ?? "application/octet-stream";

/**
 * 有界并发映射（保持入参顺序）。用于**不能**一次性扇出的上游读取：
 * 逐个 `readTitleSnapshot` 在真实宿主上每次都会自带一轮全语料枚举，
 * `Promise.all(ids)` 会让 N 个枚举同时开跑。
 */
export const mapBounded = async (items, width, worker) => {
	const list = [...items];
	if (list.length === 0) return [];
	const results = new Array(list.length);
	let cursor = 0;
	const run = async () => {
		for (;;) {
			const index = cursor;
			cursor += 1;
			if (index >= list.length) return;
			results[index] = await worker(list[index], index);
		}
	};
	// 评审 note 908：不能用 `Promise.all`——它**首拒即返回**，调用方（以及它背后的折叠串行门）
	// 会在其余 worker 仍在清理时就被释放；重试随即再开一路，旧 3 路 + 新 4 路叠加实测
	// maxActive=7，突破 ≤4 的读取宽度上限。改为等**全部** worker settle 之后再重抛原失败，
	// 使"在途读取"真正受调用方生命周期约束。
	const settled = await Promise.allSettled(Array.from({ length: Math.min(width, list.length) }, run));
	const failed = settled.find((entry) => entry.status === "rejected");
	if (failed) throw failed.reason;
	return results;
};

// ── 宿主 API 代际探测（ADR 0017）────────────────────────────────────────────
// 宿主不为 API 声明契约版本，插件只能按**结构特征**探测当前是哪一代，而不是查版本号。
// 下列四处差异都在宿主 0.2.0 一并发生；各自用最贴近该处差异的结构特征判别，
// 是为了避免"用一个特征的版本号去推断另一个特征"这种脆弱做法。
// 判别必须是"服务存在但语义不同"也能识别的——这正是能力语义漂移的形态。

/**
 * 二维码地址排序（issue #49）。
 *
 * 默认保持「局域网私有地址优先」：在家扫码必须给手机可达的局域网地址，组网地址
 * （Tailscale CGNAT 100.64/10）排在其后，避免「桌面有 Tailscale、手机没登录 → 扫到黑洞」。
 *
 * 例外：**当前没有任何局域网私有地址**时，把 Tailscale 提到最前。这类机器（校园网 / 热点 /
 * 只剩虚拟网卡）若不这样排，唯一可用的组网地址会被「其他」段压到后面，二维码首选变成不可达地址。
 * 两种情形都按「手机能否直接到达」取最优，而不是按网卡枚举顺序。
 *
 * 排序：0 = 10./192.168.x；1 = 172.16-31；2 = 100.64/10；3 = 其他。
 */
export const orderQrAddresses = (ips) => {
	const rankOf = (ip) => {
		const o = String(ip).split(".").map(Number);
		if (o.length !== 4 || o.some((n) => !Number.isFinite(n))) return 3;
		if (o[0] === 10 || (o[0] === 192 && o[1] === 168)) return 0;
		if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return 1;
		if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return 2;
		return 3;
	};
	const hasLanPrivate = ips.some((ip) => {
		const rank = rankOf(ip);
		return rank === 0 || rank === 1;
	});
	// 没有局域网私有地址时，把 CGNAT 从 2 提到 0（其余保持原相对次序）
	const adjusted = (ip) => (rankOf(ip) === 2 && !hasLanPrivate ? 0 : rankOf(ip));
	return [...ips].sort((a, b) => adjusted(a) - adjusted(b));
};

/** v3.0.0(热修 07)：回执过期判定（顶层纯函数，便于单测）——now 超过 at+ttl 即过期。 */
export function receiptExpired(at, now, ttl = 15 * 60 * 1000) {
	return now - at > ttl;
}

/** v3.0.0(热修 08)：回执**全量**过期/上限清理（顶层纯函数，可单测）——返回是否有删除。
 * 语义对齐 receiptExpired：恰好 TTL 边界不算过期，仅超过才算；超上限按最旧淘汰。 */
export function pruneReceiptMap(receipts, now = Date.now(), ttl = 15 * 60 * 1000, max = 2000) {
	let changed = false;
	for (const [k, v] of receipts) {
		if (now - v.at > ttl) { receipts.delete(k); changed = true; }
	}
	while (receipts.size > max) { receipts.delete(receipts.keys().next().value); changed = true; }
	return changed;
}

/** v3.1.1(issue #5)：把客户端传来的路径按目标平台归一化分隔符。
 * 旧版移动端按 Windows 习惯用 `\` 拼路径（WSL/Linux 上把 `/home` 拼成 `/\home`，
 * readdir 必然 ENOENT）；服务端统一换成当前平台分隔符后浏览/建夹/建会话才能命中
 * 真实目录。仅换分隔符：不展开 ..、不解析软链、不改其余字符。
 * platform 参数仅用于单测固定平台；调用点一律用默认值。 */
export function normalizeServerPath(p, platform = process.platform) {
	if (typeof p !== "string") return p;
	return platform === "win32" ? p.replaceAll("/", "\\") : p.replaceAll("\\", "/");
}

/**
 * v3.1.5（PR #11 P1）:校验手机端提交的问询答案，不信任移动端 UI。
 *
 * 内核 `dsh-tool-ask-user` 直接展开答案字段（`selected: [...answer.selected]`，
 * 见 @deepseek-ai/dsh-tool-ask-user/lib/index.js:107-111），`ctx.userQuestions.ask()`
 * 本身不做任何形状校验（@deepseek-ai/dsh-user-questions/lib/index.js:69-78）：
 * `selected` 缺失/为 null 会在内核里抛 TypeError，选项未声明/一问多答则会把
 * 模型收到伪造答案。故在插件边界逐条校验，非法一律 400 且保留 pending 可重试。
 *
 * @returns `{ ok: true }` 或 `{ ok: false, code, detail }`。
 */
export function validateQuestionAnswers(questions, answers) {
	if (!Array.isArray(questions) || questions.length === 0) {
		return { ok: false, code: "question-answer-invalid", detail: "问询条目缺少 questions" };
	}
	if (!Array.isArray(answers) || answers.length !== questions.length) {
		return { ok: false, code: "question-answer-invalid", detail: "每个问题必须恰好对应一个答案" };
	}
	const byId = new Map();
	for (const answer of answers) {
		// id 必须是自身属性且不重复（重复 id 会让"每问一答"变成一问多答）
		if (!answer || typeof answer !== "object" || typeof answer.id !== "string" || byId.has(answer.id)) {
			return { ok: false, code: "question-answer-invalid", detail: "答案 id 无效或重复" };
		}
		byId.set(answer.id, answer);
	}
	for (const question of questions) {
		if (!question || typeof question.id !== "string") {
			return { ok: false, code: "question-answer-invalid", detail: "问题 id 无效" };
		}
		const answer = byId.get(question.id);
		if (!answer) return { ok: false, code: "question-answer-invalid", detail: `缺少问题 ${question.id} 的答案` };
		// selected 必须是自身属性且为 string[]：不接受 null/undefined 兜底，
		// 否则内核 `[...answer.selected]` 抛 TypeError（本函数的存在理由之一）
		if (!Object.hasOwn(answer, "selected") || !Array.isArray(answer.selected)) {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 的 selected 无效` };
		}
		const selected = answer.selected;
		let custom = "";
		if (Object.hasOwn(answer, "custom")) {
			if (typeof answer.custom !== "string") {
				return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 的 custom 无效` };
			}
			custom = answer.custom;
		}
		if (selected.some((label) => typeof label !== "string")) {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 的 selected 无效` };
		}
		if (new Set(selected).size !== selected.length) {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 的选项重复` };
		}
		const labels = new Set((Array.isArray(question.options) ? question.options : [])
			.filter((option) => option && typeof option.label === "string")
			.map((option) => option.label));
		if (selected.some((label) => !labels.has(label))) {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 含未声明选项` };
		}
		if (!question.multiSelect && selected.length > 1) {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 只能单选` };
		}
		if (!question.multiSelect && custom.trim() !== "" && selected.length > 0) {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 不能同时提交选项和自定义答案` };
		}
		if (selected.length === 0 && custom.trim() === "") {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 未回答` };
		}
	}
	return { ok: true };
}

/**
 * 把网络/请求失败归类为**稳定错误码**（issue #21 评审 BLOCKING 1）。
 *
 * 为什么不回传异常原文：凭据里若含内嵌 CR/LF，原生 fetch 的 Headers 校验会抛出
 * `Headers.append: "Bearer sk-…\n…" is an invalid header value.` —— **消息里带完整密钥**，
 * 而 `redactPathText` 只脱敏主机路径、不脱敏凭据，所以"脱敏后回传异常消息"并不安全。
 * 移动端只需要知道失败**类别**；细节留在服务端日志（那里本就有权限边界）。
 */
export const classifyFetchFailure = (err) => {
	const name = typeof err?.name === "string" ? err.name : "";
	const code = typeof err?.code === "string" ? err.code : (typeof err?.cause?.code === "string" ? err.cause.code : "");
	if (name === "TimeoutError" || name === "AbortError") return "timeout";
	if (code === "UND_ERR_CONNECT_TIMEOUT") return "connect-timeout";
	if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns";
	if (code === "ECONNREFUSED") return "connection-refused";
	if (code === "ECONNRESET") return "connection-reset";
	if (code === "UND_ERR_SOCKET") return "socket-error";
	// issue #30 评审 WARNING 4：宿主模块已经给出**结构化**失败——拿到 HTTP 响应就**不是**网络不可达，
	// 归到 unreachable 会让用户排查错方向（限流/登录失效去查网络）。只接受 allow-list 的稳定 code
	// 与**校验过的数值** status，仍然不接收任何异常原文。
	if (code === "OPENAI_CODEX_REAUTH_REQUIRED") return "reauth-required";
	const status = Number.isInteger(err?.status)
		? err.status
		: (Number.isInteger(err?.cause?.status) ? err.cause.status : undefined);
	if (status !== undefined && status >= 400 && status <= 599) {
		return status === 429 ? "rate-limited" : "http-error";
	}
	// TypeError 覆盖 Headers/URL 的本地校验失败——**凭据形态问题会落在这里**，
	// 因此这一类绝不能附带原文。
	if (name === "TypeError") return "invalid-request";
	return "unreachable";
};

/** 错误码 → 固定摘要（allow-list，逐字写死，永不包含异常原文或凭据）。 */
const FAILURE_SUMMARY = {
	timeout: "请求超时",
	"connect-timeout": "连接超时",
	dns: "域名解析失败",
	"connection-refused": "连接被拒绝",
	"connection-reset": "连接被重置",
	"socket-error": "连接异常中断",
	"invalid-request": "请求构造被拒（可能是凭据或地址形态问题）",
	// 结构化失败（issue #30 评审 WARNING 4）：已收到 HTTP 响应 / 宿主明确要求重新登录
	"reauth-required": "需重新登录",
	"rate-limited": "请求被限流",
	"http-error": "服务端返回错误",
	unreachable: "网络不可达",
};

/** 供移动端展示的安全失败摘要：稳定错误码 + 固定文案，不含任何异常原文。 */
export const safeFailureReason = (err) => {
	const code = classifyFetchFailure(err);
	return `${code}（${FAILURE_SUMMARY[code] ?? FAILURE_SUMMARY.unreachable}）`;
};

/**
 * 请求级取消：客户端断开（超时 / 关页面 / 切网络）时，停止服务端仍在进行的扫描。
 *
 * **为什么需要**（issue #20）：`/sessions` 的代价与历史语料规模成正比——实测单次请求
 * 72 秒、约 95 CPU-秒、读取 1.24 GB，而客户端通常三十秒就超时走人了。宿主**本来就支持
 * 取消**（`listSessions(signal?)`、`readTitleSnapshots(ids, signal?)`，持久化层还会
 * `signal.throwIfAborted()`），插件此前一处都没传，于是断开的请求照样跑完：
 * 实测**约 86% 的算力与 I/O 花在已经离开的客户端上**，并发重试时还会互相叠加。
 *
 * **为什么在 `res` 的 close 上判 `writableEnded`**：正常完成的响应同样会触发 close，
 * 不判就会把每一次成功响应都当成取消。
 *
 * 监听器刻意**不显式移除**：`res` 是每请求一个的对象，请求结束即随对象回收，不存在
 * 跨请求累积；而在响应之后再触发 abort 也没有任何等待者，是无害的空操作。
 */
export const requestAbort = (res) => {
	const ac = new AbortController();
	res.once("close", () => {
		if (!res.writableEnded) ac.abort();
	});
	return ac.signal;
};

/** 插件主体。 */

/**
 * 解析 `Range: bytes=...`（v3.2.3）。
 *
 * 只支持单区间（多区间用不上，还容易被拿来放大响应）；越界/格式错返回
 * `{ invalid: true }`，调用方回 416 并带 `Content-Range: bytes * /size`。
 */
export const parseByteRange = (value, size) => {
	const text = String(value ?? "").trim();
	if (text === "") return null;
	// T-83: several ranges are not supported; RFC 9110 §14.2 lets a server ignore Range, so answer the whole file (200)
	// instead of 416.
	if (/^bytes=.*,/.test(text)) return null;
	const match = /^bytes=(\d*)-(\d*)$/.exec(text);
	if (!match) return { invalid: true };
	const [, startText, endText] = match;
	if (startText === "" && endText === "") return { invalid: true };
	if (startText === "") {
		const suffix = Number(endText);
		// T-83: nothing to send from an empty file (was a 206 with "bytes 0--1/0").
		if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) return { invalid: true };
		return { start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number(startText);
	if (!Number.isSafeInteger(start) || start >= size) return { invalid: true };
	const end = endText === "" ? size - 1 : Number(endText);
	if (!Number.isSafeInteger(end) || end < start) return { invalid: true };
	return { start, end: Math.min(end, size - 1) };
};
/** `If-None-Match` 是否命中当前 ETag（支持 `*` 与逗号列表）。 */
export const ifNoneMatch = (req, etag) => {
	if (!etag) return false;
	const raw = requestHeaderText(req, "if-none-match");
	if (raw === "") return false;
	return raw
		.split(",")
		.map((part) => part.trim())
		.some((part) => part === "*" || part === etag);
};
