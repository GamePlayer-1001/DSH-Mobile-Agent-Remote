/**
 * T-312: the one way the plugin runs the computer's GitHub CLI for a pull request. The user's own `gh` and its own
 * sign-in; this never signs in (D36), never opens a browser and never waits for a prompt.
 *
 * `gh` runs Git itself in the repository, so hooks and fsmonitor are turned off for those calls
 * too (GIT_CONFIG_* wins over the repository's config), and only absolute PATH folders are searched.
 */
import { execFile } from "node:child_process";
import { delimiter, isAbsolute } from "node:path";
import { gitEnv, NO_HOOKS, resolveGit } from "./git-safe.js";

/** Where `gh` usually is when the desktop app's PATH is short (macOS apps do not read the shell's). */
const EXTRA_DIRS = process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

export function ghEnv(base = process.env) {
	const env = gitEnv(base);
	const key = process.platform === "win32" && env.Path !== undefined ? "Path" : "PATH";
	env[key] = [...String(env[key] ?? "").split(delimiter), ...EXTRA_DIRS].filter((dir) => isAbsolute(dir)).join(delimiter);
	const config = [["core.fsmonitor", "false"], ["core.hooksPath", NO_HOOKS]];
	env.GIT_CONFIG_COUNT = String(config.length);
	config.forEach(([name, value], i) => Object.assign(env, { [`GIT_CONFIG_KEY_${i}`]: name, [`GIT_CONFIG_VALUE_${i}`]: value }));
	return { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", BROWSER: "", GH_BROWSER: "", NoDefaultCurrentDirectoryInExePath: "1" };
}

/**
 * @returns {null | ((args: string[], options: {cwd: string, input?: string}) => Promise<string>)} null when the
 * computer has no `gh`. A failed run rejects with `stderrText`.
 */
export function findGh(env = process.env) {
	const pathValue = [env.PATH ?? env.Path ?? "", ...EXTRA_DIRS].join(delimiter);
	const binary = resolveGit({ env: { ...env, PATH: pathValue, Path: pathValue }, name: "gh" });
	if (!binary) return null;
	return (args, { cwd, input } = {}) => new Promise((resolve, reject) => {
		const child = execFile(binary, args, { cwd, env: ghEnv(env), encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 120_000, windowsHide: true }, (err, stdout, stderr) => {
			if (!err) resolve(stdout);
			else reject(Object.assign(err, { stderrText: stderr ?? "", stdoutText: stdout ?? "" }));
		});
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}
