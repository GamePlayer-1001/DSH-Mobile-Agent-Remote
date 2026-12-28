#!/usr/bin/env node
/**
 * Change the Agent Hub's per-agent switches on this computer (T-89, D23):
 *
 *   dsh-mobile-agents list                        the agents found on this computer and their switches
 *   dsh-mobile-agents allow <agent>               allow it to connect to the phone
 *   dsh-mobile-agents deny <agent>                stop that (also takes it out of team discussions)
 *   dsh-mobile-agents roundtable on|off <agent>   allow it into team discussions (needs "allow" first)
 *
 *   dsh-mobile-agents outside …                   T-317: the outside MCP endpoint (lib/acp/outside-cli.js)
 *   dsh-mobile-agents thread …                    T-317: start, follow and answer sessions through it
 *   dsh-mobile-agents custom …                    T-405: custom ACP agents (lib/acp/custom-agents-cli.js)
 *
 * `<agent>` is the registry id shown by `list` (claude-acp, codex-acp, gemini …), or `dsh`. A running plugin notices
 * the change within half a second and ends what may no longer run. Respects `$DSH_HOME` like DSH itself.
 * Run it with `npx -p @dsh-mobile/mobile-remote dsh-mobile-agents …`, or `node <plugin folder>/lib/acp/cli.js …`.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { acpDir, loadRegistry, matchInstalled } from "./registry.js";
import { DSH_AGENT_ID, SwitchStore } from "./switches.js";
import { OUTSIDE_USAGE, THREAD_USAGE, outsideCommand, threadCommand } from "./outside-cli.js";
import { asCatalogEntry, readCustomAgents } from "./custom-agents.js";
import { CUSTOM_USAGE, customCommand } from "./custom-agents-cli.js";

const USAGE = `usage: dsh-mobile-agents list | allow <agent> | deny <agent> | roundtable on|off <agent>\n${OUTSIDE_USAGE}\n${THREAD_USAGE}\n${CUSTOM_USAGE}`;

/** Runs one command; returns the exit code. `out` / `err` collect the lines (tests read them). */
export async function main(argv, { dir, out = console.log, err = console.error, registry, trusted, findOpts, env, fetchImpl, tty } = {}) {
	if (argv[0] === "outside") return outsideCommand(argv.slice(1), { dir: dir ?? acpDir(), out, err });
	if (argv[0] === "thread") return threadCommand(argv.slice(1), { dir: dir ?? acpDir(), out, err, env, fetchImpl });
	if (argv[0] === "custom") return customCommand(argv.slice(1), { dir: dir ?? acpDir(), out, err, ...(env ? { env } : {}), ...(tty ? { tty } : {}) });
	const store = new SwitchStore(dir ? { dir } : {});
	const known = async () => {
		const reg = registry ? await registry() : await loadRegistry(dir ? { dir } : {});
		const found = matchInstalled(reg.agents ?? [], { ...(findOpts ?? {}), ...(trusted ? { trusted } : {}) }); // launch data: the bundled snapshot
		return [...found, ...readCustomAgents({ dir: dir ?? acpDir() }).agents.map(asCatalogEntry)]; // T-405
	};
	const [cmd, a1, a2] = argv;
	const flag = (s) => `${s.connect ? "connect:on " : "connect:off"} ${s.roundtable ? "discussion:on " : "discussion:off"}`;
	if (cmd === "list") {
		const agents = (await known()).filter((a) => a.commandPath || store.get(a.id).connect);
		out(`${DSH_AGENT_ID.padEnd(22)} DSH                    ${flag(store.get(DSH_AGENT_ID))}`);
		for (const a of agents) out(`${a.id.padEnd(22)} ${a.name.slice(0, 22).padEnd(22)} ${flag(store.get(a.id))}${a.commandPath ? "" : "  (not found on this computer)"}`);
		return 0;
	}
	let id;
	let change;
	if ((cmd === "allow" || cmd === "deny") && a1) {
		id = a1;
		if (id === DSH_AGENT_ID) {
			err("DSH is always connected; use `roundtable on|off dsh` for its team-discussion switch");
			return 2;
		}
		change = { connect: cmd === "allow" };
	} else if (cmd === "roundtable" && (a1 === "on" || a1 === "off") && a2) {
		id = a2;
		change = { roundtable: a1 === "on" };
	} else {
		err(USAGE);
		return 2;
	}
	if (id !== DSH_AGENT_ID && !(await known()).some((a) => a.id === id)) {
		err(`unknown agent "${id}" (see: dsh-mobile-agents list)`);
		return 1;
	}
	if (change.roundtable && id !== DSH_AGENT_ID && !store.get(id).connect) {
		err(`"${id}" must be allowed to connect first: dsh-mobile-agents allow ${id}`);
		return 1;
	}
	try {
		out(`${id}: ${flag(store.set(id, change))}`);
		return 0;
	} catch (e) {
		if (e?.code !== "switches-not-saved") throw e;
		err(`could not save the switches (${e.message}); ${e.applied ? "in effect until the plugin restarts" : "nothing changed"}`);
		return 1;
	}
}

/** Run directly? npm's bin on macOS / Linux is a symlink: argv[1] is the link, import.meta.url the real file. */
function isMain(argv1 = process.argv[1]) {
	if (!argv1) return false;
	try {
		return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMain()) {
	process.exitCode = await main(process.argv.slice(2));
}
