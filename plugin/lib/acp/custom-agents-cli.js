/**
 * `dsh-mobile-agents custom …` (T-405): add, list and remove custom ACP agents on this computer.
 *
 *   dsh-mobile-agents custom list
 *   dsh-mobile-agents custom add <name> [--id custom-<slug>] -- <absolute command path> [args…]
 *   dsh-mobile-agents custom remove <id>
 *
 * Adding and removing ask for a typed "yes" on the computer's own terminal, and are refused when stdin is not a
 * terminal or when this runs under an agent the Hub started (lib/acp/custom-agents.js says why). The new agent's
 * "connect" switch is off; the user turns it on from the phone or with `dsh-mobile-agents allow <id>`.
 */
import { createInterface } from "node:readline/promises";
import { CUSTOM_ID, HUB_AGENT_ENV, MAX_CUSTOM_AGENTS, checkEntry, cleanName, readCustomAgents } from "./custom-agents.js";
import { writeCustomAgents } from "./custom-agents-write.js";
import { SwitchStore } from "./switches.js";

export const CUSTOM_USAGE = "       dsh-mobile-agents custom list | custom add <name> [--id custom-<slug>] -- <command path> [args…] | custom remove <id>";

const REASONS = {
	"bad-id": "the id must be custom- followed by lower-case letters, digits and dashes",
	"bad-args": "the arguments must be at most 32 plain strings",
	"bad-command": "give the command as an absolute path",
	"not-absolute": "give the command as an absolute path (for example the output of `command -v <name>`)",
	"not-found": "no file at that path",
	"not-a-file": "that path is not a file",
	"not-executable": "that file cannot be run (chmod +x?)",
	"refused-command": "a shell, an interpreter or a launcher cannot be an agent's command; give the agent's own executable",
};

const slug = (name) => `custom-${name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 38).replace(/-+$/, "")}`;

/** The computer's own terminal: refuses to answer when stdin is not one. */
export const processTerminal = {
	get isTTY() {
		return Boolean(process.stdin.isTTY);
	},
	async ask(question) {
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		try {
			return await rl.question(question);
		} finally {
			rl.close();
		}
	},
};

/** May this process write? A reason when not. */
function writeRefusal(env, tty) {
	if (env?.[HUB_AGENT_ENV]) return "refused: this runs under an agent started by DSH Mobile; add custom agents yourself in a terminal on this computer";
	if (!tty?.isTTY) return "refused: run this in a terminal on this computer (it asks you to confirm)";
	return null;
}

const confirmed = async (tty, question) => /^y(es)?$/i.test(String((await tty.ask(`${question} Type yes to confirm: `)) ?? "").trim());

export async function customCommand(argv, { dir, out, err, env = process.env, tty = processTerminal }) {
	const [sub, ...rest] = argv;
	const current = () => readCustomAgents({ dir });
	if (sub === "list") {
		const r = current();
		if (r.problem) err(`custom-agents.json is not used: ${r.problem}`);
		for (const a of r.agents) out(`${a.id.padEnd(22)} ${a.name.slice(0, 22).padEnd(22)} ${[a.command, ...a.args].join(" ")}`);
		for (const x of r.refused) out(`${(x.id || "?").padEnd(22)} (left out: ${REASONS[x.reason] ?? x.reason})`);
		if (r.agents.length === 0 && r.refused.length === 0) out("no custom agents");
		return 0;
	}
	if (sub === "add") {
		const dash = rest.indexOf("--");
		const head = dash < 0 ? rest : rest.slice(0, dash);
		const [command, ...args] = dash < 0 ? [] : rest.slice(dash + 1);
		const idAt = head.indexOf("--id");
		const id = idAt >= 0 ? head[idAt + 1] : undefined;
		const name = cleanName(head.filter((_, i) => idAt < 0 || (i !== idAt && i !== idAt + 1)).join(" "));
		if (!name || !command) {
			err(`usage:\n${CUSTOM_USAGE}`);
			return 2;
		}
		const entry = checkEntry({ id: id ?? slug(name), name, command, args });
		if (!entry.agent) {
			err(`not added: ${REASONS[entry.reason] ?? entry.reason}`);
			return 1;
		}
		const refusal = writeRefusal(env, tty);
		if (refusal) {
			err(refusal);
			return 1;
		}
		const r = current();
		if (r.problem) {
			err(`not added: custom-agents.json is not used (${r.problem}); fix or remove it first`);
			return 1;
		}
		if (r.agents.some((a) => a.id === entry.id)) {
			err(`"${entry.id}" exists; remove it first (dsh-mobile-agents custom remove ${entry.id})`);
			return 1;
		}
		if (r.agents.length >= MAX_CUSTOM_AGENTS) {
			err(`at most ${MAX_CUSTOM_AGENTS} custom agents`);
			return 1;
		}
		const a = entry.agent;
		if (!(await confirmed(tty, `Add "${a.name}" (${a.id}), started as: ${[a.command, ...a.args].join(" ")}?`))) {
			err("nothing changed");
			return 1;
		}
		new SwitchStore({ dir }).set(a.id, { connect: false }); // D23: off until the user allows it
		writeCustomAgents(dir, [...r.agents, a]);
		out(`${a.id}: added, connect:off. Allow it on the phone or with: dsh-mobile-agents allow ${a.id}`);
		return 0;
	}
	if (sub === "remove" && rest[0]) {
		const id = rest[0];
		if (!CUSTOM_ID.test(id)) {
			err(REASONS["bad-id"]);
			return 2;
		}
		const refusal = writeRefusal(env, tty);
		if (refusal) {
			err(refusal);
			return 1;
		}
		const r = current();
		if (!r.agents.some((a) => a.id === id)) {
			err(`no custom agent "${id}"`);
			return 1;
		}
		if (!(await confirmed(tty, `Remove ${id}?`))) {
			err("nothing changed");
			return 1;
		}
		new SwitchStore({ dir }).set(id, { connect: false });
		writeCustomAgents(dir, r.agents.filter((a) => a.id !== id));
		out(`${id}: removed`);
		return 0;
	}
	err(`usage:\n${CUSTOM_USAGE}`);
	return 2;
}
