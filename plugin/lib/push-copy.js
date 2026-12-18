/**
 * T-183: push text in the phone's language.
 *
 * The plugin writes the text of every push (the sealed phone push of lib/phone-push.js, and the PC-side channels
 * of lib/push.js), so it has to know the phone's language: the app sends its language tag (`L10n.lang`, one of the
 * 10 below) with `POST /api/push/register` as `lang`. An older app sends none: that phone gets this computer's
 * language, else English. An older plugin ignores the field, so a new app keeps the old (Chinese) text there.
 *
 * Why here and not the Live Activity way (the phone sending its own translated labels, lib/live-activity.js):
 * older plugins refuse a registration body over 8 KiB (413), and 10 languages of templated lines would not fit
 * beside the key; the bodies are also built from several parts (kind, detail, summary), not one label each.
 *
 * Simplified Chinese is the text the plugin always wrote (lib/notify-copy.js); a test keeps the two equal.
 * Plain text only: no emoji, no subscription claims.
 */

export const PUSH_LANGS = Object.freeze(["zh-Hans", "zh-Hant", "en-US", "en-GB", "ja", "ko", "es", "de", "ru", "vi"]);

/** Any language tag (the app's own, a system locale such as `zh_TW.UTF-8`) → one of PUSH_LANGS, or null. */
export function pushLang(tag) {
	if (typeof tag !== "string") return null;
	const parts = tag.trim().replace(/\..*$/, "").split(/[-_]/).filter(Boolean);
	const lang = (parts[0] ?? "").toLowerCase();
	const rest = parts.slice(1).map((p) => p.toLowerCase());
	if (lang === "zh") return rest.some((p) => p === "hant" || p === "tw" || p === "hk" || p === "mo") ? "zh-Hant" : "zh-Hans";
	if (lang === "en") return rest.includes("gb") ? "en-GB" : "en-US";
	return ["ja", "ko", "es", "de", "ru", "vi"].includes(lang) ? lang : null;
}

/** This computer's language: LC_ALL / LC_MESSAGES / LANG, else the runtime's locale. */
export function hostLang(env = process.env) {
	for (const k of ["LC_ALL", "LC_MESSAGES", "LANG"]) if (env[k] && env[k] !== "C" && env[k] !== "POSIX") return env[k];
	try {
		return Intl.DateTimeFormat().resolvedOptions().locale;
	} catch {
		return "";
	}
}

/** The language for a phone that sent [tag] (or none): its own, else this computer's, else English. */
export function langFor(tag, host = hostLang) {
	return pushLang(tag) ?? pushLang(host()) ?? "en-US";
}

const EN = {
	head: { completed: "Done", "needs-answer": "Needs your confirmation", failed: "Failed", balance: "Balance alert", reminder: "Something is still open", break: "Working for over 2 hours", stalled: "Seems stuck" },
	lines: {
		completed: ["Done.", "Nothing needs you.", "For you to know: {0}", "No next step; waiting for your next task."],
		"needs-answer": ["Needs your confirmation.", "It is waiting for you here.", "{0}", "Reply on your phone to continue."],
		failed: ["It failed.", "No more information.", "{0}", "Ask it to retry, or check the log first."],
		balance: ["The balance is below your threshold.", "Work may stop if it carries on.", "{0}", "To top up, go to the DeepSeek console."],
		reminder: ["Something is still open.", "The details are in the app.", "{0}", "Have a look when it suits you; no rush."],
		break: ["You have been working for over 2 hours.", "Get up and move for a few minutes before you carry on.", "", "If you don't need this reminder, turn it off in settings."],
		stalled: ["It seems stuck.", "No new output for a while.", "{0}", "Open the app to check, or stop it and try again."],
	},
	detail: {
		approval: "Approval request: {0} needs permission", tool: "a tool", waiting: "The agent is waiting for your answer",
		done: "Task completed (turn {0})", doneCut: "Task completed (turn {0}, cut off at max-tokens)", failedTurn: "Task failed (turn {0})",
		cancelled: "Task cancelled (turn {0})", failedWith: "Task failed: {0}", files: "{0} files changed", checksFailed: "{0} checks failed",
		checksUnknown: "{0} checks unclear", checksPassed: "checks passed", sep: ", ", colon: ": ", stalled: "No new output for {0} minutes",
	},
	wrist: {
		notSentTitle: "Watch message not sent",
		notSentBody: "The session has ended, so this message was not sent.",
		failedBody: "This message could not be delivered (the session may be busy). Open the app to send it again.",
		severalBody: "This question has several parts, which one reply can't answer. Open the app to answer it.",
	},
	offline: {
		title: "DSH relay disconnected",
		body: "This computer has been off the relay for {0} minutes, so your phone cannot reach it. Check its network, or restart DSH with the latest plugin.",
	},
	quota: { title: "Quota running low", line: "{0} · {1}: {2}% left", next: "Details and the run-out forecast are on the usage page.", "5h": "5-hour window", weekly: "weekly window", monthly: "monthly window" }, // T-134
	action: { add_reminder: "Add reminder", add_event: "Add event", set_alarm: "Set alarm", set_timer: "Set timer", open_link: "Open link", other: "Phone action", min: "min" },
	risk: { head: "Risk: {0}", "force-push": "force push", delete: "deletes files", secrets: "touches keys or secrets", outside: "writes outside the project folder", network: "uses the network", sep: ", " },
};

