/**
 * T-230: the words of the quota push, in each phone's language. The 20% / 5% lines come from lib/push-copy.js
 * (`quotaCopy`, T-134); this adds the three new alerts (lib/quota/watch.js) and merges everything that fired in one
 * round into one notification. Keys follow PUSH_TEXT (lib/push-copy.js); an unknown language gets English.
 *   {0} name  {1} window  {2} % left  {3} points  {4} minutes
 */
import { PUSH_TEXT, quotaCopy } from "../push-copy.js";

const EN = {
	title: "Quota changed",
	early: "{0} · {1}: reset early, {2}% left",
	drop: "{0} · {1}: down {3} points in {4} min, {2}% left",
	idle: "{0} · {1}: down {3} points with no task running on this computer, {2}% left",
};

export const QUOTA_EVENT_TEXT = {
	"zh-Hans": { title: "额度有变化", early: "{0} · {1}：提前重置了，剩 {2}%", drop: "{0} · {1}：{4} 分钟内掉了 {3} 个百分点，剩 {2}%", idle: "{0} · {1}：这台电脑没有任务在跑，额度仍掉了 {3} 个百分点，剩 {2}%" },
	"zh-Hant": { title: "額度有變化", early: "{0} · {1}：提前重置了，剩 {2}%", drop: "{0} · {1}：{4} 分鐘內掉了 {3} 個百分點，剩 {2}%", idle: "{0} · {1}：這台電腦沒有任務在跑，額度仍掉了 {3} 個百分點，剩 {2}%" },
	ja: { title: "利用枠が変化しました", early: "{0} · {1}: 予定より早くリセット、残り {2}%", drop: "{0} · {1}: {4} 分で {3} ポイント減少、残り {2}%", idle: "{0} · {1}: このコンピュータでタスクが動いていないのに {3} ポイント減少、残り {2}%" },
	ko: { title: "사용 한도가 바뀌었습니다", early: "{0} · {1}: 예정보다 일찍 초기화됨, {2}% 남음", drop: "{0} · {1}: {4}분 동안 {3}포인트 감소, {2}% 남음", idle: "{0} · {1}: 이 컴퓨터에서 실행 중인 작업이 없는데 {3}포인트 감소, {2}% 남음" },
	es: { title: "La cuota ha cambiado", early: "{0} · {1}: se restableció antes de tiempo, queda un {2}%", drop: "{0} · {1}: bajó {3} puntos en {4} min, queda un {2}%", idle: "{0} · {1}: bajó {3} puntos sin ninguna tarea en este ordenador, queda un {2}%" },
	de: { title: "Kontingent hat sich geändert", early: "{0} · {1}: vorzeitig zurückgesetzt, noch {2} %", drop: "{0} · {1}: {3} Punkte in {4} Min. gesunken, noch {2} %", idle: "{0} · {1}: {3} Punkte gesunken, obwohl auf diesem Computer keine Aufgabe läuft, noch {2} %" },
	ru: { title: "Лимит изменился", early: "{0} · {1}: сброшен досрочно, осталось {2}%", drop: "{0} · {1}: минус {3} п. за {4} мин, осталось {2}%", idle: "{0} · {1}: минус {3} п., хотя на этом компьютере нет задач, осталось {2}%" },
	vi: { title: "Hạn mức đã thay đổi", early: "{0} · {1}: được đặt lại sớm, còn {2}%", drop: "{0} · {1}: giảm {3} điểm trong {4} phút, còn {2}%", idle: "{0} · {1}: giảm {3} điểm dù máy tính này không chạy tác vụ nào, còn {2}%" },
};

const one = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/**
 * One push for everything that fired. [items]: `{ type?: "level"|"early"|"drop"|"idle", name, window, remainingPercent,
 * points?, minutes? }`. Only level alerts: the T-134 words unchanged. At most 6 lines.
 */
export function quotaAlertCopy(items) {
	const list = (Array.isArray(items) ? items : []).slice(0, 6);
	const levels = list.filter((i) => !i.type || i.type === "level");
	const levelCopy = quotaCopy(levels);
	return (lang) => {
		if (levels.length === list.length) return levelCopy(lang);
		const t = QUOTA_EVENT_TEXT[lang] ?? EN;
		const q = (PUSH_TEXT[lang] ?? null)?.quota;
		const level = levelCopy(lang).body.split("\n");
		const next = level.pop();
		const windowName = (w) => {
			const parts = String(w).split(" · ");
			const last = parts.pop();
			const words = q ?? { "5h": "5-hour window", weekly: "weekly window", monthly: "monthly window" };
			return [...parts, ["5h", "weekly", "monthly"].includes(last) && words[last] ? words[last] : last].join(" · ");
		};
		const events = list.filter((i) => i.type && i.type !== "level" && t[i.type]).map((i) => t[i.type]
			.replace("{0}", () => one(i.name)).replace("{1}", () => windowName(i.window))
			.replace("{2}", () => String(Math.max(0, Math.floor(i.remainingPercent))))
			.replace("{3}", () => String(Math.max(0, Math.round(i.points ?? 0))))
			.replace("{4}", () => String(Math.max(1, Math.round(i.minutes ?? 1)))));
		return { title: levels.length ? levelCopy(lang).title : t.title, body: [...events, ...(levels.length ? level : []), next].join("\n") };
	};
}
