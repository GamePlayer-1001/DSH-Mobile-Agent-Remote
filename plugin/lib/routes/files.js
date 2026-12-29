/**
 * HTTP routes: workspaces, directory listing, file download and upload.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { closeSync, constants as fsConstants, createReadStream, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, statSync, writeSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { fileMimeOf, ifNoneMatch, normalizeServerPath, parseByteRange, requestHeaderText } from "../api-helpers.js";
import { SERVED_FILE_HEADERS, guardRes, requireGet, sendJson } from "../http-util.js";
import { isSecretName } from "../secret-paths.js";
import { isProtectedFile, isProtectedPath, isStillAt, realPathOf, removeCreatedEntry } from "../protected-paths.js";
import { NOT_HANDLED } from "./route-groups.js";
import { DIGEST_HEADER, fileSha256 } from "../file-digest.js";
import { handleResumableUpload } from "../resumable-upload.js";
import { dshFileMentions } from "../file-mentions.js";
import { searchCode, searchParamsOf } from "../code-search.js";
import { hasHostCoordinate, localSessionDirectory, workspaceDirectory } from "../workspace-compat.js";

/** Replace a file's content through an already-checked descriptor (legacy upload). */
function writeFdFully(fd, buf) {
  ftruncateSync(fd, 0);
  let offset = 0;
  while (offset < buf.length) offset += writeSync(fd, buf, offset, buf.length - offset, offset);
}