/** @type {Record<string, typeof EN>} */
export const PUSH_TEXT = {
	"zh-Hans": {
		head: { completed: "已完成", "needs-answer": "需要你确认", failed: "执行失败", balance: "余额提醒", reminder: "有个事没结", break: "已连续工作超过 2 小时", stalled: "好像卡住了" },
		lines: {
			completed: ["已完成。", "没有需要你处理的。", "要你知道：{0}", "没有下一步，等你派新活。"],
			"needs-answer": ["需要你确认。", "它停在这里等你。", "{0}", "在手机上回一下就能继续。"],
			failed: ["执行失败。", "没有更多信息。", "{0}", "可以让我重试，或者先看看日志。"],
			balance: ["余额低于你设的线。", "继续跑下去可能中断。", "{0}", "要补额度的话，去 DeepSeek 控制台充值。"],
			reminder: ["有个事没结。", "细节在 App 里，点开就能看到。", "{0}", "方便的时候看一眼就行，不急。"],
			break: ["已经连续工作超过 2 小时。", "可以起来活动几分钟再继续。", "", "不需要这个提醒的话，可以在设置里关掉。"],
			stalled: ["好像卡住了。", "一段时间没有新输出。", "{0}", "打开 App 看看，或者让它停下重来。"],
		},
		detail: {
			approval: "审批请求：{0} 需要授权", tool: "工具", waiting: "agent 正在等待你的回答",
			done: "任务完成（轮次 {0}）", doneCut: "任务完成（轮次 {0}，max-tokens 截断）", failedTurn: "任务失败（轮次 {0}）",
			cancelled: "任务已取消（轮次 {0}）", failedWith: "任务失败：{0}", files: "{0} 个文件改动", checksFailed: "{0} 项检查未通过",
			checksUnknown: "{0} 项检查结果不明", checksPassed: "检查通过", sep: "，", colon: "：", stalled: "已有 {0} 分钟没有新输出",
		},
		wrist: {
			notSentTitle: "手表上的消息没有发出",
			notSentBody: "这个会话已经结束，这句话没有发送。",
			failedBody: "这句话没有送达（会话可能正忙），请打开应用重新发送。",
			severalBody: "这个问题有好几部分，一句回复答不了。请打开应用作答。",
		},
		offline: { title: "中继连接已断开", body: "这台电脑与中继断开了 {0} 分钟，手机暂时连不上。请检查它的网络，或把 DSH 重启到最新插件。" },
		quota: { title: "额度快用完了", line: "{0} · {1}：剩 {2}%", next: "详情和用完预测在用量页。", "5h": "5 小时窗口", weekly: "每周窗口", monthly: "每月窗口" }, // T-134
		action: { add_reminder: "添加提醒", add_event: "添加日程", set_alarm: "设闹钟", set_timer: "设计时器", open_link: "打开链接", other: "手机操作", min: "分钟" },
		risk: { head: "风险：{0}", "force-push": "强制推送", delete: "删除文件", secrets: "涉及密钥或机密", outside: "写到项目文件夹之外", network: "联网", sep: "、" },
	},
	"zh-Hant": {
		head: { completed: "已完成", "needs-answer": "需要你確認", failed: "執行失敗", balance: "餘額提醒", reminder: "有個事沒結", break: "已連續工作超過 2 小時", stalled: "好像卡住了" },
		lines: {
			completed: ["已完成。", "沒有需要你處理的。", "要你知道：{0}", "沒有下一步，等你派新活。"],
			"needs-answer": ["需要你確認。", "它停在這裡等你。", "{0}", "在手機上回一下就能繼續。"],
			failed: ["執行失敗。", "沒有更多資訊。", "{0}", "可以讓我重試，或者先看看日誌。"],
			balance: ["餘額低於你設的線。", "繼續跑下去可能中斷。", "{0}", "要補額度的話，去 DeepSeek 控制台儲值。"],
			reminder: ["有個事沒結。", "細節在 App 裡，點開就能看到。", "{0}", "方便的時候看一眼就行，不急。"],
			break: ["已經連續工作超過 2 小時。", "可以起來活動幾分鐘再繼續。", "", "不需要這個提醒的話，可以在設定裡關掉。"],
			stalled: ["好像卡住了。", "一段時間沒有新輸出。", "{0}", "打開 App 看看，或者讓它停下重來。"],
		},
		detail: {
			approval: "審批請求：{0} 需要授權", tool: "工具", waiting: "agent 正在等待你的回答",
			done: "任務完成（輪次 {0}）", doneCut: "任務完成（輪次 {0}，max-tokens 截斷）", failedTurn: "任務失敗（輪次 {0}）",
			cancelled: "任務已取消（輪次 {0}）", failedWith: "任務失敗：{0}", files: "{0} 個檔案改動", checksFailed: "{0} 項檢查未通過",
			checksUnknown: "{0} 項檢查結果不明", checksPassed: "檢查通過", sep: "，", colon: "：", stalled: "已有 {0} 分鐘沒有新輸出",
		},
		wrist: {
			notSentTitle: "手錶上的訊息沒有發出",
			notSentBody: "這個會話已經結束，這句話沒有傳送。",
			failedBody: "這句話沒有送達（會話可能正忙），請打開 App 重新傳送。",
			severalBody: "這個問題有好幾部分，一句回覆答不了。請打開 App 作答。",
		},
		offline: { title: "中繼連線已斷開", body: "這台電腦與中繼斷開了 {0} 分鐘，手機暫時連不上。請檢查它的網路，或把 DSH 重啟到最新外掛。" },
		quota: { title: "額度快用完了", line: "{0} · {1}：剩 {2}%", next: "詳情和用完預測在用量頁。", "5h": "5 小時視窗", weekly: "每週視窗", monthly: "每月視窗" }, // T-134
		action: { add_reminder: "新增提醒事項", add_event: "新增行程", set_alarm: "設定鬧鐘", set_timer: "設定計時器", open_link: "開啟連結", other: "手機操作", min: "分鐘" },
		risk: { head: "風險：{0}", "force-push": "強制推送", delete: "刪除檔案", secrets: "涉及金鑰或機密", outside: "寫到專案資料夾之外", network: "連網", sep: "、" },
	},
	"en-US": EN,
	"en-GB": EN,
	ja: {
		head: { completed: "完了", "needs-answer": "確認が必要です", failed: "失敗しました", balance: "残高のお知らせ", reminder: "未解決の件があります", break: "2 時間以上作業しています", stalled: "止まっているようです" },
		lines: {
			completed: ["完了しました。", "対応が必要なことはありません。", "お知らせ：{0}", "次の作業はありません。新しい依頼を待っています。"],
			"needs-answer": ["確認が必要です。", "ここで待っています。", "{0}", "スマートフォンで返信すると続行します。"],
			failed: ["実行に失敗しました。", "詳しい情報はありません。", "{0}", "再試行させるか、先にログを確認してください。"],
			balance: ["残高が設定したしきい値を下回りました。", "このままだと途中で止まる可能性があります。", "{0}", "チャージは DeepSeek コンソールから行えます。"],
			reminder: ["未解決の件があります。", "詳細はアプリで確認できます。", "{0}", "都合のよいときに確認してください。急ぎではありません。"],
			break: ["2 時間以上続けて作業しています。", "数分ほど体を動かしてから続けましょう。", "", "このリマインダーが不要なら、設定でオフにできます。"],
			stalled: ["止まっているようです。", "しばらく新しい出力がありません。", "{0}", "アプリで確認するか、停止してやり直してください。"],
		},
		detail: {
			approval: "承認リクエスト：{0} に許可が必要です", tool: "ツール", waiting: "エージェントがあなたの回答を待っています",
			done: "タスク完了（ターン {0}）", doneCut: "タスク完了（ターン {0}、max-tokens で打ち切り）", failedTurn: "タスク失敗（ターン {0}）",
			cancelled: "タスクをキャンセルしました（ターン {0}）", failedWith: "タスク失敗：{0}", files: "{0} 件のファイル変更", checksFailed: "{0} 件のチェックが不合格",
			checksUnknown: "{0} 件のチェック結果が不明", checksPassed: "チェック合格", sep: "、", colon: "：", stalled: "{0} 分間新しい出力がありません",
		},
		wrist: {
			notSentTitle: "ウォッチのメッセージは送信されませんでした",
			notSentBody: "セッションが終了しているため、このメッセージは送信されませんでした。",
			failedBody: "このメッセージは届きませんでした（セッションが処理中の可能性があります）。アプリを開いてもう一度送信してください。",
			severalBody: "この質問には複数の項目があり、ひとことの返信では答えられません。アプリを開いて回答してください。",
		},
		offline: { title: "DSH リレーとの接続が切れました", body: "このコンピューターは {0} 分間リレーから切断されており、スマートフォンから接続できません。ネットワークを確認するか、最新のプラグインで DSH を再起動してください。" },
		quota: { title: "利用枠が残りわずかです", line: "{0} · {1}: 残り {2}%", next: "詳細と使い切り予測は使用量ページにあります。", "5h": "5 時間枠", weekly: "週間枠", monthly: "月間枠" }, // T-134
		action: { add_reminder: "リマインダーを追加", add_event: "予定を追加", set_alarm: "アラームを設定", set_timer: "タイマーを設定", open_link: "リンクを開く", other: "スマートフォン操作", min: "分" },
		risk: { head: "リスク：{0}", "force-push": "強制プッシュ", delete: "ファイルを削除", secrets: "鍵や機密情報に触れる", outside: "プロジェクトフォルダーの外に書き込む", network: "ネットワークを使う", sep: "、" },
	},
	ko: {
		head: { completed: "완료", "needs-answer": "확인이 필요합니다", failed: "실패", balance: "잔액 알림", reminder: "아직 끝나지 않은 일이 있습니다", break: "2시간 넘게 작업 중", stalled: "멈춘 것 같습니다" },
		lines: {
			completed: ["완료했습니다.", "처리할 일은 없습니다.", "참고: {0}", "다음 단계는 없습니다. 새 작업을 기다립니다."],
			"needs-answer": ["확인이 필요합니다.", "여기서 기다리고 있습니다.", "{0}", "휴대폰에서 답하면 계속 진행합니다."],
			failed: ["실행에 실패했습니다.", "추가 정보가 없습니다.", "{0}", "다시 시도하게 하거나 먼저 로그를 확인하세요."],
			balance: ["잔액이 설정한 기준보다 낮습니다.", "계속하면 중간에 멈출 수 있습니다.", "{0}", "충전하려면 DeepSeek 콘솔로 가세요."],
			reminder: ["아직 끝나지 않은 일이 있습니다.", "자세한 내용은 앱에서 볼 수 있습니다.", "{0}", "편할 때 확인하세요. 급하지 않습니다."],
			break: ["2시간 넘게 연속으로 작업했습니다.", "몇 분 정도 몸을 움직인 뒤 계속하세요.", "", "이 알림이 필요 없으면 설정에서 끌 수 있습니다."],
			stalled: ["멈춘 것 같습니다.", "한동안 새 출력이 없습니다.", "{0}", "앱에서 확인하거나 중지한 뒤 다시 시도하세요."],
		},
		detail: {
			approval: "승인 요청: {0}에 권한이 필요합니다", tool: "도구", waiting: "에이전트가 답변을 기다리고 있습니다",
			done: "작업 완료(턴 {0})", doneCut: "작업 완료(턴 {0}, max-tokens에서 잘림)", failedTurn: "작업 실패(턴 {0})",
			cancelled: "작업 취소됨(턴 {0})", failedWith: "작업 실패: {0}", files: "파일 {0}개 변경", checksFailed: "검사 {0}개 실패",
			checksUnknown: "검사 {0}개 결과 불명", checksPassed: "검사 통과", sep: ", ", colon: ": ", stalled: "{0}분 동안 새 출력이 없습니다",
		},
		wrist: {
			notSentTitle: "워치 메시지를 보내지 못했습니다",
			notSentBody: "세션이 끝나 이 메시지는 보내지 않았습니다.",
			failedBody: "이 메시지를 전달하지 못했습니다(세션이 사용 중일 수 있음). 앱을 열어 다시 보내세요.",
			severalBody: "이 질문은 여러 항목이 있어 한 번의 답장으로는 답할 수 없습니다. 앱을 열어 답해 주세요.",
		},
		offline: { title: "DSH 릴레이 연결 끊김", body: "이 컴퓨터가 {0}분 동안 릴레이에서 끊겨 휴대폰에서 연결할 수 없습니다. 네트워크를 확인하거나 최신 플러그인으로 DSH를 다시 시작하세요." },
		quota: { title: "사용 한도가 얼마 남지 않았습니다", line: "{0} · {1}: {2}% 남음", next: "자세한 내용과 소진 예측은 사용량 페이지에 있습니다.", "5h": "5시간 창", weekly: "주간 창", monthly: "월간 창" }, // T-134
		action: { add_reminder: "미리 알림 추가", add_event: "일정 추가", set_alarm: "알람 설정", set_timer: "타이머 설정", open_link: "링크 열기", other: "휴대폰 작업", min: "분" },
		risk: { head: "위험: {0}", "force-push": "강제 푸시", delete: "파일 삭제", secrets: "키나 비밀 정보에 접근", outside: "프로젝트 폴더 밖에 쓰기", network: "네트워크 사용", sep: ", " },
	},
	es: {
		head: { completed: "Hecho", "needs-answer": "Necesita tu confirmación", failed: "Error", balance: "Aviso de saldo", reminder: "Hay algo pendiente", break: "Más de 2 horas trabajando", stalled: "Parece atascado" },
		lines: {
			completed: ["Hecho.", "No hay nada que necesite tu atención.", "Para que lo sepas: {0}", "No hay siguiente paso; esperando tu próxima tarea."],
			"needs-answer": ["Necesita tu confirmación.", "Está esperándote aquí.", "{0}", "Responde desde el teléfono para continuar."],
			failed: ["Ha fallado.", "No hay más información.", "{0}", "Pídele que lo reintente o revisa antes el registro."],
			balance: ["El saldo está por debajo de tu límite.", "Si sigue, el trabajo podría detenerse.", "{0}", "Para recargar, ve a la consola de DeepSeek."],
			reminder: ["Hay algo pendiente.", "Los detalles están en la app.", "{0}", "Échale un vistazo cuando puedas; no corre prisa."],
			break: ["Llevas más de 2 horas trabajando sin parar.", "Levántate y muévete unos minutos antes de seguir.", "", "Si no necesitas este recordatorio, desactívalo en los ajustes."],
			stalled: ["Parece que se ha atascado.", "No hay salida nueva desde hace un rato.", "{0}", "Abre la app para revisarlo, o detenlo y vuelve a intentarlo."],
		},
		detail: {
			approval: "Solicitud de aprobación: {0} necesita permiso", tool: "una herramienta", waiting: "El agente espera tu respuesta",
			done: "Tarea completada (turno {0})", doneCut: "Tarea completada (turno {0}, cortada por max-tokens)", failedTurn: "Tarea fallida (turno {0})",
			cancelled: "Tarea cancelada (turno {0})", failedWith: "Tarea fallida: {0}", files: "{0} archivos modificados", checksFailed: "{0} comprobaciones fallidas",
			checksUnknown: "{0} comprobaciones sin resultado claro", checksPassed: "comprobaciones superadas", sep: ", ", colon: ": ", stalled: "Sin salida nueva desde hace {0} minutos",
		},
		wrist: {
			notSentTitle: "Mensaje del reloj no enviado",
			notSentBody: "La sesión ha terminado, así que este mensaje no se envió.",
			failedBody: "No se pudo entregar este mensaje (puede que la sesión esté ocupada). Abre la app para enviarlo de nuevo.",
			severalBody: "Esta pregunta tiene varias partes y una sola respuesta no basta. Abre la app para responderla.",
		},
		offline: { title: "Relé de DSH desconectado", body: "Este ordenador lleva {0} minutos desconectado del relé, así que tu teléfono no puede conectarse. Revisa su red o reinicia DSH con el último plugin." },
		quota: { title: "Queda poca cuota", line: "{0} · {1}: queda un {2}%", next: "Los detalles y la previsión de agotamiento están en la página de uso.", "5h": "ventana de 5 horas", weekly: "ventana semanal", monthly: "ventana mensual" }, // T-134
		action: { add_reminder: "Añadir recordatorio", add_event: "Añadir evento", set_alarm: "Poner alarma", set_timer: "Poner temporizador", open_link: "Abrir enlace", other: "Acción del teléfono", min: "min" },
		risk: { head: "Riesgo: {0}", "force-push": "push forzado", delete: "borra archivos", secrets: "accede a claves o secretos", outside: "escribe fuera de la carpeta del proyecto", network: "usa la red", sep: ", " },
	},
	de: {
		head: { completed: "Erledigt", "needs-answer": "Bestätigung nötig", failed: "Fehlgeschlagen", balance: "Guthabenhinweis", reminder: "Etwas ist noch offen", break: "Über 2 Stunden am Arbeiten", stalled: "Scheint festzuhängen" },
		lines: {
			completed: ["Erledigt.", "Nichts braucht dich.", "Gut zu wissen: {0}", "Kein nächster Schritt; wartet auf deine nächste Aufgabe."],
			"needs-answer": ["Braucht deine Bestätigung.", "Es wartet hier auf dich.", "{0}", "Antworte auf dem Handy, um fortzufahren."],
			failed: ["Fehlgeschlagen.", "Keine weiteren Informationen.", "{0}", "Lass es erneut versuchen oder sieh zuerst ins Protokoll."],
			balance: ["Das Guthaben liegt unter deinem Grenzwert.", "Wenn es so weiterläuft, kann die Arbeit abbrechen.", "{0}", "Zum Aufladen geh in die DeepSeek-Konsole."],
			reminder: ["Etwas ist noch offen.", "Die Details stehen in der App.", "{0}", "Sieh nach, wenn es passt; keine Eile."],
			break: ["Du arbeitest seit über 2 Stunden ohne Pause.", "Steh auf und beweg dich ein paar Minuten, bevor du weitermachst.", "", "Wenn du diese Erinnerung nicht brauchst, schalte sie in den Einstellungen aus."],
			stalled: ["Es scheint festzuhängen.", "Seit einer Weile keine neue Ausgabe.", "{0}", "Öffne die App, um nachzusehen, oder stoppe es und versuche es erneut."],
		},
		detail: {
			approval: "Freigabeanfrage: {0} braucht eine Berechtigung", tool: "ein Werkzeug", waiting: "Der Agent wartet auf deine Antwort",
			done: "Aufgabe erledigt (Runde {0})", doneCut: "Aufgabe erledigt (Runde {0}, bei max-tokens abgeschnitten)", failedTurn: "Aufgabe fehlgeschlagen (Runde {0})",
			cancelled: "Aufgabe abgebrochen (Runde {0})", failedWith: "Aufgabe fehlgeschlagen: {0}", files: "{0} Dateien geändert", checksFailed: "{0} Prüfungen fehlgeschlagen",
			checksUnknown: "{0} Prüfungen unklar", checksPassed: "Prüfungen bestanden", sep: ", ", colon: ": ", stalled: "Seit {0} Minuten keine neue Ausgabe",
		},
		wrist: {
			notSentTitle: "Uhr-Nachricht nicht gesendet",
			notSentBody: "Die Sitzung ist beendet, daher wurde diese Nachricht nicht gesendet.",
			failedBody: "Diese Nachricht konnte nicht zugestellt werden (die Sitzung ist evtl. beschäftigt). Öffne die App und sende sie erneut.",
			severalBody: "Diese Frage hat mehrere Teile, eine einzelne Antwort reicht nicht. Öffne die App, um sie zu beantworten.",
		},
		offline: { title: "DSH-Relay getrennt", body: "Dieser Computer ist seit {0} Minuten vom Relay getrennt, daher erreicht dein Handy ihn nicht. Prüfe sein Netzwerk oder starte DSH mit dem neuesten Plugin neu." },
		quota: { title: "Kontingent fast aufgebraucht", line: "{0} · {1}: noch {2} %", next: "Details und die Prognose stehen auf der Nutzungsseite.", "5h": "5-Stunden-Fenster", weekly: "Wochenfenster", monthly: "Monatsfenster" }, // T-134
		action: { add_reminder: "Erinnerung hinzufügen", add_event: "Termin hinzufügen", set_alarm: "Wecker stellen", set_timer: "Timer stellen", open_link: "Link öffnen", other: "Handy-Aktion", min: "Min." },
		risk: { head: "Risiko: {0}", "force-push": "Force-Push", delete: "löscht Dateien", secrets: "greift auf Schlüssel oder Geheimnisse zu", outside: "schreibt außerhalb des Projektordners", network: "nutzt das Netzwerk", sep: ", " },
	},
	ru: {
		head: { completed: "Готово", "needs-answer": "Нужно ваше подтверждение", failed: "Ошибка", balance: "Уведомление о балансе", reminder: "Есть незакрытое дело", break: "Работаете больше 2 часов", stalled: "Похоже, зависло" },
		lines: {
			completed: ["Готово.", "Ничего не требует вашего внимания.", "Обратите внимание: {0}", "Следующего шага нет; жду новую задачу."],
			"needs-answer": ["Нужно ваше подтверждение.", "Ожидает вас здесь.", "{0}", "Ответьте с телефона, чтобы продолжить."],
			failed: ["Не удалось выполнить.", "Больше сведений нет.", "{0}", "Попросите повторить или сначала посмотрите журнал."],
			balance: ["Баланс ниже заданного порога.", "Если продолжить, работа может прерваться.", "{0}", "Пополнить баланс можно в консоли DeepSeek."],
			reminder: ["Есть незакрытое дело.", "Подробности в приложении.", "{0}", "Посмотрите, когда будет удобно; это не срочно."],
			break: ["Вы работаете без перерыва больше 2 часов.", "Встаньте и разомнитесь несколько минут, потом продолжайте.", "", "Если это напоминание не нужно, отключите его в настройках."],
			stalled: ["Похоже, работа зависла.", "Нового вывода давно нет.", "{0}", "Откройте приложение и проверьте, или остановите и запустите заново."],
		},
		detail: {
			approval: "Запрос на одобрение: для {0} нужно разрешение", tool: "инструмента", waiting: "Агент ждёт вашего ответа",
			done: "Задача выполнена (ход {0})", doneCut: "Задача выполнена (ход {0}, обрезано по max-tokens)", failedTurn: "Задача не выполнена (ход {0})",
			cancelled: "Задача отменена (ход {0})", failedWith: "Задача не выполнена: {0}", files: "Изменено файлов: {0}", checksFailed: "Не пройдено проверок: {0}",
			checksUnknown: "Проверок с неясным итогом: {0}", checksPassed: "проверки пройдены", sep: ", ", colon: ": ", stalled: "Нет нового вывода уже {0} мин.",
		},
		wrist: {
			notSentTitle: "Сообщение с часов не отправлено",
			notSentBody: "Сеанс завершён, поэтому сообщение не отправлено.",
			failedBody: "Не удалось доставить сообщение (возможно, сеанс занят). Откройте приложение и отправьте его снова.",
			severalBody: "В этом вопросе несколько частей, одним ответом на него не ответить. Откройте приложение, чтобы ответить.",
		},
		offline: { title: "Связь с ретранслятором DSH потеряна", body: "Этот компьютер отключён от ретранслятора уже {0} мин., поэтому телефон не может к нему подключиться. Проверьте его сеть или перезапустите DSH с последней версией плагина." },
		quota: { title: "Лимит почти исчерпан", line: "{0} · {1}: осталось {2}%", next: "Подробности и прогноз исчерпания — на странице использования.", "5h": "5-часовое окно", weekly: "недельное окно", monthly: "месячное окно" }, // T-134
		action: { add_reminder: "Добавить напоминание", add_event: "Добавить событие", set_alarm: "Поставить будильник", set_timer: "Запустить таймер", open_link: "Открыть ссылку", other: "Действие на телефоне", min: "мин" },
		risk: { head: "Риск: {0}", "force-push": "принудительный push", delete: "удаляет файлы", secrets: "затрагивает ключи или секреты", outside: "пишет вне папки проекта", network: "использует сеть", sep: ", " },
	},
	vi: {
		head: { completed: "Đã xong", "needs-answer": "Cần bạn xác nhận", failed: "Thất bại", balance: "Cảnh báo số dư", reminder: "Còn một việc chưa xong", break: "Đã làm việc hơn 2 giờ", stalled: "Có vẻ bị treo" },
		lines: {
			completed: ["Đã xong.", "Không có gì cần bạn xử lý.", "Bạn nên biết: {0}", "Không có bước tiếp theo; đang chờ việc mới của bạn."],
			"needs-answer": ["Cần bạn xác nhận.", "Nó đang chờ bạn ở đây.", "{0}", "Trả lời trên điện thoại để tiếp tục."],
			failed: ["Thực hiện thất bại.", "Không có thêm thông tin.", "{0}", "Bạn có thể cho thử lại, hoặc xem nhật ký trước."],
			balance: ["Số dư thấp hơn mức bạn đặt.", "Nếu chạy tiếp có thể bị gián đoạn.", "{0}", "Muốn nạp thêm, hãy vào bảng điều khiển DeepSeek."],
			reminder: ["Còn một việc chưa xong.", "Chi tiết có trong ứng dụng.", "{0}", "Xem khi tiện; không gấp."],
			break: ["Bạn đã làm việc liên tục hơn 2 giờ.", "Hãy đứng dậy vận động vài phút rồi tiếp tục.", "", "Nếu không cần lời nhắc này, bạn có thể tắt trong phần cài đặt."],
			stalled: ["Có vẻ đã bị treo.", "Một lúc rồi không có đầu ra mới.", "{0}", "Mở ứng dụng để kiểm tra, hoặc dừng lại rồi thử lại."],
		},
		detail: {
			approval: "Yêu cầu phê duyệt: {0} cần được cấp quyền", tool: "công cụ", waiting: "Agent đang chờ câu trả lời của bạn",
			done: "Đã hoàn thành tác vụ (lượt {0})", doneCut: "Đã hoàn thành tác vụ (lượt {0}, bị cắt ở max-tokens)", failedTurn: "Tác vụ thất bại (lượt {0})",
			cancelled: "Đã hủy tác vụ (lượt {0})", failedWith: "Tác vụ thất bại: {0}", files: "{0} tệp thay đổi", checksFailed: "{0} kiểm tra không đạt",
			checksUnknown: "{0} kiểm tra chưa rõ kết quả", checksPassed: "kiểm tra đạt", sep: ", ", colon: ": ", stalled: "Không có đầu ra mới trong {0} phút",
		},
		wrist: {
			notSentTitle: "Tin nhắn từ đồng hồ chưa được gửi",
			notSentBody: "Phiên đã kết thúc nên tin nhắn này chưa được gửi.",
			failedBody: "Không gửi được tin nhắn này (phiên có thể đang bận). Mở ứng dụng để gửi lại.",
			severalBody: "Câu hỏi này có nhiều phần nên một câu trả lời không đủ. Hãy mở ứng dụng để trả lời.",
		},
		offline: { title: "Mất kết nối relay DSH", body: "Máy tính này đã mất kết nối với relay {0} phút nên điện thoại không kết nối được. Hãy kiểm tra mạng của máy hoặc khởi động lại DSH với plugin mới nhất." },
		quota: { title: "Hạn mức sắp hết", line: "{0} · {1}: còn {2}%", next: "Chi tiết và dự báo thời điểm hết có ở trang mức sử dụng.", "5h": "khung 5 giờ", weekly: "khung hằng tuần", monthly: "khung hằng tháng" }, // T-134
		action: { add_reminder: "Thêm lời nhắc", add_event: "Thêm sự kiện", set_alarm: "Đặt báo thức", set_timer: "Đặt hẹn giờ", open_link: "Mở liên kết", other: "Thao tác trên điện thoại", min: "phút" },
		risk: { head: "Rủi ro: {0}", "force-push": "đẩy cưỡng bức (force push)", delete: "xóa tệp", secrets: "chạm tới khóa hoặc bí mật", outside: "ghi ra ngoài thư mục dự án", network: "dùng mạng", sep: ", " },
	},
};

