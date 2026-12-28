/**
 * T-272 route 4 (D99, D36, D79): the user's own SSH. When no address route and no P2P channel connects, the sending computer
 * runs the user's own `scp` to a `Host` alias from its own `~/.ssh/config` (the list T-243 shows: plain aliases only, no
 * wildcard, no shell). Nothing here reads, stores, creates or names a key, an agent or a password: scp does that itself with
 * `BatchMode=yes` (it never asks anything, so a key that needs a passphrase fails with `ssh-auth-failed`).
 *
 * The file lands in `~/.dsh-incoming/<id>.part` under the login home of that alias (a relative path: no spaces, no shell
 * characters, the same on macOS, Linux and Windows OpenSSH), which the receiving plugin created for this transfer. The
 * receiving plugin then checks it (HostTransfers.finishSsh): size, SHA-256 of the whole file against the source's hash, and
 * only then moves it into its fixed received folder. The hash is computed by the plugin itself on every system, so no
 * `sha256sum` or PowerShell `Get-FileHash` has to exist on either end, and no remote command is run at all.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { isSshAlias, listSshHosts, sshUserOf } from "./ssh-hosts.js";

/** Where, relative to the login home of the other computer, the file arrives. */
export const SSH_INBOX = ".dsh-incoming";
export const sshStageName = (id) => `${SSH_INBOX}/${id}.part`;

/** scp's own error text, reduced to a code (the text itself is never passed on: it can name hosts and users). */
export function sshErrorCode(stderr) {
	const s = String(stderr);
	if (/permission denied|authentication failed|too many authentication/i.test(s)) return "ssh-auth-failed";
	if (/host key verification failed|remote host identification has changed/i.test(s)) return "ssh-host-key";
	if (/could not resolve|connection refused|timed out|no route to host|network is unreachable|connection closed|connection reset/i.test(s)) return "target-unreachable";
	if (/no such file|not a directory/i.test(s)) return "ssh-path-missing";
	return "ssh-failed";
}

/** The same account? Windows account names are case-insensitive. */
export const sameSshUser = (a, b, win = process.platform === "win32") => (win ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);

/** `ht`: the HostTransfers it serves (source checks, home). `spawn`: test seam. */
export function createSshSender(ht, { spawn = nodeSpawn } = {}) {
	return {
		/** Runs scp for source transfer `t`; the target finishes it. Returns "done" or "stop" (the error is on `t`). */
		async send(t) {
			const stop = (code) => { if (!t.aborted) { t.state = "error"; t.error = code; } return "stop"; };
			if (!isSshAlias(t.ssh) || !listSshHosts(ht.home).includes(t.ssh)) return stop("ssh-host-unknown");
			// The file lands in the home of the account the alias logs in as. If the target computer's account is known and is
			// another one, it would sit in that other account's home, where the receiving plugin does not look: stop before
			// reading or sending anything. (Writing into the receiving plugin's own folder by an absolute path would need that
			// other account to have write access to it and would leave the file owned by it, so the clear refusal is safer.)
			if (t.targetUser) {
				const as = sshUserOf(t.ssh, ht.home, ht.sshLocalUser);
				if (as === null || !sameSshUser(as, t.targetUser)) return stop("ssh-user-mismatch");
			}
			let dir;
			try {
				const { fd } = ht.openSource(t.path, t.identity);
				try {
					dir = mkdtempSync(join(tmpdir(), "dsh-scp-"));
					const hash = createHash("sha256");
					const input = t.size ? createReadStream(null, { fd, autoClose: false, start: 0, end: t.size - 1 }) : [];
					await pipeline(input, async function* (chunks) {
						for await (const chunk of chunks) {
							if (t.aborted) throw new Error("cancelled");
							hash.update(chunk);
							yield chunk;
						}
					}, createWriteStream(join(dir, "payload"), { flags: "wx", mode: 0o600 }));
					if (hash.digest("hex") !== t.sha256) return stop("file-changed");
				} finally { try { closeSync(fd); } catch { /* stream already closed */ } }
				if (t.aborted) return "stop";
				const args = ["-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "--", "./payload", `${t.ssh}:${sshStageName(t.id)}`];
				return await new Promise((resolve) => {
					let err = "", finished = false;
					let child;
					const end = (r) => { if (!finished) { finished = true; clearInterval(watch); clearTimeout(limit); resolve(r); } };
					try { child = spawn("scp", args, { stdio: ["ignore", "ignore", "pipe"], cwd: dir, windowsHide: true, env: process.env }); }
					catch { return resolve(stop("ssh-not-installed")); }
					child.stderr.on("data", (d) => { if (err.length < 2048) err += d.toString("utf8"); });
					child.on("error", (e) => end(stop(e?.code === "ENOENT" ? "ssh-not-installed" : "ssh-failed")));
					child.on("close", (code) => {
						if (t.aborted) return end("stop");
						if (code !== 0) return end(stop(sshErrorCode(err)));
						try { closeSync(ht.openSource(t.path, t.identity).fd); } catch (e) { return end(stop(e?.code ?? "file-changed")); }
						t.offset = t.size; t.route = "ssh"; t.needsFinish = true; t.state = "done";
						end("done");
					});
					const watch = setInterval(() => { if (t.aborted) { try { child.kill(); } catch { /* gone */ } } }, 500);
					const limit = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, ht.limits.ttlMs);
					watch.unref?.(); limit.unref?.();
				});
			} catch (err) { return stop(err.code ?? "ssh-failed"); }
			finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
		},
	};
}
