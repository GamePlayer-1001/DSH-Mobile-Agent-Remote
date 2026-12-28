/**
 * T-299 step 3: tables the app used to copy, sent from the plugin so a change needs no app release.
 *
 * `/bootstrap` carries them while FEATURES lists `bootstrap-tables` (lib/protocol.js):
 *
 *   agentModes:  { "<agent id>": { readOnly?, fullAuto? } }       lib/acp/permission-levels.js
 *   riskLabels:  { "<push lang>": { "<reason>": "words" } }       lib/push-copy.js `risk`, reasons of lib/approval-risk.js
 *   capabilities.limits: { uploadFileBytes, uploadStagedBytes, uploadChunkBytes, messageImageBytes, transferMaxBytes }
 *
 * Every value is the one this plugin enforces or uses itself, read from its own tables, never a copy. The app keeps its
 * own values as the fallback for older plugins, uses min(plugin, phone) where the phone has a limit of its own, and
 * never lets these lower its own handling: the full-auto confirmation stays (a plugin can only add modes that need it),
 * a plan is never answered outside the app, and `risk.level` alone decides the lock-screen category.
 * Agent names are not here: `/api/agents` already carries each agent's own name (D22).
 */
import { FULL_AUTO_MODES, READ_ONLY_MODES } from "./acp/permission-levels.js";
import { RISK_REASONS } from "./approval-risk.js";
import { TRANSFER_LIMITS } from "./host-transfer.js";
import { MAX_MESSAGE_IMAGE_BYTES } from "./image-limits.js";
import { PUSH_LANGS, PUSH_TEXT } from "./push-copy.js";
import { UPLOAD_LIMITS } from "./resumable-upload.js";

/** The feature name (lib/protocol.js FEATURES; the app's PluginFeature.bootstrapTables). */
export const BOOTSTRAP_TABLES_FEATURE = "bootstrap-tables";

/** Each agent's read-only and full-auto mode. */
export function agentModes() {
	const out = {};
	for (const id of new Set([...Object.keys(READ_ONLY_MODES), ...Object.keys(FULL_AUTO_MODES)])) {
		out[id] = {
			...(Object.hasOwn(READ_ONLY_MODES, id) ? { readOnly: READ_ONLY_MODES[id] } : {}),
			...(Object.hasOwn(FULL_AUTO_MODES, id) ? { fullAuto: FULL_AUTO_MODES[id] } : {}),
		};
	}
	return out;
}

/** The words for each risk reason, in every language the push text has. */
export function riskLabels() {
	const out = {};
	for (const lang of PUSH_LANGS) {
		const risk = PUSH_TEXT[lang]?.risk;
		if (!risk) continue;
		const labels = {};
		for (const r of RISK_REASONS) if (typeof risk[r] === "string" && risk[r] !== "") labels[r] = risk[r];
		out[lang] = labels;
	}
	return out;
}

/** The host-side limits this plugin enforces (resumable uploads, message images, transfers between computers). */
export const HOST_LIMITS = Object.freeze({
	// T-117: no per-file limit besides the staging total (Number.MAX_SAFE_INTEGER: none).
	uploadFileBytes: UPLOAD_LIMITS.fileBytes,
	uploadStagedBytes: UPLOAD_LIMITS.stagedBytes,
	uploadChunkBytes: UPLOAD_LIMITS.chunkBytes,
	// All images of one message together (lib/routes/send.js, lib/acp/hub.js: `images-too-large-total`).
	messageImageBytes: MAX_MESSAGE_IMAGE_BYTES,
	transferMaxBytes: TRANSFER_LIMITS.maxBytes,
});

/** The top-level `/bootstrap` fields (the limits go into `capabilities`). */
export const bootstrapTables = () => ({ agentModes: agentModes(), riskLabels: riskLabels() });
