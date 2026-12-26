/**
 * T-230: run one of the user's own programs once and read the JSON it prints (MiniMax `mmx`, Cockpit Tools'
 * `cockpit-cli`). stdin closed, stderr ignored, stdout capped, killed after `timeoutMs`. Resolves to the parsed JSON or
 * null (not installed, non-zero exit, timeout, not JSON); never rejects.
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";

export const RUN_TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 1 << 20;

export async function runJson(command, args, o) {
	const r = await runJsonOr(command, args, o);
	return r?.unavailable ? null : r;
}

/**
 * T-387: why a quota reader could not read, carried to `GET /api/quota/agents` (lib/quota/service.js) and shown as one
 * short line on the phone. Reasons: not-found, not-signed-in, api-key-login, too-old, timeout, not-supported, failed.
 */
export const UNAVAILABLE_REASONS = Object.freeze(["not-found", "not-signed-in", "api-key-login", "too-old", "timeout", "not-supported", "no-data", "failed"]);
/** `detail` (optional, short, no account data) goes to the computer's log only: what the program did answer. */
export const unavailable = (reason, detail) => Object.freeze({ unavailable: UNAVAILABLE_REASONS.includes(reason) ? reason : "failed", ...(typeof detail === "string" && detail ? { detail: detail.slice(0, 200) } : {}) });

/** runJson, but a failure says why: `{ unavailable: "not-found" | "timeout" | "failed" }`. */
export async function runJsonOr(command, args, o) {
	const r = await runOutput(command, args, o);
	if (r.unavailable) return r;
	try {
		return JSON.parse(r.out.trim());
	} catch {
		return unavailable("failed");
	}
}

/**
 * The same run, its output as text (null: it failed).
 * @param {{ spawnImpl?:typeof spawn, timeoutMs?:number, env?:object, cwd?:string }} [o]
 */
export async function runText(command, args, o) {
	const r = await runOutput(command, args, o);
	return r.unavailable ? null : r.out;
}

/** The run → `{ out }`, or `{ unavailable: "not-found" | "timeout" | "failed" }` (T-387). Never rejects. */
export function runOutput(command, args, { spawnImpl = spawn, timeoutMs = RUN_TIMEOUT_MS, env = process.env, cwd = homedir() } = {}) {
	return new Promise((resolve) => {
		let child;
		let out = "";
		let done = false;
		const finish = (value) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try { child?.kill("SIGTERM"); } catch { /* gone */ }
			resolve(value);
		};
		const timer = setTimeout(() => finish(unavailable("timeout")), timeoutMs);
		timer.unref?.();
		try {
			child = spawnImpl(command, [...args], { stdio: ["ignore", "pipe", "ignore"], env, cwd, windowsHide: true });
		} catch (err) {
			finish(unavailable(err?.code === "ENOENT" ? "not-found" : "failed"));
			return;
		}
		child.on?.("error", (err) => finish(unavailable(err?.code === "ENOENT" ? "not-found" : "failed")));
		child.stdout?.setEncoding?.("utf8");
		child.stdout?.on?.("data", (d) => {
			out += d;
			if (out.length > MAX_OUTPUT) finish(unavailable("failed"));
		});
		child.on?.("close", (code) => {
			finish(code === 0 ? { out } : unavailable("failed"));
		});
	});
}

/**
 * T-258 (D100): run one program that prints nothing we need and say whether it exited 0 (the Cockpit `account switch`).
 * Same bounds as `runJson` (stdin closed, output ignored, killed after `timeoutMs`); never rejects.
 * @param {{ spawnImpl?:typeof spawn, timeoutMs?:number, env?:object, cwd?:string }} [o]
 */
export function runOk(command, args, { spawnImpl = spawn, timeoutMs = RUN_TIMEOUT_MS, env = process.env, cwd = homedir() } = {}) {
	return new Promise((resolve) => {
		let child;
		let done = false;
		const finish = (value) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try { child?.kill("SIGTERM"); } catch { /* gone */ }
			resolve(value);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		timer.unref?.();
		try {
			child = spawnImpl(command, [...args], { stdio: ["ignore", "ignore", "ignore"], env, cwd, windowsHide: true });
		} catch {
			finish(false);
			return;
		}
		child.on?.("error", () => finish(false));
		child.on?.("close", (code) => finish(code === 0));
	});
}

/** Seconds, milliseconds or an ISO string → ISO, or undefined. */
export function isoTime(v) {
	if (typeof v === "number" && Number.isFinite(v) && v > 0) return new Date(v < 1e12 ? v * 1000 : v).toISOString();
	if (typeof v === "string" && v.trim() !== "") {
		if (/^\d+$/.test(v.trim())) return isoTime(Number(v.trim()));
		const ms = Date.parse(v);
		return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
	}
	return undefined;
}
