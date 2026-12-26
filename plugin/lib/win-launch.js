/**
 * T-222 follow-up: starting a program on Windows when it is an npm shim (`npx.cmd`, `claude.cmd`). Node refuses to
 * spawn a `.cmd`/`.bat` without a shell, and `shell: true` would let cmd.exe read the arguments. So the shim is read
 * (never run) and its real target is started directly: npm's shims end in one line that names the file under their own
 * folder (`"%dp0%\node_modules\...\cli.js" %*`), a script that runs with node or a native `.exe`. Only when no target
 * can be read does it fall back to `spawnPlan` (cmd.exe with a quoted path and plain arguments only, else it throws).
 * Off Windows nothing changes. One helper for the MCP Apps client and Agent Hub's Claude sessions.
 */
import { existsSync, readFileSync } from "node:fs";
import { win32 } from "node:path";
import { spawnPlan } from "./acp/client.js";
import { findCommand } from "./acp/registry.js";

const SHIM = /\.(cmd|bat)$/i;
const MAX_SHIM_BYTES = 64 * 1024;
const BARE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The file an npm shim names under its own folder, there or not; null when the shim names none. */
function shimNames(shimPath, read) {
	let text;
	try { text = String(read(shimPath)); } catch { return null; }
	if (text.length > MAX_SHIM_BYTES) return null;
	let rest = null;
	for (const line of text.split(/\r?\n/)) {
		if (!/%\*\s*$/.test(line)) continue;
		const all = [...line.matchAll(/"%~?dp0%?\\([^"%\r\n]+)"/gi)];
		if (all.length) rest = all[all.length - 1][1];
	}
	if (!rest || rest.includes("\0")) return null;
	return win32.normalize(win32.join(win32.dirname(shimPath), rest));
}

/**
 * A `.cmd` / `.bat` left behind by a package that is gone: it names a file that is not there. Its command cannot run,
 * so the agent is not installed (owner, 2026-12-16).
 */
export function isDeadShim(path, { platform = process.platform, read = (p) => readFileSync(p, "utf8"), exists = existsSync } = {}) {
	if (platform !== "win32" || !SHIM.test(String(path))) return false;
	const file = shimNames(path, read);
	return file !== null && !exists(file);
}

/** The command a shim runs: `{ kind:"node", file }` (a script), `{ kind:"exe", file }`, or null. Reads one small file. */
export function shimTarget(shimPath, { read = (p) => readFileSync(p, "utf8"), exists = existsSync } = {}) {
	const file = shimNames(shimPath, read);
	if (!file || !exists(file)) return null;
	if (/\.(c|m)?js$/i.test(file)) return { kind: "node", file };
	if (/\.exe$/i.test(file)) return { kind: "exe", file };
	return null;
}

const lookup = (command, { env, platform, exists, home }) => {
	const path = String(command);
	return BARE.test(path) ? findCommand(path, { env, platform, exists, ...(home ? { home } : {}) }) ?? path : path;
};

/**
 * Where a command really is on this computer: a bare name is looked up on PATH like `where`; a Windows `.cmd`/`.bat`
 * shim becomes its target. Returns the file to hand to a program that starts it (`CLAUDE_CODE_EXECUTABLE`), or null.
 */
export function realExecutable(command, { platform = process.platform, env = process.env, exists = existsSync, read, home } = {}) {
	if (platform !== "win32") return null;
	const path = lookup(command, { env, platform, exists, home });
	if (!SHIM.test(path)) return null;
	return shimTarget(path, { exists, ...(read ? { read } : {}) })?.file ?? null;
}

/**
 * How to start `command args` without a shell interpreting anything.
 * @returns {{ command:string, args:string[], shell:boolean }}
 */
export function launchPlan(command, args = [], { platform = process.platform, env = process.env, exists = existsSync, read, home, nodePath = process.execPath } = {}) {
	const list = Array.isArray(args) ? args.map(String) : [];
	if (platform !== "win32") return { command, args: list, shell: false };
	const path = lookup(command, { env, platform, exists, home });
	if (!SHIM.test(path)) return { command: path, args: list, shell: false };
	const t = shimTarget(path, { exists, ...(read ? { read } : {}) });
	if (t?.kind === "node") return { command: nodePath, args: [t.file, ...list], shell: false };
	if (t?.kind === "exe") return { command: t.file, args: list, shell: false };
	return spawnPlan(path, list, platform);
}
