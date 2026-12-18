/**
 * App ↔ plugin protocol and feature negotiation (plan §5.12, T-61).
 *
 * Every computer may run a different plugin version, so the plugin says what it speaks
 * and offers, in `/bootstrap` and in the SSE `hello` frame:
 *
 * - `protocol: { min, max }`: the protocol versions it speaks. Version 1 is the API as it
 *   stood when negotiation was added (every older plugin speaks exactly that, without
 *   saying so). Raise `max` when the plugin learns a new version; raise `min` only when it
 *   drops an old one.
 * - `features`: optional features this build has. The app gates each one per computer
 *   and shows "update the plugin on {PC}" instead of calling an endpoint that 404s.
 * - `minAppVersion`: the oldest app that works with this plugin.
 *
 * Feature names are shared with the app (`dsh-mobile-app/lib/plugin_protocol.dart`).
 * `p2p` (T-43) is listed only while the werift package loaded and `p2p.enabled` is on.
 * Not built yet, and so not listed (the app reserves them): `multi-pc`.
 * `phone-actions` (T-41) is not in FEATURES: it depends on the host, so lib/phone-actions.js adds it through
 * `protocolInfo(extra)` only when its tools are really registered. `screen-control` (T-99, lib/screen-control.js) works
 * the same way; the phone shows it only in the website APK built with screen control. Add a name here in the same change that ships it.
 */

export const PROTOCOL = Object.freeze({ min: 1, max: 1 });

export const FEATURES = Object.freeze([
	// In-session path upgrade: the same encrypted session moves to a better transport (lib/relay/live-upgrade.js).
	"live-upgrade-v1",
	// Binary chunks, authenticated checkpoints, SHA-256 verification and idempotent commit receipts.
	"resumable-upload",
	// T-117: no per-file size limit on resumable uploads (staging total and free disk space only; `upload-disk-full`,
	// `upload-too-large`). Without it the app keeps the old 48 MB limit and asks for a plugin update.
	"large-upload",
	// /history?compact=tools-v1: short tool previews, original event detail fetched on expansion.
	"compact-history",
	// Persona cards: GET/POST/DELETE /api/persona (T-31).
	"persona-cards",
	// Encrypted LAN path: Noise on the LAN bridge port at /v1/lan (T-25). Whether it is on right
	// now (bridge listening, relay identity present) and at which addresses is in
	// `capabilities.lanNoise`; this name says the build has it.
	"lan-noise",
	// P2P signalling (T-26): the phone may open `/v1/guest/<room>?mode=signal` and trade
	// offer / answer / ICE messages with this PC, end-to-end encrypted (lib/relay/signal.js).
	// The direct connection itself is `p2p` (T-43), still reserved.
	"p2p-signal",
	// Bulk guest session (T-48): `mode:"bulk"` in the Noise handshake payload opens a second request session from the
	// same phone, for large transfers over another relay; it never replaces nor is replaced by the main one
	// (lib/relay/connector.js). Without this feature an app must not open one: an older plugin would take it for a
	// normal session and close the main one (4409).
	"bulk",
	// Scheduled tasks (plan appendix D #12): /api/schedules over the host's own Schedule service
	// (lib/host-schedule.js). A host without that service answers 503 schedule-unavailable.
	"schedules",
	// Agent Team task board, read-only (plan appendix D #6): /api/team/tasks over the host's Team service
	// (lib/host-team.js). A host without that service answers 503 team-unavailable.
	"agent-team",
	// Host plugins (plan appendix D #13): /api/host-plugins lists plugins and bundles, switches them and edits
	// simple settings (lib/host-plugins.js). Never installs. A host without the services answers 503.
	"host-plugins",
	// Session search (plan appendix D #8): GET /api/session-search?q= asks the host's own `sessionQuery` (full-text
	// index, or its literal text scan as a fallback) and returns session ids with one snippet each; nothing is stored
	// (lib/host-session-search.js). A host without that service answers 503 session-search-unavailable.
	"session-search",
	// Search inside one conversation: GET /api/session-find?sessionId=&q= matches message text on the computer and
	// returns sequence numbers (lib/host-session-find.js). Without it the app searches what it has loaded.
	"session-find",
	// Session panel: GET /api/session-info?sessionId= (the host's step and time figures, changed files, whether it can
	// rename) and POST /api/session-rename (lib/host-session-info.js). What the host cannot give is left out.
	"session-info",
	// Toolbox (T-52): GET /api/toolbox/local and /api/toolbox/package?folder= (hand-made tools in this PC's
	// toolbox folder), GET /api/toolbox/offers/<id> and POST /api/toolbox/offer-result (the agent's
	// `toolbox_offer_tool`, sent as the SSE frame `toolbox-offer`). The app installs only after the user confirms.
	"toolbox-install",
	// Push (T-42): POST /api/push/register {platform, token, environment, keyId, key}; the PC then sends end-to-end
	// sealed notifications through the Worker while no phone has the app open (lib/phone-push.js).
	"push",
	// Keep the computer awake while a task runs (T-106): GET /api/keep-awake, POST /api/keep-awake {enabled}; the
	// state is also in `capabilities.keepAwake` in /bootstrap (lib/keep-awake.js).
	"keep-awake",
	// Wrist replies (T-107): sealed lock-screen answers may be `{type:"message", id, sid, text}` (≤ 500 characters),
	// `/api/send` takes `via:"wrist"`, and phones that register with `wrist: true` get the reply address on
	// "needs you" / "done" notifications too. Timeline user messages from a wrist carry `via:"wrist"`.
	"wrist-reply",
	// `@` file references (T-161): GET /api/file-mentions?sessionId=&q= (DSH sessions: the host's own `@file` search)
	// and GET /api/agents/file-mentions (Agent Hub sessions), protected paths left out (lib/file-mentions.js). An
	// agent session's message also carries each referenced file as an ACP `resource_link`.
	"file-mentions",
	// Terminal on the phone (T-166): /api/terminal/{setting,environment,list,create,attach,input,rename,close} over DSH's
	// own terminal service (lib/terminal.js). Encrypted paths and paired phones only; GET /api/terminal/setting says
	// whether this computer's switch is on (default on, D52). A DSH without the service answers 503 terminal-unavailable.
	"terminal",
	// D70: a resumable upload may name `folder` (an absolute folder the phone browsed to) instead of the session's
	// workspace; protected paths stay refused (lib/resumable-upload.js). Without it the app uploads only into a session's folder.
	"upload-to-folder",
]);

