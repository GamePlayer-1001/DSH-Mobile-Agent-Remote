// Write-then-rename state files (translation cache, context restore) leave `<file>.<uuid>.tmp` behind only when the
// process is killed between the write and the rename. Sweep such leftovers at load; a fresh one may belong to another
// plugin process that is writing right now, so only files older than a minute go.
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const TMP = /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
export const STALE_TMP_MS = 60_000;

export function sweepStaleTmp(file, now = Date.now()) {
	try {
		const dir = dirname(file);
		const base = basename(file);
		for (const name of readdirSync(dir)) {
			if (!name.startsWith(base) || !TMP.test(name.slice(base.length))) continue;
			const path = join(dir, name);
			try {
				const st = statSync(path);
				if (st.isFile() && now - st.mtimeMs > STALE_TMP_MS) unlinkSync(path);
			} catch { /* gone or unreadable: leave it */ }
		}
	} catch { /* no folder yet */ }
}
