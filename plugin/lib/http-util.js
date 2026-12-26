/**
 * JSON 响应 / 请求体读取 / 方法检查 / 响应防崩守卫。从 lib/index.js 原样拆出（行为不变；`error` 在模块内更名为 `sendError`）。
 */

/** 响应防崩守卫（写已销毁响应时 error 事件有监听）。 */
export const guardRes = (res) => {
	if (!res.__dshErrGuarded) {
		res.__dshErrGuarded = true;
		res.on("error", () => {});
	}
};

/** T-204: headers for a file or attachment served to the app: never sniffed into another type, and if a browser
 *  ever renders one (HTML, SVG), it runs no script and loads nothing. */
export const SERVED_FILE_HEADERS = Object.freeze({ "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" });

export const sendJson = (res, status, body, headers = {}) => {
	// v2.7.2 review(S2)：客户端中途断开后对已销毁响应 writeHead/end 会 emit 'error'，
	// 无监听时 Node 抛未捕获异常 → 崩进程；挂一次性 noop 监听兜底
	guardRes(res);
	const text = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		// v3.0.0(热修 04)：响应即断（connection: close）——关闭 keep-alive 复用窗口：
		// 手机 dart:io 连接池 idle 15s 与服务端 keep-alive 5s 存在半关竞态，
		// 复用半关 socket 表现为「Connection reset by peer」：消息已送达却报失败。
		// 移动端 API 均为一问一答短请求，无 keep-alive 收益。
		"connection": "close",
		"content-length": Buffer.byteLength(text),
		...headers,
	});
	res.end(text);
};
export const sendError = (res, status, err, detail) => sendJson(res, status, detail ? { error: err, detail } : { error: err });

export const readBody = (req, limit = 64 * 1024) =>
	new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		const onData = (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(Object.assign(new Error("body too large"), { status: 413 }));
				// v3.0.0 修复：超限先停读并让 handler 回 413——此前先 req.destroy()
				// 会把连接直接掐断,客户端看到的是"连接意外关闭/连接重置"而非 413
				// (592KB 图片上传即此症状:上游看到连接被切断 → 桥回 502 bridge-unavailable)
				// T-55: stop listening too, so the server can discard the rest after an early 413
				// without this handler pausing the request again on every chunk.
				req.off("data", onData);
				req.pause();
				return;
			}
			chunks.push(chunk);
		};
		req.on("data", onData);
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
		// review：客户端断开且不触发 error 时也要 settle，避免 handler 悬挂
		req.on("close", () => reject(Object.assign(new Error("request closed"), { status: 400 })));
	});

// Phase 1(S6)：方法检查收敛——不匹配时已响应 405 并返回 true，调用点 `if (requireGet(method, res)) return;`
export const requireGet = (method, res) => {
	if (method !== "GET" && method !== "HEAD") {
		sendError(res, 405, "method-not-allowed");
		return true;
	}
	return false;
};
export const requirePost = (method, res) => {
	if (method !== "POST") {
		sendError(res, 405, "method-not-allowed");
		return true;
	}
	return false;
};