/** Serve an authorized regular file from the checked descriptor; authorization may expire while hashing. */
export async function serveFileDownload({ error, protectedPathError, failureDetail, maxBytes = Infinity }, req, res, target, method, authorized = () => true) {
	if (isProtectedPath(target)) return protectedPathError(res);
	// T-62 fix: open first, then check what was opened (fstat of the descriptor), then serve
	// from that descriptor. A hard link or /dev/fd/N to a protected file is refused, and the
	// file cannot be swapped between the check and the read.
	// A-07: O_NONBLOCK, so a FIFO with no writer can't block the host's only JS thread (it is then
	// refused as not-a-file below); regular files ignore the flag.
	let fd;
	try {
		fd = openSync(target, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
	} catch (err) {
		return error(res, 404, "file-not-found", failureDetail(err));
	}
	let fdOwned = true;
	const closeFd = () => {
		if (!fdOwned) return;
		fdOwned = false;
		try {
			closeSync(fd);
		} catch {
			/* already closed */
		}
	};
	try {
		const st = fstatSync(fd);
		if (isProtectedFile(st)) {
			closeFd();
			return protectedPathError(res);
		}
		if (!st.isFile()) {
			closeFd();
			return error(res, 400, "not-a-file", "path is not a file");
		}
		if (st.size > maxBytes) {
			closeFd();
			return error(res, 413, "file-too-large");
		}
		// A-08: the name must still lead to this same file, outside the DSH home (a swapped symlink fails this).
		if (!isStillAt(target, st) || !authorized()) {
			closeFd();
			return isProtectedPath(target) ? protectedPathError(res) : error(res, 409, "file-changed", "the file changed while it was being opened; try again");
		}
		const name = basename(target);
		// ETag 由「大小 + mtime」组成：文件被改写就变，够用且不用读内容。
		const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
		const lastModified = new Date(st.mtimeMs).toUTCString();
		guardRes(res);
		if (ifNoneMatch(req, etag)) {
			closeFd();
			res.writeHead(304, { etag, "cache-control": "no-store", connection: "close" });
			res.end();
			return;
		}
		const range = parseByteRange(requestHeaderText(req, "range"), st.size);
		if (range && range.invalid) {
			closeFd();
			res.writeHead(416, {
				"accept-ranges": "bytes",
				"content-range": `bytes */${st.size}`,
				"content-length": "0",
				etag,
				"cache-control": "no-store",
				connection: "close",
			});
			res.end();
			return;
		}
		const start = range ? range.start : 0;
		const end = range ? range.end : st.size - 1;
		const length = st.size === 0 ? 0 : end - start + 1;
		// D.1 #2: the whole file's SHA-256 (also on a Range response), so the phone can check what it saved.
		const digest =
			method === "HEAD"
				? null
				: await fileSha256(fd, { path: target, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, dev: st.dev });
		// T-83: the phone may have gone while the file was hashed; its "close" already fired, so nobody would
		// destroy the stream below and the descriptor would stay open (on Windows the file stays locked).
		if (res.destroyed || res.writableEnded || req.destroyed) {
			closeFd();
			return;
		}
		if (!authorized()) {
			closeFd();
			return error(res, 403, "file-not-authorized");
		}
		const headers = {
			"content-type": fileMimeOf(name),
			"content-length": String(length),
			"content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
			...SERVED_FILE_HEADERS,
			"cache-control": "no-store",
			"accept-ranges": "bytes",
			etag,
			"last-modified": lastModified,
			// v3.1.5+39：取完即断（半关连接复用会让手机侧等满超时）
			connection: "close",
			...(range ? { "content-range": `bytes ${start}-${end}/${st.size}` } : {}),
			...(digest ? { [DIGEST_HEADER]: digest } : {}),
		};
		res.writeHead(range ? 206 : 200, headers);
		if (method === "HEAD" || st.size === 0) {
			closeFd();
			res.end();
			return;
		}
		fdOwned = false; // the stream owns and closes it now
		const source = createReadStream(null, { fd, start, end, autoClose: true });
		// 客户端取消/断开时销毁文件流，避免 fd 泄漏。
		res.on("close", () => {
			try {
				source.destroy();
			} catch {
				// 已销毁
			}
		});
		source.on("error", () => {
			try {
				res.destroy();
			} catch {
				// 已销毁
			}
		});
		source.pipe(res);
	} catch (err) {
		closeFd();
		return error(res, 404, "file-not-found", failureDetail(err)); // v3.1.5 S7：不再回主机绝对路径（含进程 cwd）
	}
}

export async function handleFilesRoutes(deps, req, res, url, rest, method, miss) {
  if ((rest === "/directories" || rest === "/files" || rest.startsWith("/files/") || rest === "/code-search" || rest === "/file-mentions")
    && hasHostCoordinate(url.searchParams)) return deps.error(res, 400, "unsupported-host");
  if (rest === "/files/uploads" || rest.startsWith("/files/uploads/")) {
    await handleResumableUpload(deps, req, res, url, rest, method);
    return;
  }
	const {
		ctx, error, failureDetail, name, protectedPathError, readJson,
	} = deps;
	// ── 工作区与目录浏览（移动端新建会话选工作目录） ──
	if (rest === "/workspaces") {
		if (requireGet(method, res)) return;
		const registry = ctx.get("workspaceRegistry");
		const workspaces = (registry?.list?.() ?? []).map((w) => ({
			id: w.id, path: workspaceDirectory(registry, w), title: w.title,
			sessionIds: [...(w.sessionIds ?? [])],
		}));
		if (workspaces.some((w) => !w.path)) return error(res, 503, "workspace-unavailable");
		sendJson(res, 200, {
			ok: true,
			// sessionIds = 内核工作区成员关系（与 PC 端分组一致；会话列表据此过滤）
			workspaces,
		});
		return;
	}

	if (rest === "/directories") {
		if (method === "POST") {
			// 新建文件夹（移动端目录选择器内创建）
			const body = await readJson(req, res);
			if (body === undefined) return;
			if (hasHostCoordinate(body)) return error(res, 400, "unsupported-host");
			const parent = typeof body.path === "string" && body.path !== "" ? normalizeServerPath(body.path) : undefined;
			const name = typeof body.name === "string" ? body.name.trim() : "";
			if (name === "" || name === "." || name === ".." || /[\\/:*?"<>|]/.test(name)) return error(res, 400, "invalid-name", "文件夹名不合法");
			// T-62 fix: create under the same resolved parent that was checked (no "r/.." games).
			const shown = parent ? join(parent, name) : name;
			// A-05: a parent whose real path can't be worked out is refused, not guessed.
			let target;
			try {
				target = join(realPathOf(parent ?? "."), name);
			} catch {
				return protectedPathError(res);
			}
			if (isProtectedPath(target)) return protectedPathError(res);
			try {
				mkdirSync(target, { recursive: false });
				sendJson(res, 200, { ok: true, path: shown });
			} catch (err) {
				return error(res, 400, "mkdir-failed", failureDetail(err)); // 审计 S4：错误原文只进日志，回包脱敏
			}
			return;
		}
		if (requireGet(method, res)) return;
		const path = url.searchParams.get("path");
		// 空 path = 根目录视图：Windows 枚举盘符，其他平台返回 /
		if (!path || path === "") {
			let roots = [];
			if (process.platform === "win32") {
				for (let letter = 65; letter <= 90; letter++) {
					const drive = String.fromCharCode(letter) + ":\\";
					if (existsSync(drive)) roots.push(drive);
				}
			} else {
				roots = ["/"];
			}
			// v3.1.1(issue #5)：sep = 服务端真实路径分隔符（App 据此拼接子目录）；纯增量字段
			sendJson(res, 200, { ok: true, path: "", dirs: roots, sep });
			return;
		}
		// v3.1.1(issue #5)：兜底兼容旧版 App 的 `\` 拼接（WSL 上 `/\home` 归一为 `/home`）
		const base = normalizeServerPath(path);
		// T-62 fix: check and list the same resolved folder (a link plus ".." cannot change it in between).
		let listed;
		try {
			listed = realPathOf(base);
		} catch {
			return protectedPathError(res); // A-05: unresolvable (over-long link chain, loop): fail closed
		}
		if (isProtectedPath(listed)) return protectedPathError(res);
		try {
			const entries = await readdir(listed, { withFileTypes: true });
			const dirs = entries
				.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
				.map((entry) => entry.name)
				.sort((a, b) => a.localeCompare(b, "zh-CN"));
			// v3.1.2：文件列表（文件选择器用；纯增量字段，旧版 App 忽略）
			const files = entries
				.filter((entry) => entry.isFile() && !entry.name.startsWith("."))
				.map((entry) => entry.name)
				.sort((a, b) => a.localeCompare(b, "zh-CN"));
			// v3.2.3：文件元数据（大小/修改时间/MIME）；files 保持纯字符串以兼容旧 App。
			const fileEntries = entries
				.filter((entry) => entry.isFile() && !entry.name.startsWith("."))
				.map((entry) => {
					let size = null;
					let mtimeMs = null;
					try {
						const st = statSync(join(listed, entry.name));
						size = st.size;
						mtimeMs = st.mtimeMs;
					} catch {
						// 读不到 stat 时保留 null，不影响列表本身
					}
					// T-209: a file named like a secret is listed but shown as protected on the phone, not hidden and not an error
					return { name: entry.name, size, mtimeMs, mime: fileMimeOf(entry.name), ...(isSecretName(entry.name) ? { protected: true } : {}) };
				})
				.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
			sendJson(res, 200, { ok: true, path: base, dirs, files, fileEntries });
		} catch (err) {
			return error(res, 400, "directory-unreadable", failureDetail(err)); // v3.1.5 S7：不再回主机绝对路径
		}
		return;
	}

	// T-161: `@` file references in the composer (lib/file-mentions.js); Agent Hub sessions have their own route.
	if (rest === "/file-mentions") {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId") ?? "";
		if (!sessionId || sessionId.startsWith("acp:")) return error(res, 400, "bad-request", "missing sessionId");
		const agent = ctx.get("agents")?.get(sessionId) ?? (await deps.resumeDormantAgent?.(sessionId))?.agent;
		if (!agent) return error(res, 404, "session-not-found");
		const r = await dshFileMentions(ctx, agent, url.searchParams.get("q") ?? "");
		if (r.error) return r.error === "path-protected" ? protectedPathError(res) : error(res, r.status, r.error);
		sendJson(res, 200, { ok: true, items: r.items, ...(r.skipped ? { skipped: r.skipped } : {}) });
		return;
	}

	// T-223: code search in a DSH session's folder (lib/code-search.js); the phone names the session, not a folder.
	if (rest === "/code-search") {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId") ?? "";
		if (!sessionId || sessionId.startsWith("acp:")) return error(res, 400, "bad-request", "missing sessionId");
		const agent = ctx.get("agents")?.get(sessionId) ?? (await deps.resumeDormantAgent?.(sessionId))?.agent;
		if (!agent) return error(res, 404, "session-not-found");
		const cwd = localSessionDirectory(ctx, agent.session);
		if (!cwd) return error(res, 409, "local-workspace-unavailable");
		const r = await searchCode(cwd, searchParamsOf(url.searchParams));
		if (r.error) return r.error === "path-protected" ? protectedPathError(res) : error(res, r.status, r.error);
		sendJson(res, 200, { ok: true, ...r.result });
		return;
	}

	// ── 文件传输（v3.1.2：B站 csborbbnc 反馈「下载上传」） ──
	// T-62 (E11): the DSH home (DSH's keys, this plugin's token, relay key, memory) is never
	// read, listed or written from the phone; see lib/protected-paths.js.
	// 与目录选择器同信任模型（口令鉴权 + 现有限流；路径由手机显式指定），
	// 上传默认落到目标会话的工作目录，下载任意可读文件路径。
	if (rest === "/files" && (method === "GET" || method === "HEAD")) {
		const path = url.searchParams.get("path");
		if (!path || path === "") return error(res, 400, "bad-request", "missing path");
		const target = resolve(normalizeServerPath(path));
		return serveFileDownload(deps, req, res, target, method);
	}
	if (rest === "/files/upload" && method === "POST") {
		// { sessionId?, name, data(base64) } → 写入目标会话工作目录（无 sessionId 时写工作区根）
		const body = await readJson(req, res, 64 * 1024 * 1024);
		if (body === undefined) return;
		const name = typeof body?.name === "string" ? body.name.trim() : "";
		// v3.1.5（PR #11 P2）：黑名单补 NUL（\0 可截断下游按 C 字符串处理的路径）
		if (name === "" || name === "." || name === ".." || /[\\/:*?"<>|\0]/.test(name) || name.length > 255) {
			return error(res, 400, "invalid-name", "文件名不合法");
		}
		if (typeof body?.data !== "string" || body.data === "") return error(res, 400, "bad-request", "missing data(base64)");
		let dir;
		if (hasHostCoordinate(body)) return error(res, 400, "unsupported-host");
		if (body.folder != null || body.cwd != null) return error(res, 400, "invalid-upload-location");
		if (body.sessionId !== undefined && (typeof body.sessionId !== "string" || !body.sessionId)) return error(res, 400, "bad-session-id");
		const sessionId = typeof body?.sessionId === "string" && body.sessionId !== "" ? body.sessionId : undefined;
		const registry = ctx.get("workspaceRegistry");
		if (sessionId) {
			// v3.1.5（PR #11 P2）：指定了会话就必须解析到该会话的工作目录。
			// 旧行为在会话不在（休眠/已归档/ID 打错）时静默回退到"首个工作区根"，
			// 会把文件写进用户根本没指定的工作区，且响应里的 path 看不出异常。
			const agent = ctx.get("agents")?.get(sessionId);
			if (!agent) return error(res, 404, "session-not-found");
			if (body.workspaceId !== undefined && (!body.workspaceId || registry?.resolveBySession?.(sessionId)?.id !== body.workspaceId)) return error(res, 409, "workspace-mismatch");
			dir = localSessionDirectory(ctx, agent.session);
			if (typeof dir !== "string" || dir === "") return error(res, 404, "workspace-not-found", "会话没有可用工作区");
		} else {
			const workspace = body.workspaceId === undefined ? registry?.list?.()?.[0] : registry?.get?.(body.workspaceId);
			if (body.workspaceId !== undefined && (!body.workspaceId || workspace?.id !== body.workspaceId)) return error(res, 404, "workspace-not-found");
			dir = workspaceDirectory(registry, workspace);
		}
		if (typeof dir !== "string" || dir === "") return error(res, 503, "no-workspace", "无法确定目标目录（无工作区）");
		const target = join(dir, name);
		if (isProtectedPath(target)) return protectedPathError(res);
		try {
			const buf = Buffer.from(body.data, "base64");
			if (buf.length === 0) return error(res, 400, "bad-request", "empty payload");
			// T-62 fix: never follow a link at the final name (a dangling link could point into the
			// DSH home), and check what was opened before writing (a hard link to a protected file).
			// Opened without O_TRUNC: nothing is overwritten until the check has passed.
			try {
				const existing = lstatSync(target);
				if (existing.isSymbolicLink()) return error(res, 400, "link-not-allowed", "目标是一个链接 / the target is a link");
				if (!existing.isFile()) return error(res, 400, "not-a-file", "path is not a file"); // A-07: FIFO, socket, device
			} catch {
				/* does not exist yet: fine */
			}
			// O_NONBLOCK (A-07): a FIFO swapped in with no reader fails at once (ENXIO) instead of blocking.
			// O_EXCL first (A-08, A-45): when this call created the file, a refused upload removes it again.
			const base = fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
			let fd;
			let created = false;
			try {
				try {
					fd = openSync(target, base | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o644);
					created = true;
				} catch (err) {
					if (err?.code !== "EEXIST") throw err;
					fd = openSync(target, base);
				}
			} catch (err) {
				if (err?.code === "ELOOP" || err?.code === "EMLINK") return error(res, 400, "link-not-allowed", "目标是一个链接 / the target is a link");
				if (err?.code === "ENXIO") return error(res, 400, "not-a-file", "path is not a file");
				throw err;
			}
			let refusal;
			let st;
			try {
				st = fstatSync(fd);
				if (isProtectedFile(st)) refusal = "protected";
				else if (!st.isFile()) refusal = "not-a-file";
				// A-08: the folder may have been a symlink swapped in and out; the name must still lead here.
				else if (!isStillAt(target, st)) refusal = isProtectedPath(target) ? "protected" : "changed";
				if (!refusal) writeFdFully(fd, buf);
			} finally {
				closeSync(fd);
			}
			if (refusal) {
				if (created) removeCreatedEntry(target, st);
				if (refusal === "not-a-file") return error(res, 400, "not-a-file", "path is not a file");
				if (refusal === "changed") return error(res, 409, "file-changed", "the folder changed while the file was being written; try again");
				return protectedPathError(res);
			}
			sendJson(res, 200, { ok: true, path: target, bytes: buf.length });
		} catch (err) {
			ctx.logger.warn(`mobile-remote: /files/upload 写入失败：${err?.message ?? err}`);
			return error(res, 400, "write-failed", failureDetail(err)); // 审计 S4：同上
		}
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
