/**
 * T-230 (D86, D87): the quotas Cockpit Tools already keeps on this computer, relayed as they are and labelled
 * "from Cockpit Tools". Cockpit Tools (github.com/jlcodes99/cockpit-tools, a third-party desktop app the user chose to
 * run) keeps several accounts per tool and their last read quota. We only read what it already has:
 *
 *   cockpit-cli account list <platform> --json          → [{ id, email?, name?, plan?, tags }]
 *   cockpit-cli account quota <platform> <id> --json    → { platform, accountId, quota: { status, updatedAt?, data } }
 *   (src-tauri/src/modules/automation/{mod,accounts,quotas}.rs at commit 91381e18, release 1.5.9; README "cockpit-cli")
 *
 * `cockpit-cli` is the command-line tool its desktop app ships (installed onto PATH from its Settings → About); it asks
 * the running desktop app over its own local channel. Never `--refresh` (that would make Cockpit ask the vendors).
 * The one other command we may run is, under D100 (amends D36) and only for the phone's confirmed request:
 *
 *   cockpit-cli account switch <platform> <id>          (no shell; the id must be in the list just read; timeout)
 *
 * and only while the computer's own setting `quota.accountSwitch` is on, the agent has no running turn here, and there
 * are at least 2 accounts for that platform (`switchCockpitAccount`). No other command, ever: we never sign in, store or
 * manage an account, and the phone only ever names an account id. The account files themselves are not read: Cockpit encrypts each one whole, tokens and quota together, so reading them would mean decrypting the
 * user's credentials.
 *
 * Unverified (no Cockpit Tools on the development Mac): the output on a real install, Claude's `resetAt` type, and
 * releases before 1.5.x (which had no `account quota`). Anything unexpected reads as "nothing to show". The account id
 * is used for the call only; a row's id is a hash, so the state file never holds an account name. Rows never alert.
 */
import { createHash } from "node:crypto";
import { isoTime, runJson, runOk } from "./run-json.js";

/** Cockpit platform ids we can show as windows, and their titles. Others have no percentage to show. */
export const COCKPIT_PLATFORMS = Object.freeze({
	antigravity: "Antigravity",
	codex: "Codex",
	claude_manager: "Claude",
	"github-copilot": "GitHub Copilot",
	windsurf: "Windsurf",
	kiro: "Kiro",
	qoder: "Qoder",
	gemini_desktop: "Gemini",
	zcode: "ZCode",
});
export const MAX_ACCOUNTS = 16;
const MAX_WINDOWS = 8;
const ID_RE = /^[\w.@:+][\w.@:+-]{0,199}$/;

/** The Agent Hub agents whose turns a switch of that platform's account would change under. Others: any turn blocks it. */
export const COCKPIT_HUB_AGENTS = Object.freeze({ codex: ["codex-acp"], claude_manager: ["claude-acp"], antigravity: ["antigravity-acp"], gemini_desktop: ["gemini", "gemini-acp"] });

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v, n = 60) => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, n) : null);

function win(label, remaining, resetAt) {
	const r = num(remaining);
	if (!label || r === null || r < 0 || r > 100) return null;
	const remainingPercent = Math.round(r * 10) / 10;
	const reset = isoTime(resetAt);
	return { window: label, remainingPercent, ...(reset ? { resetAt: reset } : {}), ...(remainingPercent <= 0 ? { limited: true } : {}) };
}
const used = (label, w) => (isObj(w) && num(w.usedPercent) !== null ? win(label, 100 - w.usedPercent, w.resetAt) : null);
const ratio = (label, usedN, total, resetAt) => (num(total) > 0 && num(usedN) !== null ? win(label, ((total - usedN) / total) * 100, resetAt) : null);
const minutesLabel = (m, fallback) => (num(m) === 300 ? "5h" : num(m) === 10_080 ? "weekly" : fallback);

