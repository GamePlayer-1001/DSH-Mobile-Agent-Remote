/**
 * Folders the phone's file routes must never read, list or write (T-62, finding E11).
 *
 * `/files`, `/directories` and the git preview let a paired phone look at the PC; that is the
 * feature. But the DSH home (default `~/.dsh`, or `$DSH_HOME`) holds DSH's own keys
 * (`.credentials.yaml`, `.env`) and this plugin's state (`mobile-remote/`: the access token, the
 * relay private key, the memory database and archive, reminders, persona cards, prefs).
 *
 * T-62 fix: names are not identities. One folder has many spellings (`/System/Volumes/Data/Users/…`
 * on macOS, an NFD-decomposed "José", a Windows 8.3 short name, a symlink, `..`), so the check is
 * done on file identity, `(dev, ino)`:
 *   - `isProtectedPath(path)`: the real path of the target, or of its nearest existing parent,
 *     and every folder above it, compared by `(dev, ino)` with the protected folders. A string
 *     prefix check runs first as a fast path.
 *   - `isProtectedFile(stat)`: after opening, the opened file's `(dev, ino)` compared with every
 *     file inside the protected folders. That catches hard links and `/dev/fd/N`, and checks what
 *     was actually opened, so there is no check-then-open race.
 *   - `/dev` and `/proc` are refused outright (they name open files and processes), in any case
 *     spelling and through links (A-03: `/DEV/fd/N` is `/dev/fd/N` on a case-insensitive disk).
 *   - A path whose real path can't be worked out (a symlink chain longer than PATH_MAX, a loop) is
 *     treated as protected: fail closed (A-05).
 *   - A file with more than one name (`nlink > 1`) is compared with every file in the DSH home, not
 *     just the keys (A-04), and `isStillAt(target, st)` checks after opening that the name still
 *     leads to the opened file outside the protected folders, which closes the check-then-open race
 *     through a swapped symlink (A-08).
 */
import { lstatSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { mobileRemoteStateDir } from "./auto-config.js";
import { isSecretName, personalSecretsProtected, secretRoots } from "./secret-paths.js";

const caseInsensitive = process.platform === "darwin" || process.platform === "win32";
const norm = (p) => (caseInsensitive ? p.normalize("NFC").toLowerCase() : p.normalize("NFC"));
const idOf = (st) => `${st.dev}:${st.ino}`;

/**
 * Resolve symlinks; for a missing path, resolve the nearest existing parent and re-append.
 * Only "does not exist" (ENOENT, ENOTDIR) moves on to the parent. Any other error (ENAMETOOLONG
 * from an over-long symlink chain, ELOOP, EACCES) throws a `path-unresolvable` error: guessing the
 * real path from the spelling is exactly how the A-05 chain reached the DSH home.
 */
export function realPathOf(path) {
	let current = resolve(path);
	const rest = [];
	for (;;) {
		try {
			return join(realpathSync(current), ...rest.reverse());
		} catch (err) {
			if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
				throw Object.assign(new Error("path-unresolvable"), { code: "path-unresolvable", cause: err?.code });
			}
			const parent = dirname(current);
			if (parent === current) return resolve(path);
			rest.push(current.slice(parent.length).replace(/^[\\/]+/, ""));
			current = parent;
		}
	}
}

/**
 * The protected folders: the DSH home and this plugin's state directory (inside it by default; always the first two,
 * `protectedFileIds` relies on that), then the personal secret folders and files in the home folder (T-209, D88:
 * `~/.ssh`, `~/.aws`, ...; lib/secret-paths.js) unless the computer's setting turned them off.
 */
export function protectedRoots(env = process.env, home = homedir()) {
	const dshHome = typeof env.DSH_HOME === "string" && env.DSH_HOME.trim() !== "" ? env.DSH_HOME : join(home, ".dsh");
	return [dshHome, mobileRemoteStateDir(env, home)].map((root) => realPathOf(root)).concat(secretRoots(home));
}

