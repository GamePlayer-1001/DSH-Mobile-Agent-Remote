/**
 * Personal secrets on the computer (D88, the T-209 default list), as far as code search (T-223) needs them.
 *
 * T-209: the list applies to browsing, download, preview, search and transfer from the phone, on top of the D55
 * protected folders (lib/protected-paths.js `protectedRoots` includes it; `isProtectedPath` also refuses the names). Two kinds of rule:
 *   - folders and files in the home folder: `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.config/gcloud`,
 *     `~/.kube`, `~/.docker/config.json`, `~/.netrc`, `~/.git-credentials`, `~/Library/Keychains`. They are handed
 *     to `isProtectedPath` as extra roots, so the same real-path and `(dev, ino)` checks apply to them.
 *   - names anywhere: `.env`, `.env.*`, private keys (`id_*`, `*.pem`, `*.key`, `*.p12`).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { protectedRoots, realPathOf } from "./protected-paths.js";


export const SECRET_HOME_ENTRIES = Object.freeze([".ssh", ".ssh/config", ".gnupg", ".aws", ".azure", ".config/gcloud", ".kube", ".docker/config.json", ".netrc", ".git-credentials", "Library/Keychains"]);

/** ripgrep globs that leave the secret names out (`--glob '!…'`, case-insensitive with `--glob-case-insensitive`). */
export const SECRET_NAME_GLOBS = Object.freeze([".env", ".env.*", "id_*", "*.pem", "*.key", "*.p12"]);

const caseInsensitive = process.platform === "darwin" || process.platform === "win32";

/**
 * T-209: the computer's switch for the personal-secret rules (default on). The plugin sets it from its config
 * (`protectPersonalSecrets: false` turns the rules off); `DSH_MOBILE_PERSONAL_SECRETS=off` does the same for a test or
 * a headless run. Only someone at the computer can change either: nothing on the phone's API writes them.
 */
let personalSecretsOn = true;
export function setPersonalSecretsProtected(on) {
	personalSecretsOn = on !== false;
}
export function personalSecretsProtected() {
	return personalSecretsOn && !/^(off|0|false)$/i.test(process.env.DSH_MOBILE_PERSONAL_SECRETS ?? "");
}

/** True for a file name on the secret list (`.env`, `.env.local`, `id_ed25519`, `server.pem`, `a.key`, `b.p12`). */
export function isSecretName(name) {
	if (typeof name !== "string" || name === "") return true;
	if (!personalSecretsProtected()) return false;
	const n = caseInsensitive ? name.toLowerCase() : name;
	// T-204: Windows opens `.env` for `.env::$DATA`, `.env:x` (a stream of it), `.env.` and `.env ` (trailing dots and
	// spaces dropped). Checked on every platform: on the others such a name is only refused, never let through.
	return [n, windowsBaseName(n)].some((v) => v === ".env" || v.startsWith(".env.") || v.startsWith("id_") || v.endsWith(".pem") || v.endsWith(".key") || v.endsWith(".p12"));
}

/** The file a Windows name opens: before any `:stream[:type]`, without trailing dots and spaces. */
export function windowsBaseName(name) {
	const colon = name.indexOf(":");
	return (colon === -1 ? name : name.slice(0, colon)).replace(/[. ]+$/, "");
}

/** True when any part of a relative path (`a/.env/b`, `keys/id_rsa`) is a secret name. */
export function hasSecretPart(rel) {
	return String(rel).split(/[\\/]+/).filter(Boolean).some(isSecretName);
}

/** The home-folder secret entries, real paths (entries that can't be resolved are left as spelled). */
export function secretRoots(home = homedir()) {
	if (!personalSecretsProtected()) return [];
	return SECRET_HOME_ENTRIES.map((e) => {
		try {
			return realPathOf(join(home, e));
		} catch {
			return join(home, e);
		}
	});
}

/** D55 protected folders (first, as `protectedFileIds` expects) plus the home-folder secrets. */
export function searchProtectedRoots(env = process.env, home = homedir()) {
	return protectedRoots(env, home); // T-209: the secret folders are part of the default roots now
}

/** The refusal text for a protected path (the code stays `path-protected`; the phone shows it as protected, T-209). */
export const PROTECTED_PATH_MESSAGE =
	"这里存放密钥或隐私凭据（DSH、插件或电脑上的个人密钥），受保护，不能从手机访问；可在电脑的插件设置里关闭「保护个人密钥」 / protected: this holds keys or credentials (DSH's, the plugin's or personal ones on this computer) and cannot be opened from the phone; it can be turned off in the plugin settings on the computer (protectPersonalSecrets)";
