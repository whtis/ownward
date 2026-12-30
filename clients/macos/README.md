# Ownward 桌面版（macOS）

一个原生窗口装本机 daemon 的 web 工作台。界面和功能只有 `web/` 一份，这里只是壳——
2026-08 撤掉 SwiftUI 客户端的教训是另写一套界面会和 web 越走越远（见 ROADMAP 开头）。

壳补的是浏览器标签页给不了的：

- 独立窗口、Dock 图标、⌘Tab 能切到；关掉最后一个窗口不退出，点 Dock 图标再开
- 原生菜单：⌘N 新窗口、⌘R 重新载入、⌘, 设置、⌘[ / ⌘] 后退前进、⌘= / ⌘- / ⌘0 缩放（记住）、⌥⌘O 在浏览器中打开、⌥⌘C 拷贝当前页地址、`Ownward → 检查更新…`（拉取 `macos.json`、校验 SHA-256 并自动打开新版 DMG）
- web 自己的 ⌘K / ⌘G / ⌘1 / ⌘J 照常落到页面里（菜单没占这几个键）
- 选图片走系统文件面板；导出 / 存图落到「下载」并在访达里选中
- 站内的新窗口链接开一个新的 Ownward 窗口（同一份登录态），站外链接交给默认浏览器
- daemon 没在跑或正在重启（promote）：画一页说明，每 2 秒探一次，通了自动回到原来那页
- 标题栏跟着页面的 theme-color（皮肤）换底色
- 内置阿柴桌面宠物与独立菜单栏图标（`显示 → 阿柴桌宠` / 全局快捷键 `⌥⌘P` 开关），实时联动 Ownward SSE 状态（GPU 合成低功耗），单击浮窗可查看摘要、快捷发给主助手，点击事卡直接站内跳转到主窗口
- 支持 `ownward://` 深链直达主窗口对应页面
- Safari「开发」菜单里能连上调试（isInspectable）

## 阿柴桌宠

阿柴空闲时每隔 5～12 秒眨眼、动耳朵，工作时偶尔低头左右看。事项新进入「等你拍板」或「有结果未读」时，阿柴会抬爪按铃一次，再恢复当前动作。按铃只做视觉提示，3 秒内合并提醒，不影响系统通知。手动标未读、启动或重连时已有的事项不会触发按铃。角标独立更新，优先显示待处理、出错、运行中、未读结果中优先级最高的一类。

右击阿柴，打开「状态模拟」可预览动作，选「实时联动 Ownward」恢复。隐藏或离线时暂停动作。打开 macOS「减少动态效果」后显示静帧，仍可查看角标和打开快捷面板。

素材清单见 [Pet/pet.json](Pet/pet.json)。默认以透明剪影为待机画面，[动作图集](Pet/achai-actions.png) 每格 272 × 272 像素，按行存放眨眼、扫视、按铃和垂耳。每行动作用 `sequence` 指定播放列（从 0 开始），可重复同一格控制停顿。缺失或无效的动作回退到原剪影。自定义 `--pet-dir` 仍支持按状态循环的 `spritesheet` 模式。

运行 `bash clients/macos/tests/pet-events.sh` 检查事件和素材。在已登录的 Mac 桌面加 `--panel` 可用隔离的原生悬窗验证动画播放和点击范围。

## 构建与安装

```bash
clients/macos/build.sh             # 构建到 clients/macos/build/Ownward.app
clients/macos/build.sh --install   # 装到 ~/Applications/Ownward.app 并打开
clients/macos/build.sh --dmg       # 为当前 CPU 架构构建含后台的拖拽安装包
clients/macos/smoke-dmg.sh clients/macos/build/Ownward-macOS-arm64.dmg
```

桌面端支持 macOS 14 及以上。源码安装需要 Xcode 命令行工具；打包 DMG 还需要 Bun、Git 和网络。发行前在已脱敏的公开版本检出运行打包命令，脚本从当前提交提取后台源码、按锁文件安装依赖、构建工作台，打入 Bun 和许可证说明。版本取根 package.json，构建号取 Android versionCode。

DMG 内的 Ownward.app 可拖至「应用程序」。第一次打开会在窗口里显示初始化进度，后台按构建号存入 `~/.ownward/desktop/releases`，配置与运行数据分别保存在同级的 `config`、`data` 目录，笔记默认写入 `~/.ownward/vault`。准备就绪后进入 Onboarding。覆盖安装更新的 DMG 时，应用会先排空 Runner，再切换到新版本，沿用原数据。已通过源码安装的用户沿用原服务与其工作台端口。默认使用 ad-hoc 签名；如系统阻止首次打开，可尝试打开一次后进入「系统设置 → 隐私与安全性 → 仍要打开」。

发布者可设置 `OWNWARD_SIGN_IDENTITY` 为 Developer ID Application 签名身份，设置 `OWNWARD_NOTARY_PROFILE` 为 `xcrun notarytool store-credentials` 保存的钥匙串配置名。脚本会等待公证、装订凭证，生成 DMG 和对应的 .sha256 文件。

## 本机模式与远程客户端模式

支持两种运行模式。首次打开默认直接在本机安装并启动 Ownward；本机安装完成后，可随时通过顶栏菜单 `Ownward → 连接与服务器…`（`⇧⌘,`）、菜单栏阿柴菜单或工作台「设置 → 通用 → 关于与更新」切换连接远程主机：

- **本机模式**（默认）：连接 `http://127.0.0.1:<servicePort>`（默认 `4517`）；DMG 安装时自动初始化并维护本机后台服务，从远程切回本机时会自动重新拉起本机服务并保留原有数据。
- **远程客户端模式**：第二台 Mac 在完成本机安装后可切换为纯原生桌面远程客户端连接主机 Mac 的 Ownward（保留独立窗口、快捷键、阿柴桌宠与 `UNUserNotificationCenter` 原生通知），并在切换到远程时自动禁用并停止本机 `daemon` 与 `runner`（不删数据，避免副机后台空转）。
  - 主机需开启远程访问（`dashboard.listen: "all"`），访问令牌取自主机 `data/secrets/api-token.txt`，保存在客户端本机 macOS 钥匙串（Keychain），并通过 `POST /api/auth/session` 换取 HttpOnly Cookie（绝不将令牌拼入 URL）。
  - 遵循严格 ATS 策略：公网与 Tailscale（`100.x`）连接请使用 HTTPS（如 Tailscale Serve / Cloudflare Tunnel / Nginx），局域网 RFC 1918 IP 与 `.local` 允许 HTTP。
  - 多台 Mac 同时在线时，服务端按最近 15 分钟活跃设备优先路由原生通知，且每台 Mac 可独立开关「在此 Mac 上接收系统通知」。

命令行临时覆盖或连预发布：

```bash
defaults write ai.ownward.desktop url http://127.0.0.1:4519   # 改回去：defaults delete ai.ownward.desktop url
```

## 验证用的截图模式

不进 Dock、不抢焦点，载完截一张 PNG、打印页面里的报错（脚本异常、未处理的 Promise、console.error、资源载不进来）后退出：

```bash
clients/macos/build/Ownward.app/Contents/MacOS/Ownward --snapshot /tmp/x.png --path "/?tab=today" --size 1440x900 --wait 3 --eval 'document.title'
```

退出码：0 成功、2 30 秒内没载完、3 截图失败。
