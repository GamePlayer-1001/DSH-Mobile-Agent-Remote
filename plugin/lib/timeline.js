/**
 * 对话时间线：哪些内核事件算「可见时间线记录」、事件摘要/详情的纯函数投影（文本、图片、文件、推理、工具调用）。
 * 从 lib/index.js 原样拆出（行为不变）。
 */
import { clampText } from "./api-helpers.js";
import { receiptView } from "./host-timeline.js";
import { streamTiming } from "./usage-history.js";
import { IMPORTED_MESSAGE_SOURCE } from "./session-import.js";

export const EVENT_TIMELINE_CAPABILITIES = {
	version: 1,
	live: true,
	history: true,
	detail: true,
	unknownEvents: true,
	callCorrelation: true,
};

// 这些是明确的运行时/重建/快照日志，不是移动端 Conversation timeline 节点，
// 历史、实时与 /event-detail 三处都不得返回（事件保真契约）：
// - assistant/chunk：实时草稿 delta；
// - assistant/attempt：重试/中断时落盘的一次尝试的原始 stream 记录（重建元数据）；
// - request/header：含 system prompt/tool schema 的请求快照，不能进入 App 原始详情；
// - request/context、session/end-seed、step 边界：重建/生命周期元数据；
// - compaction/end：不落时间线卡片，但作为实时控制帧通知 App 重载快照；
// - compaction/start、compaction/summary、compaction/prune：压缩生命周期与摘要正文——
//   summary 就是替换 shadowed 区间后的上下文快照（还带 rawOutput），永不呈现；
// - agent/inbox/spliced：队列投影，单独经 mobile/queue 回放；
// - system/message：DSH surface 的系统提示词，产品约定即使 debug 也隐藏。
// - `llm-request` 结尾的 LLM 请求快照（session/title-llm-request、
//   web/deepseek-search-llm-request …）：完整的 LLM 请求——system prompt、messages 正文、
//   route/endpoint 全在 data 里。它们**不是**内核的"内部记录"，而是 provider 落盘的 required
//   事件，所以逐个枚举的黑名单漏过一次：PR #24 复核实测这两类事件曾随 /history 声明 detail
//   指针、再被 /event-detail 原样 200 返回（含 systemPrompt 与主机路径）。此处改按命名约定
//   拦截（LLM_REQUEST_TYPE_PATTERN），未来任何 provider 记录请求快照都不会因为漏登记而泄露。
// 其余未知 required 事件保留，避免新版本的用户可见事件被旧白名单静默吞掉。
const REPLAY_IGNORED_TYPES = new Set([
	"assistant/chunk",
	"assistant/live-chunk",
	"assistant/attempt",
	"agent/inbox/spliced",
	"request/header",
	"request/context",
	"session/end-seed",
	"step/start",
	"step/end",
	"system/message",
	"compaction/start",
	"compaction/summary",
	"compaction/prune",
	"compaction/end",
]);

/** 请求快照的命名约定：类型以 `llm-request` 结尾，前一段分隔符为 `/` 或 `-`
 *  （内核现实形态：`session/title-llm-request`、`web/deepseek-search-llm-request`；
 *  未来也可能是 `<scope>/llm-request`）。data 是发往模型的完整请求
 *  （system prompt + messages + route），永不呈现。规则只在 isTimelineRecord 一处生效，
 *  历史、实时与 /event-detail 三处同时收口（不逐个登记类型名，避免新增 provider 时漏登记）。 */
const LLM_REQUEST_TYPE_PATTERN = /(?:^|[/-])llm-request$/;

/**
 * T-107: ids of user messages sent from a wrist (watch notification, watch app) or a lock-screen text reply, so the
 * app can mark them "from watch". In memory only and bounded; the host's `source.via` is used when it keeps it.
 */
const WRIST_MESSAGE_IDS = new Map(); // id -> dictated (`voice: true` on the timeline message)
export function markWristMessage(id, { voice = false } = {}) {
	if (typeof id !== "string" || id === "") return;
	WRIST_MESSAGE_IDS.set(id, voice);
	if (WRIST_MESSAGE_IDS.size > 500) WRIST_MESSAGE_IDS.delete(WRIST_MESSAGE_IDS.keys().next().value);
}
export const isWristMessage = (message) => message?.source?.via === "wrist" || WRIST_MESSAGE_IDS.has(message?.id);
export const isWristVoiceMessage = (message) => WRIST_MESSAGE_IDS.get(message?.id) === true;

