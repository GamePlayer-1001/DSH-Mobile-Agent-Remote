/**
 * T-203: a self-contained, offline pairing page. T-296: in the computer's language (Chinese or English), and a live
 * variant the plugin keeps rewriting (`refreshSeconds`: the page reloads the file and shows the newest code), plus
 * the status pages that replace it once a phone paired or it stopped renewing.
 */
import QRCode from "qrcode";

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const TEXT = {
	en: {
		html: "en", title: "Pair DSH Mobile",
		scan: "Scan with DSH Mobile on your phone, then check that the phone shows the same fingerprint as below.",
		expires: (at) => `Expires at ${at} — valid 5 minutes, one use.`,
		live: "The code renews by itself, so there is no need to hurry.",
		code: "Pairing code", local: "This file stays on this computer.",
		waiting: "Preparing the QR code…",
		paired: "Your phone is connected. You can close this page.",
		expired: "The QR code is no longer renewed. To connect a phone, open Settings > Connect mobile device (连接移动端设备) in DeepSeek Harness.",
	},
	"zh-Hans": {
		html: "zh-CN", title: "连接 DSH Mobile",
		scan: "用手机上的 DSH Mobile 扫这个二维码，再核对手机上显示的指纹和下面这串是否一样。",
		expires: (at) => `${at} 前有效，只能用一次；过期后在 DeepSeek Harness 设置的「连接移动端设备」里再扫。`,
		live: "二维码会自动更新，不用着急。",
		code: "配对链接", local: "这个页面只保存在这台电脑上。",
		waiting: "正在准备二维码……",
		paired: "手机已连接，可以关掉这个页面了。",
		expired: "二维码已停止更新。要连接手机，请在 DeepSeek Harness 的设置里打开「连接移动端设备」。",
	},
	"zh-Hant": {
		html: "zh-TW", title: "連接 DSH Mobile",
		scan: "用手機上的 DSH Mobile 掃這個 QR 碼，再核對手機上顯示的指紋和下面這串是否一樣。",
		expires: (at) => `${at} 前有效，只能用一次；過期後在 DeepSeek Harness 設定的「连接移动端设备」裡再掃。`,
		live: "QR 碼會自動更新，不用著急。",
		code: "配對連結", local: "這個頁面只儲存在這台電腦上。",
		waiting: "正在準備 QR 碼……",
		paired: "手機已連接，可以關掉這個頁面了。",
		expired: "QR 碼已停止更新。要連接手機，請在 DeepSeek Harness 的設定裡開啟「连接移动端设备」。",
	},
};

/** The page language for a language tag (zh-Hans, zh-Hant or English). */
export function pageLang(tag) {
	return tag === "zh-Hans" || tag === "zh-Hant" ? tag : "en";
}

export function renderQrSvg(uri) {
	return QRCode.toString(uri, { type: "svg", margin: 2, errorCorrectionLevel: "M" });
}

function page(t, body, refreshSeconds) {
	const refresh = Number.isInteger(refreshSeconds) && refreshSeconds > 0 ? `\n<meta http-equiv="refresh" content="${refreshSeconds}">` : "";
	return `<!doctype html>
<html lang="${t.html}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<meta name="referrer" content="no-referrer">${refresh}
<title>${escapeHtml(t.title)}</title>
<style>
body { margin: 2rem auto; padding: 0 1rem; max-width: 40rem; font-family: system-ui, sans-serif; color: #171717; background: #f5f5f5; text-align: center; }
svg { display: block; width: 100%; max-width: 32rem; margin: 1.5rem auto; background: white; }
.fingerprint { font-family: monospace; font-size: 1.5rem; overflow-wrap: anywhere; }
.uri { overflow-wrap: anywhere; font-family: monospace; }
.status { font-size: 1.25rem; margin-top: 4rem; }
</style>
</head>
<body>
<h1>${escapeHtml(t.title)}</h1>
${body}
</body>
</html>`;
}

export function buildPairPage({ uri, fingerprint, expiresAt, svg, lang = "en", refreshSeconds }) {
	const t = TEXT[pageLang(lang)];
	// Only accept qrcode's geometry, never arbitrary SVG markup (links, scripts or foreignObject).
	const qr = /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="([\d ]+)" shape-rendering="crispEdges"><path fill="#ffffff" d="([MhvHz\d ]+)"\/><path stroke="#000000" d="([Mmh\d. ]+)"\/><\/svg>\s*$/.exec(svg);
	if (!qr) throw new Error("Invalid QR SVG");
	const grouped = String(fingerprint).match(/.{1,4}/gs)?.join(" ") ?? "";
	const live = Number.isInteger(refreshSeconds) && refreshSeconds > 0;
	return page(t, `<p>${escapeHtml(t.scan)}</p>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="${escapeHtml(qr[1])}" shape-rendering="crispEdges" role="img" aria-label="${escapeHtml(t.title)}"><path fill="#ffffff" d="${escapeHtml(qr[2])}"/><path stroke="#000000" d="${escapeHtml(qr[3])}"/></svg>
<p class="fingerprint">${escapeHtml(grouped)}</p>
<p>${escapeHtml(live ? t.live : t.expires(expiresAt))}</p>
<details><summary>${escapeHtml(t.code)}</summary><p class="uri">${escapeHtml(uri)}</p></details>
<p>${escapeHtml(t.local)}</p>`, refreshSeconds);
}

/** A page without a code: `waiting` (reloads), `paired` or `expired` (final). */
export function buildStatusPage({ state, lang = "en", refreshSeconds }) {
	const t = TEXT[pageLang(lang)];
	if (!["waiting", "paired", "expired"].includes(state)) throw new Error(`unknown state ${state}`);
	return page(t, `<p class="status">${escapeHtml(t[state])}</p>`, state === "waiting" ? refreshSeconds : undefined);
}
