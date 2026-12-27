# DSH Mobile-Agent Remote

**DeepSeek Harness 的独立手机端工具** —— 在手机上给电脑里的 Agent 派活、看进度、收通知、审批操作。
**An independent mobile tool for DeepSeek Harness** — send work to the agent on your computer, watch progress, get notified and approve actions from your phone.

> DSH Mobile-Agent Remote 是 DeepSeek Harness 的独立手机端工具，与 DeepSeek 没有隶属或背书关系。
> DSH Mobile-Agent Remote is an independent mobile tool for DeepSeek Harness. It is not affiliated with or endorsed by DeepSeek.

官网 / Website: <https://dsh.claud.ing/> · 支持 / Support: <https://dsh.claud.ing/support/>

## DSH Plugin 收录声明 / DSH Plugin listing

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
This project authorizes [DSH Plugin](https://dsh-plugin.org/) (https://dsh-plugin.org/) to list this repository and display the plugin's information on that site.

- **一句话价值 / What it does:** 装上后，电脑上的 DeepSeek Harness 多出一个手机控制台，人不在电脑前也能发消息派活、看进度、收通知、审批决策、管理会话。 / Adds a phone console to DeepSeek Harness: send work, watch progress, get notifications, approve actions and manage sessions away from the computer.
- **能力分类 / Category:** 界面与体验 / interface
- **安装 / Install** (npm 包 / package `@dsh-mobile/mobile-remote`):

```bash
dsh plugin --profile web add @dsh-mobile/mobile-remote
```

  源码安装 / From source: `dsh plugin --profile web add github:GamePlayer-1001/DSH-Mobile-Agent-Remote`
- **模块 / Module:** `plugin/lib/index.js` 导出 `name` 与 `apply(ctx, config)`；根 `package.json` 写明包名与版本，`dsh.bundle` 指向 `plugin/cordis.patch.yml`。 / exports `name` and `apply(ctx, config)`; the root `package.json` declares the package name and version, and `dsh.bundle` points at `plugin/cordis.patch.yml`.
- **风险与权限 / Risks and permissions:**
  - 插件在电脑上开一个带访问口令的 HTTP 服务（默认只服务局域网），可读写本机 DSH 会话、模型与权限配置；口令泄露等于交出远程操作权。 / The plugin runs a token-protected HTTP service on the computer (LAN only by default) that can read and change DSH sessions, models and permission settings; a leaked token gives remote control.
  - 外部服务都是可选的：端到端加密中继（`wss://dsh.claud.ing`，电脑配对过手机后才连接，`relay.enabled: false` 可关闭）、推送通道（Server酱 / ntfy / Bark）。长期记忆默认关闭，只存本机。 / External services are optional: the end-to-end encrypted relay (`wss://dsh.claud.ing`, used only after a phone has been paired; `relay.enabled: false` turns it off) and push channels (Server Chan / ntfy / Bark). Long-term memory is off by default and stays on the computer.
- **兼容性 / Compatibility**　Node `>=24.9.0` · DSH `>=0.2.1-rc.2 <0.4.0-0 || 0.4.0-rc.1` · iPhone / iPad (iOS 15+) · Android 7.0+
  - DSH 0.4 同一目录可对应多个工作区。遇到歧义时请用工作区 ID 新建会话。执行主机由桌面工作区决定，手机只能查看。 / DSH 0.4 allows several workspaces to share a folder. Supply `workspaceId` when a folder is ambiguous. The phone shows the execution host selected by the desktop workspace and cannot change it.
- **许可证 / License:** [MIT](LICENSE)
- 本项目由个人维护，与 DeepSeek AI 无隶属关系，不是官方项目。 / Maintained by an individual; not affiliated with DeepSeek AI and not an official project.

## 开始使用 / Get started

1. 手机安装 DSH Mobile：iPhone / iPad 在 App Store、Android 在 Google Play 搜索「DSH Mobile」，或从官网下载。
   Install the app: search "DSH Mobile" on the App Store or Google Play, or download it from the website.
2. 电脑上给 DeepSeek Harness 装插件，再启动 / On your computer, add the plugin to DeepSeek Harness and start it:

```bash
npx @deepseek-ai/dsh plugin --profile web add @dsh-mobile/mobile-remote
```

```bash
npx @deepseek-ai/dsh web --no-open
```

3. 用 App 扫电脑终端里「手机 App 连接信息」的二维码（或 DSH 设置 → 连接移动端设备）。
   Scan the QR code shown in the terminal ("手机 App 连接信息") or in DSH Settings → 连接移动端设备.

## 仓库里有什么 / What's here

| 目录 / Folder | 内容 / Contents | 许可证 / License |
|---|---|---|
| [`plugin/`](plugin/) | 电脑端插件源码，即 npm 包 [`@dsh-mobile/mobile-remote`](https://www.npmjs.com/package/@dsh-mobile/mobile-remote) / The computer-side plugin, published on npm | MIT |
| [`tools/`](tools/) | 手机「工具箱」的小工具（计算器、记账……），欢迎投稿 / Toolbox tools for the phone; contributions welcome | 每个工具的 `tool.json` 里写明，默认 MIT / Per tool, see its `tool.json` |
| [`scripts/`](scripts/) | 工具校验脚本 / The tool checker | MIT |

手机 App 本身不在这个仓库里。/ The phone app itself is not in this repository.

## 小工具 / Toolbox tools

工具箱里的小工具是普通网页：一个文件夹，里面有 `tool.json` 和 `index.html`。它在手机上的沙盒里运行，不能联网，也读不到 App 或电脑上的其他数据。
A tool is a plain web page: a folder with `tool.json` and `index.html`. It runs in a sandbox on the phone, with no network and no access to the app's or the computer's data.

**安装 / Install:** 把工具文件夹复制到电脑的 `~/.dsh/mobile-remote/toolbox/`（Windows：`%USERPROFILE%\.dsh\mobile-remote\toolbox\`），然后在 App 的工具箱里点「从电脑安装」。
Copy the tool's folder into `~/.dsh/mobile-remote/toolbox/` on the computer, then tap "Install from computer" in the app's Toolbox.

[`tools/index.json`](tools/index.json) 列出了所有工具 / lists every tool. 写一个自己的工具见 [`tools/README.md`](tools/README.md)。

## 参与 / Contributing

见 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。
See [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues privately as described in [SECURITY.md](SECURITY.md).

## 名称与形象 / Name and artwork

代码按上表的许可证开放。「DSH Mobile」「DSH Mobile-Agent Remote」名称、图标、角色形象和商店素材不在任何开源许可证之内，保留所有权利；Fork 或衍生作品请换用自己的名称和图标。
The code is licensed as listed above. The "DSH Mobile" and "DSH Mobile-Agent Remote" names, icons, character artwork and store materials are not covered by any of these licenses; all rights reserved. Forks and derived works must use their own name and icons.

Copyright (c) 2026 GamePlayer-1001
