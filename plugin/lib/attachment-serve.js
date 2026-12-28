/**
 * Image bytes for `/attachment` (T-129): one reply path for DSH images (`lib/routes/send.js`) and agent images
 * (`lib/acp/hub.js serveAttachment`).
 *
 * - `variant=thumb`: an original above THUMB_MIN_BYTES is answered with a JPEG of at most THUMB_EDGE px on the long
 *   side, made by the computer's own image tool (macOS `sips`, Windows PowerShell System.Drawing, Linux ImageMagick).
 *   No new dependency (package gate D40). When the tool is missing or fails, or `attachmentThumbs.enabled` is false,
 *   the original is sent. `x-attachment-variant` says which one the phone got; a plugin before 3.6.2 sends neither
 *   the header nor a thumbnail, so the phone reads a missing header as "original".
 * - `Range: bytes=N-` on the original: 206 from N, so the phone can resume a large original (T-129 step 3).
 * - `x-attachment-meta` is ASCII-escaped JSON. Before this, the DSH route wrote the image name raw: a name with
 *   characters above U+00FF (any Chinese file name) made Node throw ERR_INVALID_CHAR and the image failed to load.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Buffer } from "node:buffer";
import { SERVED_FILE_HEADERS } from "./http-util.js";

export const THUMB_MIN_BYTES = 200 * 1024;
export const THUMB_EDGE = 480;
const THUMB_TIMEOUT_MS = 20_000;
const CACHE_MAX_ENTRIES = 64;
const CACHE_MAX_BYTES = 16 * 1024 * 1024;
const MAX_RUNNING = 2;

export const asciiJson = (v) => JSON.stringify(v).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

const run = (cmd, args, opts = {}) => new Promise((resolve, reject) => {
	execFile(cmd, args, { timeout: THUMB_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024, ...opts }, (err) => (err ? reject(err) : resolve()));
});

// Paths go in through the environment, so nothing from the image reaches the script text.
const PS_THUMB = [
	"Add-Type -AssemblyName System.Drawing",
	"$src = [System.Drawing.Image]::FromFile($env:DSH_THUMB_IN)",
	"try {",
	" $edge = [int]$env:DSH_THUMB_EDGE; $s = [Math]::Min(1.0, $edge / [Math]::Max($src.Width, $src.Height))",
	" $w = [Math]::Max(1, [int]($src.Width * $s)); $h = [Math]::Max(1, [int]($src.Height * $s))",
	" $bmp = New-Object System.Drawing.Bitmap $w, $h",
	" $g = [System.Drawing.Graphics]::FromImage($bmp); $g.InterpolationMode = 'HighQualityBicubic'; $g.Clear([System.Drawing.Color]::White); $g.DrawImage($src, 0, 0, $w, $h); $g.Dispose()",
	" $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }",
	" $p = New-Object System.Drawing.Imaging.EncoderParameters 1; $p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), 72L",
	" $bmp.Save($env:DSH_THUMB_OUT, $codec, $p); $bmp.Dispose()",
	"} finally { $src.Dispose() }",
].join("\n");

/** The OS tool that turns `input` into a JPEG thumbnail at `output`; null when this platform has none we use. */
export function thumbCommand(platform = process.platform, env = process.env) {
	if (platform === "darwin") {
		return (input, output) => run("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", "72", "-Z", String(THUMB_EDGE), input, "--out", output]);
	}
	if (platform === "win32") {
		const ps = env.SystemRoot ? join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
		const encoded = Buffer.from(PS_THUMB, "utf16le").toString("base64");
		return (input, output) => run(ps, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
			env: { ...env, DSH_THUMB_IN: input, DSH_THUMB_OUT: output, DSH_THUMB_EDGE: String(THUMB_EDGE) },
		});
	}
	// Linux and the rest: ImageMagick when installed (`magick` 7, else `convert` 6); otherwise no thumbnails.
	return async (input, output) => {
		const args = [`${input}[0]`, "-auto-orient", "-thumbnail", `${THUMB_EDGE}x${THUMB_EDGE}>`, "-background", "white", "-flatten", "-quality", "72", `jpeg:${output}`];
		try {
			await run("magick", args);
		} catch (err) {
			if (err?.code !== "ENOENT") throw err;
			await run("convert", args);
		}
	};
}

const extOf = (mediaType) => ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/heic": "heic", "image/bmp": "bmp", "image/tiff": "tiff" })[mediaType] ?? "img";

/**
 * Thumbnails with a small memory cache, one job per image at a time and at most MAX_RUNNING tool runs.
 * @param {{ command?: ((input:string, output:string) => Promise<void>) | null, logger?: any }} [opts]
 */
