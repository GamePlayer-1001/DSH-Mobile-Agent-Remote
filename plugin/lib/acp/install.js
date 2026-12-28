/**
 * On-demand install of the Claude and Codex ACP adapters (T-88, plan §5.13, D22).
 *
 * The adapters are small npm packages (Apache-2.0) that speak ACP and drive the agent the user already has. They are
 * never in our tarball: the first time the user enables one, it is installed into `~/.dsh/acp/<name>@<version>/` with
 * exactly `npm ci --omit=optional --ignore-scripts` (plus `--registry <mirror>` when one is set) against a lockfile that
 * ships with us (`locks/<name>@<version>.package-lock.json`): the adapter AND every transitive dependency are pinned
 * by version and integrity hash, so a new release of a sub-dependency can never change what we install (T-88).
 * Regenerate a lock only together with a version bump, after test/acp/ has passed: see `locks/README.md`. `--omit=optional` drops the 370–390 MB agent binaries the adapters would otherwise bring (findings §10.1:
 * Claude 74 MB, Codex 17 MB without them); `--ignore-scripts` runs no install script. The adapter is then pointed at
 * the user's own agent: `CLAUDE_CODE_EXECUTABLE` / `CODEX_PATH` (findings §10.2: every step matched the bundled run).
 *
 * Versions are pinned here and only change after test/acp/ has passed against the new ones (proposal §3.1 rule 8).
 * Without npm on the computer (the DSH desktop app brings none), or when npm itself fails, the same lockfile is installed
 * by lock-install.js: same packages, same hashes, no scripts.
 * The install goes to a scratch folder first and is renamed into place when complete, so a half-finished install is
 * never taken for a working one. After a plugin update that moves a pin, the older adapter runs until the new one is
 * there (T-358). Errors come back as a short reason code the app turns into plain words.
 */
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnPlan } from "./client.js";
import { installFromLock } from "./lock-install.js";
import { acpDir, findCommand } from "./registry.js";

/** Pinned adapters, by registry id. `approxMb` is what findings §10.1 measured for an `--omit=optional` install. */
export const ADAPTERS = Object.freeze({
	"claude-acp": Object.freeze({ name: "claude-agent-acp", package: "@agentclientprotocol/claude-agent-acp", version: "0.113.0", envVar: "CLAUDE_CODE_EXECUTABLE", approxMb: 74 }),
	"codex-acp": Object.freeze({ name: "codex-acp", package: "@agentclientprotocol/codex-acp", version: "2.16.0", envVar: "CODEX_PATH", approxMb: 17 }),
});

/** The lockfile that pins one adapter's whole dependency tree. */
export const lockFile = (id) => {
	const a = ADAPTERS[id];
	return a ? join(dirname(fileURLToPath(import.meta.url)), "locks", `${a.name}@${a.version}.package-lock.json`) : null;
};

/** The package.json written beside the lockfile; `npm ci` refuses an install whose package.json and lock disagree. */
export const scratchPackageJson = (id) => {
	const a = ADAPTERS[id];
	return `${JSON.stringify({ name: "dsh-acp-adapter", private: true, dependencies: { [a.package]: a.version } })}\n`;
};

const COMPLETE_MARK = ".dsh-complete";
const INSTALL_TIMEOUT_MS = 15 * 60_000;

export const adapterDir = (id, dir = acpDir()) => {
	const a = ADAPTERS[id];
	return a ? join(dir, `${a.name}@${a.version}`) : null;
};

/** The runnable file (its package.json `bin`) of one installed version, or null when it is not completely there. */
function entryOf(a, version, dir) {
	const base = join(dir, `${a.name}@${version}`);
	if (!existsSync(join(base, COMPLETE_MARK))) return null;
	try {
		const pkg = JSON.parse(readFileSync(join(base, "node_modules", ...a.package.split("/"), "package.json"), "utf8"));
		if (pkg.version !== version) return null;
		const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[a.name] ?? Object.values(pkg.bin ?? {})[0];
		if (typeof bin !== "string") return null;
		const file = join(base, "node_modules", ...a.package.split("/"), bin);
		return existsSync(file) ? file : null;
	} catch {
		return null;
	}
}

/** The pinned adapter's runnable file, or null when that version is not (completely) installed. */
export const adapterEntry = (id, dir = acpDir()) => (ADAPTERS[id] ? entryOf(ADAPTERS[id], ADAPTERS[id].version, dir) : null);

const versionParts = (v) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split(".").map(Number) : null);
const olderFirst = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2];

/**
 * The adapter to start: the pinned version, else the newest older one an earlier plugin installed. A plugin update
 * that moves the pin must not leave the agent "not installed" until the new adapter is there (lib/acp/wire.js installs
 * it at start), nor while the computer is offline. A version newer than the pin is never used: it was not tested.
 */
export function usableAdapterEntry(id, dir = acpDir()) {
	return installedAdapter(id, dir)?.entry ?? null;
}

