/**
 * Start DSH at login (T-205). One login item in the user's own account, no admin rights:
 *
 *   macOS    ~/Library/LaunchAgents/ing.claud.dsh-mobile.plist     (RunAtLoad; not loaded now, so nothing starts twice)
 *   Windows  %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\DSH Mobile.cmd
 *   Linux    ~/.config/systemd/user/dsh-mobile.service + `systemctl --user enable` (no `--now`);
 *            without systemctl, ~/.config/autostart/dsh-mobile.desktop
 *
 * It runs the command the user runs by hand today (`npx @deepseek-ai/dsh web --no-open`), or the command this very
 * process was started with when that is the dsh command line. `DSH_AUTOSTART_COMMAND` overrides it for the owner of the
 * computer; the phone never sends a command. Our files carry a marker line; a file without it is never touched.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const MARKER = "managed by DSH Mobile (start at login)";
export const DEFAULT_COMMAND = "npx --yes @deepseek-ai/dsh web --no-open";
const LABEL = "ing.claud.dsh-mobile";

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** The command to run at login: the override, else this process's own dsh command line, else the documented one. */
export function loginCommand({ env = process.env, argv = process.argv, execPath = process.execPath } = {}) {
	const override = typeof env.DSH_AUTOSTART_COMMAND === "string" ? env.DSH_AUTOSTART_COMMAND.trim() : "";
	if (override) return override;
	const script = argv?.[1];
	if (typeof script === "string" && /(^|[\\/])(@deepseek-ai[\\/]dsh[\\/].*|dsh(\.m?js|\.cmd)?)$/.test(script) && argv.slice(2).length > 0) {
		return [execPath, script, ...argv.slice(2)].map((a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`)).join(" ");
	}
	return DEFAULT_COMMAND;
}

function layout(platform, home, env) {
	if (platform === "darwin") return { kind: "launch-agent", file: join(home, "Library", "LaunchAgents", `${LABEL}.plist`) };
	if (platform === "win32") {
		const appData = env.APPDATA || join(home, "AppData", "Roaming");
		return { kind: "startup-folder", file: join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "DSH Mobile.cmd") };
	}
	if (platform === "linux") return { kind: "systemd-user", file: join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user", "dsh-mobile.service") };
	return null;
}

function render(kind, command) {
	if (kind === "launch-agent") {
		return `<?xml version="1.0" encoding="UTF-8"?>\n<!-- ${MARKER} -->\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${LABEL}</string>\n<key>ProgramArguments</key><array><string>/bin/sh</string><string>-lc</string><string>${xml(command)}</string></array>\n<key>RunAtLoad</key><true/>\n<key>ProcessType</key><string>Background</string>\n</dict></plist>\n`;
	}
	if (kind === "startup-folder") return `@echo off\r\nrem ${MARKER}\r\nstart "" /min cmd /c ${command}\r\n`;
	const exec = `/bin/sh -lc ${shQuote(command).replace(/%/g, "%%")}`;
	if (kind === "xdg-autostart") return `[Desktop Entry]\n# ${MARKER}\nType=Application\nName=DSH Mobile\nExec=/bin/sh -lc ${shQuote(command).replace(/%/g, "%%").replace(/\\/g, "\\\\")}\nTerminal=false\n`;
	return `# ${MARKER}\n[Unit]\nDescription=DSH (for the phone)\n\n[Service]\nExecStart=${exec}\nRestart=no\n\n[Install]\nWantedBy=default.target\n`;
}

function runCommand(file, args) {
	return new Promise((resolve) => execFile(file, args, { timeout: 15000 }, (error) => resolve(!error)));
}

/**
 * @param {object} [o]
 * @param {string} [o.platform] process.platform
 * @param {string} [o.home]
 * @param {object} [o.env]
 * @param {() => string} [o.command] the command to start at login
 * @param {(file: string, args: string[]) => Promise<boolean>} [o.run] runs `systemctl`; true on success
 */
export function createAutostart({ platform = process.platform, home = homedir(), env = process.env, command = () => loginCommand({ env }), run = runCommand } = {}) {
	let spec = layout(platform, home, env);
	const ours = (file) => { try { return readFileSync(file, "utf8").includes(MARKER); } catch { return false; } };
	const fallbackXdg = () => ({ kind: "xdg-autostart", file: join(env.XDG_CONFIG_HOME || join(home, ".config"), "autostart", "dsh-mobile.desktop") });
	function located() {
		if (!spec) return null;
		if (spec.kind === "systemd-user" && !ours(spec.file)) {
			const alt = fallbackXdg();
			if (ours(alt.file)) return alt;
		}
		return spec;
	}
	return {
		/** @returns {{supported: boolean, enabled: boolean, mechanism?: string, command?: string}} */
		status() {
			const s = located();
			if (!s) return { supported: false, enabled: false };
			const enabled = ours(s.file);
			return { supported: true, enabled, mechanism: s.kind, ...(enabled ? { command: command() } : {}) };
		},
		async enable() {
			let s = located();
			if (!s) return { ok: false, code: "unsupported" };
			if (existsSync(s.file) && !ours(s.file)) return { ok: false, code: "foreign-file" }; // someone else's file: leave it
			if (s.kind === "systemd-user" && !(await run("systemctl", ["--user", "--version"]))) s = fallbackXdg();
			try {
				mkdirSync(dirname(s.file), { recursive: true });
				writeFileSync(s.file, render(s.kind, command()), { mode: 0o644 });
			} catch {
				return { ok: false, code: "write-failed" };
			}
			if (s.kind === "systemd-user" && !(await run("systemctl", ["--user", "enable", "dsh-mobile.service"]))) {
				try { rmSync(s.file, { force: true }); } catch { /* best effort */ }
				return { ok: false, code: "systemctl-failed" };
			}
			return { ok: true, ...this.status() };
		},
		async disable() {
			const s = located();
			if (!s) return { ok: false, code: "unsupported" };
			if (existsSync(s.file) && !ours(s.file)) return { ok: false, code: "foreign-file" };
			if (s.kind === "systemd-user") await run("systemctl", ["--user", "disable", "dsh-mobile.service"]);
			try { rmSync(s.file, { force: true }); } catch { return { ok: false, code: "write-failed" }; }
			return { ok: true, ...this.status() };
		},
	};
}