export const isTimelineRecord = (event) => Boolean(
	event
	&& typeof event.type === "string"
	&& !REPLAY_IGNORED_TYPES.has(event.type)
	&& !LLM_REQUEST_TYPE_PATTERN.test(event.type)
);

// 实时草稿必须保留 token delta；它不进入 durable history，但同一 session/event
// envelope 仍让 App 以 seq 去重。其它内部记录不要只在 live 出现，否则重连后会消失。
const LIVE_ONLY_TYPES = new Set(["assistant/chunk", "assistant/live-chunk"]);

// Projection-only controls are not timeline cards, but must reach an active App so
// it can discard stale projections and reload the durable snapshot after compaction.
const LIVE_CONTROL_TYPES = new Set(["compaction/end"]);

export const isLiveTimelineRecord = (event) => Boolean(
	event && typeof event.type === "string" && (isTimelineRecord(event) || LIVE_ONLY_TYPES.has(event.type) || LIVE_CONTROL_TYPES.has(event.type))
);

/**
 * `/event-detail` 的**类型 allow-list（fail-closed）**：只有列在这里的类型才允许经详情端点
 * 取回原始事件；其余（内核新增类型、插件自定义类型、未命名/未知类型）一律 404
 * `event-not-found`，不再把原始 data 交出去。
 *
 * 清单依据（不是随手挑的）：这正是 `summarizeEventCore` **逐个类型显式审过载荷**并下发给
 * App 的类型——其余类型走 default 分支只下发 `{seq,type}`（无 data），App 从来不消费它们的
 * data，因此详情端点也不该借「调试查看原始事件」入口把 system prompt / messages / 请求快照 /
 * 生命周期内部记录原样交出去。`assistant/chunk` / `assistant/live-chunk` 虽被 App 消费，但它们是
 * 实时草稿（isTimelineRecord=false、不落 durable history），没有可取的详情，故不在清单内。
 * 收紧详情面**不影响** `/history`：未知可见事件依旧保留（事件保真契约）。
 */
const DETAIL_VISIBLE_TYPES = new Set([
	"user/message",
	"assistant/message",
	"tool/call",
	"tool/result",
	"todo/write",
	"turn/start",
	"turn/end",
]);

/** 纯函数导出：供契约自检（tools/timeline-contract-check.mjs）直接断言 allow-list 边界。 */
export const isDetailVisibleType = (type) => typeof type === "string" && DETAIL_VISIBLE_TYPES.has(type);

/**
 * 「最新消息时间」（`lastMessageAt`，ADR 0013）只承认**用户/助手可见对话消息**。
 * 这是唯一判定点：实时事件流与会话日志回填共用同一集合，避免两处规则漂移。
 * 工具活动、生命周期、协议元数据、系统注入都不算——它们不代表"最近有对话"。
 */
export const MESSAGE_EVENT_TYPES = new Set(["user/message", "assistant/message"]);

/** 纯函数导出：供路由测试与契约自检直接断言。 */
export const isMessageEventType = (type) => typeof type === "string" && MESSAGE_EVENT_TYPES.has(type);

/**
 * 该事件是否**更新 `lastMessageAt`** ——即"这是一条用户能看到的对话消息"。
 *
 * 只按事件类型判定是不够的（issue #14 复核发现）：
 *  - `user/message` 也承载系统注入（`source.kind` 为 `plugin` / `tool` / `model` 等，
 *    摘要层同样透出 `sourceKind`），App 在普通模式下**不渲染**这些注入；
 *  - `assistant/message` 含**正文为空**的工具阶段中间产物，App 显式跳过不渲染。
 *
 * 若把它们计入，一次插件上下文注入或一次纯工具调用就会把会话顶到列表最前——
 * 但那并不是「最近有对话」，与 ADR/CONTEXT 的「可见对话消息」定义相悖。
 * 实时流（onSessionEvent）与日志回填（latestMessageTimeOf）共用本谓词，保证口径一致。
 */