const tableOf = (lang) => PUSH_TEXT[lang] ?? EN;
const fill = (template, arg) => template.replace("{0}", () => String(arg));
const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const truncate = (s, n) => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`);

/** The notification title: the kind's headline, then ` · ` and the session title (or short id). At most 60 characters. */
export function pushHeadline({ kind, title, shortId }, lang) {
	const head = tableOf(lang).head[kind];
	if (head === undefined) return "";
	const t = clean(title) === "" ? clean(shortId) : clean(title);
	return truncate(kind === "break" || t === "" ? head : `${head} · ${t}`, 60);
}

/** The notification body: what happened / what to know / the next step, one line each, empty parts left out. */
export function pushBody({ kind, detail, risk }, lang) {
	const lines = tableOf(lang).lines[kind];
	if (lines === undefined) return clean(detail);
	const [did, none, know, next] = lines;
	const d = clean(localizeDetail(detail, lang));
	const parts = [did, kind === "break" || d === "" ? none : fill(know, d), riskLine(risk, lang), next];
	return parts.filter((p) => clean(p) !== "").join("\n");
}

/**
 * T-132: an approval's risk as one line ("Risk: force push, deletes files"), or "". [risk]: `{ reasons }` from
 * lib/approval-risk.js; unknown reasons are left out.
 */
export function riskLine(risk, lang) {
	const r = tableOf(lang).risk;
	const words = (Array.isArray(risk?.reasons) ? risk.reasons : []).filter((k) => typeof k === "string" && k !== "head" && k !== "sep" && Object.hasOwn(r, k)).map((k) => r[k]);
	return words.length ? fill(r.head, words.join(r.sep)) : "";
}

// The plugin's own (Simplified Chinese) detail texts, lib/index.js, and the summary lib/turn-result.js adds.
const ZH = PUSH_TEXT["zh-Hans"].detail;
const SUMMARY_PART = [
	[/^(\d+) 个文件改动$/, "files"],
	[/^(\d+) 项检查未通过$/, "checksFailed"],
	[/^(\d+) 项检查结果不明$/, "checksUnknown"],
	[/^检查通过$/, "checksPassed"],
];
const BASE = [
	[/^审批请求：(.+) 需要授权$/, "approval"],
	[/^agent 正在等待你的回答$/, "waiting"],
	[/^任务完成（轮次 (\S+?)，max-tokens 截断）$/, "doneCut"],
	[/^任务完成（轮次 (\S+?)）$/, "done"],
	[/^任务失败（轮次 (\S+?)）$/, "failedTurn"],
	[/^任务已取消（轮次 (\S+?)）$/, "cancelled"],
	[/^已有 (\d+) 分钟没有新输出$/, "stalled"], // T-130
];

/** A summary like "3 个文件改动，检查通过" in [lang], or null when it is not one. */
function localSummary(text, t) {
	const out = [];
	for (const part of text.split(ZH.sep)) {
		const hit = SUMMARY_PART.find(([re]) => re.test(part));
		if (!hit) return null;
		out.push(fill(t[hit[1]], hit[0].exec(part)[1] ?? ""));
	}
	return out.join(t.sep);
}

/**
 * The plugin's own detail texts (always written in Simplified Chinese, and kept that way for the in-app list, which
 * the app words itself) in [lang]. Anything else (an agent's or the kernel's own words) is returned as it is.
 */
export function localizeDetail(detail, lang) {
	const text = String(detail ?? "");
	if (lang === "zh-Hans" || text === "") return text;
	const t = tableOf(lang).detail;
	const base = (s) => {
		for (const [re, key] of BASE) {
			const m = re.exec(s);
			if (!m) continue;
			if (key === "approval") return fill(t.approval, m[1] === ZH.tool ? t.tool : m[1]);
			return m[1] === undefined ? t[key] : fill(t[key], m[1]);
		}
		return null;
	};
	const whole = base(text);
	if (whole !== null) return whole;
	// "<base>：<summary>" (a finished turn with its result), or "任务失败：<the kernel's message>".
	const at = text.lastIndexOf(ZH.colon);
	if (at > 0) {
		const head = base(text.slice(0, at));
		const summary = localSummary(text.slice(at + ZH.colon.length), t);
		if (head !== null && summary !== null) return `${head}${t.colon}${summary}`;
	}
	const failed = /^任务失败：([\s\S]*)$/.exec(text);
	if (failed) return fill(t.failedWith, failed[1]);
	return text;
}

/**
 * One event's push text for every language: `(lang) => { title, body }`. Falls back like pushSend always did: an
 * empty headline becomes [kindLabel], an empty body [fallback] (else the detail).
 */
export function pushCopy({ kind, title, shortId, detail, kindLabel, fallback, risk }) {
	return (lang) => {
		const headline = pushHeadline({ kind, title, shortId }, lang);
		const body = pushBody({ kind, detail, risk }, lang);
		return { title: headline.trim() === "" ? String(kindLabel ?? kind) : headline, body: body.trim() === "" ? String(fallback ?? detail ?? "") : body };
	};
}

/**
 * T-107: a wrist reply that was not sent. `which`: "ended" (the session has ended), "failed", or "several" (the
 * agent waits on a prompt with several questions, which one reply can't answer).
 */
export function wristCopy(which) {
	return (lang) => {
		const w = tableOf(lang).wrist;
		return { title: w.notSentTitle, body: which === "failed" ? w.failedBody : which === "several" ? w.severalBody : w.notSentBody };
	};
}

/** The relay outage notice (lib/relay/offline-watch.js). */
export function offlineCopy(minutes) {
	return (lang) => {
		const o = tableOf(lang).offline;
		return { title: o.title, body: fill(o.body, minutes) };
	};
}

/** A phone action's label (T-35) and the minutes unit of a timer. */
export function actionWords(action, lang) {
	const a = tableOf(lang).action;
	return { label: Object.hasOwn(a, action) && action !== "min" ? a[action] : a.other, min: a.min };
}

/**
 * T-134: one push for every quota window that just went below 20% or 5%. [items]: `{ name, window, remainingPercent }`
 * (window as the usage page labels it: "5h", "weekly", "Opus · weekly"). At most 6 lines; the rest are left out.
 */
export function quotaCopy(items) {
	return (lang) => {
		const q = tableOf(lang).quota;
		const label = (w) => {
			const parts = String(w).split(" · ");
			const last = parts.pop();
			return [...parts, Object.hasOwn(q, last) && ["5h", "weekly", "monthly"].includes(last) ? q[last] : last].join(" · ");
		};
		const rows = (Array.isArray(items) ? items : []).slice(0, 6).map((i) => q.line.replace("{0}", () => clean(i.name)).replace("{1}", () => label(i.window)).replace("{2}", () => String(Math.max(0, Math.floor(i.remainingPercent)))));
		return { title: q.title, body: [...rows, q.next].join("\n") };
	};
}
