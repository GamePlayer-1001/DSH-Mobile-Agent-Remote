/**
 * T-405: writes `~/.dsh/acp/custom-agents.json`. Imported by the command line only (lib/acp/custom-agents-cli.js);
 * the plugin never loads this file (test/acp-custom-agents.test.mjs checks it). Atomic, mode 0600, folder 0700.
 */
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { customAgentsFile } from "./custom-agents.js";

export function writeCustomAgents(dir, agents) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = customAgentsFile(dir);
	const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
	const doc = { v: 1, agents: agents.map((a) => ({ id: a.id, name: a.name, command: a.command, args: [...a.args] })) };
	try {
		writeFileSync(tmp, `${JSON.stringify(doc, null, 1)}\n`, { mode: 0o600 });
		renameSync(tmp, file);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
	try {
		chmodSync(file, 0o600);
	} catch {
		/* Windows */
	}
}
