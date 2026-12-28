/**
 * What a device paired as a computer may ask this computer (D23, T-89/T-94): default deny. It reads the agents
 * allowed into the team discussion (lib/acp/wire.js decides which, and refuses every write), their images, and a
 * `/bootstrap` without sessions. Everything else is a phone's: files, DSH sessions, prompts, approvals, settings,
 * the event stream. T-95 adds what a discussion needs here, one path at a time.
 */
import { parseHubSessionId } from "../acp/hub.js";
import { linkOf } from "../routes/dev-preview.js";

export function computerMayAsk(method, rest, url, deps = null, req = null) {
	if (deps && req && linkOf(deps, req) === "relay" && /^\/attachment(\/|$)/.test(rest)) return false; // T-271 (D96): files never go through the paid relay
	if (rest === "/agents" || rest.startsWith("/agents/")) return true; // the Hub's own checks follow
	if (rest === "/peer/mutual" || rest === "/peer/drop") return true; // T-371: lib/routes/intro.js checks the device kind
	if (method !== "GET" && method !== "HEAD") return false;
	if (rest === "/bootstrap") return true;
	return rest === "/attachment" && parseHubSessionId(url.searchParams.get("sessionId")) !== null;
}
