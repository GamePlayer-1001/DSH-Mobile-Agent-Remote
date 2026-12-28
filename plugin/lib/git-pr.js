/**
 * T-312: "commit, push, open a pull request" from the phone. Commit and push stay lib/git-write-service.js's (the push
 * with its one-time approval, never forced); this adds what is around them:
 *
 *   status   whether this computer can open one: `gh` installed and signed in (never by us, D36), a remote with a
 *            host, and a branch other than the default one.
 *   context  what the title and description are written from: file names, counts, commit subjects and a capped diff
 *            (files with secret-looking names are named only). Read only when the user taps "Generate".
 *   create   `gh pr create` for the current branch, only when everything on it is already pushed.
 *
 * gh's own words and output never reach the phone, only the pull request's address and stable codes.
 */
import { git, branchOf } from "./acp/parallel.js";
import { changesAgainst, diffAgainst, SECRET_NAME } from "./git-changes.js";

const MAX_TITLE = 250;
const MAX_BODY = 20_000;
const MAX_CONTEXT_DIFF = 12_000;
const MAX_CONTEXT_FILES = 60;
const MAX_SUBJECTS = 20;

const fail = (status, code) => Object.assign(new Error(code), { status, code });
const lines = (out) => out.toString().replace(/\r?\n$/, "");

/** The host of a remote's address (`https://host/…`, `ssh://git@host/…`, `git@host:…`); null for a folder. */
export function remoteHost(url) {
	const text = String(url ?? "").trim();
	const scp = /^(?:[^/\\:@]+@)?([^/\\:]{2,}):/.exec(text);
	let host = null;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
		try {
			const u = new URL(text);
			if (u.protocol !== "file:") host = u.hostname;
		} catch {
			host = null;
		}
	} else if (scp) host = scp[1];
	return host && /^[A-Za-z0-9.-]+$/.test(host) && !host.startsWith("-") ? host.toLowerCase() : null;
}

