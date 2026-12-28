/**
 * Pull-request status of a session's branch (T-191, D80/D81). Read on this computer with GitHub's own CLI, `gh`, signed
 * in with the computer's own login: the plugin never reads, stores or forwards a GitHub token (D79), and the phone
 * only ever receives the status below.
 *
 *   - **Read only.** The one command run is `gh pr view --json <fields>`: no merge, comment, approve or anything else.
 *   - **Authorised folders only.** A session's folder must be inside a workspace the user authorised (the same gate
 *     as the Git views, lib/git-read-service.js); `gh` runs in that repository's root with a 10 s timeout.
 *   - **Inert repository.** `gh` itself is found on PATH by absolute folders only (lib/git-safe.js); the Git it calls
 *     gets fsmonitor and hooks turned off through the environment, and GIT_* / GH_REPO from outside are dropped.
 *   - **Shared cache.** One answer per (repository, branch) for 50 s, and one `gh` at a time per key, so the detail
 *     page's 60 s refresh on several phones runs `gh` about once a minute; at most 3 `gh` processes at once.
 *   - **Fixed states:** `pr`, `no_pr`, `no_branch` (detached HEAD), `not_git`, `not_github`, `gh_missing`,
 *     `gh_unauthenticated`, `timeout`, `gh_failed`, `not_authorized`, `session-not-found`.
 *   - **Never text from the pull request but its title:** comments are counted, review and comment bodies dropped.
 */
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { NO_HOOKS, gitEnv, resolveGit } from "./git-safe.js";
import { runGit } from "./acp/shared-git.js";

export const PR_FIELDS = "number,title,state,isDraft,url,headRefName,baseRefName,mergeable,mergeStateStatus,reviewDecision,"
	+ "statusCheckRollup,latestReviews,reviewRequests,comments,author,createdAt,updatedAt";
export const PR_TTL_MS = 50_000;
export const PR_TIMEOUT_MS = 10_000;
export const PR_MAX_PROCESSES = 3;
export const PR_MAX_BATCH = 60;
/** A "check again" newer than this answers from the cache: a button pressed on several phones runs `gh` once. */
export const PR_MIN_FRESH_MS = 5_000;

const failure = (state) => Object.assign(new Error(state), { prState: state });
const clamp = (value, max) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max) : null);
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_.\-/[\]]{0,79}$/;
const login = (value) => (typeof value === "string" && LOGIN.test(value) ? value : null);
const iso = (value) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null);
const pick = (value, allowed) => (typeof value === "string" && allowed.includes(value.toUpperCase()) ? value.toLowerCase() : null);

/** The environment `gh` runs with: no ambient Git settings, Git made inert, no prompts, pager, colour or update notice. */
export function ghEnv(base = process.env) {
	const env = gitEnv(base);
	delete env.GH_REPO; // the repository is the session's, never one named from outside
	return {
		...env,
		GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: "false",
		GIT_CONFIG_KEY_1: "core.hooksPath", GIT_CONFIG_VALUE_1: NO_HOOKS,
		GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_SPINNER_DISABLED: "1", GH_PAGER: "cat", PAGER: "cat",
		NO_COLOR: "1", CLICOLOR: "0",
	};
}

/** Which fixed state a failed `gh pr view` means. */
export function classifyGhError(err) {
	if (err?.code === "ENOENT") return "gh_missing";
	if (err?.killed || err?.signal === "SIGTERM" || err?.code === "ETIMEDOUT") return "timeout";
	const text = `${err?.stderr ?? ""}\n${err?.message ?? ""}`;
	if (/no (?:open )?pull requests? found/i.test(text)) return "no_pr";
	if (err?.code === 4 || /gh auth login|not logged in|authentication required|HTTP 401|bad credentials/i.test(text)) return "gh_unauthenticated";
	if (/none of the git remotes|no git remotes|unable to determine base repository|not a git repository/i.test(text)) return "not_github";
	return "gh_failed";
}

const CHECK_PASS = ["SUCCESS"];
const CHECK_FAIL = ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"];
const CHECK_SKIP = ["SKIPPED"];
const CHECK_NEUTRAL = ["NEUTRAL"];

