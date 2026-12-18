/**
 * 第三方推送通道的请求构造。
 * 从 lib/index.js 原样拆出（行为不变）。
 */
import { redactSecretText } from "./api-helpers.js";

/**
 * ntfy 发布请求（v3.1.4，issue #14 Bug3）。
 *
 * ntfy 的 JSON 发布契约：`POST /`（或自托管服务器的 base path 根）**且 body 内带 `topic`**；
 * 把 JSON 发到主题地址（`POST /<topic>`）时服务端按**纯文本**处理整段 JSON ——
 * 实测返回体中无 `title` 字段、`message` 为 `{"title":…,"message":…}` 原文，
 * 于是手机通知没有标题、正文是一坨 JSON（用户 12 小时 ntfy 历史里按标题搜不到任何提醒）。
 *
 * 兼容自托管带 base path 的部署：`https://host/ntfy/topic` → POST `https://host/ntfy/`。
 *
 * @param {string} url - 配置里的通道地址（形如 `https://ntfy.sh/<topic>`）
 * @param {object} payload - 消息字段（title / message / priority …）
 * @returns {{url: string, body: string}} 发布地址与 JSON body（已含 topic）
 */
export function ntfyPublish(url, payload = {}) {
	const parsed = new URL(url);
	const segments = parsed.pathname.split("/").filter((segment) => segment !== "");
	const topic = segments.length > 0 ? segments[segments.length - 1] : parsed.hostname;
	const basePath = segments.slice(0, -1).join("/");
	return {
		url: `${parsed.origin}/${basePath}${basePath === "" ? "" : "/"}`,
		body: JSON.stringify({ ...payload, topic }),
	};
}

/** T-182: an error about this channel may quote its address or key, whatever the key looks like. */
export function pushErrorText(err, address) {
	let text = String(err?.message ?? err);
	try {
		const url = new URL(address);
		text = text.split(address).join(`${url.origin}/<redacted>`);
		const keys = [url.pathname.split("/").filter(Boolean).pop() ?? "", ...url.searchParams.values()];
		for (const key of keys) if (key.length >= 8) text = text.split(key).join("<redacted>");
	} catch {
		/* not a URL: the general rules below still apply */
	}
	return redactSecretText(text);
}

/** 按通道格式（serverchan / ntfy / bark / wecom / generic）构造并发送一次推送；失败抛错，由调用方记录。 */
export async function pushToChannel(logger, target, ...message) {
	try {
		await sendToChannel(logger, target, ...message);
	} catch (err) {
		throw new Error(pushErrorText(err, target.url));
	}
}

async function sendToChannel(logger, target, kind, kindLabel, title, detail, sessionId) {
	const desp = detail || "详情请在 DSH Remote App 中查看";
	let url = target.url;
	const headers = { "user-agent": "dsh-mobile-remote" };
	let init;
	if (target.format === "serverchan") {
		// Server酱³：POST form，title/desp
		const params = new URLSearchParams({ title: `${kindLabel} · ${title}`, desp });
		init = { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: params.toString() };
	} else if (target.format === "ntfy") {
		// ntfy JSON 格式：标题走 body（x-title 头只接受 Latin-1，中文/emoji 会抛错）
		// v3.1.4（issue #14 Bug3）：必须 POST 根地址且 body 带 topic——发到主题地址时
		// ntfy 把整段 JSON 当纯文本消息，标题丢失（详见 ntfyPublish 注释与实测结论）。
		const publish = ntfyPublish(url, { title: `${kindLabel} · ${title}`, message: desp });
		url = publish.url;
		init = { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: publish.body };
	} else if (target.format === "bark") {
		init = { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ title: `${kindLabel} · ${title}`, body: desp }) };
	} else if (target.format === "wecom") {
		// 企业微信群机器人 Webhook（国内稳定、免登录态；约 20 条/分钟限额）
		init = { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ msgtype: "text", text: { content: `${kindLabel} · ${title}\n${desp}` } }) };
	} else {
		init = { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ kind, title, detail: desp, sessionId, time: Date.now() }) };
	}
	// v3.1.2：超时 10s→15s，并针对间歇性网络失败（DNS 抖动等）重试一次——
	// 只重试 fetch 传输失败（timeout/DNS/ECONNRESET），HTTP 4xx/5xx（配额/参数错）不重试
	const pushOnce = async () => {
		try {
			return await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
		} catch (err) {
			logger.info?.(`mobile-remote: push 首试失败（${target.name}）：${pushErrorText(err, target.url)}，重试一次`);
			return await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
		}
	};
	const response = await pushOnce();
	if (!response.ok) {
		// v3.0.0：失败带上响应体（截断）——Server酱/Turbo 400 常带原因说明（额度/参数/转发），
		// 裸 "HTTP 400" 无法定位；空 body 则可能为网络中间层拦截
		const text = (await response.text().catch(() => "")).trim().slice(0, 300);
		throw new Error(`HTTP ${response.status}${text ? `: ${text}` : "（空响应体）"}`);
	}
}