export const isVisibleConversationMessage = (event) => {
	const type = event?.type;
	if (!isMessageEventType(type)) return false;
	if (type === "assistant/message") {
		// 与 App 渲染口径一致：正文为空的多步中间产物不构成可见消息。
		// 图片不作为可见性依据——App 对空正文的 assistant 消息整条跳过（含其图片）。
		const message = event?.data?.message;
		if (!message || typeof message !== "object") return false;
		return blocksToText(message.content).trim() !== "";
	}
	// Both ordinary prompts and imported conversation bubbles are visible.
	const kind = event?.data?.source?.kind;
	return kind === undefined || kind === null || kind === "user" || kind === IMPORTED_MESSAGE_SOURCE;
};

/** T-212: a conversation reference block (lib/conversation-mentions.js) goes to the agent, not into the person's bubble. */
const CONVERSATION_REFERENCE = /\n*<dsh-conversation-reference\b[^>]*>[\s\S]*?<\/dsh-conversation-reference>/g;
const BRIEF_START = "\n\n[dsh-brief] Task brief, put together by DSH Mobile"; // T-395: lib/acp/briefs.js renderBrief
export const stripConversationReferences = (text) => {
	if (typeof text !== "string") return text;
	const t = text.includes("<dsh-conversation-reference") ? text.replace(CONVERSATION_REFERENCE, "").trimEnd() : text;
	const at = t.indexOf(BRIEF_START); // T-395: a handed-over task's brief goes to the agent, not into the bubble
	return at < 0 ? t : t.slice(0, at).trimEnd();
};

/** 从 ContentBlock[] 提取纯文本（默认过滤 tool-call；user 消息的 image 保留占位）。 */
export function blocksToText(blocks, { includeToolCalls = false, imagePlaceholder = true } = {}) {
	let out = "";
	for (const block of blocks ?? []) {
		if (block?.type === "text") out += block.text;
		else if (block?.type === "tool-call" && includeToolCalls) out += `\n[工具调用: ${block.name}]\n`;
		else if (block?.type === "image" && imagePlaceholder) out += "\n[图片]\n";
	}
	return out;
}

/** 统计 reasoning 字符数。 */
function reasoningChars(blocks) {
	let n = 0;
	for (const block of blocks ?? []) if (block?.type === "reasoning") n += block.text.length;
	return n;
}

/** 提取 thinking-chain（reasoning）正文：拼接全部 reasoning 类型 content block 的文本。 */
function reasoningText(blocks) {
	let out = "";
	for (const block of blocks ?? []) {
		if (block?.type === "reasoning" && typeof block.text === "string") out += block.text;
	}
	return out;
}

/**
 * 2026-12-24 (owner's bug report 20261224-42e96cbe): DSH's `session/attachment` takes the image's whole reference
 * ({ attachmentId, mediaType, bytes, width, height, name? }), and its gateway refuses a request without one
 * (`wire field "request" failed boundary validation`), so the phone saw "DSH error" on every image. The phone asks by
 * id only; the references seen while summarizing events are kept here (newest MAX_ATTACHMENT_REFS) for the route.
 */
export const MAX_ATTACHMENT_REFS = 2000;
const attachmentRefs = new Map();
const REF_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
function rememberAttachmentRef(id, a) {
	const ok = (n) => Number.isFinite(n) && n >= 0;
	if (!REF_MEDIA_TYPES.has(a.mediaType) || !ok(a.bytes) || !ok(a.width) || !ok(a.height)) return;
	const d = a.originalDimensions;
	const ref = {
		attachmentId: id, mediaType: a.mediaType, bytes: a.bytes, width: a.width, height: a.height,
		...(typeof a.name === "string" && a.name !== "" ? { name: a.name } : {}),
		...(d && ok(d.width) && ok(d.height) ? { originalDimensions: { width: d.width, height: d.height } } : {}),
	};
	attachmentRefs.delete(id);
	attachmentRefs.set(id, ref);
	if (attachmentRefs.size > MAX_ATTACHMENT_REFS) attachmentRefs.delete(attachmentRefs.keys().next().value);
}
/** The whole reference of an image a summary named, or null (never seen since this plugin started). */
export const attachmentRefOf = (attachmentId) => attachmentRefs.get(String(attachmentId)) ?? null;

