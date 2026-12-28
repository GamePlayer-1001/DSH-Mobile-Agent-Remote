/**
 * Phone notifications through the Worker (T-42, plan §5.2), end-to-end encrypted.
 *
 *   phone (app open, paired) → `POST /m/api/push/register {platform, token, environment, keyId, key}` → kept here
 *   (on disk: the phone is usually NOT connected when a push is needed) → something needs the user while no
 *   phone has the app in the foreground → `notify()` seals the text with that phone's key →
 *   Worker `POST /api/push/notify {platform, token, environment, e}` (relay/cloudflare/src/push.js) →
 *   APNs (iOS Notification Service Extension decrypts) or FCM (the Android messaging service decrypts).
 *
 * The key: 32 random bytes the **phone** generates for this computer and sends over the paired channel (the
 * same channel that carries the session content; relay traffic is Noise-encrypted end to end). The Worker sees
 * the push token and the sealed box only. Sealed box = base64url(keyId 8 ‖ nonce 12 ‖ AES-256-GCM ciphertext ‖
 * tag 16), AAD "dsh-push-v1". The phone side and the test vector are in the shared protocol note
 * (docs: relay/cloudflare/OPERATIONS.md §13).
 *
 * Through https://dsh.claud.ing unless configured otherwise (notifyEndpoint in config.js: `phonePush.endpoint`,
 * else `liveActivityPush.endpoint`; "" = off). Nothing leaves the computer before a phone has registered a push
 * token; the Worker answers 503 while it has no APNs key / FCM service account.
 * Phones without Google services never register (no FCM token) and keep the PC-side channels (T-64).
 *
 * Tokens, keys and notification text are user data: never logged. Logs carry counts and outcomes only.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isMainRelay, notifyEndpoint } from "./config.js";
import { readBoundedFile } from "./bounded-file.js";
import { writeState } from "./proactive.js";
import { actionWords, hostLang as defaultHostLang, langFor, pushHeadline, pushLang } from "./push-copy.js";
import { readBody, sendError, sendJson } from "./http-util.js";
import { trimTrailingSlashes } from "./trim-slashes.js";
import { cleanRisk } from "./approval-risk.js";
import { cardText, checkLabels, checkPrivacy } from "./live-activity.js";

export const PUSH_AAD = "dsh-push-v1";
export const ANSWER_AAD = "dsh-push-answer-v1|";
export const MAX_REGISTRATIONS = 8;
const REGISTRATION_BODY_BYTES = 32 * 1024;
// Leave room for timestamps, device ids, and normalized defaults added to a registration.
const REGISTRATION_FILE_BYTES = MAX_REGISTRATIONS * (REGISTRATION_BODY_BYTES + 4096);
/** A lock-screen answer older than this is refused (the request it answers has long ended anyway). */
export const ANSWER_MAX_AGE_MS = 10 * 60_000;
/** The notification plaintext stays under this, so the sealed box fits the Worker's 3000 characters. */
export const MAX_PLAINTEXT_BYTES = 2048;
/**
 * T-107: a wrist / lock-screen text reply (`type:"message"`) is at most this many characters. The phone also caps
 * its UTF-8 at MAX_MESSAGE_BYTES, which holds 500 four-byte code points, so it never cuts a reply shorter than 500
 * characters (audit F1); the relay's ANSWER_MAX_CHARS (relay/hub.js) takes the sealed box of the worst case.
 */
export const MAX_MESSAGE_CHARS = 500;
export const MAX_MESSAGE_BYTES = 2000;
/** Kinds whose notification may carry a text reply (T-107), for phones that registered `wrist: true`. */
const REPLY_KINDS = new Set(["needs-you", "done"]);
const FILE = "push-registrations.json";
/**
 * Audit F3: answers already used, kept across plugin restarts so a box cannot be replayed after one. Only a hash of
 * `keyId:type:id` and the time are written (no text, no session or approval id), and only while the answer could
 * still be accepted (its age limit plus the 2 minutes of allowed clock skew).
 */
const SEEN_FILE = "push-answers-seen.json";
const SEEN_KEEP_MS = ANSWER_MAX_AGE_MS + 120_000;
const MAX_SEEN = 2048;
/** T-130: approvals pushed to phones that can clear them, kept this long (memory only) for a later "resolved". */
const ASK_KEEP_MS = 24 * 3600_000;
const MAX_ASKS = 256;

/**
 * T-130 (2): the "resolved" plaintext: the approval [id] was settled (anywhere), so the phone removes its notification.
 * Sent as a silent push (the Worker's `silent: true`); never shown.
 */
export function resolvedPlaintext({ id, pc, at }) {
	return JSON.stringify({ v: 1, kind: "resolved", pc: line(pc, 60), ask: { type: "approval", id }, at });
}

