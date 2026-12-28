/**
 * The memory store of one plugin instance and everything that reads or writes it (moved out of lib/index.js,
 * 2026-12-15): opened on first use, the prompt context, the write hook, the routes, closed on unload.
 *
 * T-357 (D127): a companion of the phone's camp whose switch is on has her own scope (companion-scope.js). Her
 * session reads that scope only, writes into that scope only, also while the computer's memory is off in the config:
 * her switch is the user's yes for it. The computer's other memories reach her only with `others`, and only while
 * the computer's memory is on.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createCompanionSessions } from "../companion-sessions.js";
import { companionScope } from "./companion-scope.js";
import { createCompanionRoutes } from "./companion-routes.js";
import { createMemoryContextProvider, installMemoryContext, memoryBlock, mutedBlock } from "./context.js";
import { createMemoryRoutes } from "./routes.js";
import { openMemoryStore, scopesVisibleTo, wipeMemoryFiles } from "./store.js";
import { createMemoryTurnHook } from "./turn-hook.js";

/** Her memories in one prompt: at most this many characters (the computer's own: 1,500). */
export const MAX_COMPANION_MEMORY_CHARS = 1200;

/** The memory text of her session: one block, her own facts, with `others` also what this mode may read. */
export function companionMemoryText({ store, her, mode, withOthers }) {
	const others = her.others && withOthers;
	const scopes = [companionScope(her.key), ...(others ? scopesVisibleTo(mode) : [])];
	const body = store.contextFor(scopes, { maxChars: MAX_COMPANION_MEMORY_CHARS });
	// The "do not bring up" list is the computer's: without `others` she is not told it, and reads nothing it is about.
	return [memoryBlock(body), others ? mutedBlock(store.mutedTermsFor()) : ""].filter((t) => t !== "").join("\n\n");
}

export function createMemoryHost({ dir, enabled, getMode, blocksToText, broadcast, logger, shortId }) {
	const companions = createCompanionSessions({ dir, logger });
	let opened = null;
	let failed = null;
	// 懒加载：没人用时完全不碰磁盘，也不创建 memory.db。仍然只有本机文件，不经过任何服务器。
	const open = () => {
		if (failed) throw failed;
		if (opened) return opened;
		try {
			opened = openMemoryStore({ dir });
		} catch (err) {
			// 记下失败原因而不是每请求重试：磁盘满/权限错时反复 open 只会更糟。
			failed = err;
			logger.warn(`mobile-remote: 记忆库打不开（${err?.message ?? err}）——记忆功能不可用，其它功能不受影响`);
			throw failed;
		}
		return opened;
	};
	/** The computer's memory: null while it is off in the config. */
	const getStore = () => (enabled() ? open() : null);
	/** Hers: `create` false answers null while no memory was ever written. */
	const getHerStore = ({ create = true } = {}) => (opened || create || existsSync(join(dir, "memory.db")) ? open() : null);

	const turns = createMemoryTurnHook({
		enabled,
		getStore: (hers) => (hers ? getHerStore() : getStore()),
		scopeOf: (session) => {
			const her = companions.of(session);
			if (!her) return undefined;
			return her.inner || her.fork ? null : companionScope(her.key);
		},
		getMode, blocksToText, broadcast, logger, shortId,
	});
	const general = createMemoryContextProvider({ getStore, getMode });
	/** Every prompt assembly: her session gets hers, her sub-agents nothing, everyone else what they always got. */
	const provide = (assembly) => {
		let her;
		try {
			her = companions.of(assembly?.scope);
		} catch {
			return "";
		}
		if (!her) return general(assembly);
		if (her.inner) return "";
		try {
			const store = getHerStore({ create: false });
			return store ? companionMemoryText({ store, her, mode: getMode(), withOthers: enabled() }) : "";
		} catch {
			return "";
		}
	};

	return {
		companions,
		turns,
		getStore,
		/** For a backup: the computer's memory, or with it off the store that holds only companions' memories. */
		getBackupStore: () => getStore() ?? (companions.list().length > 0 ? getHerStore({ create: false }) : null),
		/** @returns {boolean} false when the host has no systemPrompt service: memories are kept but never read */
		install: (ctx) => installMemoryContext(ctx, provide),
		handleMemory: createMemoryRoutes({
			store: getStore,
			// T-63: "delete all memory" while memory is off (or the store failed to open) deletes the files.
			wipe: () => (opened ? opened.removeAll() : wipeMemoryFiles(dir)),
			// T-63 fix: what the user said this turn waits in `turns` until turn/end, then gets extracted into memory.
			// "Delete all" must drop it too, or it is written back after the wipe.
			onDeleteAll: () => turns.clear(),
		}),
		handleCompanions: createCompanionRoutes({ companions, getStore: getHerStore, turns, broadcast, logger }),
		/** 关闭 SQLite 句柄（WAL 才会有机会 checkpoint 回主库）。 */
		close() {
			try {
				opened?.close();
			} catch {
				// 已关闭或打不开过，忽略
			}
			opened = null;
		},
	};
}