/** image attachment 引用 → 移动端图片元数据（仅引用不含字节；渲染时 App 按 attachmentId 走 /attachment 端点拉取）。 */
function imageMetaOf(ref) {
	if (!ref || typeof ref !== "object") return null;
	// 内核不同路径产出的附件引用字段并不统一：桌面端历史里可能是 `{ id }`，
	// 移动端上传是 `{ attachmentId }`，媒体类型也有 mediaType/mimeType 两种写法。
	const attachment = ref.attachment && typeof ref.attachment === "object" ? ref.attachment : ref;
	const id = attachment.attachmentId ?? attachment.id;
	if (id === undefined || id === null || String(id) === "") return null;
	rememberAttachmentRef(String(id), attachment);
	const mediaType = typeof attachment.mediaType === "string"
		? attachment.mediaType
		: typeof attachment.mimeType === "string"
			? attachment.mimeType
			: typeof attachment.media_type === "string"
				? attachment.media_type
				: "image/jpeg";
	return {
		attachmentId: String(id),
		mediaType,
		...(Number.isFinite(attachment.width) ? { width: attachment.width } : {}),
		...(Number.isFinite(attachment.height) ? { height: attachment.height } : {}),
		...(typeof attachment.name === "string" && attachment.name !== "" ? { name: attachment.name } : {}),
	};
}

/** ContentBlock[] → 顶层图片元数据。 */
function imagesOf(blocks) {
	const out = [];
	for (const block of blocks ?? []) {
		if (!block || typeof block !== "object") continue;
		// image block 既可能把引用放在 `attachment` 里，也可能直接平铺在 block 上。
		if (block.type === "image") {
			const meta = imageMetaOf(block.attachment ?? block);
			if (meta) out.push(meta);
		}
	}
	return out;
}

/**
 * v3.0.0(版本二)：递归收集图片引用——内核 read_image 等工具结果的图片块**嵌套在
 * tool-result.content 内**（实测事件结构），PC 端 contentParts 对消息内容通用收集；
 * 此处与 PC 同构展开，assistant/message 与 tool/result 摘要即可带出嵌套图片。
 */
function imagesOfNested(blocks) {
	const out = [];
	const walk = (list) => {
		for (const block of list ?? []) {
			if (!block || typeof block !== "object") continue;
			if (block.type === "image") {
				// 与 imagesOf 一致：引用可能在 attachment 里，也可能直接平铺在 block 上。
				const meta = imageMetaOf(block.attachment ?? block);
				if (meta) out.push(meta);
			} else if (block.type === "tool-result" && Array.isArray(block.content)) {
				walk(block.content);
			}
		}
	};
	walk(blocks);
	return out;
}

/** 文件结果引用 → 移动端可下载元数据（不携带文件字节）。 */
function fileMetaOf(ref) {
	if (!ref || typeof ref !== "object") return null;
	const mediaType = typeof ref.mediaType === "string" ? ref.mediaType : typeof ref.mimeType === "string" ? ref.mimeType
		: typeof ref.media_type === "string" ? ref.media_type : "";
	if (mediaType.startsWith("image/")) return null;
	const attachmentId = ref.attachmentId ?? ref.id;
	const path = ref.path ?? ref.filePath;
	if (attachmentId === undefined && path === undefined) return null;
	const name = typeof ref.name === "string" && ref.name !== "" ? ref.name : typeof path === "string" && path !== "" ? path.split(/[\\/]/).pop() : undefined;
	// T-291 (2026-12-10, phone report): a read_image result carried a bare `{ id }` next to its image. It became a
	// nameless "Attachment" row, and tapping it failed with the kernel's "Image is not referenced by this session".
	// A reference with no path, name or type says nothing a person could use: it is not a file the agent handed over.
	if ((typeof path !== "string" || path === "") && !name && !mediaType) return null;
	return {
		...(attachmentId !== undefined && attachmentId !== null && String(attachmentId) !== "" ? { attachmentId: String(attachmentId) } : {}),
		...(typeof path === "string" && path !== "" ? { path } : {}),
		...(name ? { name } : {}),
		...(mediaType ? { mediaType } : {}),
		...(Number.isFinite(ref.size) ? { size: ref.size } : {}),
	};
}