const KEY_ID_RE = /^[0-9a-f]{16}$/;
const APNS_TOKEN_RE = /^[0-9a-f]{64,200}$/;
const FCM_TOKEN_RE = /^[A-Za-z0-9_:-]{20,400}$/;
const KINDS = new Set(["needs-you", "done", "failed", "phone-action", "reminder", "stalled"]);
/** pushSend's kinds (lib/index.js) → the notification's `kind`. Kinds not listed (balance, break) stay PC-side channels only. */
export const PHONE_PUSH_KINDS = Object.freeze({ "needs-answer": "needs-you", completed: "done", failed: "failed", reminder: "reminder", stalled: "stalled" });
/**
 * T-130: what a phone said it understands (`caps` in its registration). Apps before T-130 send none: an Android one
 * shows a generic notification for a kind it does not know, so they get `stalled` as `needs-you` and no "resolved".
 * T-228: `progress`, an Android app that shows the push-updated progress card (lib/progress-push.js); it also sends
 * the card's words (`labels`, as for a Live Activity).
 * T-314: `ring`, an app that loops the sound of a "ring again" push (lib/ring-again.js); only such phones get one.
 */
export const PUSH_CAPS = Object.freeze(["stalled", "resolved", "progress", "ring"]);
/** T-314: the ring levels a plaintext may carry; "critical" only behind `phonePush.criticalRing` (D115). */
const RING_LEVELS = new Set(["normal", "critical"]);
const kindFor = (kind, reg) => (kind === "stalled" && !reg.caps?.includes("stalled") ? "needs-you" : kind);

// eslint-disable-next-line no-control-regex
const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
/** One line: no control characters at all (titles, the PC name). */
// eslint-disable-next-line no-control-regex
const line = (v, max) => clean(typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ") : v, max);
const b64u = {
	enc: (buf) => Buffer.from(buf).toString("base64url"),
	dec: (s) => Buffer.from(s, "base64url"),
};

/** Seals [plaintext] (string or bytes) with a 32-byte key. Returns the base64url box. */
export function seal(key, keyIdHex, plaintext, aad = PUSH_AAD, nonce = randomBytes(12)) {
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(aad, "utf8"));
	const ct = Buffer.concat([cipher.update(typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext), cipher.final()]);
	return b64u.enc(Buffer.concat([Buffer.from(keyIdHex, "hex"), nonce, ct, cipher.getAuthTag()]));
}

/** The keyId (hex) a box names, or null. */
export function boxKeyId(box) {
	if (typeof box !== "string" || !/^[A-Za-z0-9_-]{48,4800}$/.test(box)) return null;
	const raw = b64u.dec(box);
	return raw.length >= 36 ? raw.subarray(0, 8).toString("hex") : null;
}

/** Opens a box with [key]; the plaintext bytes, or null when it was not sealed with this key and AAD. */
export function open(key, box, aad = PUSH_AAD) {
	try {
		const raw = b64u.dec(box);
		if (raw.length < 36) return null;
		const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(8, 20));
		decipher.setAAD(Buffer.from(aad, "utf8"));
		decipher.setAuthTag(raw.subarray(raw.length - 16));
		return Buffer.concat([decipher.update(raw.subarray(20, raw.length - 16)), decipher.final()]);
	} catch {
		return null;
	}
}

/** T-210: the most session ids one phone may have muted, and the longest id. */
export const MAX_MUTED = 200;
/** T-210: the notification kinds a muted session stops (D103). Approvals, questions, reminders and the rest never are. */
export const MUTABLE_KINDS = new Set(["done", "failed"]);
/** The clean list of muted ids: strings of 1 to 200 characters, once each, at most MAX_MUTED. Anything else = none. */
export function checkMuted(raw) {
	if (!Array.isArray(raw)) return [];
	const out = new Set();
	for (const v of raw) {
		if (typeof v === "string" && v.length > 0 && v.length <= 200) out.add(v);
		if (out.size >= MAX_MUTED) break;
	}
	return [...out];
}
const isMuted = (reg, n) => !n.ask && MUTABLE_KINDS.has(n.kind) && typeof n.sid === "string" && reg.muted?.includes(n.sid) === true;

