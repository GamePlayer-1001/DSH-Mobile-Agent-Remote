/**
 * Whole-file SHA-256 for downloads (plan appendix D #2): GET /api/files answers with `x-dsh-sha256` so the phone can
 * check what it saved, including a download resumed with Range (the hash is always of the whole file).
 *
 * Read from the already-open descriptor the response streams from, so the hash and the bytes come from the same
 * file. Files above HASH_MAX_BYTES get no header (the phone then checks the length only, as before). Results are
 * cached per path + device + inode + size + mtime + ctime, so resuming or re-downloading doesn't read the file twice.
 * T-83: mtime alone is not enough (`cp -p`, `rsync -t`, unzip and FAT's 2 s timestamps keep it for a different file of
 * the same size, and the phone would then delete a good download); ctime can't be set back and the inode changes on
 * replace.
 *
 * T-117: uploads pass `maxBytes: Infinity` (the commit check streams the whole file in 1 MiB-ish reads, whatever its
 * size); downloads keep the 512 MiB cap so a GET never reads gigabytes just to set a header.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

export const HASH_MAX_BYTES = 512 * 1024 * 1024;
export const DIGEST_HEADER = "x-dsh-sha256";
const CACHE_MAX = 64;
const cache = new Map(); // `${path}\0${dev}\0${ino}\0${size}\0${mtimeMs}\0${ctimeMs}` -> hex

/** SHA-256 (lowercase hex) of the file open at `fd`, or null when it is too big or can't be read. Leaves fd open. */
export async function fileSha256(fd, { path, size, mtimeMs, ctimeMs, ino, dev }, { maxBytes = HASH_MAX_BYTES } = {}) {
	if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) return null;
	const key = `${path}\0${dev}\0${ino}\0${size}\0${mtimeMs}\0${ctimeMs}`;
	const hit = cache.get(key);
	if (hit) {
		cache.delete(key);
		cache.set(key, hit); // most recently used last
		return hit;
	}
	const hash = createHash("sha256");
	try {
		if (size > 0) {
			await new Promise((resolve, reject) => {
				const s = createReadStream(null, { fd, start: 0, end: size - 1, autoClose: false, highWaterMark: 1024 * 1024 });
				s.on("data", (chunk) => hash.update(chunk));
				s.on("end", resolve);
				s.on("error", reject);
			});
		}
	} catch {
		return null;
	}
	const hex = hash.digest("hex");
	cache.set(key, hex);
	while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
	return hex;
}

/** Test hook. */
export function clearDigestCache() {
	cache.clear();
}