/** One platform's `quota.data` → windows (labels as Cockpit names them). Pure. */
export function cockpitWindows(platform, data) {
	if (!isObj(data)) return [];
	const out = [];
	switch (platform) {
		case "antigravity":
			for (const m of Array.isArray(data.models) ? data.models : []) if (isObj(m)) out.push(win(text(m.display_name) ?? text(m.name), m.percentage, m.reset_time));
			break;
		case "codex":
			if (isObj(data.hourly)) out.push(win(minutesLabel(data.hourly.windowMinutes, "5h"), data.hourly.remainingPercent, data.hourly.resetAt));
			if (isObj(data.weekly)) out.push(win(minutesLabel(data.weekly.windowMinutes, "weekly"), data.weekly.remainingPercent, data.weekly.resetAt));
			break;
		case "claude_manager":
			out.push(used("5h", data.fiveHour), used("weekly", data.sevenDay), used("Sonnet · weekly", data.sevenDaySonnet));
			break;
		case "gemini_desktop":
			out.push(used("5h", data.fiveHour), used("weekly", data.weekly));
			break;
		case "github-copilot":
		case "windsurf":
			for (const [k, w] of Object.entries(isObj(data.windows) ? data.windows : {})) {
				if (isObj(w) && w.unlimited !== true) out.push(win(k.replace(/_/g, " "), w.remainingPercent, data.resetDate));
			}
			break;
		case "kiro":
			if (isObj(data.credits)) out.push(ratio("credits", data.credits.used, data.credits.total, data.resetAt));
			break;
		case "qoder":
			if (isObj(data.credits)) out.push(num(data.credits.usedPercent) !== null ? win("credits", 100 - data.credits.usedPercent) : ratio("credits", data.credits.used, data.credits.total));
			break;
		case "zcode":
			out.push(ratio("quota", data.used, data.total, data.resetAt));
			break;
		default:
	}
	const seen = new Set();
	return out.filter((w) => w && !seen.has(w.window) && seen.add(w.window)).slice(0, MAX_WINDOWS);
}

/** `me@example.com` → `m***@example.com`; a name → its first character and `***`. Shown on the phone instead of the address. */
export function maskIdentity(value) {
	const v = text(value, 80);
	if (!v) return null;
	const at = v.lastIndexOf("@");
	if (at > 0) return `${v[0]}***${v.slice(at)}`;
	return `${[...v][0]}***`;
}

/** The plan name and a masked email (or name), e.g. `Plus · m***@example.com`. Null when there is neither. */
export function accountLabel(account) {
	const parts = [text(account?.plan, 40), maskIdentity(account?.email) ?? maskIdentity(account?.name)].filter(Boolean);
	return parts.length ? parts.join(" · ") : null;
}

/** Whether Cockpit's list marks this account as the one in use (field names unverified: any of these being `true`). */
const isCurrent = (a) => a?.current === true || a?.isCurrent === true || a?.active === true || a?.is_current === true;

/** One account's `account quota` answer → a usage-page source, or null. Pure. */
export function cockpitSource(platform, account, answer) {
	const q = answer?.quota;
	if (!isObj(q) || (q.status !== "available" && q.status !== "stale")) return null;
	const windows = cockpitWindows(platform, q.data);
	if (windows.length === 0) return null;
	const who = text(account?.email, 80) ?? text(account?.name, 60);
	const key = createHash("sha256").update(`${platform}\0${String(account?.id ?? "")}`).digest("hex").slice(0, 12);
	const plan = text(account?.plan, 40);
	const at = isoTime(q.updatedAt);
	const label = accountLabel(account);
	return {
		id: `cockpit-${key}`, title: [COCKPIT_PLATFORMS[platform], who].filter(Boolean).join(" · "), kind: "quota", from: "cockpit", windows,
		...(plan ? { plan } : {}), ...(q.status === "stale" ? { stale: true } : {}), ...(at ? { updatedAt: at } : {}),
		// T-258: what the phone needs to offer a switch; taken out again unless the computer's setting is on (service.js).
		account: { platform, id: String(account?.id ?? ""), ...(label ? { label } : {}), ...(isCurrent(account) ? { current: true } : {}) },
	};
}