/** Checks a registration body. `{ ok: true, reg }`, `{ ok: true, forget: keyId }` or `{ ok: false, error }`. */
export function checkRegistration(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "bad-request" };
	if (typeof body.keyId !== "string" || !KEY_ID_RE.test(body.keyId)) return { ok: false, error: "invalid-key-id" };
	if (body.token === null) return { ok: true, forget: body.keyId };
	const platform = body.platform;
	if (platform !== "apns" && platform !== "fcm") return { ok: false, error: "invalid-platform" };
	const re = platform === "apns" ? APNS_TOKEN_RE : FCM_TOKEN_RE;
	if (typeof body.token !== "string" || !re.test(body.token)) return { ok: false, error: "invalid-token" };
	let key;
	try {
		key = typeof body.key === "string" ? Buffer.from(body.key, "base64") : null;
	} catch {
		key = null;
	}
	if (!key || key.length !== 32) return { ok: false, error: "invalid-key" };
	const environment = platform === "apns" ? (body.environment === "sandbox" ? "sandbox" : "production") : null;
	const reg = { keyId: body.keyId, key: key.toString("base64"), platform, token: body.token, environment };
	// T-107: the phone has wrist / text replies on (app switch `feature.wearables`). Absent = 3.5.x behaviour.
	if (body.wrist === true) reg.wrist = true;
	// T-183: the phone's language (the app's tag); the push text is written in it. Absent or unknown = not stored.
	const lang = pushLang(body.lang);
	if (lang) reg.lang = lang;
	const caps = Array.isArray(body.caps) ? PUSH_CAPS.filter((c) => body.caps.includes(c)) : [];
	if (caps.length) reg.caps = caps;
	if (platform === "fcm" && caps.includes("progress")) reg.labels = checkLabels(body.labels); // T-228
	// T-247: the phone's lock-screen level; absent = show everything (and the registration stays as before).
	const privacy = checkPrivacy(body.privacy);
	if (privacy) reg.privacy = privacy;
	// T-210 / D103: the sessions this phone muted. The mute lives on the phone only (like pins); the phone sends the
	// ids with every registration, authenticated like the rest of it, and this list is used for one thing: not
	// pushing "done" / "failed" about them to this phone (a push that arrives while the app is killed cannot be
	// filtered on the phone). Absent or empty = nothing muted. A new registration replaces the list, so unmuting is
	// the phone registering without the id.
	const muted = checkMuted(body.muted);
	if (muted.length) reg.muted = muted;
	return { ok: true, reg };
}

/**
 * The notification plaintext (protocol note "Notification plaintext"). Shrinks the body, then the title, until
 * it fits MAX_PLAINTEXT_BYTES.
 */
export function buildPlaintext({ kind, title, body, pc, sid, ask, reply, at, privacy, ring }) {
	const msg = { v: 1, kind: KINDS.has(kind) ? kind : "needs-you", title: line(title, 120), body: clean(body, 600), pc: line(pc, 60), at };
	if (RING_LEVELS.has(ring)) msg.ring = ring; // T-314: loop the sound (about 30 s)
	// T-247: the phone's lock-screen level, so Android makes the notification private ("locked"). "none" was applied
	// by the caller (hiddenWords).
	if (privacy === "locked" || privacy === "none") msg.privacy = privacy;
	const s = clean(sid, 120);
	if (s) msg.sid = s;
	if (ask && (ask.type === "approval" || ask.type === "phone-action") && typeof ask.id === "string" && ask.id.length <= 200) {
		msg.ask = { type: ask.type, id: ask.id };
		// T-132: "high" → the phone adds View and marks it; D74: Allow and Decline stay, without unlocking.
		const risk = ask.type === "approval" ? cleanRisk(ask.risk) : null;
		if (risk) msg.ask.risk = risk.level;
		// T-133: a plan is read before it is approved: "View plan" and Decline. An app from before T-133 reads "high".
		if (ask.type === "approval" && ask.plan === true) Object.assign(msg.ask, { risk: "high", plan: 1 });
		// D76: the command or the file it changes, one line (the phone shows it in monospace). Sealed like the rest.
		const text = ask.type === "approval" && ask.plan !== true ? cardText(ask.text, /\s/.test(ask.text ?? "") ? "command" : "edit") : undefined;
		if (text && privacy !== "none") msg.ask.text = text;
	}
	if (reply && /^https:\/\/[^/\s]+$/.test(reply.url ?? "") && /^[0-9a-f]{32}$/.test(reply.room ?? "")) msg.reply = { url: reply.url, room: reply.room };
	let text = JSON.stringify(msg);
	if (Buffer.byteLength(text) > MAX_PLAINTEXT_BYTES && msg.ask?.text) {
		delete msg.ask.text; // D76: the command line goes before the words
		text = JSON.stringify(msg);
	}
	while (Buffer.byteLength(text) > MAX_PLAINTEXT_BYTES && (msg.body.length > 0 || msg.title.length > 0)) {
		if (msg.body.length > 0) msg.body = msg.body.slice(0, Math.floor(msg.body.length / 2));
		else msg.title = msg.title.slice(0, Math.floor(msg.title.length / 2));
		text = JSON.stringify(msg);
	}
	return text;
}

/** T-247: the notification kinds' headlines without a title (lib/push-copy.js), for "Hide everything". */
const HEADLINE_KIND = { "needs-you": "needs-answer", done: "completed", failed: "failed", reminder: "reminder", stalled: "stalled" };

/**
 * T-247: what a notification says when the phone hides everything on the lock screen: the kind's headline in the
 * phone's language ("Needs you", "Completed"), no conversation title, no body, no command. Approvals keep their id (the
 * phone can still clear them), never their text.
 */
