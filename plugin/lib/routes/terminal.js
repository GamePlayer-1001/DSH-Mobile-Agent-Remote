/**
 * HTTP routes: the terminal on the phone (T-166, plan §5.23): `/api/terminal/*`. The logic, the checks (encrypted
 * path, paired phone, the per-computer switch) and the limits are in lib/terminal.js; this group claims the prefix
 * in the same tick as the other groups (./route-groups.js) and creates the service the first time it is asked, so
 * lib/index.js carries only the import and the group entry.
 */
import { createTerminalService } from "../terminal.js";
import { NOT_HANDLED } from "./route-groups.js";

const services = new WeakMap();

export function terminalBusy(deps) {
	const service = services.get(deps);
	return Boolean(service?.attachments.size || service?.owned.size);
}

/** The plugin instance's terminal service (one per routeDeps), disposed with the plugin. */
export function terminalServiceOf(deps) {
	let service = services.get(deps);
	if (!service) {
		service = createTerminalService(deps);
		services.set(deps, service);
		try {
			deps.ctx?.effect?.(() => () => service.dispose());
		} catch { /* a host without effects: the streams end with their sockets */ }
	}
	return service;
}

export async function handleTerminalRoutes(deps, req, res, url, rest, method, miss) {
	if (!rest.startsWith("/terminal/")) {
		miss.now = true;
		return NOT_HANDLED;
	}
	await terminalServiceOf(deps).handle(req, res, url, rest.slice("/terminal".length), method);
}
