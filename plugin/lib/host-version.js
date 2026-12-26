/**
 * T-322: the version of the DSH this plugin runs in, for `host.dsh` in `/api/bootstrap`.
 *
 * Read from the host's own package resolver (`ctx.pluginPackages.resolution`, DSH 0.2.2-rc.5 and 0.3.0-rc.1): the
 * `@deepseek-ai/dsh` entry of the installation, so a copy that pnpm put in the profile is never taken for the host.
 * There is no fallback to Node's own lookup for the same reason: a stray copy would report a wrong version, and the
 * phone would ask for an update that is not needed. Unknown = undefined; this never throws.
 */
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?(?:\+[0-9A-Za-z.-]{1,40})?$/;

export function hostDshVersion(ctx) {
	try {
		const entries = ctx.get("pluginPackages")?.resolution?.entries;
		const version = entries?.find((e) => e?.name === "@deepseek-ai/dsh" && e.scope === "installation")?.version;
		return typeof version === "string" && VERSION_RE.test(version) ? version : undefined;
	} catch {
		return undefined;
	}
}