export function hiddenWords(kind, lang) {
	const head = HEADLINE_KIND[kind] ? pushHeadline({ kind: HEADLINE_KIND[kind] }, lang) : "";
	return { title: head, body: "" };
}

/**
 * T-107: a text reply's fields, `{ sid, text, voice? }`, or null. `{v:1, type:"message", id, sid, text, at, voice?}`:
 * `id` is the phone's random message id (replay key), `sid` the session, `text` 1–MAX_MESSAGE_CHARS characters after
 * trimming. T-148: `voice: true` when a watch app dictated it (sealed by the watch itself while the phone app is not
 * running); the timeline marks it "from watch, voice" as on the live path.
 */
export function checkMessage(a) {
	const sid = typeof a?.sid === "string" ? a.sid : "";
	if (sid === "" || sid.length > 200) return null;
	if (typeof a.text !== "string") return null;
	const text = clean(a.text, 4000);
	if (text === "" || [...text].length > MAX_MESSAGE_CHARS) return null;
	return { sid, text, ...(a.voice === true ? { voice: true } : {}) };
}

/** The Worker's base URL for notifications, or null while off (https only). */
export function workerEndpoint(config) {
	const raw = notifyEndpoint(config);
	return typeof raw === "string" && /^https:\/\/[^/\s]+/.test(raw) ? trimTrailingSlashes(raw) : null;
}

/**
 * @param {object} o
 * @param {string} o.dir            the plugin state directory (registrations survive restarts)
 * @param {string|null} o.endpoint  the Worker base URL (workerEndpoint(config)), null = inert
 * @param {() => string} [o.pcName]
 * @param {() => ({url: string, room: string}|null)} [o.reply]  where the phone may send lock-screen answers (T-35)
 */
