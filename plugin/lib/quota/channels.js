/**
 * T-134: quota alerts on the user's own push channels (ntfy, Bark, Server酱, WeCom, generic: `config.pushUrls`, the same
 * ones task alerts use, no new setup). The caller (lib/quota/service.js) already decides when an alert may go out (quiet
 * hours, one per threshold per window); this only words and sends it. The text is the phone's text in the phone's
 * language: agent name, window and percentage, never an account id or e-mail (the readings carry none into the copy).
 */
export function createQuotaChannels({ targets = () => [], send, lang = () => "en", logger = null } = {}) {
	const list = () => { try { const t = targets(); return Array.isArray(t) ? t : []; } catch { return []; } };
	return {
		/** At least one channel is configured. */
		active: () => typeof send === "function" && list().length > 0,
		/** @param {(lang:string) => {title:string, body:string}} copy @returns {Promise<number>} channels that took it */
		async notify(copy) {
			if (typeof send !== "function") return 0;
			let words;
			try { words = copy(lang() || "en"); } catch { return 0; }
			const lines = String(words.body ?? "").split("\n").filter(Boolean);
			const head = lines[0] ?? "";
			const rest = lines.slice(1).join("\n") || head;
			let delivered = 0;
			for (const target of list()) {
				try {
					const outcome = await send(target, "reminder", words.title, head, rest);
					if (outcome?.ok === false) logger?.warn?.(`mobile-remote: quota alert to "${target?.name}" failed: ${outcome.error}`);
					else delivered += 1;
				} catch (err) {
					logger?.warn?.(`mobile-remote: quota alert to "${target?.name}" failed: ${err?.message ?? err}`);
				}
			}
			return delivered;
		},
	};
}