/** 递归收集工具结果中的文件引用，兼容 file/file-result 与 files 数组形态。 */
function filesOfNested(blocks, explicit = false) {
	const out = [];
	const seen = new Set();
	const visit = (value, isExplicit = explicit) => {
		if (Array.isArray(value)) {
			for (const entry of value) visit(entry, isExplicit);
			return;
		}
		if (!value || typeof value !== "object") return;
		const type = typeof value.type === "string" ? value.type : "";
		const candidate = value.file && typeof value.file === "object" ? value.file
			: value.attachment && typeof value.attachment === "object" ? value.attachment : value;
		const meta = type !== "image" && (isExplicit || type === "file" || type === "file-result" || type === "document") ? fileMetaOf(candidate) : null;
		const key = meta && (meta.attachmentId ?? meta.path);
		if (meta && key && !seen.has(key)) {
			seen.add(key);
			out.push(meta);
		}
		for (const keyName of ["files", "attachments", "content", "result", "message"]) {
			if (value[keyName] !== undefined) visit(value[keyName], keyName === "files" || keyName === "attachments");
		}
	};
	visit(blocks);
	return out;
}

/** T-291: a file row whose id is one of the message's images is that image again (the grid already shows it). */
function withoutImageRows(files, images) {
	if (!files.length || !images.length) return files;
	const ids = new Set(images.map((image) => image.attachmentId));
	return files.filter((file) => file.attachmentId === undefined || !ids.has(file.attachmentId));
}

/**
 * v3.0.0(热修 02)：按字节魔数嗅探图片真实类型（仅解码 base64 前 40 字符，开销可忽略）。
 * 返回真实 mediaType；无法识别返回 null（交给内核原样校验）。
 * 背景：App 按文件扩展名声明类型，微信/浏览器保存的 WebP 常带 .jpg/.png 名字，
 * 与真实字节不符时内核报 "Declared image type does not match its bytes" → /send 自动纠正。
 */
export function sniffImageType(data) {
	if (typeof data !== "string" || data.length === 0) return null;
	const head = Buffer.from(data.slice(0, 40), "base64");
	if (head.length < 12) return null;
	const bytes = (i, n) => head.subarray(i, i + n).toString("hex");
	if (bytes(0, 8) === "89504e470d0a1a0a") return "image/png";
	if (bytes(0, 3) === "ffd8ff") return "image/jpeg";
	if (bytes(0, 4) === "47494638") return "image/gif";
	if (bytes(0, 4) === "52494646" && bytes(8, 4) === "57454250") return "image/webp";
	// HEIC/HEIF：`ftyp` 容器（品牌 heic/heix/hevc/mif1）——识别出 image/heic 后交内核裁决
	// （内核媒体白名单仅 png/jpeg/webp/gif，会以不支持类型拒绝并给出明确错误）
	const containerBrand = bytes(4, 4) === "66747970" ? bytes(8, 4) : "";
	if (["68656963", "68656978", "68657663", "6d696631"].includes(containerBrand)) return "image/heic";
	return null;
}

/** Most files one `present` call hands over that reach the phone (the tool's own ceiling is 8 by default). */
/** T-401: the model that wrote a reply, for the phone's swipe-revealed line; an imported conversation's placeholder is not one. */
const replyModel = (source) => {
	const m = source?.model;
	return typeof m === "string" && m !== "" && m !== "dsh-mobile-import" ? { model: m.slice(0, 120) } : {};
};

export const MAX_PRESENTED_FILES = 20;
/**
 * A person's (or an injected) message in a live frame: 20,000 characters, like a reply. It was 2,000 until
 * 2026-12-23, which cut a pasted report mid-sentence on the phone while the history page (compact) sent it whole.
 */
export const MAX_USER_TEXT_CHARS = 20000;
/** The words of a user message as the phone shows them: its text blocks, without pictures' placeholders or @-conversation blocks. */
const userMessageText = (message) => stripConversationReferences(blocksToText(message?.content, { imagePlaceholder: false }));

/** The `present` tool's file list: well-formed paths only, each with its short description. */
function presentedFiles(list) {
	if (!Array.isArray(list)) return [];
	const out = [];
	for (const file of list) {
		const path = file?.path;
		if (typeof path !== "string" || path.trim() === "" || path.length > 4096) continue;
		const description = typeof file.description === "string" ? file.description.trim() : "";
		out.push({ path, ...(description ? { description: clampText(description, 300) } : {}) });
		if (out.length >= MAX_PRESENTED_FILES) break;
	}
	return out;
}

/**
 * 把 SessionEvent 转成移动端摘要（docs/CONSOLIDATED-DOCUMENTATION.en.md Part 03 §3.6）。
 * 返回 { seq, type, data?, detail? }；未识别类型保留 type/seq，详情按需读取。
 */
