/**
 * T-243 "SSH to host" in the phone terminal (D90). The phone gets only the host aliases from the user's own
 * `~/.ssh/config` (no keys, users, ports or proxy settings) and picks one; the terminal then runs `ssh -- <alias>` on
 * this computer with its own keys and agent, so credentials never leave it. DSH's terminal/create takes a shell path
 * and no arguments, so a one-line launcher (`exec ssh -- 'alias'`, mode 0700, in the plugin's state folder) is the
 * "shell" of that terminal. Only plain aliases pass: no wildcard, negation, whitespace or shell metacharacter.
 */
import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isIPv4 } from "node:net";
import { join, posix } from "node:path";
import { mobileRemoteStateDir } from "./auto-config.js";
import { readBoundedFile } from "./bounded-file.js";

const ALIAS = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const MAX_HOSTS = 200;
const MAX_CONFIG_BYTES = 1024 * 1024;

export const isSshAlias = (v) => typeof v === "string" && ALIAS.test(v) && !isIPv4(v);

/** Parse the simple Host syntax the picker supports. Unrecognized quoting skips the block. */
function aliasesOnLine(line) {
	const head = /^[ \t]*Host(?:[ \t]*=[ \t]*|[ \t]+)/i.exec(line);
	if (!head || line.length > 16 * 1024 || line.includes("\0")) return [];
	const token = /[ \t]*(?:"([^"\\]*)"|'([^'\\]*)'|([^ \t"'\\]+))(?=[ \t]|$)/y;
	const aliases = [], excluded = new Set(), globs = [];
	for (let at = head[0].length; at < line.length;) {
		while (line[at] === " " || line[at] === "\t") at++;
		if (at === line.length || line[at] === "#") break;
		token.lastIndex = at;
		const m = token.exec(line);
		if (!m) return [];
		at = token.lastIndex;
		const value = m[1] ?? m[2] ?? m[3];
		if (value.startsWith("!")) {
			const pattern = value.slice(1);
			if (!/^[A-Za-z0-9._*?-]{1,128}$/.test(pattern)) return [];
			if (/[*?]/.test(pattern)) globs.push(pattern);
			else excluded.add(pattern);
		} else if (isSshAlias(m[3])) aliases.push(value);
	}
	return aliases.filter((a) => !excluded.has(a) && !globs.some((p) => posix.matchesGlob(a, p)));
}

/** Aliases of the `Host` lines (and `Include`d files one level deep are not followed: only the main file). */
export function listSshHosts(home = homedir()) {
	let text;
	try {
		text = readBoundedFile(join(home, ".ssh", "config"), MAX_CONFIG_BYTES, { followSymlinks: true }).toString("utf8");
	} catch {
		return [];
	}
	const out = new Set();
	for (const raw of text.split(/\r?\n/)) {
		for (const word of aliasesOnLine(raw)) {
			out.add(word);
			if (out.size >= MAX_HOSTS) break;
		}
		if (out.size >= MAX_HOSTS) break;
	}
	return [...out].sort();
}

/** The account of this computer's user, as ssh would log in with when the config names no `User`. */
export const localSshUser = () => { try { return userInfo().username; } catch { return process.env.USER ?? process.env.USERNAME ?? ""; } };

/**
 * The user `ssh <alias>` logs in as: the first `User` that applies to the alias in `~/.ssh/config` (ssh uses the first value it
 * finds, top to bottom, over every `Host` block that matches, `Host *` included), else the local account. Read the same way as
 * the alias list: only the main file, `Match` blocks ignored, no `Include`, no `%` expansion (an odd value returns null:
 * unknown). Nothing else from the config is ever returned.
 */
export function sshUserOf(alias, home = homedir(), local = localSshUser) {
	if (!isSshAlias(alias)) return null;
	let text;
	try { text = readBoundedFile(join(home, ".ssh", "config"), MAX_CONFIG_BYTES, { followSymlinks: true }).toString("utf8"); } catch { return local() || null; }
	const applies = (patterns) => {
		let hit = false;
		for (const p of patterns) {
			const neg = p.startsWith("!"), pat = neg ? p.slice(1) : p;
			const m = alias === pat || (/^[A-Za-z0-9._*?-]{1,128}$/.test(pat) && /[*?]/.test(pat) && posix.matchesGlob(alias, pat));
			if (m && neg) return false;
			if (m) hit = true;
		}
		return hit;
	};
	let active = true; // lines before the first Host/Match apply to every host
	for (const raw of text.split(/\r?\n/)) {
		if (raw.length > 16 * 1024 || raw.includes("\0")) continue;
		const line = raw.replace(/^[ \t]+/, "");
		const host = /^Host(?:[ \t]*=[ \t]*|[ \t]+)(.*)$/i.exec(line);
		if (host) { active = applies(host[1].replace(/#.*$/, "").trim().split(/[ \t]+/).map((w) => w.replace(/^["']|["']$/g, "")).filter(Boolean)); continue; }
		if (/^Match(?:[ \t]|$)/i.test(line)) { active = false; continue; }
		const user = /^User(?:[ \t]*=[ \t]*|[ \t]+)(\S+)[ \t]*(?:#.*)?$/i.exec(line);
		if (user && active) return /^[A-Za-z0-9_][A-Za-z0-9._\\-]{0,63}$/.test(user[1]) ? user[1] : null;
	}
	return local() || null;
}

/** The launcher for [alias]; refuses anything that is not a listed plain alias. Returns its absolute path. */
export function sshLauncher(alias, { home = homedir(), stateDir = mobileRemoteStateDir() } = {}) {
	if (!isSshAlias(alias) || !listSshHosts(home).includes(alias)) return null;
	const dir = join(stateDir, "ssh-launch");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!lstatSync(dir).isDirectory()) return null;
	const file = join(dir, `ssh-${alias}`);
	const tmp = join(dir, `${randomUUID()}.tmp`);
	const fd = openSync(tmp, "wx", 0o700);
	try {
		try {
			writeFileSync(fd, `#!/bin/sh\nexec ssh -- '${alias}'\n`);
			fchmodSync(fd, 0o700);
		} finally { closeSync(fd); }
		renameSync(tmp, file);
	} catch (err) {
		try { unlinkSync(tmp); } catch { /* already gone */ }
		throw err;
	}
	return file;
}
