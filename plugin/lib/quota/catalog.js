/**
 * Where each agent's quota or balance can be read officially (T-134). Data only; the evidence, with URLs, is in
 * docs/research/quota-sources-2026-12-03.md. Keys: "dsh" (the DSH host itself) and every id in the bundled ACP
 * registry snapshot (test/quota-catalog.test.mjs keeps them in step).
 *
 * verdict
 *   official            an official source is read today (`sources[].wired`, or `reader`: read by lib/quota/service.js
 *                       through the agent's own program)
 *   official-not-wired  an official or documented route exists, no reader yet (owner decides; see the doc)
 *   owner-review        a reader exists but may be outside the red lines
 *   byo-provider        the agent runs on the user's own provider key: quota is the provider's, not the agent's
 *   none                nothing official: "unavailable"
 * sources[].review: "official" = shown; "owner" = held as `awaiting-owner` until the owner rules.
 */

const D = {
	deepseekBalance: "https://api-docs.deepseek.com/api/get-user-balance",
	claudeStatusline: "https://code.claude.com/docs/en/statusline",
	claudeSdk: "https://code.claude.com/docs/en/agent-sdk/typescript",
	codexAppServer: "https://developers.openai.com/codex/app-server",
	opencodeGo: "https://opencode.ai/docs/console/go/#usage",
	geminiQuota: "https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/quota-and-pricing.md",
	copilotBilling: "https://docs.github.com/en/rest/billing/usage",
	moonshotBalance: "https://platform.kimi.ai/docs/api/balance",
	kimiCode: "https://www.kimi.com/code/docs/en/kimi-code/membership.html",
	minimax: "https://platform.minimax.io/docs/m-plan/faq",
	mistralBudget: "https://docs.mistral.ai/api/endpoint/beta/billing",
	xaiBilling: "https://docs.x.ai/developers/rest-api-reference/management/billing",
	qoderUsage: "https://docs.qoder.com/cli/sdk/cost-usage",
	openrouterKey: "https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key",
	anthropicHeaders: "https://platform.claude.com/docs/en/api/rate-limits",
	glmPlugin: "https://docs.z.ai/devpack/extension/usage-query-plugin",
	cursorAdmin: "https://cursor.com/docs/account/teams/admin-api",
	ampPricing: "https://ampcode.com/docs/pricing",
	kiroUsage: "https://kiro.dev/docs/cli/reference/slash-commands/",
	antigravity: "https://antigravity.google/docs/cli/credits.md",
	antigravityUsage: "https://antigravity.google/docs/cli/commands/usage.md",
	claudeUsageReport: "https://code.claude.com/docs/en/agent-sdk/typescript#sdkusagereport",
	factoryAnalytics: "https://docs.factory.com/reference/analytics-api",
	devinConsumption: "https://docs.devin.ai/api-reference/v3/consumption/consumption-daily",
	auggie: "https://docs.augmentcode.com/cli/reference",
	cortex: "https://docs.snowflake.com/sql-reference/account-usage/cortex_code_cli_usage_history",
	mmxCli: "https://github.com/MiniMax-AI/cli",
	grokCli: "https://x.ai/cli/install.sh", // the CLI's installer; its user guide is installed with it (~/.grok/docs)
	qwenAuth: "https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/auth.md",
};

const none = (...docs) => Object.freeze({ verdict: "none", reason: "no-official-source", docs });
const notWired = (...docs) => Object.freeze({ verdict: "official-not-wired", reason: "official-not-wired", docs });
const program = (reader, ...docs) => Object.freeze({ verdict: "official", reason: "read-by-service", reader, docs });
const byo = (...docs) => Object.freeze({ verdict: "byo-provider", reason: "byo-provider", docs: docs.length ? docs : [D.openrouterKey, D.anthropicHeaders] });

