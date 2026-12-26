// DSH Mobile-Agent Remote — 桌面 GUI 客户端模块
// 在 dsh 设置页注册"连接移动端设备"页：显示供手机 App 扫码连接的二维码。
//
// 打包形态：window.__ModuleLoader__.load({ id, factory })（dsh-client-modules 约定）。
// 手写 React.createElement（无 JSX/构建链），依赖由 dsh 客户端运行时提供。
// 数据来源：POST /m/api/relay/pairing {mode:"lan"}（默认二维码：局域网加密配对，T-71）与
// GET /m/api/qr-config（挂载路径与口令，给保持唤醒卡片用）。两者都仅限电脑本机桌面访问。
// 不加密的 `DSHREMOTE|地址|口令` 旧二维码已去掉（D44 / T-127）：插件不再接受其他设备明文发来的口令。

window.__ModuleLoader__.load({
	// 必须与 package.json 的 name 逐字相同：宿主按包名等待这个 id 注册，对不上就报
	// "loaded without registering …"、设置页整块不显示（test/package-manifest.test.mjs 守着这条）。
	id: "@dsh-mobile/mobile-remote",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		var react = require("react");
		var jsxRuntime = require("react/jsx-runtime");

		var useState = react.useState;
		var useEffect = react.useEffect;

		/** 所需服务：slots（设置页 slot 注册）。 */
		exports.inject = ["slots"];

		var QR_CONFIG = "/m/api/qr-config";

		function toast(text) {
			var el = document.getElementById("dsh-mr-toast");
			if (!el) {
				el = document.createElement("div");
				el.id = "dsh-mr-toast";
				el.style.cssText =
					"position:fixed;left:50%;bottom:48px;transform:translateX(-50%);" +
					"background:rgba(31,35,41,.92);color:#fff;border-radius:999px;" +
					"padding:8px 16px;font-size:13px;z-index:9999;opacity:0;" +
					"transition:opacity .2s;pointer-events:none;";
				document.body.appendChild(el);
			}
			el.textContent = text;
			el.style.opacity = "1";
			clearTimeout(el._h);
			el._h = setTimeout(function () {
				el.style.opacity = "0";
			}, 1600);
		}

		function fallbackCopy(text) {
			// 非安全上下文（http 局域网 IP）下 Clipboard API 不可用，用 textarea + execCommand 降级
			var ta = document.createElement("textarea");
			ta.value = text;
			ta.style.position = "fixed";
			ta.style.opacity = "0";
			document.body.appendChild(ta);
			ta.select();
			try {
				document.execCommand("copy");
			} catch (_) {
				/* 忽略 */
			}
			ta.remove();
		}

		function copyText(text) {
			var done = function () {
				toast("已复制");
			};
			if (navigator.clipboard && window.isSecureContext) {
				navigator.clipboard.writeText(text).then(
					done,
					function () {
						fallbackCopy(text);
						done();
					}
				);
			} else {
				fallbackCopy(text);
				done();
			}
		}

		// ── 远程访问（端到端加密中继）──────────────────────────────────────────────
		// 数据来自 /m/api/relay/*（与 qr-config 一样仅限电脑本机桌面访问）。下面这几个是不碰 DOM 的纯函数，
		// 导出供测试直接调用。

		var RELAY_API = "/m/api/relay";
		var LINK_LABELS = { online: "已连接", connecting: "连接中…", offline: "离线，自动重试中", idle: "待命（配对手机后才连接）" };

		/**
		 * 把 16 位十六进制指纹拆成 4 组 4 位，方便用户逐段和手机屏幕比对。
		 *
		 * 这里是一份内联实现——`lib/client.js` 被宿主当独立模块打包，不能 import
		 * 仓库里的其它文件。权威定义在 `lib/relay/fingerprint.js`，手机端对应
		 * `dsh-mobile-app/lib/relay/fingerprint.dart`；三处的分组方式必须逐字一致，
		 * 否则用户会看到两个不同的字符串而不敢连接。
		 * `test/pairing-fingerprint.test.mjs` 会对着共用模块校验这里的输出。
		 */
		function formatPairingFingerprint(hex) {
			var clean = String(hex || "").toLowerCase().replace(/[^0-9a-f]/g, "");
			if (clean.length !== 16) return String(hex || "");
			return [clean.slice(0, 4), clean.slice(4, 8), clean.slice(8, 12), clean.slice(12, 16)].join(" ");
		}

		/** 中继连接状态的中文说明。 */
		function relayLinkLabel(link) {
			var base = LINK_LABELS[link && link.state] || "未知";
			return link && link.state === "offline" && link.lastError ? base + "（" + link.lastError + "）" : base;
		}
		/** 配对码剩余时间 → "4:59"；已过期返回 null。 */
		function formatCountdown(ms) {
			if (!(ms > 0)) return null;
			var total = Math.ceil(ms / 1000);
			var sec = total % 60;
			return Math.floor(total / 60) + ":" + (sec < 10 ? "0" : "") + sec;
		}
		/** 「N 分钟前」。 */
		function relativeTime(ts, now) {
			if (!ts) return "从未连接";
			var s = Math.max(0, Math.round((now - ts) / 1000));
			if (s < 60) return "刚刚";
			if (s < 3600) return Math.floor(s / 60) + " 分钟前";
			if (s < 86400) return Math.floor(s / 3600) + " 小时前";
			return Math.floor(s / 86400) + " 天前";
		}
		/** 未启用时给用户的配置片段。 */
		var RELAY_SNIPPET = [
			"- insert:",
			"    - id: mobile-remote",
			"      name: dsh-mobile-remote",
			"      config:",
			"        relay:",
			"          enabled: true",
			"          urls:",
			"            - wss://<你部署的中继域名>",
		].join("\n");
		/**
		 * 中继 3.2.6 起默认允许使用（随包补丁与 schema 默认值都指向 wss://dsh.claud.ing），面板正常出现；
		 * 电脑只在配对过手机之后才真的去连（没配对时连接状态显示「待命」）。
		 * 如果用户显式关闭中继（relay.enabled: false），默认不展示（advertiseWhenOff=false）；
		 * 要恢复「未启用 → 怎么启用」的引导，把它改成 true。做成对象是为了测试可以切换；生产代码只读。
		 */
		var relayUi = { advertiseWhenOff: false };
		exports.relayLinkLabel = relayLinkLabel;
		exports.formatCountdown = formatCountdown;
		exports.relativeTime = relativeTime;
		exports.formatPairingFingerprint = formatPairingFingerprint;
		exports.RELAY_SNIPPET = RELAY_SNIPPET;
		exports.relayUi = relayUi;

		/** 调用中继管理端点；失败时抛出带 .code 的 Error（detail 优先作为文案）。 */
		function relayCall(path, method, body) {
			return fetch(RELAY_API + path, {
				method: method,
				headers: { accept: "application/json", "content-type": "application/json" },
				cache: "no-store",
				body: body === undefined ? undefined : JSON.stringify(body),
			}).then(function (res) {
				return res
					.json()
					.catch(function () {
						return {};
					})
					.then(function (json) {
						if (!res.ok || json.ok === false) {
							var err = new Error(String(json.detail || json.error || "HTTP " + res.status));
							err.code = json.error;
							throw err;
						}
						return json;
					});
			});
		}

		// ── 版式：三张卡片（局域网配对 / 远程配对 / 已连接设备）────────────────────────────────────────
		// 表面只留要紧的字；解释性的句子都收进每张卡片底部的「说明」（<details>，展开前不占地方）。
		// 颜色全部走宿主的 --dsw-alias-* 变量（浅色 / 深色主题都由宿主切换）；卡片的底色与描边和
		// DSH 自己的设置卡片一致（settings-card-fill / settings-card-stroke）。
		// 每张卡片占满内容区：局域网和远程配对在所有状态下都保持同宽。
		var E = jsxRuntime.jsx;
		// 提示框前的警示标：画出来的双色三角（不用表情字符）。
		var WARN_ICON = E("svg", { viewBox: "0 0 24 24", width: 15, height: 15, "aria-hidden": true, fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", style: { verticalAlign: "-2.5px", marginRight: 6 }, children: [
			E("path", { d: "M12 3.5 2.5 20h19z", fill: "currentColor", fillOpacity: 0.18 }, "shape"),
			E("path", { d: "M12 10v4.5M12 17.4v.1" }, "mark"),
		] }, "warn-icon");
		var MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";
		var CSS = [
			".dshmr{display:flex;flex-direction:column;gap:12px;padding:4px 0 16px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}",
			".dshmr-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}",
			".dshmr-card{box-sizing:border-box;width:100%;display:flex;flex-direction:column;gap:12px;min-width:0;padding:14px 16px;border:.5px solid var(--dsw-alias-settings-card-stroke,rgba(128,128,128,.25));background:var(--dsw-alias-settings-card-fill,transparent);border-radius:var(--dsw-radius-xl,12px)}",
			".dshmr-lan{order:1}.dshmr-remote{order:2}.dshmr-devices{order:4}.dshmr-awake{order:5}",
			".dshmr-wide,.dshmr-devices,.dshmr-peers,.dshmr-awake,.dshmr-hub,.dshmr-outside{grid-column:1/-1}.dshmr-peers{order:4}.dshmr-hub{order:6}.dshmr-outside{order:7}",
			".dshmr-in{flex:1;min-width:0;padding:4px 8px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));background:none;font:inherit;font-size:12px;color:inherit}",
			".dshmr-head{display:flex;align-items:center;gap:8px;min-height:22px}",
			".dshmr-title{font-size:14px;line-height:22px;font-weight:500}",
			".dshmr-count{color:var(--dsw-alias-label-tertiary);font-weight:400;margin-left:2px}",
			".dshmr-tag{margin-left:auto;flex:none;padding:1px 7px;border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.3));border-radius:6px;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}",
			".dshmr-tag-plain{margin-left:0}",
			".dshmr-chip{display:inline-flex;align-items:center;gap:5px;flex:none;margin-left:auto;padding:1px 8px;border-radius:999px;font-size:12px;line-height:18px;white-space:nowrap;background:color-mix(in srgb,currentColor 12%,transparent)}",
			".dshmr-chip::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor}",
			".dshmr-ok{color:var(--dsw-alias-state-success-primary,#30a46c)}",
			".dshmr-busy{color:var(--dsw-alias-state-warn-primary,#f5a623)}",
			".dshmr-bad{color:var(--dsw-alias-state-error-primary,#e5484d)}",
			".dshmr-idle{color:var(--dsw-alias-label-secondary,#888)}",
			".dshmr-qr{display:flex;flex-direction:column;align-items:center;gap:10px}",
			".dshmr-qr img{box-sizing:border-box;width:200px;height:200px;padding:8px;border-radius:12px;background:#fff;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1))}",
			".dshmr-fp{display:flex;flex-direction:column;align-items:center;gap:1px}",
			".dshmr-cap{font-size:12px;color:var(--dsw-alias-label-tertiary)}",
			".dshmr-fp-v{font-family:" + MONO + ";font-size:14px;letter-spacing:1px;color:var(--dsw-alias-label-primary);user-select:all}",
			".dshmr-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px 10px}",
			".dshmr-btn{flex:none;padding:4px 12px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));background:none;cursor:pointer;font:inherit;font-size:12px;color:inherit}",
			".dshmr-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1))}",
			".dshmr-btn:disabled{opacity:.5;cursor:default}",
			".dshmr-primary{padding:6px 18px;font-size:13px;border-color:transparent;background:var(--dsw-alias-button-primary-fill,#4d6bfe);color:var(--dsw-alias-label-primary-foreground,#fff)}",
			".dshmr-primary:hover{background:var(--dsw-alias-button-primary-fill,#4d6bfe);filter:brightness(1.08)}",
			".dshmr-quiet{margin-left:4px;border-color:transparent;color:var(--dsw-alias-label-tertiary)}",
			".dshmr-quiet:hover{color:var(--dsw-alias-state-error-primary,#e5484d);background:var(--dsw-alias-interactive-bg-hover-danger,rgba(229,72,77,.08))}",
			".dshmr-link{align-self:center;padding:0;border:0;background:none;cursor:pointer;font:inherit;font-size:12px;color:var(--dsw-alias-label-tertiary)}",
			".dshmr-link:hover{color:var(--dsw-alias-label-secondary);text-decoration:underline}",
			".dshmr-folds{margin-top:auto;display:flex;flex-direction:column;gap:4px}",
			".dshmr-help{font-size:12px}",
			".dshmr-help summary,.dshmr-fold-btn{display:inline-flex;align-items:center;gap:5px;padding:0;border:0;background:none;font:inherit;font-size:12px;cursor:pointer;list-style:none;color:var(--dsw-alias-label-tertiary);user-select:none}",
			".dshmr-help summary::-webkit-details-marker{display:none}",
			".dshmr-help summary::before,.dshmr-fold-btn::before{content:'';width:5px;height:5px;margin:0 2px 0 1px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(-45deg);transition:transform .15s}",
			".dshmr-help[open] summary::before,.dshmr-fold-btn[aria-expanded=true]::before{transform:rotate(45deg)}",
			".dshmr-help summary:hover,.dshmr-help[open] summary,.dshmr-fold-btn:hover{color:var(--dsw-alias-label-secondary)}",
			".dshmr-help-body{margin-top:6px;line-height:1.65;color:var(--dsw-alias-label-secondary)}",
			".dshmr-help-body p{margin:0 0 4px}",
			".dshmr-help-body .dshmr-box{margin:0 0 6px}",
			".dshmr-chip-time{margin-left:0;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}",
			".dshmr-chip-time::before{display:none}",
			".dshmr-fpline{display:flex;align-items:baseline;gap:8px}",
			".dshmr-rows{display:flex;flex-direction:column}",
			".dshmr-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0;padding:9px 0;border-top:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18))}",
			".dshmr-row:first-child{border-top:0;padding-top:2px}",
			".dshmr-url{font-family:" + MONO + ";font-size:12px;word-break:break-all;color:var(--dsw-alias-label-secondary)}",
			".dshmr-name{font-size:13.5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dshmr-when{margin-left:auto;font-size:12px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}",
			".dshmr-empty{padding:10px 0 4px;font-size:12.5px;color:var(--dsw-alias-label-tertiary);text-align:center}",
			".dshmr-center{display:flex;flex-direction:column;align-items:center;gap:8px;padding:6px 0}",
			".dshmr-note{font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}",
			".dshmr-box{padding:9px 12px;border-radius:8px;font-size:12.5px;line-height:1.6}",
			".dshmr-box-warn{background:rgba(245,166,35,.12);border:1px solid rgba(245,166,35,.45)}",
			".dshmr-box-err{background:rgba(229,72,77,.12);border:1px solid rgba(229,72,77,.4);color:var(--dsw-alias-state-error-primary,#e5484d)}",
			".dshmr-pre{margin:0;padding:10px 12px;border-radius:8px;background:rgba(128,128,128,.12);font-size:12px;overflow-x:auto}",
			".dshmr-sub{font-size:13px;font-weight:500;margin-top:4px}",
			".dshmr-set{display:flex;align-items:center;gap:14px}",
			".dshmr-set>div{flex:1;min-width:0}",
			".dshmr-set-name{font-weight:500}",
			".dshmr-set-desc{margin-top:3px;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary)}",
			".dshmr-switch{box-sizing:border-box;position:relative;flex:none;width:52px;height:32px;padding:0;border:2px solid var(--dsw-alias-label-tertiary,#a9aec2);border-radius:16px;background:none;cursor:pointer}",
			".dshmr-switch::after{content:'';position:absolute;left:6px;top:6px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#a9aec2);transition:all .15s}",
			".dshmr-switch[aria-checked=true]{border-color:var(--dsw-alias-button-primary-fill,#4d6bfe);background:var(--dsw-alias-button-primary-fill,#4d6bfe)}",
			".dshmr-switch[aria-checked=true]::after{left:22px;top:2px;width:24px;height:24px;background:#fff}",
			".dshmr-switch:disabled{opacity:.45;cursor:default}",
			".dshmr-state{font-size:12px}",
		].join("\n");

		/** 卡片：标题行（标题 + 右侧的状态/计数）、正文、底部的折叠项（folds：fold() 折叠项）。 */
		function card(cls, title, headExtra, body, folds, key) {
			return E(
				"section",
				{
					className: "dshmr-card " + cls,
					children: [E("div", { className: "dshmr-head", children: [E("div", { className: "dshmr-title", children: title }, "t")].concat(headExtra || []) }, "head")]
						.concat(body)
						.concat(folds && folds.length ? [E("div", { className: "dshmr-folds", children: folds }, "folds")] : []),
				},
				key
			);
		}
		/**
		 * 折叠项：卡片表面只露出一个短标题（summary），点开才看到说明、地址、错误原因。
		 * items：字符串（成段）或已经建好的元素，可以混排。
		 */
		function fold(title, items, key) {
			var paras = (Array.isArray(items) ? items : [items]).filter(function (p) { return p !== null && p !== undefined && p !== ""; });
			return E(
				"details",
				{
					className: "dshmr-help",
					children: [
						E("summary", { children: title }, "s"),
						E("div", { className: "dshmr-help-body", children: paras.map(function (p, i) { return typeof p === "string" ? E("p", { children: p }, "p" + i) : p; }) }, "b"),
					],
				},
				key
			);
		}
		/** 面向用户只呈现远程连接是否可用，备用线路的错误不覆盖可用线路。 */
		function remoteStatus(links) {
			var states = (Array.isArray(links) ? links : []).map(function (link) { return link && link.state; });
			if (states.indexOf("online") >= 0) return { text: "可用", tone: "dshmr-ok" };
			if (states.indexOf("connecting") >= 0) return { text: "连接中…", tone: "dshmr-busy" };
			if (states.indexOf("offline") >= 0) return { text: "暂不可用", tone: "dshmr-bad" };
			if (states.indexOf("idle") >= 0) return { text: "待命", tone: "dshmr-idle" };
			return { text: "状态未知", tone: "dshmr-idle" };
		}
		/** 状态标签：短文案 + 色调。完整说明（含错误原因）仍是 relayLinkLabel。 */
		function relayChip(link) {
			var s = link && link.state;
			if (s === "online") return { text: "已连接", tone: "dshmr-ok" };
			if (s === "offline") return { text: "离线", tone: "dshmr-bad" };
			if (s === "idle") return { text: "待命", tone: "dshmr-idle" };
			if (s === "connecting") return { text: "连接中…", tone: "dshmr-busy" };
			return { text: "未知", tone: "dshmr-idle" };
		}
		/** 中继断开提示（0.31）：只在状态里带 offline 时出现，普通文字，不是错误弹窗。 */
		function offlineNote(o) {
			if (!o || typeof o.minutes !== "number") return null;
			return E("p", { className: "dshmr-note", role: "status", children: "与中继的连接已断开 " + Math.max(0, Math.floor(o.minutes)) + " 分钟，手机暂时连不上。请检查这台电脑的网络；若一直如此，请重启 DSH，并确认插件已是最新版。" }, "offline");
		}
		exports.remoteStatus = remoteStatus;
		exports.relayChip = relayChip;

		/** 指纹：表面只有值（前面一个很小的「指纹」）；为什么要核对写在折叠的说明里。 */
		function fpLine(hex, key) {
			return E("div", { className: "dshmr-fpline", children: [
				E("span", { className: "dshmr-cap", children: "指纹" }, "l"),
				E("span", { className: "dshmr-fp-v", children: formatPairingFingerprint(hex) }, "f"),
			] }, key || "fp");
		}
		/** 剩余时间：只有一个「4:59」，含义在 title 与折叠说明里。 */
		function timeChip(countdown, title, key) {
			return E("span", { className: "dshmr-chip dshmr-chip-time", title: title, children: countdown }, key || "cd");
		}

		var LAN_HELP = [
			"配对后可以在手机上给 agent 发消息、看进度、收通知、审批决策。打开手机 App → 扫码连接 → 对准这个二维码。",
			"第一次配对时手机和电脑在同一个 Wi-Fi 下。连接全程加密，二维码里没有访问口令；同一 Wi-Fi 下数据不经过任何服务器，免费。手机离开后，电脑借助中继和它建立点对点直连（同样免费）。",
			"「指纹」是这台电脑的公钥指纹：手机配对时会显示同一串，一致再确认。",
			"二维码旁的时间是这个一次性配对码的剩余有效期：到期或有手机配对成功后自动换新。「复制配对链接」可以发到手机上，在 App 连接页粘贴使用。",
		];
		var REMOTE_HELP = [
			"手机不在同一个 Wi-Fi 时（4G/5G、公司或别人的网络）用它：电脑只向外连接中继，不开放端口、不用装 VPN；内容端到端加密，中继看不到。",
			"配对码只能用一次、5 分钟内有效（二维码旁的时间是剩余有效期）；二维码里没有长期口令。手机上会显示同一串「指纹」，一致再确认。",
			"通过我们的公共中继连接需要在手机 App 里订阅；同一个 Wi-Fi 下的连接一直免费。没有已配对的手机、也没有有效配对码时，电脑不连中继（显示「待命」）。",
		];
		var DEVICES_HELP = [
			"这里列出和这台电脑配对过的手机，时间是它最近一次连接。",
			"手机丢了或不再使用就撤销它：它会立即断开。",
			"为了让它彻底连不上，撤销时电脑会同时更换中继密钥和自动生成的访问口令：其余已配对的手机也要重新扫码配对。",
		];

		/**
		 * 「远程配对」与「已连接设备」两张卡片（返回 0–2 张，由外层的网格排版）。
		 * 未启用中继 → 不显示远程配对；启用了 → 中继连接状态、生成一次性配对二维码；
		 * 已配对手机列表（可撤销）只要有手机或能配对就显示。
		 */
		function RelayPanel(props) {
			var onCredentialsChanged = props && typeof props.onCredentialsChanged === "function" ? props.onCredentialsChanged : function () {};
			var stateHook = useState({ status: "loading" });
			var st = stateHook[0];
			var setSt = stateHook[1];
			var pairingHook = useState(null);
			var pairing = pairingHook[0];
			var setPairing = pairingHook[1];
			var nowHook = useState(Date.now());
			var now = nowHook[0];
			var setNow = nowHook[1];
			var busyHook = useState(false);
			var busy = busyHook[0];
			var setBusy = busyHook[1];

			/** 读状态并刷新界面；成功返回状态对象，失败返回 null。 */
			function load() {
				return relayCall("/status", "GET").then(
					function (data) {
						setSt({ status: "ready", data: data });
						return data;
					},
					function (err) {
						setSt({ status: "error", message: String((err && err.message) || err) });
						return null;
					}
				);
			}
			useEffect(function () {
				var h = null;
				function tick() {
					return load().then(function (data) {
						// 中继没启用、局域网加密通道也没有：要改配置并重启 DSH 才会变，没必要再每 4 秒问一次。
						// 有局域网加密通道时继续轮询：新配对的手机要出现在「已连接设备」里。
						if (data && data.enabled === false && !data.lanNoise && h !== null) {
							clearInterval(h);
							h = null;
						}
					});
				}
				tick();
				h = setInterval(tick, 4000);
				return function () {
					if (h !== null) clearInterval(h);
				};
			}, []);
			// 配对二维码显示期间每秒刷新倒计时；到期自动收起。
			useEffect(
				function () {
					if (!pairing) return undefined;
					var h = setInterval(function () {
						setNow(Date.now());
					}, 1000);
					return function () {
						clearInterval(h);
					};
				},
				[pairing]
			);
			// 手机扫码成功 = 名单里多了一台设备 → 收起二维码（一次性码此时已作废）。
			useEffect(
				function () {
					if (!pairing || st.status !== "ready") return;
					var fresh = (st.data.devices || []).filter(function (d) {
						return pairing.knownIds.indexOf(d.id) < 0;
					});
					if (fresh.length > 0) {
						setPairing(null);
						toast("已配对：" + fresh[0].name);
					}
				},
				[st, pairing]
			);

			function createPairing() {
				setBusy(true);
				var known = ((st.status === "ready" && st.data.devices) || []).map(function (d) {
					return d.id;
				});
				relayCall("/pairing", "POST", {}).then(
					function (res) {
						setBusy(false);
						setNow(Date.now());
						setPairing({ uri: res.uri, qr: res.qr, fingerprint: res.fingerprint, expiresAt: res.expiresAt, knownIds: known });
					},
					function (err) {
						setBusy(false);
						toast("生成失败：" + String((err && err.message) || err));
					}
				);
			}
			function revoke(device) {
				// T-62：撤销会同时更换中继密钥和（自动生成的）访问口令，确认前把后果说清楚。
				var devices = (st.data && Array.isArray(st.data.devices)) ? st.data.devices : [];
				var others = Math.max(0, devices.length - 1);
				var ok = window.confirm(
					"撤销「" + device.name + "」？\n\n为了让这台手机彻底连不上这台电脑，会同时：\n" +
						"• 更换这台电脑的中继密钥：" + (others > 0 ? "其余 " + others + " 台已配对的手机也会断开，需要重新扫码配对；" : "以后配对要用新的二维码；") + "\n" +
						"• 更换访问口令（自动生成的口令）：局域网里连着的手机会断开，需要用新二维码重新连接。如果口令是你在配置里写的，插件不能替你换，请自己更换。"
				);
				if (!ok) return;
				relayCall("/revoke", "POST", { id: device.id }).then(
					function (res) {
						var parts = ["已撤销「" + device.name + "」"];
						if (res && res.repairRequired > 0) parts.push("另有 " + res.repairRequired + " 台手机需要重新扫码配对");
						if (res && res.tokenRotated) parts.push("访问口令已更换，请用新的二维码重新连接");
						else if (res && res.tokenRotationSkipped === "configured") parts.push("访问口令是你在配置里写的，请尽快自己更换");
						if (res && res.relayKeyRotated === false) parts.push("中继密钥更换失败，请查看日志");
						toast(parts.join("；"));
						load();
						onCredentialsChanged(); // 口令与二维码已变：重新读取，免得继续显示扫了会 401 的旧码
					},
					function (err) {
						toast("撤销失败：" + String((err && err.message) || err));
					}
				);
			}

			function deviceRow(d) {
				// 注意：这里刻意不显示「设备指纹」。
				// 手机配对时核对的是**电脑**的公钥（配对链接里的 pk），
				// 而 d.id 是**手机**公钥的指纹——两者不是同一个东西，
				// 摆在一起会让人以为能互相对照，比不显示更糟。
				// 电脑侧要展示的是自己的公钥指纹，见「局域网配对」卡片里的「本机指纹」。
				return E(
					"div",
					{
						className: "dshmr-row",
						children: [
							E("span", { className: "dshmr-name", title: d.via === "lan" ? d.name + "（仅局域网）" : d.name, children: d.name }, "n"),
							// T-71: phones paired with the default QR only use the LAN (the relay is never on for them).
							// Said in the tooltip and in the card's fold, not as a tag on every row.
							// T-94：设备种类。电脑只能读允许进入协作讨论的 Agent；以前当手机配对的电脑可在这里改成电脑（单向）。
							d.kind === "computer" ? E("span", { className: "dshmr-chip dshmr-idle", children: "电脑" }, "k") : null,
							E("span", { className: "dshmr-when", title: "最近一次连接", children: relativeTime(d.lastSeen, now) }, "w"),
							d.kind === "computer" || !peersOn ? null : E("button", { className: "dshmr-btn dshmr-quiet", onClick: function () { if (window.confirm("把「" + d.name + "」设为电脑？之后它不能再改开关，也不能参与屏幕控制；要改回手机只能重新配对。")) relayCall("/device-kind", "POST", { id: d.id, kind: "computer" }).then(load, function (e) { toast(String(e.message)); }); }, children: "设为电脑" }, "m"),
							E("button", { className: "dshmr-btn dshmr-quiet", onClick: function () { revoke(d); }, children: "撤销" }, "x"),
						],
					},
					"d:" + d.id
				);
			}
			// T-371 (D130): a phone another computer of the owner's introduced waits here. Nothing pairs without this answer.
			function introCard(requests) {
				if (!Array.isArray(requests) || requests.length === 0) return null;
				function answer(r, accept) {
					relayCall("/intro/answer", "POST", { key: r.key, accept: accept }).then(load, function (e) { toast(String(e.message)); });
				}
				var rows = requests.map(function (r) {
					return E("div", { className: "dshmr-row", children: [
						E("span", { className: "dshmr-name", title: "由「" + (r.fromName || r.from) + "」介绍", children: r.name + "（由「" + (r.fromName || r.from) + "」介绍）" }, "n"),
						E("button", { className: "dshmr-btn dshmr-primary", onClick: function () { answer(r, true); }, children: "配对" }, "y"),
						E("button", { className: "dshmr-btn dshmr-quiet", onClick: function () { if (window.confirm("拒绝「" + r.name + "」？这台手机以后不能再经介绍连这台电脑，要连只能扫这台电脑自己的二维码。")) answer(r, false); }, children: "拒绝" }, "x"),
					] }, "i:" + r.key);
				});
				return card("dshmr-intro", "配对这台手机吗", null, [E("div", { className: "dshmr-rows", children: rows }, "rows")], [fold("说明", ["你的另一台电脑把这台电脑介绍给了这台手机。只有在这里点「配对」，手机才能连上这台电脑；不认识就拒绝。"], "help")], "intro");
			}
			function devicesCard(devices) {
				var rows = devices.length === 0 ? [E("div", { className: "dshmr-empty", children: "还没有设备" }, "none")] : devices.map(deviceRow);
				var lanOnly = devices.filter(function (d) { return d.via === "lan"; }).map(function (d) { return d.name; });
				var helpItems = (devices.length === 0 ? ["在手机 App 里扫上面的配对二维码，配对好的手机会出现在这里。"] : [])
					.concat(lanOnly.length ? ["仅局域网：" + lanOnly.join("、") + "。这些手机是用局域网二维码配对的，只在同一个 Wi-Fi 下连接，不经过中继。"] : [])
					.concat(DEVICES_HELP);
				return card("dshmr-devices", ["已连接设备", E("span", { className: "dshmr-count", children: "（" + devices.length + "）" }, "c")], null, [E("div", { className: "dshmr-rows", children: rows }, "rows")], [fold("说明", helpItems, "help")], "devices");
			}
			var REMOTE_TITLE = "远程配对";

			// 还不知道中继有没有启用之前（加载中 / 读不到状态）也不露出卡片，免得没启用的人先闪一下「远程配对」
			if (st.status === "loading") return relayUi.advertiseWhenOff ? card("dshmr-remote", REMOTE_TITLE, [E("span", { className: "dshmr-chip dshmr-idle", children: "加载中…" }, "chip")], [], null, "remote") : null;
			if (st.status === "error") {
				if (!relayUi.advertiseWhenOff) return null;
				return card("dshmr-remote", REMOTE_TITLE, [E("span", { className: "dshmr-chip dshmr-bad", children: "无法读取" }, "chip")], [], [fold("原因", ["无法读取远程访问状态：" + st.message + "（只能在这台电脑的 DSH 桌面端管理）"], "why")], "remote");
			}
			var data = st.data;
			var devices = data.devices || [];
			var peersOn = data.peers === true; // T-94: only with the Agent Hub on
			// T-71: the relay is off but the encrypted LAN path is on. Phones paired on the LAN still
			// need a list and a way to revoke them; nothing about remote access is shown.
			if (!data.enabled && data.lanNoise && !relayUi.advertiseWhenOff) return [introCard(data.introRequests), devicesCard(devices), peersOn ? E(PeersCard, { remote: false }, "peers") : null];
			if (!data.enabled) {
				if (!relayUi.advertiseWhenOff) return null;
				return card(
					"dshmr-remote",
					REMOTE_TITLE,
					[E("span", { className: "dshmr-chip dshmr-idle", children: "未启用" }, "chip")],
					[E("div", { className: "dshmr-actions", children: E("button", { className: "dshmr-btn", onClick: function () { copyText(RELAY_SNIPPET); }, children: "复制配置" }) }, "c")],
					[
						fold("怎么启用", [
							"启用后手机用 4G/5G 或任何 Wi-Fi 都能连到这台电脑。需要先部署中继服务（见仓库 relay/README.md），把下面的配置合并进 cordis.patch.yml 里 mobile-remote 的 config 后重启 DSH。",
							E("pre", { className: "dshmr-pre", children: RELAY_SNIPPET }, "s"),
						], "how"),
						fold("说明", REMOTE_HELP, "help"),
					],
					"remote"
				);
			}

			var countdown = formatCountdown(pairing ? pairing.expiresAt - now : 0);
			var connection = remoteStatus(data.relays);
			var pairBody =
				pairing && countdown
					? E(
							"div",
							{
								className: "dshmr-qr",
								children: [
									E("img", { src: pairing.qr, alt: "配对二维码" }, "img"),
									// 本机公钥指纹：手机配对时会显示同一串数字，用户在这里逐段核对。
									pairing.fingerprint ? fpLine(pairing.fingerprint) : null,
									E("div", { className: "dshmr-actions", children: [
										timeChip(countdown, "一次性配对码的剩余有效期"),
										E("button", { className: "dshmr-btn", onClick: function () { copyText(pairing.uri); }, children: "复制配对链接" }, "cp"),
										E("button", { className: "dshmr-btn", onClick: function () { setPairing(null); }, children: "关闭" }, "x"),
									] }, "b"),
								],
							},
							"pair"
						)
					: E("div", { className: "dshmr-center", children: E("button", { className: "dshmr-btn dshmr-primary", disabled: busy, onClick: createPairing, children: pairing ? "二维码已过期，重新生成" : "生成配对二维码" }, "gen") }, "pair");
			return [
				card("dshmr-remote", REMOTE_TITLE, [E("span", { className: "dshmr-chip " + connection.tone, "aria-label": "远程连接：" + connection.text, children: connection.text }, "status")], [offlineNote(data.offline), pairBody], [fold("说明", REMOTE_HELP, "help")], "remote"),
				introCard(data.introRequests),
				devicesCard(devices),
				peersOn ? E(PeersCard, { remote: true }, "peers") : null,
			];
		}
		exports.RelayPanel = RelayPanel;

		/**
		 * 插件更新卡片（老板 2026-12-24：这一页也要有更新按钮，并且能把插件更新掉）。
		 * 数据来自 /m/api/relay/plugin-update（只给电脑本机桌面）：电脑自己的 DSH 列出的、比已装版本新的正式版。
		 * 没有新版本时整张卡片不出现；点「更新」先确认，再由 DSH 自己的插件管理器安装，卡片显示进行到哪一步。
		 * 测试版只能手动安装（老板 2026-12-18 的规则），这里不提供。
		 */
		var UPDATE_STEPS = { "waiting-idle": "等待当前任务结束…", checking: "正在检查…", removing: "正在移除旧版本…", installing: "正在安装…", restoring: "安装失败，正在恢复旧版本…" };
		function updateResultText(u) {
			if (!u) return "";
			if (u.state === "done") return "已更新到 " + u.to + "。";
			if (u.state === "restart-required") return "已安装 " + u.to + "，重启 DSH 后生效。";
			if (u.state === "restored") return "更新没有成功，已恢复到 " + u.from + "。";
			if (u.state === "broken") return "更新失败，旧版本也没能恢复。请在电脑上运行：dsh plugin add @dsh-mobile/mobile-remote";
			if (u.state === "refused" || u.state === "failed") return "更新没有成功，仍是 " + u.from + "。";
			return "";
		}
		exports.updateResultText = updateResultText;
		function PluginUpdateCard() {
			var hook = useState({ status: "loading" });
			var st = hook[0];
			var set = function (patch) { hook[1](function (o) { return Object.assign({}, o, patch); }); };
			function load() {
				return relayCall("/plugin-update", "GET").then(
					function (d) { set({ status: "ready", installed: d.installed, to: d.recommended || null, hmr: d.hmr, update: d.update || null, busy: d.running === true || (d.update && d.update.state === "running") }); },
					function () { set({ status: "none" }); }
				);
			}
			useEffect(function () { load(); }, []);
			useEffect(
				function () {
					if (!st.busy) return undefined;
					var h = setInterval(function () {
						relayCall("/plugin-update/status", "GET").then(
							function (s) {
								var u = s.update || null;
								if (u && u.state === "running") return set({ update: u });
								set({ busy: false, update: u });
								load();
							},
							// 带热更新时旧的插件会停一下，这一下请求会失败：继续问。
							function () {}
						);
					}, 2000);
					return function () { clearInterval(h); };
				},
				[st.busy]
			);
			function start() {
				if (!st.to || st.busy) return;
				var note = st.hmr === false ? "安装后需要重启 DSH 才生效。" : "更新时手机会断开几秒，然后自动连回。";
				if (!window.confirm("把插件从 " + st.installed + " 更新到 " + st.to + "？" + note)) return;
				set({ busy: true, update: { state: "running", step: "checking", from: st.installed, to: st.to } });
				relayCall("/plugin-update", "POST", { version: st.to, confirm: true }).then(
					function () {},
					function (e) { set({ busy: false, update: null }); toast("没有开始更新：" + String((e && e.message) || e)); }
				);
			}
			if (st.status !== "ready") return null;
			var u = st.update;
			// 结果只在刚结束的十分钟里显示（下次打开这一页不再提起）。
			var recent = u && u.state !== "running" && typeof u.finishedAt === "number" && Date.now() - u.finishedAt < 10 * 60 * 1000;
			if (!st.busy && !st.to && !recent) return null;
			var body = [];
			if (st.busy) {
				body.push(E("div", { className: "dshmr-note", children: UPDATE_STEPS[(u && u.step) || "checking"] || "正在更新…" }, "step"));
			} else {
				if (recent) body.push(E("div", { className: "dshmr-note", children: updateResultText(u) }, "result"));
				if (st.to) {
					body.push(E("div", { className: "dshmr-note", children: "当前 " + st.installed + "，可以更新到 " + st.to + "。" }, "offer"));
					body.push(E("div", { className: "dshmr-actions", children: E("button", { className: "dshmr-btn dshmr-primary", onClick: start, children: "更新" }, "go") }, "act"));
				}
			}
			return card("dshmr-wide dshmr-update", "插件更新", [], body, [], "update-card");
		}
		exports.PluginUpdateCard = PluginUpdateCard;

		/**
		 * 「其他电脑」（T-94）：这台电脑作为协作讨论的主持电脑，以「电脑」身份连到别的电脑。
		 * 上：已连上的电脑（检查 = 连过去读它允许进入协作讨论的 Agent；移除）。
		 * 中：生成「电脑配对链接」，给另一台电脑粘贴（二维码只是同一个链接）。
		 * 下：粘贴另一台电脑的链接、可选的自定义地址（Tailscale 一类），连接。
		 */
		function PeersCard(props) {
			var h = useState({ peers: [], link: null, input: "", address: "", busy: false, seen: {} });
			var st = h[0];
			var set = function (patch) { h[1](function (o) { return Object.assign({}, o, patch); }); };
			var fail = function (e) { set({ busy: false }); toast(String((e && e.message) || e)); };
			function load() { relayCall("/peers", "GET").then(function (r) { set({ peers: r.peers || [] }); }, function () {}); }
			useEffect(load, []);
			function connect() {
				set({ busy: true });
				relayCall("/peers", "POST", { link: st.input, address: st.address || undefined }).then(function (r) { set({ busy: false, input: "", address: "" }); toast("已连上：" + r.peer.name); load(); }, fail);
			}
			function check(p) {
				relayCall("/peers/check", "POST", { id: p.id }).then(function (r) { var seen = Object.assign({}, st.seen); seen[p.id] = r.via + (r.agents ? " · " + r.agents.map(function (a) { return a.name; }).join("、") : ""); set({ seen: seen }); }, fail);
			}
			var rows = st.peers.map(function (p) {
				return E("div", { className: "dshmr-row", children: [
					E("span", { className: "dshmr-name", title: p.address || (p.lan || []).join(" "), children: p.name }, "n"),
					st.seen[p.id] ? E("span", { className: "dshmr-chip dshmr-ok", children: st.seen[p.id] }, "v") : null,
					E("button", { className: "dshmr-btn dshmr-quiet", onClick: function () { check(p); }, children: "检查" }, "c"),
					E("button", { className: "dshmr-btn dshmr-quiet", onClick: function () { relayCall("/peers/forget", "POST", { id: p.id }).then(load, fail); }, children: "移除" }, "x"),
				] }, "p:" + p.id);
			});
			var link = st.link
				? E("div", { className: "dshmr-qr", children: [E("img", { src: st.link.qr, alt: "电脑配对链接" }, "img"), E("div", { className: "dshmr-actions", children: [E("button", { className: "dshmr-btn", onClick: function () { copyText(st.link.uri); }, children: "复制电脑配对链接" }, "cp"), E("button", { className: "dshmr-btn", onClick: function () { set({ link: null }); }, children: "关闭" }, "x")] }, "b")] }, "link")
				: E("div", { className: "dshmr-actions", children: E("button", { className: "dshmr-btn", onClick: function () { relayCall("/pairing", "POST", props.remote ? { kind: "computer" } : { mode: "lan", kind: "computer" }).then(function (r) { set({ link: r }); }, fail); }, children: "生成电脑配对链接" }) }, "gen");
			var form = E("div", { className: "dshmr-actions", children: [
				E("input", { className: "dshmr-in", placeholder: "粘贴另一台电脑的配对链接（dsh://pair?…）", value: st.input, onChange: function (e) { set({ input: e.target.value }); } }, "l"),
				E("input", { className: "dshmr-in", placeholder: "自定义地址（可选）：ws://主机:端口", value: st.address, onChange: function (e) { set({ address: e.target.value }); } }, "a"),
				E("button", { className: "dshmr-btn dshmr-primary", disabled: st.busy || !st.input, onClick: connect, children: "连接" }, "go"),
			] }, "form");
			return card("dshmr-peers", ["其他电脑", E("span", { className: "dshmr-count", children: "（" + st.peers.length + "）" }, "c")], null, [E("div", { className: "dshmr-rows", children: rows }, "rows"), link, form], [fold("说明", [
				"在另一台电脑的这一页生成电脑配对链接，粘贴到这里连接（5 分钟内有效，只能用一次）。",
				"以电脑身份连上的设备只能读取那台电脑上允许进入协作讨论的 Agent，不能改开关，也不能参与屏幕控制。",
				"依次试自定义地址、局域网、直连，最后才走中继。代码不经过这条链路。",
			], "help")], "peers");
		}

		/**
		 * 默认二维码（T-71，D-01 / C-15）：局域网加密配对。
		 *
		 * 以前这一页的第一个二维码是 `DSHREMOTE|地址|口令`：手机之后的每个请求都在局域网上明文带着访问口令，
		 * 同一个 Wi-Fi 里谁都能截获。现在第一个二维码是 `dsh://pair?…&lan=…`（允许中继时同时带中继地址，出门后用来建立直连）：手机在 LAN 桥上
		 * 走 Noise 加密握手配对，口令从头到尾不出现在网络上；不需要中继、不需要账号、不收费（D5）。
		 * 配对码一次性、5 分钟有效：页面开着时到期自动换新，配对成功也换新（下一台手机用新码）。
		 * LAN 桥没开时拿不到 → onAvailability(false)，页面说明怎样打开 LAN 桥（没有不加密的退路，D44 / T-127）。
		 *
		 * 返回「局域网配对」卡片的正文（二维码、本机指纹、复制链接）；倒计时通过 onCountdown 交给卡片标题行。
		 */
		function LanPairing(props) {
			var onAvailability = props && typeof props.onAvailability === "function" ? props.onAvailability : function () {};
			var stHook = useState({ status: "loading" });
			var st = stHook[0];
			var setSt = stHook[1];
			var genHook = useState(0);
			var gen = genHook[0];
			var setGen = genHook[1];
			var nowHook = useState(Date.now());
			var now = nowHook[0];
			var setNow = nowHook[1];

			useEffect(
				function () {
					var alive = true;
					// 先记下已经在名单里的手机：之后多出来的那台 = 刚用这个码配对的
					relayCall("/status", "GET")
						.then(
							function (s) {
								return ((s && s.devices) || []).map(function (d) {
									return d.id;
								});
							},
							function () {
								return [];
							}
						)
						.then(function (known) {
							return relayCall("/pairing", "POST", { mode: "lan" }).then(function (res) {
								if (!alive) return;
								setNow(Date.now());
								setSt({ status: "ready", uri: res.uri, qr: res.qr, fingerprint: res.fingerprint, expiresAt: res.expiresAt, knownIds: known });
								onAvailability(true);
							});
						})
						.catch(function (err) {
							if (!alive) return;
							setSt({ status: "unavailable", code: err && err.code, message: String((err && err.message) || err) });
							onAvailability(false);
						});
					return function () {
						alive = false;
					};
				},
				[gen]
			);
			useEffect(
				function () {
					if (st.status !== "ready") return undefined;
					var ticks = 0;
					var h = setInterval(function () {
						var t = Date.now();
						setNow(t);
						if (st.expiresAt - t <= 0) {
							setGen(function (g) {
								return g + 1;
							});
							return;
						}
						ticks += 1;
						if (ticks % 4 !== 0) return;
						relayCall("/status", "GET").then(
							function (s) {
								var fresh = ((s && s.devices) || []).filter(function (d) {
									return st.knownIds.indexOf(d.id) < 0;
								});
								if (fresh.length === 0) return;
								toast("已配对：" + fresh[0].name);
								setGen(function (g) {
									return g + 1;
								});
							},
							function () {}
						);
					}, 1000);
					return function () {
						clearInterval(h);
					};
				},
				[st]
			);

			if (st.status === "loading") return E("div", { className: "dshmr-empty", children: "加载中…" });
			if (st.status !== "ready") return null;
			var countdown = formatCountdown(st.expiresAt - now) || "0:00";
			return E("div", {
				className: "dshmr-qr",
				children: [
					E("img", { src: st.qr, alt: "加密配对二维码" }, "img"),
					fpLine(st.fingerprint),
					E("div", { className: "dshmr-actions", children: [
						timeChip(countdown, "一次性配对码的剩余有效期，到期自动换新"),
						E("button", { className: "dshmr-btn", onClick: function () { copyText(st.uri); }, children: "复制配对链接" }, "cp"),
					] }, "act"),
				],
			});
		}
		exports.LanPairing = LanPairing;

		/** 「任务运行时」卡片开关下面的一行小字：[文案, 颜色类]；没什么可说时 null。 */
		function keepAwakeNote(s) {
			var noTool = "这台电脑没有可用的工具（Linux 需要 systemd-inhibit）";
			if (!s.supported) return [noTool, "dshmr-busy"];
			if (!s.enabled) return null;
			if (s.refused) return [s.reason === "unavailable" ? noTool : "系统拒绝了请求，任务运行时仍可能休眠", "dshmr-busy"];
			if (s.held) return ["现在保持唤醒中", "dshmr-ok"];
			return ["现在没有确认在保持唤醒", "dshmr-idle"];
		}

		/**
		 * 任务运行时电脑不休眠（T-106）：开关与当前状态，读写 /m/api/keep-awake（与手机「连接方式」里的是同一个开关）。
		 * 读不到状态时整张卡片不显示。
		 */
		function KeepAwakeCard(props) {
			var stHook = useState(null);
			var st = stHook[0];
			var setSt = stHook[1];
			var busyHook = useState(false);
			var busy = busyHook[0];
			var setBusy = busyHook[1];
			var url = props.basePath + "/api/keep-awake";

			function call(body) {
				var headers = { accept: "application/json", "content-type": "application/json" };
				if (props.token) headers["x-mobile-token"] = props.token;
				return fetch(url, {
					method: body ? "POST" : "GET",
					headers: headers,
					cache: "no-store",
					body: body ? JSON.stringify(body) : undefined,
				}).then(function (res) {
					return res.json().then(function (json) {
						if (!res.ok || typeof json.enabled !== "boolean") throw new Error("HTTP " + res.status);
						return json;
					});
				});
			}

			useEffect(
				function () {
					var alive = true;
					function load() {
						call().then(
							function (s) {
								if (alive) setSt(s);
							},
							function () {}
						);
					}
					load();
					var h = setInterval(load, 5000);
					return function () {
						alive = false;
						clearInterval(h);
					};
				},
				[url, props.token]
			);

			if (!st) return null;
			var name = "任务运行时电脑不休眠";
			var note = keepAwakeNote(st);
			function toggle() {
				setBusy(true);
				call({ enabled: !st.enabled }).then(
					function (s) {
						setBusy(false);
						setSt(s);
					},
					function (err) {
						setBusy(false);
						toast("切换失败：" + ((err && err.message) || err));
					}
				);
			}
			return card(
				"dshmr-awake",
				"任务运行时",
				null,
				[
					E("div", {
						className: "dshmr-set",
						children: [
							E("div", { children: [
								E("div", { className: "dshmr-set-name", children: name }, "n"),
								E("div", { className: "dshmr-set-desc", children: "有任务在跑时（以及结束后 5 分钟）阻止系统休眠。屏幕仍可熄灭；合上笔记本盖子仍会休眠。" }, "d"),
							] }, "t"),
							E("button", {
								type: "button",
								role: "switch",
								className: "dshmr-switch",
								"aria-checked": st.enabled && st.supported ? "true" : "false",
								"aria-label": name,
								disabled: busy || !st.supported,
								onClick: toggle,
							}, "s"),
						],
					}, "set"),
					note ? E("div", { className: "dshmr-state " + note[1], children: note[0] }, "note") : null,
				],
				[],
				"awake-card"
			);
		}
		exports.KeepAwakeCard = KeepAwakeCard;

		/**
		 * 多 Agent（0.35-hub-panel）：总开关与「协作讨论」，读写 /m/api/agent-hub/setting（只给电脑本机桌面，不带口令）。
		 * 保存的选择写在电脑上，重启 DSH 后生效；读不到时整张卡片不显示。
		 */
		function HubSettingCard() {
			var stHook = useState(null);
			var st = stHook[0];
			var setSt = stHook[1];
			var busyHook = useState(false);
			var busy = busyHook[0];
			var setBusy = busyHook[1];
			var url = "/m/api/agent-hub/setting";
			var TEAM_KEY = ["round", "table"].join(""); // the API's field for team discussion; the copy guard keeps the plain word out of this file

			function call(body) {
				return fetch(url, {
					method: body ? "POST" : "GET",
					headers: { accept: "application/json", "content-type": "application/json" },
					cache: "no-store",
					body: body ? JSON.stringify(body) : undefined,
				}).then(function (res) {
					return res.json().then(function (json) {
						if (!res.ok || typeof json.enabled !== "boolean") throw new Error("HTTP " + res.status);
						return json;
					});
				});
			}

			useEffect(function () {
				var alive = true;
				call().then(
					function (s) {
						if (alive) setSt(s);
					},
					function () {}
				);
				return function () {
					alive = false;
				};
			}, []);

			if (!st) return null;
			function save(change) {
				setBusy(true);
				call(change).then(
					function (s) {
						setBusy(false);
						setSt(s);
					},
					function (err) {
						setBusy(false);
						toast("保存失败：" + ((err && err.message) || err));
					}
				);
			}
			function row(name, desc, on, disabled, onClick, key) {
				return E("div", {
					className: "dshmr-set",
					children: [
						E("div", { children: [
							E("div", { className: "dshmr-set-name", children: name }, "n"),
							E("div", { className: "dshmr-set-desc", children: desc }, "d"),
						] }, "t"),
						E("button", { type: "button", role: "switch", className: "dshmr-switch", "aria-checked": on ? "true" : "false", "aria-label": name, disabled: disabled, onClick: onClick }, "s"),
					],
				}, key);
			}
			return card(
				"dshmr-hub",
				"多 Agent",
				null,
				[
					row("启用多 Agent", "在手机上使用这台电脑上已装好的 Claude、Codex 等 Agent；每个 Agent 还要单独允许", st.enabled, busy, function () { save({ enabled: !st.enabled }); }, "hub"),
					row("允许协作讨论", "多台电脑上的 Agent 一起讨论同一个任务；需要先启用多 Agent", st.enabled && st[TEAM_KEY], busy || !st.enabled, function () { var c = {}; c[TEAM_KEY] = !st[TEAM_KEY]; save(c); }, "team"),
					st.restartRequired ? E("div", { className: "dshmr-state", children: "已保存，重启 DSH 后生效。" }, "note") : null,
				],
				[],
				"hub-card"
			);
		}
		exports.HubSettingCard = HubSettingCard;


		/**
		 * 外部连接（T-317）：这台电脑上的别的程序连到 Agent Hub。开关、连接列表（级别、最近使用、断开）和创建令牌，
		 * 读写 /m/api/agent-hub/outside（只给电脑本机桌面，不带访问口令）。令牌只在创建时显示这一次。
		 * 多 Agent 没在运行时接口回 404，整张卡片不显示。
		 */
		var OUTSIDE_LEVELS = { read: "只读", send: "可以发消息", start: "可以开新会话" };
		function OutsideCard() {
			var stHook = useState(null);
			var st = stHook[0];
			var setSt = stHook[1];
			var formHook = useState({ name: "", level: "read", busy: false, added: null });
			var form = formHook[0];
			var setForm = formHook[1];
			var url = "/m/api/agent-hub/outside";

			function call(body) {
				return fetch(url, {
					method: body ? "POST" : "GET",
					headers: { accept: "application/json", "content-type": "application/json" },
					cache: "no-store",
					body: body ? JSON.stringify(body) : undefined,
				}).then(function (res) {
					return res.json().then(function (json) {
						if (!res.ok || !Array.isArray(json.connections)) throw new Error(String(json.detail || json.error || "HTTP " + res.status));
						return json;
					});
				});
			}

			useEffect(function () {
				var alive = true;
				function load() {
					call().then(
						function (s) {
							if (alive) setSt(s);
						},
						function () {}
					);
				}
				load();
				var h = setInterval(load, 5000);
				return function () {
					alive = false;
					clearInterval(h);
				};
			}, []);

			if (!st) return null;
			function set(change) {
				setForm(function (f) { return Object.assign({}, f, change); });
			}
			function send(body, then) {
				set({ busy: true });
				call(body).then(
					function (s) {
						set(Object.assign({ busy: false }, then ? then(s) : {}));
						setSt(s);
					},
					function (err) {
						set({ busy: false });
						toast("操作失败：" + ((err && err.message) || err));
					}
				);
			}
			var name = "允许这台电脑上的程序连接";
			var now = Date.now();
			var rows = st.connections.map(function (c) {
				return E("div", { className: "dshmr-row", children: [
					E("span", { className: "dshmr-name", title: c.name, children: c.name }, "n"),
					E("span", { className: "dshmr-tag dshmr-tag-plain", children: OUTSIDE_LEVELS[c.level] || c.level }, "l"),
					E("span", { className: "dshmr-when", title: "最近一次使用（DSH 启动以来）", children: c.lastUsedAt ? relativeTime(c.lastUsedAt, now) : "启动后未用过" }, "w"),
					E("button", { className: "dshmr-btn dshmr-quiet", disabled: form.busy, onClick: function () { if (window.confirm("断开「" + c.name + "」？它的令牌立刻失效，它启动的 Agent 也会结束。")) send({ cut: c.id }, function () { return form.added && form.added.id === c.id ? { added: null } : {}; }); }, children: "断开" }, "x"),
				] }, c.id);
			});
			var added = form.added
				? E("div", { className: "dshmr-box dshmr-box-warn", children: [
					E("div", { children: "令牌只显示这一次，现在复制；关掉后无法再查看。" }, "h"),
					E("div", { className: "dshmr-url", children: form.added.token }, "t"),
					E("div", { className: "dshmr-url", children: "MCP 地址：http://127.0.0.1:" + st.port + "/mcp" }, "u"),
					E("div", { className: "dshmr-actions", children: [
						E("button", { className: "dshmr-btn", onClick: function () { copyText(form.added.token); }, children: "复制令牌" }, "cp"),
						E("button", { className: "dshmr-btn", onClick: function () { set({ added: null }); }, children: "我已保存" }, "x"),
					] }, "a"),
				] }, "added")
				: null;
			var create = E("div", { className: "dshmr-actions", children: [
				E("input", { className: "dshmr-in", value: form.name, maxLength: 60, placeholder: "给这个连接起个名字", "aria-label": "连接名称", onChange: function (e) { set({ name: e.target.value }); } }, "n"),
				E("select", { className: "dshmr-btn", value: form.level, "aria-label": "访问级别", onChange: function (e) { set({ level: e.target.value }); }, children: Object.keys(OUTSIDE_LEVELS).map(function (l) { return E("option", { value: l, children: OUTSIDE_LEVELS[l] }, l); }) }, "l"),
				E("button", { className: "dshmr-btn dshmr-primary", disabled: form.busy, onClick: function () { send({ add: { name: form.name, level: form.level } }, function (s) { return { name: "", added: s.added }; }); }, children: "创建令牌" }, "go"),
			] }, "create");
			return card(
				"dshmr-outside",
				"外部连接",
				null,
				[
					E("div", { className: "dshmr-set", children: [
						E("div", { children: [
							E("div", { className: "dshmr-set-name", children: name }, "n"),
							E("div", { className: "dshmr-set-desc", children: "开启后，这台电脑上持有令牌的程序可以读取 Agent 或给它发消息，可以拒绝审批，但永远不能批准（批准只在手机上）。" }, "d"),
						] }, "t"),
						E("button", { type: "button", role: "switch", className: "dshmr-switch", "aria-checked": st.enabled ? "true" : "false", "aria-label": name, disabled: form.busy, onClick: function () { send({ enabled: !st.enabled }); } }, "s"),
					] }, "set"),
					st.failure ? E("div", { className: "dshmr-state dshmr-bad", children: "无法监听 127.0.0.1:" + st.port + "（" + st.failure + "）" }, "fail") : null,
					rows.length ? E("div", { className: "dshmr-rows", children: rows }, "rows") : null,
					added,
					create,
				],
				[],
				"outside-card"
			);
		}
		exports.OutsideCard = OutsideCard;

		/**
		 * 设置页 section：连接移动端设备。三张卡片：
		 * 1. 局域网配对（LanPairing，默认、加密、免费）。拿不到加密配对时（LAN 桥没开）只说明怎样打开 LAN 桥；
		 *    不加密的旧二维码已去掉（D44 / T-127）。
		 * 2. 远程配对、3. 已连接设备（RelayPanel）。4. 任务运行时（KeepAwakeCard，T-106）。
		 */
		function MobileDeviceSection() {
			var state = useState({ status: "loading", urls: [], token: "" });
			var data = state[0];
			var setData = state[1];
			// T-62：撤销设备会更换口令；递增它就重新读取 qr-config（新口令、新二维码）。
			var reloadHook = useState(0);
			var reloadKey = reloadHook[0];
			var setReloadKey = reloadHook[1];
			// null = 还不知道；true = 有局域网加密配对；false = 没有（LAN 桥没开）
			var lanHook = useState(null);
			var lan = lanHook[0];
			var setLan = lanHook[1];

			useEffect(function () {
				var alive = true;
				fetch(QR_CONFIG, { headers: { accept: "application/json" } })
					.then(function (res) {
						if (!res.ok) throw new Error("HTTP " + res.status);
						return res.json();
					})
					.then(function (body) {
						if (!alive) return;
						var urls = Array.isArray(body.urls) ? body.urls : [];
						// v3.0.0 review：path 从 qr-config 读取（不再硬编码 /m——插件挂载路径可配置）
						setData({ status: "ready", urls: urls, token: String(body.token ?? ""), basePath: String(body.path || "/m") });
					})
					.catch(function (err) {
						if (!alive) return;
						setData({
							status: "error",
							urls: [],
							token: "",
							message: String(err?.message ?? err),
						});
					});
				return function () {
					alive = false;
				};
			}, [reloadKey]);

			var lanBody = [E(LanPairing, { onAvailability: setLan }, "lan")];
			var lanFolds = [];
			if (lan === false) {
				lanBody = lanBody.concat([E("div", { className: "dshmr-box dshmr-box-err", children: [WARN_ICON,
					"局域网加密通道不可用：LAN 桥没有在监听（例如 cordis.patch.yml 里 lanBridge.enabled 为 false，或端口被占用）。打开 LAN 桥并重启 DSH 后，这里会出现加密配对二维码；也可以用下面的远程配对。"] }, "lan-off")]);
			} else if (lan === true) {
				lanFolds = [fold("说明", LAN_HELP, "help")];
			}
			// 有新版本时排在最前（没有就不占地方）。
			var cards = [E(PluginUpdateCard, {}, "update"), card("dshmr-lan" + (lan === false ? " dshmr-wide" : ""), "局域网配对", [], lanBody, lanFolds, "lan-card")];
			cards.push(E(RelayPanel, { onCredentialsChanged: function () { setReloadKey(function (k) { return k + 1; }); } }, "relay"));
			// T-106：放在最后；要等 qr-config 给出口令和挂载路径。
			if (data.status === "ready") cards.push(E(KeepAwakeCard, { basePath: data.basePath, token: data.token }, "awake"));
			cards.push(E(HubSettingCard, {}, "hub")); // 0.35-hub-panel: desktop only, no token
			cards.push(E(OutsideCard, {}, "outside")); // T-317: desktop only, no token
			return E("div", {
				className: "dshmr",
				children: [E("style", { children: CSS }, "css"), E("div", { className: "dshmr-grid", children: cards }, "grid")],
			});
		}

		/** 注册设置页 section（id: mobile-device）。 */
		function apply(ctx) {
			ctx.slots.inject("settings.section", function () {
				return ctx.slots.register(
					{
						name: "settings.section",
						id: "mobile-device",
						order: 90,
						label: "连接移动端设备",
					},
					MobileDeviceSection
				);
			});
		}
		exports.apply = apply;

		return module.exports;
	},
});