/**
 * T-202: when this reply's first token came and how long its output ran, from the host's timed stream (the same
 * `time0` + `dt` records the token history reads, lib/usage-history.js). `firstTokenAt` is ms since epoch, `outputMs`
 * first token to last. The phone shows tokens per second (usage.outputTokens / outputMs) and time to first token
 * (firstTokenAt - the turn's start) under the turn. Absent when the host recorded no times; older apps ignore it.
 */
function replyTiming(stream) {
	const t = streamTiming(stream);
	if (!t || !(t.first > 0) || !(t.last >= t.first)) return {};
	return { timing: { firstTokenAt: Math.round(t.first), outputMs: Math.round(t.last - t.first) } };
}

function summarizeEventCore(event, { compactTools = false } = {}) {
	const { seq, type, data } = event;
	// review：内核实参可能缺 data（防御，避免 TypeError 打崩事件发射器）
	if (data === undefined) return { seq, type };
	switch (type) {
		case "user/message": {
			const message = data;
			const images = imagesOf(message.content);
			const files = [...filesOfNested(message.content), ...filesOfNested(data.files, true)];
			return {
				seq,
				type,
				data: {
					messageId: message.id,
					// v3.0.0(热修 07)：user 摘要文本不再掺「[图片]」占位——图片由 images[] 图卡渲染，
					// 客户端不再需要剥离占位（剥离会误删用户手打的 [图片]，见 Codex review）。
					text: compactTools ? userMessageText(message) : clampText(userMessageText(message), MAX_USER_TEXT_CHARS),
					// v3.1.4（issue #12）：来源标记——内核 `createUserMessage({ source })` 区分
					// 真人发言（kind: "user"）与系统注入（plugin / agent-instructions / tool / …）。
					// App 据此把注入渲染成**可折叠块**，而不是当普通气泡铺满屏幕；
					// 旧内核无 source 时不下发该字段，App 退回关键词启发式。
					...(typeof message.source?.kind === "string" && message.source.kind !== ""
						? { sourceKind: message.source.kind }
						: {}),
					...(isWristMessage(message) ? { via: "wrist" } : {}),
					...(isWristVoiceMessage(message) ? { voice: true } : {}),
					...(images.length ? { images } : {}),
					...(files.length ? { files } : {}),
				},
			};
		}
		case "assistant/message": {
			const message = data.message;
			// review：深层字段缺失守卫（message 缺失时返回空摘要而非 TypeError）
			if (!message || typeof message !== "object") return { seq, type };
			// v3.0.0(版本二)：嵌套收集——tool-result 内的图片块（read_image 等工具结果）也要带出
			const images = imagesOfNested(message.content);
			// T-154: files the assistant hands over (name, path, type, size; never bytes). The phone reads them through
			// /files or /attachment, which refuse protected paths (D55); this reverses the old "issue #1" drop.
			const files = withoutImageRows(filesOfNested(message.content), images);
			// 思维链正文：下发给移动端做可折叠「思维链」块（空则不发送该字段）
			const reasoning = reasoningText(message.content);
			return {
				seq,
				type,
				data: {
					turn: data.turn,
					step: data.step,
					// messageId 供消息反馈（👍/👎，对齐 PC 端 messageFeedback 服务）
					messageId: message.id,
					// T-232 (2026-12-07): kept at 20,000. Every history page, the phone's chat cache and exports carry this
					// text; the full reply stays on the computer, and the app shows a note instead of the cut marker.
					text: clampText(blocksToText(message.content), 20000),
					reasoningChars: reasoningChars(message.content),
					...(reasoning === "" ? {} : { reasoning: clampText(reasoning, 20000) }),
					...(images.length ? { images } : {}),
					...(files.length ? { files: files.slice(0, MAX_PRESENTED_FILES) } : {}),
					...(data.usage === void 0 ? {} : { usage: data.usage }),
					...replyModel(message.source),
					...replyTiming(data.stream),
				},
			};
		}
		case "assistant/chunk":
		case "assistant/live-chunk": {
			const chunk = data.chunk;
			if (!chunk || typeof chunk !== "object") return { seq, type };
			if (chunk.type === "text-delta") return { seq, type, data: { turn: data.turn, step: data.step, text: clampText(chunk.text, 4000) } };
			if (chunk.type === "reasoning-delta") return { seq, type, data: { turn: data.turn, step: data.step, reasoning: true, text: clampText(chunk.text, 4000) } };
			if (chunk.type === "tool-call-delta") return {
				seq,
				type,
				data: {
					turn: data.turn,
					step: data.step,
					callId: chunk.callId ?? chunk.toolCallId ?? chunk.id ?? data.callId,
					toolCall: chunk.name ?? "",
					argumentsDelta: clampText(String(chunk.argumentsDelta ?? ""), 2000),
				},
			};
			return { seq, type, data: null }; // block-start/block-end/usage/finish：前端忽略
		}
		case "tool/call": {
			let argumentsText = data.arguments;
			if (typeof argumentsText !== "string") {
				try { argumentsText = JSON.stringify(argumentsText ?? {}); } catch { argumentsText = String(argumentsText ?? ""); }
			}
			return { seq, type, data: { turn: data.turn, step: data.step, callId: data.callId, name: data.name, arguments: clampText(argumentsText, 2000) } };
		}
		case "tool/result": {
			// v3.0.0(版本二)：对齐 PC contentParts 语义——content 为 tool-result 块数组，
			// 图片嵌套在其 content 内；文本跨全部块合并（此前仅取 content[0] 单块）
			const message = data.message;
			const blocks = Array.isArray(message?.content) ? message.content : [];
			// 兼容旧宿主/测试夹具直接提供的 { callId, name, text, isError } wire 形态。
			let callId = typeof data.callId === "string" ? data.callId : typeof data.toolCallId === "string" ? data.toolCallId : "";
			let isError = data.error !== undefined || data.isError === true;
			let text = typeof data.text === "string" ? data.text : "";
			const images = Array.isArray(data.images)
				? data.images.map(imageMetaOf).filter(Boolean).slice(0, 20)
				: [];
			// T-154: files a tool produces go out again as metadata (see assistant/message above).
			const allFiles = filesOfNested([{ files: data.files ?? [] }, blocks]);
			for (const b of blocks) {
				if (!b || typeof b !== "object") continue;
				const inner = Array.isArray(b.content) ? b.content : [b];
				if (!callId && typeof b?.toolCallId === "string" && b.toolCallId !== "") callId = b.toolCallId;
				if (b?.isError === true) isError = true;
				text += blocksToText(inner);
				for (const im of imagesOfNested(inner)) images.push(im);
			}
			const errName = typeof data.error?.name === "string" && data.error?.name !== "" ? data.error.name : "";
			const directName = typeof data.name === "string" && data.name !== "" ? data.name : "";
			// v3.1.5 修复：结果事件缺工具名时**不再用 callId 兜底**。callId 是关联 id，
			// 不是工具名——历史回放里 App 的合并规则会让结果事件的名字覆盖 `tool/call`
			// 学到的真名，于是已结束的工具卡标题变成裸 `call_00_...`（进行中的那张正常）。
			// 名字未知就不下发该字段，由消费端自行兜底显示「工具」。
			const resultName = directName || errName;
			const files = withoutImageRows(allFiles, images);
			return {
				seq,
				type,
				data: {
					turn: data.turn,
					step: data.step,
					callId,
					...(resultName ? { name: resultName } : {}),
					isError,
					text: clampText(text, compactTools && !isError ? 512 : 2000),
					...(images.length ? { images: images.slice(0, 20) } : {}),
					...(files.length ? { files: files.slice(0, MAX_PRESENTED_FILES) } : {}),
				},
			};
		}
		case "todo/write": {
			// v3.1.4（issue #12 姊妹需求）：内核 dsh-tool-todo 每次调用写入**整份清单快照**
			// （{ todos: [{ content, status }] }，status ∈ pending / in_progress / completed）。
			// 投影语义：最新一份覆盖，`turn/start` 清空——App 任务面板按同一语义折叠。
			const list = Array.isArray(data.todos) ? data.todos : [];
			return {
				seq,
				type,
				data: {
					todos: list.slice(0, 50).map((todo) => ({
						content: clampText(String(todo?.content ?? ""), 200),
						status: ["pending", "in_progress", "completed"].includes(todo?.status) ? todo.status : "pending",
					})),
				},
			};
		}
		// DSH's `present` tool: the files the agent hands to the user. Paths and descriptions only; the phone
		// reads the bytes through /files, which refuses protected paths as for any other file.
		case "deliverables/presented": {
			const files = presentedFiles(data?.files);
			return files.length ? { seq, type, data: { turn: data.turn, callId: data.callId, files } } : { seq, type };
		}
		// T-332: what one update of the Timeline plan changed, for the receipt card; the plan itself is not sent here.
		case "plugin:timeline/tree": {
			const receipt = receiptView(data?.receipt);
			return receipt ? { seq, type, data: { receipt } } : { seq, type };
		}
		case "turn/start":
			return { seq, type, data: { turn: data.turn } };
		case "turn/end":
			return { seq, type, data: { turn: data.turn, reason: data.reason } };
		default:
			return { seq, type };
	}
}

