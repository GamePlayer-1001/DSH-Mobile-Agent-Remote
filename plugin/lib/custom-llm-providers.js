// T-170 stage 2 (D86, D87): the phone's "Model providers" page keeps only the OpenAI protocol and lists no
// unconfigured providers; it offers "Add an OpenAI-protocol provider" instead. Such a provider is stored where
// the desktop's own custom-provider card stores it: a profile under `providers.<route>` of the host's
// `llm-pi-ai` settings, with `api: "openai-completions"`. Writes stay narrow: only routes named
// `custom-<slug>`, only in that namespace, and only when the host lists that namespace as configurable.
import { readSettingsSectionStrict } from "./host-compat.js";

export const CUSTOM_NS = "llm-pi-ai";
const ROUTE_RE = /^custom-[a-z0-9][a-z0-9-]{0,39}$/;

/** Whether this host can hold custom OpenAI-protocol providers (its pi-ai namespace is configurable). */
export function customProvidersSupported(configurable) {
	return Array.isArray(configurable) && configurable.some((c) => c?.settingsNs === CUSTOM_NS);
}

/** Whether `provider` is a route the phone may write as a custom provider. */
export function isCustomRoute(provider) {
	return typeof provider === "string" && ROUTE_RE.test(provider);
}

/** The directory entry a POST for a custom route writes to, or null when it is not one. */
export function customDirEntry(provider, ns, configurable) {
	if (ns !== CUSTOM_NS || !isCustomRoute(provider) || !customProvidersSupported(configurable)) return null;
	return { provider, settingsNs: CUSTOM_NS, settingsPath: ["providers", provider] };
}

/** Rows for the custom OpenAI-protocol providers already saved on this computer. Throws when the settings cannot be read (T-325: not the same as "none saved"). */
export function customProviderRows(settings, configurable) {
	if (!settings || !customProvidersSupported(configurable)) return [];
	const section = readSettingsSectionStrict(settings, CUSTOM_NS);
	if (!section.ok) throw new Error(section.reason);
	const providers = section.value?.providers;
	if (!providers || typeof providers !== "object") return [];
	const rows = [];
	for (const [route, prof] of Object.entries(providers)) {
		if (!isCustomRoute(route) || !prof || typeof prof !== "object") continue;
		rows.push({
			id: route,
			name: typeof prof.displayName === "string" && prof.displayName !== "" ? prof.displayName : route,
			dormant: false,
			custom: true,
			settingsNs: CUSTOM_NS,
			settingsPath: ["providers", route],
			baseURL: typeof prof.baseURL === "string" ? prof.baseURL : null,
			apiKeyRef: typeof prof.apiKeyEnv === "string" && prof.apiKeyEnv !== "" ? prof.apiKeyEnv : null,
			keyConfigured: false,
			keyWritable: false,
			catalogModels: Array.isArray(prof.models) ? prof.models.map((m) => ({ id: m.id, name: m.name ?? m.id })) : null,
			// T-394: the channel's protocol (a profile saved before T-394 is OpenAI chat completions) and its header names.
			api: typeof prof.api === "string" && prof.api !== "" ? prof.api : "openai-completions",
			headerNames: prof.headers && typeof prof.headers === "object" && !Array.isArray(prof.headers) ? Object.keys(prof.headers) : [],
		});
	}
	return rows;
}
