import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/** Read a regular file from one descriptor, bounding allocation and I/O even if it grows. */
export function readBoundedFile(path, maxBytes, { followSymlinks = false } = {}) {
	const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (followSymlinks ? 0 : constants.O_NOFOLLOW ?? 0);
	const fd = openSync(path, flags);
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > maxBytes) throw new Error("invalid-file");
		const bytes = Buffer.alloc(st.size);
		for (let at = 0; at < bytes.length;) {
			const n = readSync(fd, bytes, at, bytes.length - at, at);
			if (!n) throw new Error("file-changed");
			at += n;
		}
		if (fstatSync(fd).size !== st.size) throw new Error("file-changed");
		return bytes;
	} finally {
		closeSync(fd);
	}
}