export function installedAdapter(id, dir = acpDir()) {
	const pinned = adapterEntry(id, dir);
	const a = ADAPTERS[id];
	if (!a) return null;
	if (pinned) return { entry: pinned, version: a.version };
	let names;
	try {
		names = readdirSync(dir);
	} catch {
		return null;
	}
	const limit = versionParts(a.version);
	const older = names.filter((n) => n.startsWith(`${a.name}@`)).map((n) => versionParts(n.slice(a.name.length + 1))).filter((v) => v && olderFirst(v, limit) < 0).sort(olderFirst).reverse();
	for (const v of older) {
		const entry = entryOf(a, v.join("."), dir);
		if (entry) return { entry, version: v.join(".") };
	}
	return null;
}

/** Validate an npm mirror setting: an http(s) URL, else ignored. */
export function mirrorUrl(value) {
	if (typeof value !== "string" || value.trim() === "") return null;
	try {
		const u = new URL(value.trim());
		return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
	} catch {
		return null;
	}
}

/** The exact npm arguments (tested: nothing else may be added). */
export function npmInstallArgs(id, { mirror } = {}) {
	const a = ADAPTERS[id];
	if (!a) throw new Error(`no adapter for ${id}`);
	const args = ["ci", "--omit=optional", "--ignore-scripts"];
	const m = mirrorUrl(mirror);
	if (m) args.push("--registry", m);
	return args;
}

/** npm next to the Node that runs us first (GUI apps often lack PATH), then PATH. */
function findNpm({ env = process.env, platform = process.platform } = {}) {
	const name = platform === "win32" ? "npm.cmd" : "npm";
	const sibling = join(dirname(process.execPath), name);
	if (existsSync(sibling)) return sibling;
	return findCommand("npm", { env, platform });
}

/** Map npm's output to a reason the app can explain in plain words. */
export function installFailureReason(text, code) {
	const t = String(text ?? "");
	if (code === "ENOENT" || code === "npm-missing") return "npm-missing";
	if (code === "cancelled") return "cancelled";
	if (code === "checksum" || code === "bad-archive") return "incomplete";
	if (code === "timeout") return "timeout";
	if (/ENOSPC|no space left/i.test(t)) return "disk-full";
	if (/EACCES|EPERM|permission denied/i.test(t)) return "permission";
	if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network|socket hang up|getaddrinfo/i.test(t)) return "network";
	if (/E404|404 Not Found/i.test(t)) return "not-found";
	if (/E40[13]|E5\d\d|registry/i.test(t)) return "registry";
	return "failed";
}