/** One entry of `statusCheckRollup` (a CheckRun or a StatusContext) → `{name, result, seconds}`. */
export function normalizeCheck(raw) {
	if (!raw || typeof raw !== "object") return null;
	const name = clamp(raw.name ?? raw.context, 120);
	if (!name) return null;
	const outcome = String(raw.conclusion || raw.state || "").toUpperCase();
	const done = raw.status === undefined || String(raw.status).toUpperCase() === "COMPLETED";
	let result = "pending";
	if (done && CHECK_PASS.includes(outcome)) result = "pass";
	else if (done && CHECK_FAIL.includes(outcome)) result = "fail";
	else if (done && CHECK_SKIP.includes(outcome)) result = "skipped";
	else if (done && CHECK_NEUTRAL.includes(outcome)) result = "neutral";
	const started = Date.parse(raw.startedAt ?? "");
	const ended = Date.parse(raw.completedAt ?? "");
	const seconds = result !== "pending" && started > 0 && ended >= started ? Math.round((ended - started) / 1000) : null;
	return { name, result, ...(seconds !== null ? { seconds } : {}) };
}

const VERDICT = { APPROVED: "approved", CHANGES_REQUESTED: "changes", COMMENTED: "commented", DISMISSED: "dismissed" };

/** The chip's one word: `merged`, `closed`, `failing`, `changes`, `review`, `pending` or `ok`. */
export function summaryOf(pr) {
	if (pr.state === "merged") return "merged";
	if (pr.state === "closed") return "closed";
	if (pr.checks.some((c) => c.result === "fail")) return "failing";
	if (pr.reviewDecision === "changes_requested") return "changes";
	if (pr.reviewDecision === "review_required") return "review";
	if (pr.checks.some((c) => c.result === "pending")) return "pending";
	return "ok";
}