export const QUOTA_ROUTES = Object.freeze({
	// The DSH host's own model providers: the three sources `queryAccountUsage` already reads.
	dsh: Object.freeze({
		verdict: "official",
		docs: [D.deepseekBalance, D.opencodeGo],
		sources: Object.freeze([
			Object.freeze({ id: "deepseek", review: "official", wired: true }),
			// dsh-codex-connect: community plugin, Codex CLI's OAuth client id, private chatgpt.com/backend-api/wham/usage.
			Object.freeze({ id: "codex", review: "owner", wired: true }),
			// T-134: the documented GET /inference/go/v1/usage (was the undocumented /zen/go/v1/usage).
			Object.freeze({ id: "opencode-go", review: "official", wired: true }),
		]),
	}),

	// T-134: read by lib/quota/service.js through the user's own program (no token, no private URL).
	"claude-acp": program("claude", D.claudeUsageReport, D.claudeStatusline, D.claudeSdk), // `claude -p /usage` usage_report; Pro/Max
	"codex-acp": program("codex", D.codexAppServer), // `codex app-server` account/rateLimits/read

	"antigravity-acp": program("antigravity", D.antigravityUsage, D.antigravity), // T-377: `agy usage --json`, agy 1.5.22+
	// 2026-12-25: `grok usage --json` (CLI 1.0.106+; the guide ships with the CLI, user-guide/17-sessions.md). It answers only
	// where Grok runs through its background service; a successful answer's shape is not verified (lib/quota/grok.js).
	"grok-build": program("grok", D.grokCli),

	// Official route exists, nothing built yet.
	opencode: notWired(D.opencodeGo), // GET /inference/go/v1/usage with a Go key the user gives DSH
	"opencode-v2": notWired(D.opencodeGo),
	"github-copilot-cli": notWired(D.copilotBilling), // usage (not remaining) with a user-made fine-grained token
	kimi: notWired(D.moonshotBalance), // Moonshot API-key balance; Kimi Code plan has /usage only
	"minimax-code": program("minimax", D.minimax, D.mmxCli), // T-230: the user's `mmx quota show --output json`
	"mistral-vibe": notWired(D.mistralBudget), // /v1/billing/budget (beta): vibe_budget usage_percentage, reset_at
	qoder: notWired(D.qoderUsage), // SDK getUsageInfo(); T-230: its wire to `qodercli --sdk` is internal to the SDK, not wired

	// The user's own provider key: quota is the provider's (OpenRouter /api/v1/key, provider headers, balances).
	cline: byo(D.openrouterKey),
	kilo: byo(D.openrouterKey),
	"crow-cli": byo(),
	deepagents: byo(),
	dirac: byo(),
	"fast-agent": byo(),
	goose: byo(),
	harn: byo(),
	"minion-code": byo(),
	"pi-acp": byo(),
	vtcode: byo(),
	autohand: byo(),
	nova: byo(),
	sigit: byo(),

	// Nothing official a program can read.
	gemini: none(D.geminiQuota), // published daily limits; /stats is interactive; retrieveUserQuota is private
	"qwen-code": none(D.qwenAuth), // Alibaba BSS QueryAccountBalance is the whole cloud account, not the plan
	"kimi-code": none(D.kimiCode), // /usage command only
	"glm-acp-agent": none(D.glmPlugin), // plugin command; /api/monitor/usage/quota/limit is private
	cursor: none(D.cursorAdmin), // re-checked 12-04: Admin API is teams-only (admin key), spend and request counts, no remaining or reset
	"amp-acp": none(D.ampPricing), // `amp usage` prints text
	"factory-droid": none(D.factoryAnalytics), // enterprise consumption only
	kiro: none(D.kiroUsage), // /usage command only
	devin: none(D.devinConsumption), // enterprise consumption only
	auggie: none(D.auggie), // per-run --show-credits
	"cortex-code": none(D.cortex), // SQL consumption view, up to 1 h late
	"codebuddy-code": none(),
	poolside: none(),
	junie: none(),
	bob: none(),
	dimcode: none(),
	stakpak: none(),
	kimchi: none(),
	"muse-code": none(),
	"agoragentic-acp": none(),
	"corust-agent": none(),
	// 2026-12-11: ACP agents outside the registry (lib/acp/registry.js EXTRA_AGENTS): the user's own provider keys.
	"hermes-agent": byo(),
	openhands: byo(),
	ante: byo(),
	octomind: byo(),
	"gitlab-duo": none(), // 2026-12-11: new in the ACP registry; no official quota source checked yet, so "unavailable"
});

const UNKNOWN = none();

/** The route for an agent id; an id not listed is "none". */
export function routeFor(agent) {
	return typeof agent === "string" && Object.hasOwn(QUOTA_ROUTES, agent) ? QUOTA_ROUTES[agent] : UNKNOWN;
}