/**
 * Ask this computer's Cockpit Tools once (through `cockpit-cli`, found by the caller). Sources or null; never rejects.
 * @param {{ command:string, run?:(cmd:string, args:string[]) => Promise<any> }} o
 */
export async function readCockpitQuotas({ command, run = (c, a) => runJson(c, a) } = {}) {
	if (!command) return null;
	const out = [];
	let accounts = 0;
	for (const platform of Object.keys(COCKPIT_PLATFORMS)) {
		if (accounts >= MAX_ACCOUNTS) break;
		const list = await run(command, ["account", "list", platform, "--json"]);
		if (!Array.isArray(list)) continue;
		const first = out.length;
		const valid = validAccounts(list).length;
		for (const a of list) {
			if (accounts >= MAX_ACCOUNTS) break;
			if (!isObj(a) || typeof a.id !== "string" || !ID_RE.test(a.id)) continue;
			accounts++;
			const s = cockpitSource(platform, a, await run(command, ["account", "quota", platform, a.id, "--json"]));
			if (s) out.push(s);
		}
		// T-258 rule 1: only a platform that has at least 2 accounts offers a switch.
		if (valid < 2) for (const s of out.slice(first)) delete s.account;
	}
	return out.length ? out : null;
}

/** The list's rows with a usable id. */
const validAccounts = (list) => (Array.isArray(list) ? list.filter((a) => isObj(a) && typeof a.id === "string" && ID_RE.test(a.id)) : []);

/** Whether an Agent Hub turn that a switch of `platform`'s account would change under is running now. Unknown agent: any turn. */
export function cockpitAgentBusy(hub, platform) {
	if (hub?.discussionBusy?.() === true) return true;
	// T-316: a config-folder account ("dir:<agent>", lib/quota/account-dirs.js) is that one agent's.
	const ids = COCKPIT_HUB_AGENTS[platform] ?? (typeof platform === "string" && platform.startsWith("dir:") ? [platform.slice(4)] : undefined);
	const sessions = hub?.sessions;
	if (!sessions || typeof sessions.values !== "function") return false;
	for (const s of sessions.values()) if (s?.turnRunning === true && (!ids || ids.includes(s.agentId))) return true;
	return false;
}

/**
 * T-258 (D100): switch `platform`'s account in Cockpit Tools, the one command besides the two reads. The id must be in
 * `account list` as just read, which also needs 2 or more accounts. Resolves `{ ok:true, to, from? }` (labels, never
 * ids) or `{ ok:false, code }` with code `no-cockpit` | `unknown-platform` | `unknown-account` | `not-switchable` |
 * `already-current` | `switch-failed`. Never rejects. The caller checks the setting and the running turns first.
 * @param {{ command:string, platform:string, id:string, run?:Function, runSwitch?:Function }} o
 */
export async function switchCockpitAccount({ command, platform, id, beforeSwitch, run = (c, a) => runJson(c, a), runSwitch = (c, a) => runOk(c, a) } = {}) {
	if (!command) return { ok: false, code: "no-cockpit" };
	if (!Object.hasOwn(COCKPIT_PLATFORMS, platform)) return { ok: false, code: "unknown-platform" };
	if (typeof id !== "string" || !ID_RE.test(id)) return { ok: false, code: "unknown-account" };
	const accounts = validAccounts(await run(command, ["account", "list", platform, "--json"]));
	const target = accounts.find((a) => a.id === id);
	if (!target) return { ok: false, code: "unknown-account" };
	if (accounts.length < 2) return { ok: false, code: "not-switchable" };
	if (isCurrent(target)) return { ok: false, code: "already-current" };
	const refused = beforeSwitch?.();
	if (refused) return { ok: false, code: refused };
	const from = accounts.find(isCurrent);
	if (!(await runSwitch(command, ["account", "switch", platform, target.id]))) return { ok: false, code: "switch-failed" };
	return { ok: true, to: accountLabel(target), ...(from ? { from: accountLabel(from) } : {}) };
}