/** `gh pr view --json` output → the fields the phone gets. Anything unexpected is dropped, never passed through. */
export function normalizePr(json) {
	if (!json || typeof json !== "object" || !Number.isSafeInteger(json.number) || json.number <= 0) throw failure("gh_failed");
	const url = typeof json.url === "string" && /^https:\/\/[^\s]+$/.test(json.url) && json.url.length <= 500 ? json.url : null;
	const checks = (Array.isArray(json.statusCheckRollup) ? json.statusCheckRollup : []).map(normalizeCheck).filter(Boolean).slice(0, 50);
	const reviews = [];
	for (const r of Array.isArray(json.latestReviews) ? json.latestReviews : []) {
		const who = login(r?.author?.login);
		const verdict = VERDICT[String(r?.state ?? "").toUpperCase()];
		if (who && verdict && !reviews.some((x) => x.login === who)) reviews.push({ login: who, verdict });
	}
	for (const r of Array.isArray(json.reviewRequests) ? json.reviewRequests : []) {
		const who = login(r?.login ?? r?.slug ?? r?.name);
		if (who && !reviews.some((x) => x.login === who)) reviews.push({ login: who, verdict: "requested" });
	}
	const pr = {
		number: json.number,
		title: clamp(json.title, 300) ?? "",
		state: pick(json.state, ["OPEN", "CLOSED", "MERGED"]) ?? "open",
		isDraft: json.isDraft === true,
		url,
		head: clamp(json.headRefName, 200),
		base: clamp(json.baseRefName, 200),
		mergeable: json.mergeable === "MERGEABLE" ? true : json.mergeable === "CONFLICTING" ? false : null,
		mergeState: pick(json.mergeStateStatus, ["CLEAN", "BLOCKED", "BEHIND", "DIRTY", "DRAFT", "UNSTABLE", "HAS_HOOKS", "UNKNOWN"]),
		reviewDecision: pick(json.reviewDecision, ["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]),
		checks,
		reviews: reviews.slice(0, 20),
		comments: Array.isArray(json.comments) ? json.comments.length : 0,
		author: login(json.author?.login),
		createdAt: iso(json.createdAt),
		updatedAt: iso(json.updatedAt),
	};
	return { ...pr, summary: summaryOf(pr) };
}

/** What the list's chip needs, and nothing more. */
export const chipOf = (result) => (result.state === "pr"
	? { ...result, pr: { number: result.pr.number, title: result.pr.title, state: result.pr.state, isDraft: result.pr.isDraft, summary: result.pr.summary } }
	: result);

const inside = (child, parent) => {
	const path = relative(resolve(parent), resolve(child));
	return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
};

function defaultRunGh(gh, cwd, args, timeoutMs) {
	return new Promise((done, fail) => {
		execFile(gh, args, { cwd, env: ghEnv(), timeout: timeoutMs, killSignal: "SIGTERM", maxBuffer: 2 * 1024 * 1024, windowsHide: true },
			(err, stdout, stderr) => (err ? fail(Object.assign(err, { stderr: String(stderr ?? "") })) : done(String(stdout))));
	});
}

/**
 * @param {object} opts
 * @param {() => string[]} opts.workspaces  the authorised workspace folders
 * @param {(id: string) => string | null} opts.sessionCwd  the folder this computer knows for a session (DSH sessions)
 */
export function createPrStatus({
	workspaces, sessionCwd, git = runGit, runGh = defaultRunGh, findGh = () => resolveGit({ name: "gh" }),
	now = () => Date.now(), ttlMs = PR_TTL_MS, timeoutMs = PR_TIMEOUT_MS, maxProcesses = PR_MAX_PROCESSES,
} = {}) {
	const cache = new Map(); // `${root}\0${branch}` → { at, promise }
	let running = 0;
	const queue = [];
	const limited = async (fn) => {
		if (running >= maxProcesses) await new Promise((go) => queue.push(go)); // the slot is handed over, not re-counted
		else running++;
		try { return await fn(); } finally {
			const next = queue.shift();
			if (next) next(); else running--;
		}
	};

	async function authorize(cwd) {
		if (typeof cwd !== "string" || !cwd || !isAbsolute(cwd) || cwd.includes("\0")) throw failure("not_authorized");
		let canonical;
		try { canonical = await realpath(cwd); } catch { throw failure("not_authorized"); }
		const roots = await Promise.all((workspaces() ?? []).filter((p) => typeof p === "string" && p).map((p) => realpath(p).catch(() => null)));
		if (!roots.some((p) => p && inside(canonical, p))) throw failure("not_authorized");
		return { canonical, roots };
	}

	async function repoOf(cwd) {
		const { canonical, roots } = await authorize(cwd);
		let root;
		try { root = await realpath((await git(canonical, ["rev-parse", "--show-toplevel"])).trim()); } catch { throw failure("not_git"); }
		if (!roots.some((p) => p && inside(root, p))) throw failure("not_authorized");
		let branch = null;
		try { branch = (await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim() || null; } catch { /* detached */ }
		return { root, branch };
	}

	async function readPr(root) {
		const gh = findGh();
		if (!gh) throw failure("gh_missing");
		let out;
		try { out = await limited(() => runGh(gh, root, ["pr", "view", "--json", PR_FIELDS], timeoutMs)); }
		catch (err) { throw failure(classifyGhError(err)); }
		let json;
		try { json = JSON.parse(out); } catch { throw failure("gh_failed"); }
		return normalizePr(json);
	}

	/** The status for one folder: `{state, branch?, checkedAt, pr?}`. Never throws. */
	async function forCwd(cwd, { fresh = false } = {}) {
		let repo;
		try { repo = await repoOf(cwd); } catch (err) { return { state: err?.prState ?? "gh_failed", checkedAt: now() }; }
		if (!repo.branch) return { state: "no_branch", checkedAt: now() };
		const key = `${repo.root}\0${repo.branch}`;
		const hit = cache.get(key);
		const age = hit ? now() - hit.at : Infinity;
		if (hit && (age < (fresh ? PR_MIN_FRESH_MS : ttlMs))) return hit.promise;
		const at = now();
		const promise = readPr(repo.root).then(
			(pr) => ({ state: "pr", branch: repo.branch, checkedAt: at, pr }),
			(err) => ({ state: err?.prState ?? "gh_failed", branch: repo.branch, checkedAt: at }),
		);
		cache.delete(key);
		cache.set(key, { at, promise });
		while (cache.size > 200) cache.delete(cache.keys().next().value);
		return promise;
	}

	/** A session: the folder this computer knows for it first, else the folder the phone listed it with (agent sessions). */
	function forSession(id, cwd, opts) {
		if (typeof id !== "string" || !id || id.length > 300) return Promise.resolve({ state: "session-not-found", checkedAt: now() });
		const known = sessionCwd(id);
		return forCwd(known ?? cwd, opts);
	}

	return {
		forSession,
		async batch(items, opts) {
			const list = (Array.isArray(items) ? items : []).slice(0, PR_MAX_BATCH);
			const results = {};
			await Promise.all(list.map(async (item) => {
				if (typeof item?.id !== "string") return;
				results[item.id] = chipOf(await forSession(item.id, item.cwd, opts));
			}));
			return results;
		},
		clear() { cache.clear(); },
	};
}