/**
 * Features that depend on the machine, not the build (T-43: `p2p` exists only while werift loaded).
 * `registerFeature` returns the function that takes it away again.
 */
const dynamicFeatures = new Map();
/** The only names `registerFeature` takes. The app's `PluginFeature` list is checked against this file. */
export const DYNAMIC_FEATURES = Object.freeze([
	// Direct phone ↔ PC data channel (T-43): needs `p2p.enabled` (on by default) and the werift package.
	"p2p",
	// Agent Hub (R5, T-88): `/api/agents*` lists the coding agents on this PC and drives them over ACP. Listed only
	// while `agentHub.enabled` is on (lib/acp/wire.js); off, those routes answer 404 like any unknown path.
	"agents",
	// Delegation (T-93): Hub sessions get the `dsh-team` MCP tools; `GET /api/agents/team` (board, sub-sessions),
	// `POST /api/agents/stop-tree`, frames `team/board` and `team/delegation`, `parentSessionId` on a sub-session's
	// frames. Listed while `agentHub.enabled` is on and `agentHub.team` is not false.
	"agent-delegate",
	"agent-parallel",
	// D73: `preset: "review-together"` of POST /api/agents/handoff (several read-only reviews, then one summary), `stop`
	// of a preset run, and per-step `state` / `pending` in its status. Listed with "agent-parallel".
	"agent-review-together",
	// D78: a preset run's status also carries `startedAt` / `endedAt`, each step's `doing` (its current tool call) and a
	// reviewer's `issues`, and a finished review its `result` (the summary's text and findings, lib/acp/run-results.js).
	// Listed with "agent-parallel"; an older app ignores the fields.
	"agent-run-results",
	// Result card (T-104): the `turn/result` SSE frame at the end of each turn (lib/turn-result.js). Listed only while
	// `turnResult.enabled` is on (default on); old apps ignore the frame.
	"turn-result",
	// Token history (T-135): GET /api/usage/history (lib/usage-history.js). Listed only while `usageHistory.enabled` is on
	// (default on); the data stays on this computer and goes only to the phone.
	"usage-history",
	// Quota per agent (T-134): GET /api/quota/agents (lib/quota/service.js), detected agents only, and 20% / 5% pushes.
	// Listed while `quota.enabled` is on (default on).
	"agent-quota",
]);
export function registerFeature(name) {
	if (!DYNAMIC_FEATURES.includes(name)) throw new Error(`not a dynamic feature: ${name}`);
	dynamicFeatures.set(name, (dynamicFeatures.get(name) ?? 0) + 1);
	let done = false;
	return () => {
		if (done) return;
		done = true;
		const n = (dynamicFeatures.get(name) ?? 1) - 1;
		if (n <= 0) dynamicFeatures.delete(name);
		else dynamicFeatures.set(name, n);
	};
}
/** Phone actions (T-41). Reported only when the host took the tool registrations: see lib/phone-actions.js. */
export const PHONE_ACTIONS_FEATURE = "phone-actions";
/** Screen control on the site APK (T-99). Reported only when the host took the tools: see lib/screen-control.js. */
export const SCREEN_CONTROL_FEATURE = "screen-control";

/** Apps older than this can't work with this plugin (none so far). */
export const MIN_APP_VERSION = "3.0.0";

/** The fields `/bootstrap` and the `hello` frame carry. */
export const protocolInfo = (extraFeatures = []) => ({
	protocol: { min: PROTOCOL.min, max: PROTOCOL.max },
	features: [...FEATURES, ...dynamicFeatures.keys(), ...extraFeatures],
	minAppVersion: MIN_APP_VERSION,
});
