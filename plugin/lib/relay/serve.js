/**
 * 把隧道里来的请求「回放」给插件自己的 HTTP 服务（回环），再把响应流式送回去。
 *
 * 这是整个中继方案里最敏感的一步：回放的请求从 127.0.0.1 发出，和「电脑桌面 GUI」的请求长得一样。
 * 如果不加防护，一台已配对的手机就能拿到只给桌面看的端点（比如 /qr-config 会返回局域网口令）。三层防护：
 *
 *   ① 路径白名单：只放行 `${basePath}/api/…`，并明确拒绝 qr-config / qr.png / relay 管理 / dev 端点；
 *      任何会被 URL 规范化改变的路径（`..`、`//`、`%2f`、反斜杠）直接拒绝，防止绕过白名单；
 *   ② 清洗请求头：丢掉手机自带的口令 / cookie / 代理头 / 浏览器来源头；然后写入我们自己的头——
 *      有效来源 IP = `relay:<设备>`（不是回环，桌面闸门因此判为非本机）、`via`（桌面闸门看到代理头即拒）、
 *      以及只存在于本进程内存的随机令牌（证明「这个请求确实是连接器发的」，插件据此免口令放行）；
 *   ③ 插件自己的闸门（localDesktopGate）仍然独立生效，前两层任何一层出错它都兜底。
 */
import http from "node:http";
import { Readable } from "node:stream";
import { RST } from "./mux.js";

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const DROP_REQUEST = new Set([
	"host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
	"content-length", "accept-encoding", "x-mobile-token", "cookie", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
	"x-forwarded-port", "x-real-ip", "via", "origin", "referer", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user",
	"x-dsh-relay-peer", "x-dsh-mobile-client-ip", "x-dsh-relay-peer-link",
]);
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "set-cookie", "proxy-authenticate", "upgrade"]);
const DENIED = [/^\/api\/qr-config(\/|$)/, /^\/api\/qr\.png(\/|$)/, /^\/api\/relay(\/|$)/, /^\/api\/dev(\/|$)/, /^\/api\/agent-hub(\/|$)/];

/** 返回 null 表示放行；否则返回拒绝原因。导出以便直接测试。 */
export function checkPath(rawPath, basePath) {
	if (typeof rawPath !== "string" || rawPath === "" || rawPath.length > 4096) return "bad-path";
	if (/[\\\u0000-\u001f\u007f]/.test(rawPath)) return "bad-path";
	const q = rawPath.indexOf("?");
	const pathname = q < 0 ? rawPath : rawPath.slice(0, q);
	if (/%(2f|5c|2e|00)/i.test(pathname)) return "bad-path"; // 编码的 / \ . NUL 不会出现在合法路由里
	let normalized;
	try {
		normalized = new URL(rawPath, "http://relay.invalid").pathname;
	} catch {
		return "bad-path";
	}
	if (normalized !== pathname) return "bad-path"; // 规范化改变了路径（.. 或 //）= 试图绕过
	if (!pathname.startsWith(`${basePath}/api/`)) return "path-not-allowed";
	const rest = pathname.slice(basePath.length);
	if (DENIED.some((re) => re.test(rest))) return "path-not-allowed";
	return null;
}

/** `check` 仅供测试：换成「全部放行」来验证第二、三层防护在白名单失守时仍然成立。生产不传。 */
export function createHttpReplayer({ port, basePath, relayToken, ipToken, peerHeader, ipHeader, maxBodyBytes = 64 * 1024 * 1024, check = checkPath }) {
	return async function serve(stream, device, link = {}) {
		// OPEN and cancellation may cross before the scheduled onRequest runs.
		if (stream.signal.aborted) return;
		let responded = false;
		const reset = () => stream.reset(RST.INTERNAL);
		// This also runs in EventEmitter callbacks, outside onRequest's Promise.
		// Neither respond() nor write() may escape that boundary when the phone left.
		const reply = async (status, code) => {
			if (stream.signal.aborted) return;
			if (responded) return reset();
			responded = true;
			try {
				stream.respond(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
				await stream.write(JSON.stringify({ ok: false, error: code }));
				stream.end();
			} catch {
				reset();
			}
		};
		if (!METHODS.has(stream.method)) return reply(405, "method-not-allowed");
		const bad = check(stream.path, basePath);
		if (bad) return reply(bad === "bad-path" ? 400 : 403, bad);

		const headers = {};
		for (const [k, v] of Object.entries(stream.headers)) if (!DROP_REQUEST.has(k)) headers[k] = v;
		headers.host = `127.0.0.1:${port()}`;
		headers[peerHeader] = `${relayToken}|${device.id}`;
		headers[ipHeader] = `${ipToken}|relay:${device.id}`;
		// T-242: which link carried it ("direct" = encrypted LAN or P2P), under the same in-memory token (lib/routes/dev-preview.js).
		headers[`${peerHeader}-link`] = `${relayToken}|${link.direct ? "direct" : "relay"}`;
		headers.via = "1.1 dsh-relay";
		headers["accept-encoding"] = "identity"; // 隧道里不需要再压缩；SSE 更不能被压缩缓冲

		const upstream = http.request({ host: "127.0.0.1", port: port(), method: stream.method, path: stream.path, headers, agent: false });
		stream.signal.addEventListener("abort", () => upstream.destroy(), { once: true });

		let received = 0;
		const body = Readable.fromWeb(stream.body);
		body.on("data", (chunk) => {
			received += chunk.length;
			if (received > maxBodyBytes) {
				upstream.destroy();
				body.destroy();
				void reply(413, "body-too-large");
			}
		});
		body.on("error", () => upstream.destroy());
		body.pipe(upstream);

		upstream.on("response", async (up) => {
			try {
				if (responded || stream.signal.aborted) return up.destroy();
				responded = true;
				const out = {};
				for (const [k, v] of Object.entries(up.headers)) if (!DROP_RESPONSE.has(k) && v !== undefined) out[k] = Array.isArray(v) ? v.join(", ") : v;
				stream.respond(up.statusCode ?? 502, out);
				for await (const chunk of up) await stream.write(chunk); // 受流控：手机读得慢，这里就慢
				stream.end();
			} catch {
				up.destroy(); // 手机取消了（SSE 关闭）或隧道断了：别再拉上游
				reset(); // 上游也可能截断响应；必须让手机读流失败，不能一直等 END
			}
		});
		upstream.on("error", () => {
			if (!responded) void reply(502, "upstream-unavailable");
			else reset();
		});
	};
}
