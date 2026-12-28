#!/usr/bin/env node
/**
 * Start DSH at login from the terminal (T-205):  dsh-mobile-autostart status | on | off
 * Only touches this user's own login item (lib/autostart.js). Run with `npx -p @dsh-mobile/mobile-remote dsh-mobile-autostart on`.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createAutostart } from "./autostart.js";

export async function main(argv, { autostart = createAutostart(), out = console.log, err = console.error } = {}) {
	const [cmd] = argv;
	if (cmd === "status") {
		const s = autostart.status();
		out(s.supported ? `start at login: ${s.enabled ? "on" : "off"}${s.command ? ` (${s.command})` : ""}` : "start at login: not supported on this system");
		return 0;
	}
	if (cmd === "on" || cmd === "off") {
		const r = await (cmd === "on" ? autostart.enable() : autostart.disable());
		if (!r.ok) { err(`could not change it: ${r.code}`); return 1; }
		out(`start at login: ${r.enabled ? "on" : "off"}`);
		return 0;
	}
	err("usage: dsh-mobile-autostart status | on | off");
	return 2;
}

try {
	if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main(process.argv.slice(2));
} catch { /* imported, not run */ }