/**
 * 详情正文长度提示：仅 `assistant/message` 提供，值为**与摘要同一 `blocksToText`** 提取的
 * 正文长度（未截断、不含 reasoning/内部块）。客户端据此判断「详情是否真有正文增量」，
 * 从而只在有增量时才显示加载按钮（issue #1 需求变更）。
 */
function detailTextCharsHint(event) {
	// 2026-12-23: a user message says its whole length too, so the phone can offer "Show all" on one that was cut.
	if (event?.type === "user/message") return Array.isArray(event.data?.content) ? { textChars: userMessageText(event.data).length } : {};
	if (event?.type !== "assistant/message") return {};
	const content = event?.data?.message?.content;
	if (!Array.isArray(content)) return {};
	return { textChars: blocksToText(content).length };
}

/**
 * 详情响应体：原始事件 + 规范化正文。
 *
 * `assistant/message` 额外附 `data.text`——用**与事件摘要同一个 `blocksToText`** 提取
 * （只拼 `text` 块，跳过 `reasoning` 与内部块）。客户端必须直接采用该字段，不得自行递归
 * 拼接 `message.content`（那会把 reasoning 并进正文，使思维链在折叠块之外重复出现——
 * issue #1 需求变更）。原始 `message` 块原样保留，无损详情语义不变。
 *
 * 导出为纯函数，供契约自检直接断言（tools/timeline-contract-check.mjs）。
 */
