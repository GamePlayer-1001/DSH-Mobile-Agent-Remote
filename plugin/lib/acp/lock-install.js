/**
 * Installs an adapter without npm, from the lockfile we ship (owner's report 2026-12-16: the DSH desktop app brings
 * its own Node but no npm, so on a computer without Node.js the install could only fail).
 *
 * The same packages `npm ci --omit=optional --ignore-scripts` would put there: every non-optional entry of the lock is
 * downloaded from the registry it names (or the mirror), checked against the lock's SHA-512 before a byte of it is
 * unpacked, and written under its own path. No script is ever run. Only plain files are written; a path that leaves
 * its package folder fails the install.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

const gunzipAsync = promisify(gunzip);
const NPM_REGISTRY = "https://registry.npmjs.org/";
const MAX_TARBALL_BYTES = 64 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
const PARALLEL = 6;
const TRIES = 3;

const fail = (code, message) => Object.assign(new Error(message), { code });

/** `[{ path, url, integrity }]` of one lockfile: what has to be there, nothing optional. */
export function lockPackages(lock, mirror = null) {
	const base = mirror ? (mirror.endsWith("/") ? mirror : `${mirror}/`) : null;
	const out = [];
	for (const [path, p] of Object.entries(lock?.packages ?? {})) {
		if (path === "" || p.optional || p.dev || p.link) continue;
		if (!/^node_modules\/[A-Za-z0-9@._/-]+$/.test(path) || path.split("/").includes("..")) throw fail("bad-lock", `unexpected path ${path}`);
		if (typeof p.resolved !== "string" || !p.resolved.startsWith(NPM_REGISTRY) || !/^sha512-[A-Za-z0-9+/]+=*$/.test(p.integrity ?? "")) throw fail("bad-lock", `unpinned package ${path}`);
		out.push({ path, url: base ? base + p.resolved.slice(NPM_REGISTRY.length) : p.resolved, integrity: p.integrity });
	}
	return out;
}

const text = (buf, from, len) => {
	const end = buf.indexOf(0, from);
	return buf.toString("utf8", from, end < 0 || end > from + len ? from + len : end);
};

/** The plain files of a tar archive: `[{ name, data, exec }]`. Links and devices are left out, as npm does. */
export function untar(tar) {
	const files = [];
	let longName = null;
	let pax = null;
	for (let at = 0; at + 512 <= tar.length;) {
		if (tar[at] === 0) break; // the end: zero blocks
		const size = Number.parseInt(text(tar, at + 124, 12).trim() || "0", 8);
		if (!Number.isSafeInteger(size) || size < 0 || at + 512 + size > tar.length) throw fail("bad-archive", "damaged archive");
		const type = String.fromCharCode(tar[at + 156] || 48);
		const data = tar.subarray(at + 512, at + 512 + size);
		at += 512 + Math.ceil(size / 512) * 512;
		const header = at - 512 - Math.ceil(size / 512) * 512;
		if (type === "L") {
			longName = text(data, 0, data.length);
			continue;
		}
		if (type === "x") {
			pax = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString("utf8"))?.[1] ?? null;
			continue;
		}
		if (type === "g") continue;
		const ustar = text(tar, header + 257, 5) === "ustar";
		const prefix = ustar ? text(tar, header + 345, 155) : "";
		const name = pax ?? longName ?? (prefix ? `${prefix}/` : "") + text(tar, header, 100);
		pax = longName = null;
		if (type !== "0") continue;
		files.push({ name, data, exec: (Number.parseInt(text(tar, header + 100, 8).trim() || "0", 8) & 0o111) !== 0 });
	}
	return files;
}

/** A file's path inside its package (the archive's first folder is dropped), or a refusal. */
function insidePath(name) {
	const parts = name.split("/").slice(1).filter((p) => p !== "" && p !== ".");
	if (parts.length === 0) return null;
	if (parts.some((p) => p === ".." || /[\\:\0]/.test(p))) throw fail("bad-archive", "a file outside its package");
	return parts;
}

async function download(url, { fetchImpl, signal }) {
	for (let attempt = 1; ; attempt++) {
		try {
			const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
			const res = await fetchImpl(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
			if (!res.ok) throw fail(res.status === 404 ? "E404" : `E${res.status}`, `registry answered ${res.status}`);
			if (Number(res.headers?.get?.("content-length") ?? 0) > MAX_TARBALL_BYTES) throw fail("bad-archive", "too large");
			const body = Buffer.from(await res.arrayBuffer());
			if (body.length > MAX_TARBALL_BYTES) throw fail("bad-archive", "too large");
			return body;
		} catch (err) {
			if (signal?.aborted) throw fail("cancelled", "cancelled");
			const final = err?.code === "E404" || err?.code === "bad-archive" || attempt >= TRIES;
			if (!final) {
				await new Promise((r) => setTimeout(r, 500 * attempt));
				continue;
			}
			// undici hides the reason ("fetch failed") in `cause`.
			if (/^(E\d{3}|bad-archive)$/.test(String(err?.code))) throw err;
			throw fail(err?.cause?.code ?? (err?.name === "TimeoutError" ? "ETIMEDOUT" : "network"), `network: ${err?.cause?.code ?? err?.name ?? "failed"}`);
		}
	}
}

/**
 * Puts every package of `lockPath` under `dir`. Throws an Error with a `code` on the first problem (the caller deletes
 * the folder); a package whose checksum does not match is never unpacked.
 */
export async function installFromLock({ lockPath, dir, mirror = null, fetchImpl = globalThis.fetch, signal } = {}) {
	const queue = lockPackages(JSON.parse(readFileSync(lockPath, "utf8")), mirror);
	let unpacked = 0;
	let failed = null;
	const worker = async () => {
		for (let p = queue.shift(); p && !failed; p = queue.shift()) {
			const tgz = await download(p.url, { fetchImpl, signal });
			const want = Buffer.from(p.integrity.slice("sha512-".length), "base64");
			const got = createHash("sha512").update(tgz).digest();
			if (want.length !== got.length || !timingSafeEqual(want, got)) throw fail("checksum", `checksum mismatch: ${p.path}`);
			const tar = await gunzipAsync(tgz, { maxOutputLength: MAX_UNPACKED_BYTES });
			unpacked += tar.length;
			if (unpacked > MAX_UNPACKED_BYTES) throw fail("bad-archive", "too large");
			if (signal?.aborted) throw fail("cancelled", "cancelled");
			const base = join(dir, ...p.path.split("/"));
			for (const f of untar(tar)) {
				const parts = insidePath(f.name);
				if (!parts) continue;
				const file = join(base, ...parts);
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, f.data, { mode: f.exec ? 0o755 : 0o644 });
			}
		}
	};
	const runs = await Promise.allSettled(Array.from({ length: PARALLEL }, () => worker().catch((err) => {
		failed ??= err;
		throw err;
	})));
	if (failed ?? runs.find((r) => r.status === "rejected")) throw failed;
}