export function createThumbnailer({ command = thumbCommand(), logger } = {}) {
	const cache = new Map(); // key → Buffer, oldest first
	let cacheBytes = 0;
	const inFlight = new Map();
	let running = 0;
	const waiting = [];
	const remember = (key, buf) => {
		cache.set(key, buf);
		cacheBytes += buf.length;
		while (cache.size > CACHE_MAX_ENTRIES || cacheBytes > CACHE_MAX_BYTES) {
			const oldest = cache.keys().next().value;
			cacheBytes -= cache.get(oldest).length;
			cache.delete(oldest);
		}
	};
	const slot = () => (running < MAX_RUNNING ? (running++, Promise.resolve()) : new Promise((r) => waiting.push(r)).then(() => { running++; }));
	const release = () => { running--; waiting.shift()?.(); };

	async function make(buf, mediaType) {
		const dir = await mkdtemp(join(tmpdir(), "dsh-thumb-"));
		try {
			const input = join(dir, `in.${extOf(mediaType)}`);
			const output = join(dir, "out.jpg");
			await writeFile(input, buf);
			await command(input, output);
			const out = await readFile(output);
			return out.length > 0 && out.length < buf.length ? out : null;
		} finally {
			await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	}

	/** A JPEG thumbnail of `buf`, or null when it isn't worth one or can't be made (the caller sends the original). */
	async function thumbnail(key, buf, mediaType) {
		if (!command || buf.length <= THUMB_MIN_BYTES || mediaType === "image/gif" || mediaType === "image/svg+xml") return null;
		const k = `${key}\u0000${buf.length}`;
		const hit = cache.get(k);
		if (hit) {
			cache.delete(k);
			cache.set(k, hit);
			return hit;
		}
		if (inFlight.has(k)) return inFlight.get(k);
		const job = (async () => {
			await slot();
			try {
				const out = await make(buf, mediaType);
				if (out) remember(k, out);
				return out;
			} catch (err) {
				logger?.warn?.(`mobile-remote: /attachment thumbnail failed (${mediaType}, ${buf.length} bytes): ${err?.code ?? err?.message ?? err}`);
				return null;
			} finally {
				release();
				inFlight.delete(k);
			}
		})();
		inFlight.set(k, job);
		return job;
	}
	return { thumbnail };
}

let shared;
const sharedThumbnailer = (logger) => (shared ??= createThumbnailer({ logger }));

/** Logs why `/attachment` failed, so a diagnostics bundle shows it (T-129 step 1). */
export function logAttachmentFailure(logger, sessionId, attachmentId, status, code) {
	logger?.warn?.(`mobile-remote: /attachment ${status} ${code} (session ${String(sessionId).slice(0, 48)}, attachment ${String(attachmentId).slice(0, 48)})`);
}

/**
 * Answers `/attachment` with `buf`: the thumbnail when asked for and worth it, else the original (with Range).
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {Buffer} buf
 * @param {{ mediaType:string, meta:{width?:number,height?:number,name?:string|null}, key:string, thumbs?:boolean,
 *   thumbnailer?:{thumbnail:Function}, logger?:any, url?:URL }} opts
 */
export async function sendAttachment(req, res, buf, { mediaType, meta, key, thumbs = true, thumbnailer, logger, url = new URL(req.url ?? "/", "http://x") }) {
	const wantThumb = url.searchParams.get("variant") === "thumb";
	const fullMeta = {
		width: Number.isFinite(meta?.width) ? meta.width : 0,
		height: Number.isFinite(meta?.height) ? meta.height : 0,
		bytes: buf.length,
		name: typeof meta?.name === "string" ? meta.name : null,
	};
	const base = { "cache-control": "private, max-age=3600", connection: "close", "x-attachment-meta": asciiJson(fullMeta), ...SERVED_FILE_HEADERS };
	if (wantThumb && thumbs) {
		const thumb = await (thumbnailer ?? sharedThumbnailer(logger)).thumbnail(key, buf, mediaType);
		if (thumb) {
			res.writeHead(200, { ...base, "content-type": "image/jpeg", "content-length": thumb.length, "x-attachment-variant": "thumb" });
			res.end(thumb);
			return;
		}
	}
	const range = /^bytes=(\d+)-$/.exec(String(req.headers?.range ?? ""));
	const start = range ? Number(range[1]) : 0;
	if (range && start > 0 && start < buf.length) {
		res.writeHead(206, {
			...base, "content-type": mediaType, "content-length": buf.length - start, "accept-ranges": "bytes",
			"content-range": `bytes ${start}-${buf.length - 1}/${buf.length}`, "x-attachment-variant": "original",
		});
		res.end(buf.subarray(start));
		return;
	}
	res.writeHead(200, { ...base, "content-type": mediaType, "content-length": buf.length, "accept-ranges": "bytes", "x-attachment-variant": "original" });
	res.end(buf);
}