const dirBytes = (dir) => {
	let n = 0;
	const stack = [dir];
	while (stack.length) {
		const d = stack.pop();
		let names;
		try {
			names = readdirSync(d, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of names) {
			const p = join(d, e.name);
			if (e.isDirectory()) stack.push(p);
			else {
				try {
					n += statSync(p).size;
				} catch {
					/* gone */
				}
			}
		}
	}
	return n;
};

const running = new Map(); // adapter dir -> Promise

/** End npm and what it started: on Windows npm.cmd runs under cmd.exe, which a plain kill would leave behind. */
function killTree(child) {
	try {
		if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
		child.kill("SIGKILL");
	} catch {
		/* gone */
	}
}

/** The error code in npm's output or on an error (`EUSAGE`, `ENOTFOUND` …) for the log: never a path or an address. */
const codeIn = (text, code) => (typeof code === "string" && /^[A-Za-z0-9-]{2,24}$/.test(code) ? code : /\b(E[A-Z0-9_]{3,23})\b/.exec(String(text ?? ""))?.[1] ?? (code === undefined || code === null ? "" : `exit ${code}`));

/** Windows: a virus scanner may still hold a file just written, and the rename is refused for a moment. */
async function moveIntoPlace(from, to, { platform, rename = renameSync }) {
	for (let attempt = 1; ; attempt++) {
		try {
			rmSync(to, { recursive: true, force: true });
			return rename(from, to);
		} catch (err) {
			if (platform !== "win32" || attempt >= 20 || !["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"].includes(err?.code)) throw err;
			await new Promise((r) => setTimeout(r, 250));
		}
	}
}

/**
 * Install one adapter. `onProgress({ phase, bytes?, elapsedMs })`: phase is "start" | "download" | "verify" | "done" | "failed".
 * Resolves `{ ok:true, entry }` or `{ ok:false, reason, detail }` (`detail`: short error codes for the log); never throws. A second call while one runs joins it.
 */
export function installAdapter(id, { dir = acpDir(), mirror, onProgress = () => {}, spawnImpl = spawn, npm = findNpm(), env = process.env, timeoutMs = INSTALL_TIMEOUT_MS, progressEveryMs = 1500, platform = process.platform, signal, fetchImpl = globalThis.fetch, rename } = {}) {
	const a = ADAPTERS[id];
	if (!a) return Promise.resolve({ ok: false, reason: "no-adapter" });
	const existing = adapterEntry(id, dir);
	if (existing) {
		onProgress({ phase: "done", elapsedMs: 0 });
		return Promise.resolve({ ok: true, entry: existing, already: true });
	}
	const final = adapterDir(id, dir);
	if (running.has(final)) return running.get(final);
	const job = (async () => {
		const started = Date.now();
		const elapsed = () => Date.now() - started;
		const failed = (reason, detail) => {
			onProgress({ phase: "failed", reason, elapsedMs: elapsed() });
			return { ok: false, reason, ...(detail ? { detail } : {}) };
		};
		// npm.cmd on Windows runs through cmd.exe: a quoted path, and nothing in the arguments cmd.exe would read (audit F4).
		let plan = null;
		let npmProblem = npm ? null : { reason: "npm-missing", detail: "npm: not found" };
		if (npm) {
			try {
				plan = spawnPlan(npm, npmInstallArgs(id, { mirror }), platform);
			} catch {
				npmProblem = { reason: "unsafe-args", detail: "npm: unsafe path" };
			}
		}
		const scratch = `${final}.partial-${process.pid}-${Date.now().toString(36)}`;
		const prepare = () => {
			mkdirSync(scratch, { recursive: true, mode: 0o700 });
			writeFileSync(join(scratch, "package.json"), scratchPackageJson(id));
			copyFileSync(lockFile(id), join(scratch, "package-lock.json"));
		};
		try {
			prepare();
		} catch (err) {
			return failed(installFailureReason(err?.message, err?.code), codeIn(err?.message, err?.code));
		}
		onProgress({ phase: "start", elapsedMs: 0, approxMb: a.approxMb });
		const tick = setInterval(() => onProgress({ phase: "download", bytes: dirBytes(join(scratch, "node_modules")), elapsedMs: elapsed() }), progressEveryMs);
		tick.unref?.();
		const result = plan === null ? null : await new Promise((resolve) => {
			let tail = "";
			const child = spawnImpl(plan.command, plan.args, {
				cwd: scratch,
				env: { ...env, npm_config_fund: "false", npm_config_audit: "false", npm_config_update_notifier: "false" },
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
				shell: plan.shell,
			});
			const keep = (d) => {
				tail = (tail + d).slice(-4000);
			};
			child.stdout?.on("data", keep);
			child.stderr?.on("data", keep);
			const killer = setTimeout(() => {
				tail += "\ntimeout";
				killTree(child);
			}, timeoutMs);
			killer.unref?.();
			let settled = false;
			const done = (v) => {
				if (settled) return;
				settled = true;
				clearTimeout(killer);
				resolve(v);
			};
			// The plugin stops (hub disposed): npm must not run on for up to 15 minutes without us.
			const onAbort = () => {
				tail += "\ncancelled";
				killTree(child);
				done({ code: "cancelled", tail });
			};
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			child.on("exit", () => signal?.removeEventListener("abort", onAbort));
			child.on("error", (e) => done({ code: e.code ?? "spawn-failed", tail }));
			child.on("exit", (code) => done({ code, tail }));
		});
		if (result && result.code !== 0) {
			npmProblem = { reason: result.code === "cancelled" ? "cancelled" : installFailureReason(result.tail, /\ntimeout$/.test(result.tail) ? "timeout" : result.code), detail: `npm: ${codeIn(result.tail, result.code)}` };
		}
		if (npmProblem) {
			const wipe = () => {
				try {
					rmSync(scratch, { recursive: true, force: true });
				} catch {
					/* a file still open on Windows: the folder is never used, its name is this run's own */
				}
			};
			// Stopped by us, or nothing another way in could change.
			let end = ["cancelled", "disk-full", "timeout"].includes(npmProblem.reason) ? npmProblem : null;
			if (!end) {
				try {
					wipe();
					prepare();
					await installFromLock({ lockPath: lockFile(id), dir: scratch, mirror: mirrorUrl(mirror), fetchImpl, signal });
				} catch (err) {
					const own = installFailureReason(`${err?.code ?? ""} ${err?.message ?? ""}`, err?.code);
					// What npm said first, unless it said nothing the user can act on.
					const npmSaid = !["npm-missing", "unsafe-args", "failed"].includes(npmProblem.reason);
					end = { reason: own !== "cancelled" && npmSaid ? npmProblem.reason : own, detail: `${npmProblem.detail}; direct: ${codeIn(err?.message, err?.code)}` };
				}
			}
			if (end) {
				clearInterval(tick);
				wipe();
				return failed(end.reason, end.detail);
			}
		}
		clearInterval(tick);
		onProgress({ phase: "verify", elapsedMs: elapsed() });
		try {
			writeFileSync(join(scratch, COMPLETE_MARK), `${a.package}@${a.version}\n`);
			await moveIntoPlace(scratch, final, { platform, rename });
		} catch (err) {
			try {
				rmSync(scratch, { recursive: true, force: true });
			} catch {
				/* still open on Windows */
			}
			return failed(installFailureReason(err?.message, err?.code), `move: ${codeIn(err?.message, err?.code)}`);
		}
		const entry = adapterEntry(id, dir);
		if (!entry) {
			return failed("incomplete", "no entry file");
		}
		onProgress({ phase: "done", bytes: dirBytes(join(final, "node_modules")), elapsedMs: elapsed() });
		return { ok: true, entry };
	})().finally(() => running.delete(final));
	running.set(final, job);
	return job;
}