export function createPhonePush({ dir, endpoint, pcName = () => "", reply = () => null, fetchImpl = globalThis.fetch, now = Date.now, logger = {}, timeoutMs = 10_000, deviceOf = () => null, hostLang = defaultHostLang } = {}) {
	/** keyId → { keyId, key (base64), platform, token, environment, at } */
	let regs = new Map();
	const seenAnswers = new Map(); // T-35: answers already used (replay): hash -> when
	const pushedAsks = new Map(); // T-130: approval id -> { at, keyIds }: the phones (with cap "resolved") that got it
	const settledEarly = new Map(); // T-130: approval id -> when it was settled before its push had gone out
	const highRisk = new Map(); // T-133: plan approval id -> when pushed: a lock-screen or wrist "approve" is refused (D74: high risk no longer)
	const file = dir ? join(dir, FILE) : null;
	const seenFile = dir ? join(dir, SEEN_FILE) : null;
	const seenHash = (k) => createHash("sha256").update(k).digest("hex").slice(0, 32);
	// Audit 2026-12-02: only age removes an entry. Evicting by count would forget an answer still inside its
	// window, and that answer could then be replayed; memory is bounded by refusing new answers when full.
	const pruneSeen = () => {
		const cut = now() - SEEN_KEEP_MS;
		for (const [h, at] of seenAnswers) if (at < cut) seenAnswers.delete(h);
	};
	const loadSeen = () => {
		if (!seenFile) return;
		try {
			const data = JSON.parse(readFileSync(seenFile, "utf8"));
			for (const e of Array.isArray(data?.seen) ? data.seen : []) {
				if (Array.isArray(e) && typeof e[0] === "string" && /^[0-9a-f]{32}$/.test(e[0]) && Number.isFinite(e[1])) seenAnswers.set(e[0], e[1]);
			}
			pruneSeen();
		} catch {
			// No file yet, or unreadable: start empty.
		}
	};
	const saveSeen = () => {
		if (!seenFile) return;
		try {
			writeState(seenFile, { v: 1, seen: [...seenAnswers] }, 0);
		} catch (err) {
			log(`could not save used answers (${err?.code ?? "error"})`);
		}
	};
	const log = (m) => logger.info?.(`mobile-remote: [push] ${m}`);

	const load = () => {
		if (!file) return;
		try {
			const data = JSON.parse(readBoundedFile(file, REGISTRATION_FILE_BYTES).toString("utf8"));
			for (const r of Array.isArray(data?.regs) ? data.regs : []) {
				const c = checkRegistration(r);
				if (c.ok && c.reg) regs.set(c.reg.keyId, { ...c.reg, at: Number(r.at) || 0, ...(typeof r.device === "string" ? { device: r.device } : {}) });
				if (regs.size >= MAX_REGISTRATIONS) break;
			}
		} catch {
			// No file yet, or unreadable: start empty (the phone registers again on its next connection).
		}
	};
	const save = (next = regs) => {
		try {
			if (file) writeState(file, { v: 1, regs: [...next.values()] }, 0);
			regs = next;
			return true;
		} catch (err) {
			log(`could not save registrations (${err?.code ?? "error"})`);
			return false;
		}
	};
	load();
	loadSeen();

	const register = (reg, device) => {
		const matches = [...regs.values()].filter((r) => r.keyId === reg.keyId || r.token === reg.token);
		for (const r of matches) {
			const owns = r.key === reg.key || (r.device ? r.device === device : r.token === reg.token);
			if (!owns) return 409;
		}
		const owner = device ?? matches.find((r) => r.device)?.device;
		const next = new Map(regs);
		for (const r of matches) next.delete(r.keyId);
		if (owner) for (const [id, r] of next) if (r.device === owner) next.delete(id);
		if (next.size >= MAX_REGISTRATIONS) return 429;
		// The paired device that registered (null: the access-token path), so it can be forgotten with the device.
		next.set(reg.keyId, { ...reg, at: now(), ...(owner ? { device: owner } : {}) });
		return save(next) ? 200 : 503;
	};

	const dropIfCurrent = (reg) => regs.get(reg.keyId) === reg && regs.delete(reg.keyId);

	const sendOne = async (reg, text, silent = false) => {
		const key = Buffer.from(reg.key, "base64");
		const body = { platform: reg.platform, token: reg.token, e: seal(key, reg.keyId, text) };
		if (reg.environment) body.environment = reg.environment;
		if (silent) body.silent = true; // T-130: a Worker before T-130 refuses it (400); nothing else changes
		const res = await fetchImpl(`${endpoint}/api/push/notify`, {
			method: "POST",
			headers: { "content-type": "application/json", "user-agent": "dsh-mobile-remote" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(timeoutMs),
		});
		return res.status;
	};

	const clear = async (id) => {
		const a = pushedAsks.get(id);
		if (!a) return 0;
		pushedAsks.delete(id);
		if (endpoint === null) return 0;
		const text = resolvedPlaintext({ id, pc: pcName(), at: now() });
		let sent = 0;
		let dropped = false;
		await Promise.all(a.keyIds.map(async (keyId) => {
			const reg = regs.get(keyId);
			if (!reg) return;
			try {
				const status = await sendOne(reg, text, true);
				if (status === 200) sent++;
				else if (status === 410) dropped = dropIfCurrent(reg) || dropped;
				else log(`${reg.platform} clear refused (${status})`);
			} catch (err) {
				log(`${reg.platform} clear failed (${err?.name ?? "error"})`);
			}
		}));
		if (dropped) save();
		return sent;
	};

	return {
		/** Something to tell: there is a Worker and at least one phone registered. */
		get active() {
			return endpoint !== null && regs.size > 0;
		},
		get size() {
			return regs.size;
		},
		/** T-183: the language of the newest registration (for the PC-side channels), else this computer's, else English. */
		get lang() {
			const newest = [...regs.values()].sort((a, b) => b.at - a.at)[0];
			return langFor(newest?.lang, hostLang);
		},
		/**
		 * Forget one paired device's registrations: it became a computer, or (with `unattributed`) it was revoked, and
		 * then those with no known device go too, since any of them may be that phone's. A forgotten phone gets no push
		 * and its answers do not open. The owner's other phones keep theirs: they would not register again for days.
		 */
		forget(device, { unattributed = false } = {}) {
			let gone = 0;
			for (const [id, r] of regs) if (r.device === device || (unattributed && !r.device)) gone += regs.delete(id) ? 1 : 0;
			if (gone) save();
			return gone;
		},
		/** T-228: this computer's name, as notifications carry it. */
		pcName: () => pcName(),
		/** T-320: where a phone may send a sealed answer (`{url, room}`), or null without remote access. */
		replyTo: () => reply(),
		/** T-228: the Android phones that take progress cards: `[{ keyId, labels }]`. Empty while inert. */
		progressTargets() {
			if (endpoint === null) return [];
			return [...regs.values()].filter((r) => r.platform === "fcm" && r.caps?.includes("progress")).map((r) => ({ keyId: r.keyId, labels: r.labels ?? checkLabels(null), ...(r.privacy ? { privacy: r.privacy } : {}) }));
		},
		/**
		 * T-228: one progress card to one phone ([text]: lib/progress-push.js progressPlaintext). `silent`: a normal-priority
		 * FCM message (the Worker's `silent`, `{v:"2"}`), for routine changes. Returns the Worker's status (0 when inert).
		 */
		async progress(keyId, text, { silent = false } = {}) {
			const reg = regs.get(keyId);
			if (endpoint === null || !reg) return 0;
			const status = await sendOne(reg, text, silent);
			if (status === 410 && dropIfCurrent(reg)) save();
			else if (status !== 200) log(`progress card refused (${status})`);
			return status;
		},
		/**
		 * T-210: every registered phone muted [sid] and [kind] is one a mute stops, so the PC-side channels (ntfy, Bark...)
		 * stay quiet too. False with no phone registered, or when any phone has not muted it (that phone still hears it).
		 */
		mutedEverywhere(sid, kind) {
			if (regs.size === 0 || !MUTABLE_KINDS.has(kind)) return false;
			return [...regs.values()].every((r) => r.muted?.includes(sid) === true);
		},
		/** The registration a box names (or undefined). */
		registration: (keyId) => regs.get(keyId),
		/**
		 * T-133: this approval was pushed as a plan, so only the app may allow it (it is read first). The phone, the
		 * watch and Android offer no Allow for it. D74 (owner 2026-12-04): a high-risk approval is no longer marked.
		 */
		allowOnlyInApp: (id) => highRisk.has(id),
		/** T-131: the lock-screen card offers only View / Deny for this approval: refuse an Allow from outside the app too. */
		markAllowOnlyInApp(id) {
			if (typeof id !== "string" || id === "" || highRisk.has(id)) return;
			const at = now();
			for (const [k, t] of highRisk) if (t < at - ASK_KEEP_MS) highRisk.delete(k);
			highRisk.set(id, at);
			while (highRisk.size > MAX_ASKS) highRisk.delete(highRisk.keys().next().value);
		},

		/**
		 * T-35: a lock-screen answer the relay handed over (`{t:"answer", d}` on this PC's room). Returns
		 * `{ type, id, decision }`, for a T-107 text reply `{ type: "message", id, sid, text }`, or null. Only a box sealed with a registered phone's key for this room opens;
		 * answers older than ANSWER_MAX_AGE_MS, from the future, or seen before (this run or an earlier one) are dropped (no replay).
		 */
		openAnswer(box, room) {
			const keyId = boxKeyId(box);
			const reg = keyId ? regs.get(keyId) : undefined;
			if (!reg || typeof room !== "string") return null;
			const raw = open(Buffer.from(reg.key, "base64"), box, ANSWER_AAD + room);
			if (!raw) return null;
			let a;
			try {
				a = JSON.parse(raw.toString("utf8"));
			} catch {
				return null;
			}
			const ok = a?.v === 1 && typeof a.id === "string" && a.id.length > 0 && a.id.length <= 200 && Number.isFinite(a.at)
				&& ((a.type === "approval" && (a.decision === "approve" || a.decision === "decline")) || (a.type === "phone-action" && a.decision === "cancel")
					|| (a.type === "message" && checkMessage(a) !== null) || checkCardAnswer(a));
			if (!ok || a.at < now() - ANSWER_MAX_AGE_MS || a.at > now() + 120_000) return null;
			// T-133: before the replay record, so the same notification's Deny still counts.
			if (a.type === "approval" && a.decision === "approve" && highRisk.has(a.id)) {
				log("lock-screen approve refused: a plan, approve it in the app");
				return null;
			}
			// T-131: a card's token rotates and Stop names a turn, so those count once per token / turn.
			const seenKey = seenHash(`${keyId}:${a.type}:${a.id}${a.type === "activity" ? `:${a.decision}:${a.token ?? a.reason ?? ""}` : a.type === "stop" ? `:${a.step}` : ""}`);
			if (seenAnswers.has(seenKey)) return null;
			pruneSeen();
			if (seenAnswers.size >= MAX_SEEN) {
				log("too many answers inside the replay window: refused");
				return null;
			}
			seenAnswers.set(seenKey, now());
			saveSeen();
			if (a.type === "message") return { type: "message", id: a.id, ...checkMessage(a) };
			if (a.type === "activity") return { type: a.type, id: a.id, decision: a.decision, device: reg.device ?? null, ...(a.decision === "token" ? { token: a.token, environment: a.environment, startedAt: a.startedAt } : { reason: a.reason }), ...(typeof a.pcId === "string" ? { pcId: a.pcId } : {}) };
			if (a.type === "stop") return { type: a.type, id: a.id, decision: a.decision, step: a.step };
			return { type: a.type, id: a.id, decision: a.decision };
		},

		/**
		 * One notification to every registered phone. `{ kind, title, body, sid?, ask?, copy?, ring? }`: `copy(lang)` gives
		 * `{ title, body }` in a phone's language (T-183); without it every phone gets `title` and `body`.
		 * Returns how many phones the Worker accepted it for (0 when inert).
		 */
		async notify(n) {
			if (endpoint === null || regs.size === 0) return 0;
			const at = now();
			// A discussion proposal or PR needs review in the app; never offer a blind wrist answer.
			const discussion = /^acp:dsh:discussion-[0-9a-f-]{36}$/.test(n.sid ?? "");
			const target = !discussion && (n.ask || (REPLY_KINDS.has(n.kind) && n.sid)) ? reply() : null;
			const safe = discussion ? { ...n, ask: undefined } : n;
			const texts = new Map(); // `${lang}|${wrist}` -> plaintext: one per language actually registered
			const textFor = (reg) => {
				const lang = langFor(reg.lang, hostLang);
				const kind = kindFor(n.kind, reg);
				const k = `${lang}|${reg.wrist ? 1 : 0}|${kind}|${reg.privacy ?? ""}`;
				if (!texts.has(k)) {
					// T-247: "Hide everything" gets the kind's headline only.
					const words = reg.privacy === "none" ? hiddenWords(kind, lang) : typeof n.copy === "function" ? n.copy(lang) : null;
					const m = { ...n, kind, ...(words ? { title: words.title, body: words.body } : {}) };
					// T-107: phones that turned wrist replies on also get the reply address on "needs you" / "done", so the
					// notification can offer a text reply. Others get exactly the 3.5.x plaintext.
					const wrist = reg.wrist && !n.ask && target;
					texts.set(k, buildPlaintext({ ...(wrist ? m : { ...m, ask: safe.ask }), pc: pcName(), reply: wrist ? target : safe.ask ? target : null, at, privacy: reg.privacy }));
				}
				return texts.get(k);
			};
			let delivered = 0;
			let dropped = false;
			const askId = safe.ask?.type === "approval" ? safe.ask.id : null;
			if (askId && safe.ask.plan === true) { // T-133: a plan; D74: high risk is answered from the lock screen too
				for (const [id, t] of highRisk) if (t < at - ASK_KEEP_MS) highRisk.delete(id);
				highRisk.set(askId, at);
				while (highRisk.size > MAX_ASKS) highRisk.delete(highRisk.keys().next().value);
			}
			const clearable = []; // T-130: who can be told later that this approval was settled
			await Promise.all([...regs.values()].map(async (reg) => {
				if (isMuted(reg, n)) return; // T-210: this phone muted the session
				// T-314: a ring goes only to phones that can loop it, and never about a session the phone muted.
				if (n.ring && (!reg.caps?.includes("ring") || (typeof n.sid === "string" && reg.muted?.includes(n.sid)))) return;
				try {
					const status = await sendOne(reg, textFor(reg));
					if (status === 200) {
						delivered++;
						if (askId && reg.caps?.includes("resolved")) clearable.push(reg.keyId);
					} else if (status === 410) {
						dropped = dropIfCurrent(reg) || dropped;
					} else log(`${reg.platform} push refused (${status})`);
				} catch (err) {
					log(`${reg.platform} push failed (${err?.name ?? "error"})`);
				}
			}));
			if (dropped) save();
			if (clearable.length) {
				const cut = at - ASK_KEEP_MS;
				for (const [id, a] of pushedAsks) if (a.at < cut) pushedAsks.delete(id);
				pushedAsks.delete(askId);
				pushedAsks.set(askId, { at, keyIds: clearable });
				while (pushedAsks.size > MAX_ASKS) pushedAsks.delete(pushedAsks.keys().next().value);
				// Settled while this push was on its way: clear it right away.
				if (settledEarly.delete(askId)) await clear(askId);
			}
			return delivered;
		},

		/**
		 * T-130 (2): approval [id] was settled (on any phone, the computer, a timeout or a cancel). The phones it was
		 * pushed to remove that notification: Android cancels it; iOS removes it when the app is backgrounded (a swiped-
		 * away app gets no silent push). Only phones that declared `caps: ["resolved"]`, only approvals that were pushed.
		 * Returns how many phones the Worker accepted it for.
		 */
		async resolved(id) {
			if (typeof id !== "string" || id === "") return 0;
			if (!pushedAsks.has(id)) {
				const cut = now() - 120_000;
				for (const [k, t] of settledEarly) if (t < cut) settledEarly.delete(k);
				if (settledEarly.size < MAX_ASKS) settledEarly.set(id, now());
				return 0;
			}
			return clear(id);
		},

		/** `POST /push/register`: register `{platform, token, environment?, keyId, key}` or forget `{keyId, token: null}`. */
		async handle(req, res, method, stillPhone = () => true) {
			if (method !== "POST") return sendError(res, 405, "method-not-allowed"), true;
			let body;
			try {
				body = JSON.parse(await readBody(req, REGISTRATION_BODY_BYTES));
			} catch (err) {
				return sendError(res, err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "invalid-json"), true;
			}
			const c = checkRegistration(body);
			if (!c.ok) return sendError(res, 400, c.error), true;
			const device = deviceOf(req);
			if (device && !stillPhone(device)) return sendError(res, 403, "device-not-allowed"), true;
			if (c.forget) {
				const reg = regs.get(c.forget);
				if (reg && (reg.device ?? null) === (device ?? null)) {
					const next = new Map(regs);
					next.delete(c.forget);
					if (!save(next)) return sendError(res, 503, "push-storage-unavailable"), true;
				}
			} else {
				const status = register(c.reg, device);
				if (status === 503) return sendError(res, status, "push-storage-unavailable"), true;
				if (status !== 200) return sendError(res, status, status === 429 ? "push-capacity" : "push-registration-conflict"), true;
			}
			return sendJson(res, 200, { ok: true, configured: endpoint !== null, actions: reply() !== null }), true;
		},
	};
}

/**
 * T-35: where the phone may send lock-screen answers: this PC's room on its relay, when remote access is on.
 * `wss://host[/path]` → `https://host` (the relay's HTTP entry is on the same host). Null otherwise.
 */
export function replyTarget(relay) {
	if (!relay?.remote || !/^[0-9a-f]{32}$/.test(relay.identity?.roomId ?? "")) return null;
	// T-419: the main relay when it is configured (the one link this PC always keeps), else the first as before
	const m = /^wss:\/\/([^/\s?#]+)/.exec(relay.urls?.find(isMainRelay) ?? relay.urls?.[0] ?? "");
	return m ? { url: `https://${m[1]}`, room: relay.identity.roomId } : null;
}

/** The lock-screen text of a phone action (T-35): the agent's own words. Titles are plain text (no emoji). */
export function phoneActionText(frame, lang = "en-US") {
	const a = frame?.args ?? {};
	const what =
		frame?.action === "add_reminder" ? `${a.title ?? ""} · ${a.at ?? ""}`
		: frame?.action === "add_event" ? `${a.title ?? ""} · ${a.start ?? ""}`
		: frame?.action === "set_alarm" ? `${a.time ?? ""}${a.label ? ` · ${a.label}` : ""}`
		: frame?.action === "set_timer" ? `${Math.round((a.seconds ?? 0) / 60)} ${actionWords("set_timer", lang).min}${a.label ? ` · ${a.label}` : ""}`
		: frame?.action === "open_link" ? String(a.url ?? "")
		: "";
	return { title: actionWords(String(frame?.action ?? ""), lang).label, body: `${what}?` };
}

/**
 * T-131: a lock-screen card's own answers. `activity`: the card's update token after a push-to-start (`decision:
 * "token"`, with `token`, `environment`, `pcId`), or its end (`decision: "end"`, `reason` dismissed / cap / ended).
 * `stop`: stop the session `id`'s turn `step`. Ids and tokens only; never text.
 */
const ACTIVITY_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
export function checkCardAnswer(a) {
	if (a?.type === "activity") {
		if (!ACTIVITY_ID_RE.test(a.id) || (a.pcId !== undefined && !/^[A-Za-z0-9:_.@-]{1,128}$/.test(a.pcId ?? ""))) return false;
		if (a.decision === "token") return APNS_TOKEN_RE.test(a.token ?? "") && (a.environment === "sandbox" || a.environment === "production");
		return a.decision === "end" && ["dismissed", "cap", "ended"].includes(a.reason);
	}
	return a?.type === "stop" && a.decision === "stop" && typeof a.step === "string" && /^[A-Za-z0-9:_.@#-]{1,80}$/.test(a.step);
}

/**
 * T-35 wiring in one call (lib/index.js): lock-screen answers from the relay → the pending approval or phone
 * action. `approve(id, outcome)` and `cancelPhoneAction(id)` return whether something was pending. T-131: `card`
 * (lib/live-activity.js attachLiveActivity) takes the card's token, end and Stop.
 */
export function attachPushAnswers({ connector, phonePush, room, approve, cancelPhoneAction, sendMessage = null, card = null, logger = {} }) {
	if (typeof connector?.onAnswer !== "function") return () => {};
	// true = the box was ours and opened (audit #19: the relay then counts it against the room's answer budget)
	return connector.onAnswer((box) => {
		const a = phonePush.openAnswer(box, room());
		if (!a) return void logger.info?.("mobile-remote: [push] lock-screen answer dropped (not ours, old or replayed)");
		apply(a);
		return true;
	});
	function apply(a) {
		if (a.type === "activity" || a.type === "stop") {
			const done = card?.answer?.(a, a.device) === true;
			return void logger.info?.(`mobile-remote: [push] lock-screen card ${a.type} ${a.decision} → ${done ? "applied" : "not applied (changed or not wired)"}`);
		}
		if (a.type === "message") {
			// T-107: a wrist / lock-screen text reply becomes an ordinary follow-up in that session. Counts only, no text.
			if (typeof sendMessage !== "function") return void logger.info?.("mobile-remote: [push] text reply dropped (not wired)");
			return void Promise.resolve()
				.then(() => sendMessage(a.sid, a.text, a.id, { voice: a.voice === true })) // T-148
				.then(
					(sent) => logger.info?.(`mobile-remote: [push] text reply (${[...a.text].length} chars) → ${sent ? "sent" : "session ended"}`),
					(err) => logger.info?.(`mobile-remote: [push] text reply failed (${err?.name ?? "error"})`),
				);
		}
		const done = a.type === "approval" ? approve(a.id, a.decision === "approve" ? "allowed-once" : "rejected") : cancelPhoneAction(a.id);
		logger.info?.(`mobile-remote: [push] lock-screen ${a.type} ${a.decision} → ${done ? "applied" : "no longer pending"}`);
	}
}