export function detailEventFor(event) {
	const detailEvent = { ...event };
	if (event?.type === "assistant/message" && event.data && typeof event.data === "object") {
		const content = event.data.message?.content;
		if (Array.isArray(content)) detailEvent.data = { ...event.data, text: blocksToText(content) };
	}
	// 2026-12-23: the whole text of a user message, the same words as its summary, never cut.
	if (event?.type === "user/message" && Array.isArray(event.data?.content)) detailEvent.data = { ...event.data, text: userMessageText(event.data) };
	return detailEvent;
}

/**
 * 移动端事件摘要：保留轻量 data，同时声明可通过 seq 读取无损详情。
 * 老客户端只会忽略新增的 detail 字段，保持向后兼容。
 */
export function summarizeEvent(event, options = {}) {
	const core = summarizeEventCore(event, options);
	// 轨迹视图（T-47）：宿主事件自带毫秒时间戳 `time`，原样带出；缺失/非有限数则不下发。
	const summary = typeof event?.time === "number" && Number.isFinite(event.time) && event.time > 0
		? { ...core, time: Math.round(event.time) }
		: core;
	if (event?.seq === undefined || event?.seq === null) return summary;
	// 只对详情端点真的能取回的事件声明指针：token delta / 内部记录会被 /event-detail
	// 拒绝（isTimelineRecord），未列入 allow-list 的类型同样会被拒（fail-closed）。
	// 声明 available 只会让 App 显示一个必然 404 的按钮，所以两重判据都要过。
	if (!isTimelineRecord(event) || !isDetailVisibleType(event.type)) return summary;
	return {
		...summary,
		detail: { available: true, seq: event.seq, ...detailTextCharsHint(event), ...(options.compactTools && event.type === "tool/result" && core.data?.isError !== true ? { compact: true } : {}) },
	};
}

/** Legacy phones use sourceKind as the bubble style. Only translate the
 * final display copy. Host logs, details and agent handoffs keep the source. */
export function phoneTimelineEvent(event, options) {
	const view = summarizeEvent(event, options);
	if (view.type !== "user/message" || view.data?.sourceKind !== IMPORTED_MESSAGE_SOURCE) return view;
	return { ...view, data: { ...view.data, sourceKind: "user", imported: true, importedSource: IMPORTED_MESSAGE_SOURCE } };
}