/** The last name of a path, whichever separator spelling it uses (`C:\\Users\\me\\.ssh\\id_rsa` on a Mac too). */
const lastName = (p) => String(p).split(/[\\/]+/).filter(Boolean).pop() ?? "";
const slashed = (p) => norm(String(p)).replace(/\\/g, "/").replace(/\/+$/, "");

/**
 * T-209: a file named like a personal secret (`.env`, `.env.*`, `id_*`, `*.pem`, `*.key`, `*.p12`), anywhere. The name
 * is checked as spelled and after resolving links (a harmless-looking link to `id_rsa`, or a link called `.env`), with
 * both separators. A folder is never refused by its name (a project folder called `id_tools` is fine; its files are
 * checked one by one); a path that does not exist yet (an upload target) is judged by its name alone.
 */
function hasSecretName(spelled, real) {
	if (!personalSecretsProtected()) return false;
	if (![lastName(spelled), lastName(real)].some((n) => isSecretName(n))) return false;
	try {
		return !statSync(real).isDirectory();
	} catch {
		return true;
	}
}

/** The personal-secret roots again, spelled lexically with `/` (so `~/.ssh\\id_rsa` is refused where `\\` is no separator). */
function lexicallyUnderSecretRoot(spelled, roots) {
	if (!personalSecretsProtected()) return false;
	const s = slashed(spelled);
	return roots.slice(2).some((root) => {
		const r = slashed(root);
		return s === r || s.startsWith(`${r}/`);
	});
}

/** `(dev, ino)` of the protected folders that exist. */
function rootIds(roots) {
	const ids = new Set();
	for (const root of roots) {
		try {
			ids.add(idOf(statSync(root)));
		} catch {
			/* not created yet: nothing to protect there */
		}
	}
	return ids;
}

const DEVICE_ROOTS = ["/dev", "/proc"];
const underDevice = (p) => {
	const f = norm(p);
	return DEVICE_ROOTS.some((d) => f === d || f.startsWith(`${d}/`));
};
/**
 * True for `/dev` and `/proc` and anything under them (open files, other processes), however it is
 * spelled: case-folded where the disk is case-insensitive (A-03), after resolving links, and by the
 * identity of the folders on the way. Unresolvable paths count as device paths (fail closed).
 */
