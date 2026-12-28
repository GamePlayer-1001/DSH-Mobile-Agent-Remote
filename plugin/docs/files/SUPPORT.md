# DSH Mobile 支持页

> 应用名称：DSH Mobile
> 支持邮箱：support@claud.ing
> 支持页：https://dsh.claud.ing/support/

## 使用前

DSH Mobile 连接的是你自己的电脑端 DSH Harness 服务。局域网直连不需要账号；只有可选的公开网络（加密中继）订阅需要登录 Google 或 Apple 账号；订阅只包含中继；主屏小组件和导入你自己的人格卡都免费，不需要账号。请先在电脑端的 DeepSeek Harness 里安装 `@dsh-mobile/mobile-remote` 插件（`npx @deepseek-ai/dsh plugin --profile web add @dsh-mobile/mobile-remote`，再 `npx @deepseek-ai/dsh web --no-open` 启动）；地址和访问口令会打印在终端里，也在 DSH 的 设置 → 连接移动端设备。App 第一次进入连接页时会弹出六步说明（下载安装并登录电脑版 DeepSeek Harness → 添加插件 → 彻底重新启动 → 在「连接移动端设备」页面扫码），之后点连接页的「怎么连接？」或设置页的「怎么连接电脑？」可再看。然后用二维码或手动地址连接。

## 常见问题

### 扫码后无法连接

确认电脑端服务正在运行、手机和电脑在同一可信局域网或同一私有组网中，并确认访问口令没有改过（改过要重新扫码）。地址和端口以电脑终端打印的「手机 App 连接信息」为准（常常是 `:3081`），Windows 防火墙要放行这个端口；桌面版和 DSH 0.2.1 起的 `dsh web` 都靠插件的 LAN 桥连接，修改配置后需要重启 DSH。

### 地址能打开但 App 提示认证失败

重新从电脑端设置页获取二维码，或重新输入访问口令。不要把口令写进截图、日志或聊天消息。每台电脑建议使用不同的强口令。

### 出门后连接断开

走虚拟组网的，确认手机和电脑都仍在线于同一个私有组网；走公开网络（加密中继）的，确认订阅有效、电脑端 DSH 在运行且「远程访问」显示已连接。回到 App 前台后，App 会重新拉取服务端状态并尝试候选地址。Android 用户还需要按系统提示允许必要的后台行为；iOS 使用系统通知和回前台同步，不提供 Android 常驻前台服务。

### 没收到审批或问询提醒

先打开 App 的通知权限，再确认电脑端推送桥或 App 在线通知已经配置。进入对应会话后，审批卡会在 App 内显示；如果另一端已经回答，当前卡片会被结算。

### 文件无法打开或导出

Android 使用系统文件能力保存或打开文件；iOS 使用 Files/分享面板。请确认设备上有可处理该文件类型的应用，并检查 App 的文件访问权限。

### 如何报告问题

提交问题时请附上：App 版本、电脑端插件版本、手机系统版本、连接方式、复现步骤和脱敏后的错误信息。请勿附访问口令、二维码、真实会话内容、个人邮箱或工作区秘密文件。

## 品牌关系

DSH Mobile is an independent mobile tool for DeepSeek Harness. It is not affiliated with or endorsed by DeepSeek.

## 联系我们

邮件：support@claud.ing。网页版的支持页：https://dsh.claud.ing/support/（英文 https://dsh.claud.ing/en/support/）。
