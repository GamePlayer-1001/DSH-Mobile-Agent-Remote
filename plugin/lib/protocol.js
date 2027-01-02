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
	// T-330: Team mode per conversation, POST /api/team/enabled (lib/host-team.js) through the gateway's
	// `agentTeams/setEnabled`; GET /api/team/tasks adds `canSet`. Older plugins: no switch.
	"agent-team-switch",
	// T-333: GET /api/interrupted lists the turns a restart of the computer's DSH cut off; POST /api/interrupted/resume
	// and /dismiss (lib/interrupted-turns.js, lib/routes/interrupted.js). Never resumes by itself. Older plugins: no banner.
	"interrupted-turns",
	// T-374: "seems stuck" by kind (lib/stall-watch.js): POST /api/stall/nudge (lib/routes/stall.js) and POST
	// /api/agents/handoff `peek: true` (another agent's read-only look); `resumeAfterLimit` in PATCH /api/assistant.
	// Both actions only on the user's tap. Older plugins: the app shows the notification without the two buttons.
	"stall-actions",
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
	// T-332: the task timeline (D119). GET /api/timeline?sessionId= reads DSH 0.3's Timeline projection (null and
	// `installed: false` on hosts without it); POST /api/timeline/edit pauses, resumes, sets a priority or leaves a note
	// through the host's Timeline service; POST /api/timeline/enable switches the bundle on when the user confirms
	// (lib/host-timeline.js). Older plugins: the app keeps its to-do panel and shows nothing new.
	"timeline",
	// T-336: where a conversation's tools run. GET /api/exec-host?sessionId= (this computer or a saved SSH computer, from
	// DSH 0.3's optional "execHostOption"; `available: false` without it), GET /api/exec-host/dirs and POST
	// /api/exec-host/select {confirm:true} (lib/host-exec-host.js). Older plugins: the app shows no "Runs on" row.
	"exec-host",
	// T-423: DSH 0.4's folders on other computers (a workspace per folder, its conversations run there). GET
	// /api/exec-host/workspaces (hosts and remote workspaces, `available: false` without the host's bundle), POST
	// /api/exec-host/connect {host} with GET polling for the stage, POST /api/exec-host/workspaces {host, cwd}; GET
	// /api/exec-host answers `fixed: true` there (lib/host-exec-workspaces.js). Older plugins: no remote folders.
	"exec-host-workspaces",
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
	// T-189: update this plugin from the phone. GET /api/plugin-update lists the newer versions the host's plugin manager
	// read from the registry on this computer; POST /api/plugin-update {version, confirm:true} runs the host's own
	// updateBundle; GET /api/plugin-update/status reads the outcome, kept across the restart of this plugin
	// (lib/plugin-update.js). Paired phones over encrypted paths only. A DSH without updateBundle answers 503.
	"plugin-update",
	// Pull-request status (T-191): POST /api/pr-status (the list's chips, batched) and /api/pr-status/detail (the detail
	// card and the PR page), read on this computer with `gh pr view --json` in authorised folders only (lib/pr-status.js).
	// View only; the phone never gets a GitHub token. Older plugins: the app shows no chip and no PR card.
	"pr-status",
	// Reply versions (T-195): GET|POST /api/reply-versions (lib/reply-versions.js); `GET /api/sessions?versions=1` folds a
	// chat's forks into its row (`versions`: how many sessions it has); archiving any version archives the whole chat.
	// Without it the app regenerates in a new chat (T-160) and lists every fork.
	"reply-versions",
	// T-212 (1): `@` a conversation. POST /api/send and /api/agents/send take `refs: [{type: "conversation", id, title}]`
	// (at most 3); this computer reads each conversation's last messages, capped, and adds them after the text as marked
	// reference blocks the timeline leaves out (lib/conversation-mentions.js). Older plugins: the app has no Conversations tab.
	"conversation-mentions",
	// T-212 (2): side questions. GET /api/side-question/support, POST /api/side-question, GET /api/side-question/answer,
	// POST /api/side-question/drop (lib/side-question.js): a temporary fork (DSH) or a parallel read-only session (Agent
	// Hub) answers one question without touching the running turn; forks are left out of the session lists and
	// archived (or ended) when dropped. Older plugins: the app offers only "steer".
	"side-question",
	// T-200: GET /api/log-summary, a summary of this plugin's warnings and errors since it started, scrubbed on this computer
	// (lib/log-summary.js), for the phone's one-step diagnostic report. Older plugins: the report says it needs an update.
	"log-summary",
	// Owner 2026-12-11: GET /api/log-tail, the last lines of every level from the plugin's scrubbed on-disk log (lib/log-summary.js),
	// attached to "Report a problem". Older plugins: the report keeps the summary only.
	"log-tail",
	// T-225: resuming the live stream. Every `/events` frame carries `streamSeq`; a phone that reconnects with the header
	// `x-dsh-stream-cursor: <epoch>:<seq>` gets the frames it missed, in order, after `hello` (`hello.stream`: epoch, seq,
	// resumed). GET /api/notifications?since=<epoch>:<version> answers only what changed (`delta`, `removed`). A cursor
	// that is too old, from another epoch or too large to replay is answered in full (lib/event-stream-log.js).
	"stream-resume",
	// T-234 (1): GET /api/sessions?since=<epoch>:<version> answers only the rows added or changed and the ids removed
	// since that version (`delta`, `removed`, `list`); `limit` and `after` page the whole list (keyset, newest first).
	// Works with `versions=1` and leaves side-question forks out, as the full list does (lib/list-delta.js).
	"session-list-delta",
	// T-226: GET /api/plugin-update/latest says whether npm has a newer plugin than this copy (`latest`, and `beta` for a
	// prerelease install), read on this computer and kept for 6 hours (lib/plugin-latest.js). The phone shows one card
	// that opens the T-189 update. Paired phones over encrypted paths only. Older plugins: the phone shows nothing.
	"plugin-update-notice",
	// T-228: the lock-screen card carries the agent's plan step (`step: {n, of, done, text?}` in the Live Activity content
	// state, lib/live-activity.js stepOf), and an Android phone that registers for notifications with `caps: ["progress"]`
	// and its card `labels` gets a push-updated progress card (sealed `kind: "progress"`, lib/progress-push.js). Older
	// plugins: no steps, and the Android card exists only while keep-alive runs.
	"lock-card-steps",
	// T-247: the phone's lock-screen privacy level, `privacy: "locked" | "none"` with its Live Activity, start token and
	// push registrations. `locked`: Live Activity updates go without the title, the step's words and the approval's agent
	// and command; notifications say so for Android to make them private. `none`: the status and counts only, and
	// notifications carry the kind's headline only (lib/live-activity.js applyPrivacy, lib/phone-push.js hiddenWords).
	// Older plugins: cards and notifications as before; the phone still applies the level to what it draws itself.
	"lock-privacy",
	// T-217 follow-up: `confirmStop: true` with a Live Activity or start-token registration: that phone asks before a
	// stop, so its cards carry no `stop` (the card's Stop runs without opening the app and could not ask). Older plugins
	// keep Stop on the card, and it stops at once.
	"card-confirm-stop",
	// T-229: `approval/requested` may carry `diff` (a file edit's unified diff with +/- counts, protected paths never
	// previewed) and `paths` (what a command names, a guess) (lib/approval-diff.js). Older apps ignore both fields.
	"approval-diff",
	// T-221 (1): "Work on a separate branch". POST /api/git/isolate {cwd} makes a worktree and a `dsh-work-<id>` branch
	// next to the repository and answers the folder for the new session; GET /api/git/isolation?sessionId= and
	// POST /api/git/isolation/finish {isolationId, choice: merge|drop} end it from the phone (lib/git-write-service.js).
	// Older plugins: the new-session sheet has no such row.
	"git-isolation",
	// T-221 (2): POST /api/git/switch {sessionId, repositoryId, branch, carryChanges?} switches the session's repository
	// to a local or remote branch. Uncommitted changes are never discarded: `switch-dirty` first, then Git carries them
	// or refuses (`switch-would-overwrite`); never --force. Older plugins: no switch in the branch list.
	"git-switch",
	// T-221 (3): POST /api/git/commit {sessionId, repositoryId, message, scope: staged|all} commits on this computer with
	// its Git; POST /api/git/push/preview answers what would be pushed with a one-time high-risk approval id, and
	// POST /api/git/push {approvalId, allow} runs it: fast-forward only, never --force, only a remote the repository has.
	// Older plugins: no Commit or Push in the Git page or the session's long-press menu.
	"git-commit-push",
	// T-221 (5): GET /api/git/worktree pages the status list (`total`, `nextCursor`; `cursor` + `snapshotId` read the
	// next page from the same snapshot) instead of cutting it at 2,000, and `since=<snapshotId>` answers
	// `unchanged: true` without lists. Older apps send neither and get the first 2,000 rows, `truncated` as before.
	"git-status-pages",
	// T-222: POST /api/mcp/list and /api/mcp/toggle, the MCP servers of DSH, Codex, Antigravity and the project's
	// `.mcp.json`, switched by writing the agent's own config (backup first; secrets never sent) (lib/mcp-config.js).
	"mcp-config",
	// T-222: POST /api/skill-doc, a skill's SKILL.md to read on the phone (lib/routes/mcp.js).
	"skill-doc",
	// T-220: POST /api/workspace-trust, what in a session's folder an agent could run on its own, and "Trust this
	// folder" kept on this computer (lib/workspace-trust.js).
	"workspace-trust",
	// T-223: code search in a session's folder: GET /api/code-search?sessionId=&q=&regex=&case= (DSH sessions) and
	// GET /api/agents/code-search (Agent Hub sessions); ripgrep when installed, else a built-in scan; protected paths
	// and personal secrets are never searched or returned (lib/code-search.js).
	"code-search",
	// T-219: `GET|POST /api/drafts`, unsent composer text per session kept on the computer for the other paired phones
	// (lib/drafts-sync.js): text only, attachments as references already in it; later `updatedAt` wins, `""` clears.
	"drafts-sync",
	// T-240: partial `view` updates on /api/session-folders while session-folders is enabled.
	"session-list-view",
	// T-205: start DSH at login. GET|POST /api/autostart {enabled} adds or removes one login item in the user's own account
	// (lib/autostart.js); POST only from paired phones over encrypted paths. Older plugins: the app shows no such switch.
	"autostart",
	// T-245: file transfer between computers, driven by the phone: POST /api/transfer/prepare|receive|send|cancel,
	// GET /api/transfer/status|out, PUT /api/transfer/in, and the other computer's sealed chunks on
	// /api/transfer-wire/<id> (private LAN only, never the paid relay) (lib/host-transfer.js). Older plugins: no entry.
	"host-transfer",
	// T-243: SSH from the phone terminal to hosts in the computer's ~/.ssh/config (lib/ssh-hosts.js): GET
	// /api/terminal/ssh-hosts lists aliases only; POST /api/terminal/create {sshHost} runs `ssh -- <alias>` there.
	"ssh-hosts",
	// T-242: dev-server preview, /api/dev-preview/* (lib/dev-preview.js): loopback ports only, encrypted LAN or P2P only.
	"dev-preview",
	// T-222 step 3: MCP Apps, POST /api/mcp-apps/list|open|call|approve|close (lib/mcp-apps.js): a server's `ui://` HTML
	// on a tap, capped (smaller on the paid relay); tool calls only to that server, each approved on the phone unless
	// the tool is read-only. Older plugins: no Apps entry on the MCP servers page. Also POST /api/mcp-apps/for-tool: the
	// chat's "Open app" on an MCP tool call (tool list only, asked when the reader expands the card).
	"mcp-apps",
	// T-299 step 3: /bootstrap carries `agentModes` (each agent's read-only and full-auto mode), `riskLabels` (the words
	// for each approval risk reason, per push language) and `capabilities.limits` (this plugin's host-side size limits)
	// (lib/bootstrap-tables.js). Older plugins: the app uses its own copies of these tables.
	"bootstrap-tables",
	// T-335: GET/POST /api/dsh-settings, the settings DSH 0.3 added (persona prefix and suffix, recommendation cards,
	// collapsed replies, concurrent uploads; lib/routes/dsh-settings.js). GET says `available: false` on a host
	// without them. Older plugins: the app shows no such page.
	"dsh-settings",
	// T-334: GET /api/devices and POST /api/devices/remove (lib/routes/devices.js): the paired phones and computers, one
	// removed from a phone (encrypted path, confirm) without the others pairing again. Older plugins: no Devices page.
	"device-list",
	// T-337 (D120): `POST /api/sessions/import[/preview|/file]` copies another agent's session (Agent Hub) or our
	// export (.md / .zip) into a new DSH session (lib/routes/session-import.js). Older plugins: the app has no entry.
	"conversation-import",
	// T-312: POST /api/git/pr/status, /context, /create: commit, push and open a pull request in one go, with the
	// computer's own `gh` (never signed in for the user). Older plugins: the app offers Commit and Push only.
	"git-pr",
	// T-319: POST /api/git/changes and /changes/diff, what a session changed (on a separate branch: everything it
	// would merge), for the phone's change review. Older plugins: a file row opens the Git page's diff as before.
	"git-review",
	// T-311: GET /api/git/checkpoints, POST /api/git/checkpoints/preview and /restore (lib/checkpoints.js): the files
	// after each turn in hidden Git refs; from the phone, the files go back to before a turn and the chat continues in
	// a new session. Older plugins: the result card has no "Go back" row.
	"checkpoints",
	// T-412: the user's own routes (lib/relay/own-routes.js, lib/own-routes-cli.js): a tunnel address in the pairing QR
	// (`t=`, Noise only), the user's TURN in the P2P signal handshake. Without it the phone's guide says to update the
	// plugin first (the T-397 "own-relay" feature, a Worker deploy, is gone).
	"own-routes",
	// T-371 (D130): POST /api/pairing/introduce and /api/pairing/vouch (lib/routes/intro.js, lib/peer/introduce.js): after
	// one scan the phone may pair with the computers this one is mutually paired with, each confirming on its own
	// screen. Without it the app pairs this computer only (one scan per computer, as before).
	"scan-once",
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
	// 协同 (T-390, H1): `/api/agents/group*` (lib/acp/collab/index.js), frames `group/message` and `group/state`, and
	// `groupId` / `seatId` on a seat's approval and question cards. Listed while `agentHub.enabled` and
	// `agentHub.roundtable` are both on; it replaces the old team discussion (`roundtable`, no longer listed: an older
	// app hides its discussion entry, and `/api/agents/discussion*` answers 410 `discussion-replaced`). Older plugins:
	// the app shows 协同 as needing a plugin update.
	"collab",
	// 协同 H2 (T-390): the work phase. A host's task table becomes a plan card (`kind: "plan"`); `/api/agents/group/<id>/
	// plan|board|task/<T…>|merge`, frame `group/board`; messages `handback`, `check`, `merge`, `final`; seat level
	// `branch-write`. Listed with "collab".
	"collab-board",
	// 协同 (T-390): the group @ picker's Files tab (`GET /api/agents/group/<id>/file-mentions?q=`, the group's folder)
	// and Conversations tab (`refs` on `/send`, read on this computer; the phone gets back only their titles). Listed
	// with "collab"; without it the app's picker has only the Members tab.
	"collab-mentions",
	// 协同 H3 (T-390): seats on another computer that is mutually paired with this one (design H3.zh-CN.md). Phone:
	// `GET /api/agents/collab-remote/computers`, `POST .../ssh`, seats may carry `computerId`, a task row may carry
	// `remote` (its transfer state). Computers: `/api/agents/collab-remote/{hello,have,blob,turn,task,job,cancel}`.
	// Listed only with `agentHub.collabRemote` on (off by default) and "collab".
	"collab-remote",
	// D73: `preset: "review-together"` of POST /api/agents/handoff (several read-only reviews, then one summary), `stop`
	// of a preset run, and per-step `state` / `pending` in its status. Listed with "agent-parallel".
	"agent-review-together",
	// D78: a preset run's status also carries `startedAt` / `endedAt`, each step's `doing` (its current tool call) and a
	// reviewer's `issues`, and a finished review its `result` (the summary's text and findings, lib/acp/run-results.js).
	// Listed with "agent-parallel"; an older app ignores the fields.
	"agent-run-results",
	// T-366, T-367: `/api/agents/template-run` (lib/acp/template-run.js): a chat template run as one step, a multi-step
	// template as several; each step one agent at one permission, gates wait for the phone. Listed with "agents".
	"agent-template-steps",
	// T-241 (D87): `POST /api/agents/config` takes each agent's full-auto mode (lib/acp/permission-levels.js) on a live
	// session when the body says `confirmFullAuto: true`; never on a new session, never remembered. Listed with "agents";
	// without it the phone offers only the modes that ask it.
	"agent-full-auto",
	// T-356 (T-316): POST /api/agents/handoff without a `note` opens the new session and waits: no turn starts, and the
	// context goes with the user's first message there (`waiting: true`; `handoff` in /api/agents/history says what was
	// taken over). Listed with "agent-parallel"; an older plugin starts an empty turn, so the app asks for the first message.
	"agent-handoff-wait",
	// T-356 (T-316): POST /api/agents/handoff takes a DSH conversation's id as `sourceSessionId`, and POST
	// /api/sessions/import with `source: { kind: "agent", handoff: true, … }` opens a DSH conversation that takes an
	// agent's session over (within the hand-off budget, always a new one). Without it the DSH chat has no agent label.
	"agent-handoff-dsh",
	// Result card (T-104): the `turn/result` SSE frame at the end of each turn (lib/turn-result.js). Listed only while
	// `turnResult.enabled` is on (default on); old apps ignore the frame.
	"turn-result",
	// T-239: once-only compaction recovery and GET /api/context-restored, while contextRestore.enabled is on.
	"context-restore",
	// T-239: GET/PUT /api/translation, while translationCache.enabled is on; the phone does the translating.
	"translation-cache",
	// Token history (T-135): GET /api/usage/history (lib/usage-history.js). Listed only while `usageHistory.enabled` is on
	// (default on); the data stays on this computer and goes only to the phone.
	"usage-history",
	// Quota per agent (T-134): GET /api/quota/agents (lib/quota/service.js), detected agents only, and 20% / 5% pushes.
	// Listed while `quota.enabled` is on (default on).
	"agent-quota",
	// T-184 option 2: a quota row may carry `routedVia` ("magpie" | "local-gateway") when the agent's config sends it
	// through a gateway on this computer. Listed with "agent-quota"; an older app ignores the field.
	"agent-quota-routed",
	// T-184 option 3: `GET|POST /api/quota/magpie` (the off-by-default switch) and the "magpie" agent row with
	// `from: "magpie"` while it is on; the answer of /api/quota/agents carries `magpie: { enabled, detected }`.
	// Listed with "agent-quota".
	"agent-quota-magpie",
	// T-230: `GET|POST /api/quota/alerts` (adjustable levels, reset-early, sudden-drop and dropping-while-idle alerts,
	// quiet hours respected). Listed with "agent-quota".
	"agent-quota-alerts",
	// T-230 (D87): the "cockpit" agent row, `from: "cockpit"`, one source per account Cockpit Tools keeps, read through
	// its own `cockpit-cli` (list and quota; never refresh or sign in; T-258/D100: `account switch` only for the phone's confirmed
	// request, while the computer's `quota.accountSwitch` is on, `POST /api/quota/switch`, `GET /api/quota/switches`). Listed with "agent-quota".
	"agent-quota-cockpit",
	// Templates synced per computer (T-187, D79): GET/POST /api/templates (lib/templates-sync.js), phones only. Listed
	// while `templateSync.enabled` is on (default on); without it each phone keeps its templates to itself.
	"template-sync",
	// T-357 (D127): /api/companions* (lib/memory/companion-routes.js): a camp companion's own persona and memories in her own
	// session only, off until the phone switches her on. Listed when the host has the prompt service. Older plugins: no switch.
	"companion-scope",
	// Session folders (T-192): GET|POST /api/session-folders, the user's folders for this computer's sessions
	// (lib/session-folders.js). Listed while `sessionFolders.enabled` is on (default on).
	"session-folders",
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