export function isDeviceOrProcPath(path) {
	if (process.platform === "win32") return false;
	if (underDevice(resolve(path))) return true;
	let real;
	try {
		real = realPathOf(path);
	} catch {
		return true;
	}
	if (underDevice(real)) return true;
	const ids = new Set();
	for (const d of DEVICE_ROOTS) {
		try {
			ids.add(idOf(statSync(d)));
		} catch {
			/* no /proc on macOS */
		}
	}
	for (let current = real; ; ) {
		try {
			if (ids.has(idOf(statSync(current)))) return true;
		} catch {
			/* not there (yet) */
		}
		const parent = dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

/** True when `target` is a protected folder or anywhere inside one, whatever it is called. */
export function isProtectedPath(target, roots = protectedRoots()) {
	if (isDeviceOrProcPath(target)) return true;
	let real;
	try {
		real = realPathOf(target);
	} catch {
		return true; // A-05: can't tell where it leads, so it is not served
	}
	if (hasSecretName(target, real) || lexicallyUnderSecretRoot(target, roots) || lexicallyUnderSecretRoot(real, roots)) return true; // T-209
	// Fast path: the usual spelling.
	const r = norm(real);
	if (roots.some((root) => r === norm(root) || r.startsWith(norm(root).endsWith(sep) ? norm(root) : `${norm(root)}${sep}`))) return true;
	// Identity: the nearest existing folder on the way, and every folder above it.
	const ids = rootIds(roots);
	if (ids.size === 0) return false;
	let current = real;
	for (;;) {
		try {
			if (ids.has(idOf(statSync(current)))) return true;
		} catch {
			/* not there (yet): look at its parent */
		}
		const parent = dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

/**
 * `isProtectedPath` for many files at once (a checkpoint looks at every file of a repository, each turn). Same verdict,
 * but the roots are resolved once and every folder is resolved and walked once: a plain file's real path is its real
 * folder plus its name, so only the file's own name and identity are left to check. Links, missing files and anything
 * unusual take the full check. Meant for one batch: folders are not looked at again, so make a new one per batch.
 */
export function createProtectedPathChecker(roots = protectedRoots()) {
	const ids = rootIds(roots);
	const deviceIds = new Set();
	for (const d of DEVICE_ROOTS) {
		try {
			deviceIds.add(idOf(statSync(d)));
		} catch {
			/* no /proc on macOS */
		}
	}
	const normRoots = roots.map((root) => norm(root));
	const underRoot = (real) => {
		const r = norm(real);
		return normRoots.some((root) => r === root || r.startsWith(root.endsWith(sep) ? root : `${root}${sep}`));
	};
	/** Real path of a folder and whether it, or a folder above it, is a device or protected folder (by identity). */
	const folders = new Map();
	const walked = new Map(); // real folder -> some folder from it up is protected or a device folder
	const walk = (real) => {
		const known = walked.get(real);
		if (known !== undefined) return known;
		let hit = false;
		try {
			const id = idOf(statSync(real));
			hit = ids.has(id) || deviceIds.has(id);
		} catch {
			/* not there (yet): look at its parent */
		}
		const parent = dirname(real);
		if (!hit && parent !== real) hit = walk(parent);
		walked.set(real, hit);
		return hit;
	};
	const folder = (dir) => {
		let f = folders.get(dir);
		if (f) return f;
		const real = realPathOf(dir); // throws path-unresolvable: the caller falls back to the full check
		f = { real, hit: underDevice(real) || underRoot(real) || lexicallyUnderSecretRoot(real, roots) || walk(real) };
		folders.set(dir, f);
		return f;
	};
	return (target) => {
		const full = resolve(target);
		if (underDevice(full)) return true;
		let st;
		let dir;
		try {
			st = lstatSync(full);
			if (st.isSymbolicLink() || !(st.isFile() || st.isDirectory())) return isProtectedPath(target, roots);
			dir = folder(dirname(full));
		} catch {
			return isProtectedPath(target, roots);
		}
		if (dir.hit) return true;
		const real = join(dir.real, basename(full));
		if (underDevice(real)) return true;
		const id = idOf(st);
		if (ids.has(id) || deviceIds.has(id)) return true;
		return hasSecretName(target, real) || lexicallyUnderSecretRoot(target, roots) || lexicallyUnderSecretRoot(real, roots) || underRoot(real);
	};
}

/**
 * `(dev, ino)` of the protected files: everything in the plugin's state folder (a handful of
 * files, walked a few levels deep) and the top level of the DSH home, where DSH keeps its keys
 * (`.credentials.yaml`, `.env`). Session logs deeper in the DSH home are not keys and are not
 * walked, so this stays cheap enough to run per request. Unlisted subfolders of the DSH home
 * are still refused by path (`isProtectedPath`).
 */
export function protectedFileIds(roots = protectedRoots()) {
	const [dshHome, stateDir] = roots;
	const ids = rootIds(roots);
	const walk = (dir, depth) => {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries.slice(0, 2_000)) {
			const path = join(dir, entry.name);
			try {
				const st = lstatSync(path);
				ids.add(idOf(st));
				if (st.isDirectory() && depth > 0) walk(path, depth - 1);
			} catch {
				/* vanished */
			}
		}
	};
	if (stateDir) walk(stateDir, 3);
	if (dshHome) walk(dshHome, 0);
	return ids;
}

/** Folders never walked by the full walk: package installs (pnpm hard-links them by the thousand), no keys. */
const SKIP_DIRS = new Set(["node_modules", ".pnpm-store", ".git"]);
/** Upper bound of the full walk; past it, a hard-linked file is refused rather than guessed about. */
export const FULL_WALK_LIMIT = 100_000;

/**
 * `(dev, ino)` of every file and folder in the DSH home and the state folder (A-04: a hard link to
 * `profiles/<name>/cordis.patch.yml`, a session log or a deep state file reached nothing before).
 * Bounded: returns `null` when the walk hits `limit`, and the caller then fails closed.
 */
export function allProtectedIds(roots = protectedRoots(), limit = FULL_WALK_LIMIT) {
	const ids = rootIds(roots);
	let seen = 0;
	const stack = roots.filter(Boolean).map((r) => [r, 0]);
	while (stack.length) {
		const [dir, depth] = stack.pop();
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (++seen > limit) return null;
			const path = join(dir, entry.name);
			try {
				const st = lstatSync(path);
				ids.add(idOf(st));
				if (st.isDirectory() && depth < 32 && !SKIP_DIRS.has(entry.name)) stack.push([path, depth + 1]);
			} catch {
				/* vanished */
			}
		}
	}
	return ids;
}

/**
 * True when an opened file (its fstat) is one of the protected files. A file with more than one
 * name may have its other name anywhere in the DSH home, so it is compared with the full walk.
 */
export function isProtectedFile(st, ids) {
	if (!st) return false;
	if (ids === null) return true; // a walk that hit its limit (allProtectedIds): can't tell, so protected (audit F6)
	const id = idOf(st);
	if ((ids ?? protectedFileIds()).has(id)) return true;
	if (ids === undefined && st.nlink > 1 && !st.isDirectory()) {
		const all = allProtectedIds();
		return all === null || all.has(id);
	}
	return false;
}

/**
 * After opening `target`: does that name still lead, through its real path, to the very file that
 * was opened (`st` = fstat of the descriptor), outside the protected folders? A symlink swapped
 * between the path check and the open (A-08) makes the answer no, whichever way it points by now.
 */
export function isStillAt(target, st, roots = protectedRoots()) {
	try {
		const real = realPathOf(target);
		if (isProtectedPath(real, roots)) return false;
		return idOf(statSync(real)) === idOf(st);
	} catch {
		return false;
	}
}

/**
 * A refused upload that created its file (O_EXCL) removes it again (A-08, A-45): the entry named
 * like `target` whose identity is `st`, wherever a swapped folder put it (the target's folder now,
 * or any folder in the DSH home). Only that exact inode is removed; nothing else is touched.
 */
export function removeCreatedEntry(target, st, roots = protectedRoots()) {
	if (!st) return false;
	const name = basename(target);
	const id = idOf(st);
	const dirs = [dirname(resolve(target))];
	try {
		dirs.push(dirname(realPathOf(target)));
	} catch {
		/* unresolvable: the walk below still looks in the DSH home */
	}
	const stack = roots.filter(Boolean).map((r) => [r, 0]);
	let seen = 0;
	while (stack.length && seen < FULL_WALK_LIMIT) {
		const [dir, depth] = stack.pop();
		dirs.push(dir);
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			seen++;
			if (entry.isDirectory() && depth < 32 && !SKIP_DIRS.has(entry.name)) stack.push([join(dir, entry.name), depth + 1]);
		}
	}
	// A folder on the way may be a symlink an attacker flips between the check and the removal: the path that
	// held our inode a moment ago can lead to a DSH-home file of the same name. So look only through the folder's
	// real path, move the entry aside by rename, and remove what moved only if it is our inode; else put it back.
	let tag = 0;
	for (const dir of dirs) {
		let realDir;
		try {
			realDir = realpathSync(dir);
		} catch {
			continue;
		}
		const candidate = join(realDir, name);
		try {
			if (idOf(lstatSync(candidate)) !== id) continue;
			const aside = join(realDir, `.${name}.dsh-refused-${process.pid}-${Date.now()}-${tag++}`);
			renameSync(candidate, aside);
			if (idOf(lstatSync(aside)) === id) {
				unlinkSync(aside);
				return true;
			}
			renameSync(aside, candidate); // not ours (the folder changed under us): put it back untouched
		} catch {
			/* not here */
		}
	}
	return false;
}