/** The pull request's address in what `gh` printed: https on the remote's own host, ending in /pull/<n>. */
export function prUrl(text, host) {
	const found = String(text ?? "").match(/https:\/\/[^\s"'<>]+\/pull\/\d+/g) ?? [];
	return found.reverse().find((url) => remoteHost(url) === host) ?? null;
}

export function createPrActions({ gh, boundRoot, exclusive }) {
	const config = async (root, key) => {
		try {
			return lines(await git(root, ["config", "--get", key]));
		} catch (err) {
			if (err.code === 1) return null;
			throw err;
		}
	};
	const hasRef = async (root, ref) => (await git(root, ["for-each-ref", "--format=%(refname)", ref])).length > 0;

	/** The branch, the remote a push of it goes to, and that remote's default branch. */
	async function where(location) {
		const { root } = location;
		const ref = await branchOf(root);
		if (!ref) throw fail(409, "push-detached");
		const branch = ref.slice("refs/heads/".length);
		const remotes = lines(await git(root, ["remote"])).split("\n").filter(Boolean);
		if (!remotes.length) throw fail(409, "push-no-remote");
		const upstream = await config(root, `branch.${branch}.remote`);
		const remote = upstream && remotes.includes(upstream) ? upstream : remotes.includes("origin") ? "origin" : remotes[0];
		let base = null;
		try {
			const head = lines(await git(root, ["symbolic-ref", "-q", `refs/remotes/${remote}/HEAD`]));
			base = head.slice(`refs/remotes/${remote}/`.length) || null;
		} catch {
			for (const name of ["main", "master"]) {
				if (await hasRef(root, `refs/remotes/${remote}/${name}`)) {
					base = name;
					break;
				}
			}
		}
		let host = null;
		try {
			host = remoteHost(lines(await git(root, ["remote", "get-url", remote])));
		} catch {
			host = null;
		}
		return { root, branch, remote, base, host, onBase: branch === (base ?? "main") || (!base && branch === "master") };
	}

	async function readiness(at) {
		if (!gh) return "gh-missing";
		if (!at.host) return "pr-not-github";
		try {
			await gh(["auth", "status", "--hostname", at.host], { cwd: at.root });
			return "ready";
		} catch (err) {
			return err.code === "ENOENT" ? "gh-missing" : "gh-signed-out";
		}
	}

	/** `POST /git/pr/status {sessionId, repositoryId}`. */
	async function prStatus(body) {
		const at = await where(await boundRoot(body));
		return { state: await readiness(at), branch: at.branch, base: at.base, remote: at.remote, onBase: at.onBase };
	}

	/** `POST /git/pr/context`: everything on this branch that a pull request would carry, uncommitted work included. */
	async function prContext(body) {
		const at = await where(await boundRoot(body));
		const { root } = at;
		let from = "HEAD";
		if (at.base && !at.onBase) {
			try {
				from = lines(await git(root, ["merge-base", "HEAD", `refs/remotes/${at.remote}/${at.base}`]));
			} catch {
				from = "HEAD";
			}
		}
		const changes = await changesAgainst(root, from);
		const commits = from === "HEAD" ? [] : lines(await git(root, ["log", "--format=%s", "-n", String(MAX_SUBJECTS), `${from}..HEAD`])).split("\n").filter(Boolean).map((s) => s.slice(0, 200));
		let diff = "";
		for (const file of changes.files) {
			if (diff.length >= MAX_CONTEXT_DIFF) break;
			if (file.binary || SECRET_NAME.test(file.path)) continue;
			const one = await diffAgainst(root, from, file.path, { oldPath: file.oldPath, untracked: file.untracked });
			if (one.diff) diff += `${one.diff.slice(0, 4000)}\n`;
		}
		return {
			branch: at.branch, base: at.base, commits,
			files: changes.files.slice(0, MAX_CONTEXT_FILES).map((f) => ({ path: f.path, added: f.added, removed: f.removed })),
			more: changes.more + Math.max(0, changes.files.length - MAX_CONTEXT_FILES),
			diff: diff.slice(0, MAX_CONTEXT_DIFF),
		};
	}

	/** `POST /git/pr/create {sessionId, repositoryId, title, body}`: the address of the new (or existing) pull request. */
	async function prCreate(body) {
		const title = typeof body?.title === "string" ? body.title.replace(/\s+/g, " ").trim() : "";
		const text = typeof body?.body === "string" ? body.body.replace(/\r\n?/g, "\n").trim() : "";
		if (!title || title.length > MAX_TITLE || text.length > MAX_BODY || `${title}${text}`.includes("\0")) throw fail(400, "pr-title-invalid");
		const location = await boundRoot(body);
		return exclusive(location.root, async () => {
			const at = await where(location);
			const state = await readiness(at);
			if (state !== "ready") throw fail(409, state);
			if (at.onBase) throw fail(409, "pr-on-default-branch");
			const tracking = `refs/remotes/${at.remote}/${at.branch}`;
			if (!(await hasRef(at.root, tracking)) || lines(await git(at.root, ["rev-list", "--count", `${tracking}..HEAD`])) !== "0") throw fail(409, "pr-not-pushed");
			const args = ["pr", "create", `--title=${title}`, "--body-file", "-", `--head=${at.branch}`, ...(at.base ? [`--base=${at.base}`] : [])];
			try {
				const url = prUrl(await gh(args, { cwd: at.root, input: text }), at.host);
				if (!url) throw fail(409, "pr-failed");
				return { url, existing: false };
			} catch (err) {
				if (err.code === "pr-failed") throw err;
				const said = `${err.stderrText ?? ""}\n${err.stdoutText ?? ""}`;
				const existing = /already exists/i.test(said) ? prUrl(said, at.host) : null;
				if (existing) return { url: existing, existing: true };
				if (/no commits between/i.test(said)) throw fail(409, "pr-no-commits");
				if (/auth login|authentication|HTTP 401|bad credentials/i.test(said)) throw fail(409, "gh-signed-out");
				if (/known GitHub host|not a git repository|no git remotes/i.test(said)) throw fail(409, "pr-not-github");
				if (/could not resolve host|error connecting|dial tcp|timeout|timed out|connection (?:refused|reset)/i.test(said) || err.killed) throw fail(409, "pr-network");
				throw fail(409, "pr-failed");
			}
		});
	}

	return { prStatus, prContext, prCreate };
}
