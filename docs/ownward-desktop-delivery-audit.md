# 桌面工作台的更新边界与试点证据

2026-12-30，基线 4.14.0。审计后在独立分支收紧连接和原生桥权限，未安装到用户目录、运行发布流水线或上传制品。

**桌面端已经共用工作台。发版取决于承载主机的位置。** 两个原生壳都从当前主机加载工作台。业务页只实现一次，仍要让每台提供该页的主机运行新版本。通过安装包管理的本机主机随桌面制品升级。连到另一台机器时，接收页面的桌面端通常可以继续用原包。

| 使用方式 | 首次接入模型对比 | 后续只改兼容 v1 的页面内容 | 应急撤回 |
|---|---|---|---|
| macOS 源码服务、Windows 源码模式 | 更新该源码主机的服务和 Web，重载工作台 | 更新该主机，重新打开对比页，壳可不变 | 主机关闭实验，刷新目录。必要时按原路径部署已回退的代码 |
| macOS DMG 内置主机 | 更高 build 的应用及其内置服务 | 仍需新应用包，或该包对应的更新 ZIP | 关闭实验。修复包要递增 build |
| Windows Setup 或便携版内置主机 | 更高 build 的安装包或更新 ZIP | 仍需新包，改相同 build 的 ZIP 不触发正常解包 | 同上，另外核对当前及上一版运行时指针 |
| 两端的远程窗口 | 更新已验证的远程主机，重载工作台。要求现有壳支持该主机、身份验证与所用 Web 能力 | 只更新对应主机，重开对比页。若那台主机本身是内置版，仍要更新它的包 | 在对应主机关闭实验并重载工作台，或换回稳定主机 |

上表描述页面本身的发布条件。本批同时收紧了两个桌面端的信任规则，因此两个壳都需重新验收和发包。此后符合 v1 的改页可按表办理。即使只变更网页，涉及真实远程主机也应先落实下述信任边界。此次没有引入独立的桌面运行时下载通道。

## 从主机到页面

- [构建入口](../scripts/build-web.ts)生成 Preact 工作台。[服务路由](../src/server.ts)从 `web/dist`、`web/public` 返回资源。入口需重新校验，带哈希的分块可长缓存。[更新提示](../web/src/UpdatePill.tsx)按服务构建号变化提示浏览器和远程桌面刷新，有桌面应用更新时提示可能被占用。本机源码服务更新后应主动重载确认。
- [模型目录](../src/workbench.ts)只在 `labs.draftModelPage` 开启且满足条件时给出 `draftModelPage: "v1"`，默认关闭。[草稿选择器](../web/src/EngineTuplePicker.tsx)保留原列表。选择「对比模型」时才从当前主机读取 [v1 页面](../src/draft-model-page.ts)。此页由主机代码生成，模板变化也要更新服务。[页面容器](../web/src/new/DraftModelPage.tsx)每次挂载同源读取，拒绝重定向和缓存。关开关后重载工作台并核对目录字段消失，已打开的页面宜先返回原列表。
- 子页仅展示允许的内容，模型标识须出现在目录中。容器移除可导航链接，使用 CSP 和不允许脚本的 sandbox。父窗口接收真实用户选择，写回当前草稿。没有给子页新增凭据、消息桥、文件访问或命令能力。握手、令牌存储、切换、重连、托盘或菜单栏、系统通知、深链、本机进程和应用升级均继续由原生侧管理。

## macOS

[Ownward.swift](../clients/macos/Ownward.swift) 用 Swift、AppKit、WKWebView 打开本机服务或远程工作台。连接管理由 [ConnectionManager.swift](../clients/macos/ConnectionManager.swift) 负责。正常 UI 有本机安装检查。远程通过 Keychain 和 `POST /api/auth/session` 换取会话 Cookie，按档案选择 WKWebsiteDataStore，过期、限流、网络恢复由壳处理。原生消息检查主框架和当前源，普通外站链接交系统处理。

[build.sh](../clients/macos/build.sh) 的开发壳不含主机。DMG 构建通过 [bundle-runtime.sh](../clients/macos/bundle-runtime.sh) 从已提交的 HEAD 归档源码，锁定依赖并重新构建 Web，删除 `web/src` 后打包生产依赖、`Resources/runtime.tar.gz` 和 `Helpers/bun`。[DesktopSetup.needsUpgrade](../clients/macos/DesktopSetup.swift) 只在本机模式比较 `CFBundleVersion` 与已管理的 build。[bootstrap.sh](../clients/macos/bootstrap.sh) 将运行时放在 `~/.ownward/desktop/releases/<build>`，配对安装 Runner 和 daemon 成功后切换 `current`，失败时尝试恢复旧服务。已由外部源码安装管理的 LaunchAgent 单独处理，不能假定升级应用就覆盖该主机。

[DesktopUpdater.swift](../clients/macos/DesktopUpdater.swift) 使用 macos.json，校验下载来源、SHA-256、Bundle ID、构建号和签名，有原 Team ID 时还要核对团队。更换应用与安装本机服务有各自的失败恢复步骤，普通旧包不会自动覆盖运行中的较高 build。

## Windows

[Cargo.toml](../clients/windows/Cargo.toml) 和 [main.rs](../clients/windows/src/main.rs) 显示 Rust + Tauri v2 + WebView2。主窗口经 `Workbench::new` 选择本机回环地址或已验证的远程主机，以空白页初始化，分配存储后才导航。远程切换通过 `verify_remote_handshake` 换取 Cookie，写入窗口并导航。凭据在原生 Credential Manager 中管理。[连接层](../clients/windows/src/connection.rs) 对公网要求 HTTPS，仍支持部分局域网 HTTP。试点入口仅面向 HTTPS 或本机回环。

[bundle-runtime.ps1](../clients/windows/bundle-runtime.ps1) 从 HEAD 归档、锁定依赖、重建 Web、删除 `web/src`，输出 `resources/runtime.zip` 和 `bin/bun.exe`。[build.ps1](../clients/windows/build.ps1) 同时产出 x64 便携更新 ZIP 与 [Inno Setup 用户安装包](../clients/windows/installer.iss)。[supervisor.rs](../clients/windows/src/supervisor.rs) 优先识别有效的 `OWNWARD_SOURCE_ROOT`，否则读取 `%LOCALAPPDATA%\Ownward\current.json`。正式包首次运行、build 增大或当前守护程序丢失时解包至 `releases\<build>`，由壳管理 Runner 和 daemon。

[updater.rs](../clients/windows/src/updater.rs) 与 [更新助手](../clients/windows/src/bin/updater_helper.rs) 负责版本、下载、摘要、暂存校验和应用替换。本机守护器在连续 10 次健康检查失败时尝试恢复上一运行时指针。下次启动依然会比较内置 build，单次指针恢复无法保证后续稳定停在旧版。紧急处理优先关闭实验，再用更高 build 发布修复。

## 扩大远程范围前的阻碍

基线的 Windows 配置允许所有窗口和多种 HTTP(S) 来源使用默认权限和桌面命令。两端还可能在改地址但令牌留空时复用旧凭据。已在分支内做以下修复，随原生包生效。

1. 编辑换源必须输入新令牌。新源或令牌轮换采用独立存储，鉴权失败保留原配置。两端拒绝配对重定向，要求 JSON 明确返回 ok、authenticated 和 authRequired。需鉴权时校验两枚根路径、HttpOnly、SameSite=Strict 登录 Cookie，令牌须与输入一致。免鉴权不导入远端 Cookie，清除旧登录 Cookie。旧代理若合并或丢弃响应头，需要修复代理再重连，不能靠放宽检查恢复。
2. macOS 的 `--url` 调试连接隔离存储，只用显式指定的测试令牌。正常连接按档案隔离 WKWebsiteDataStore。主框架与当前窗口必须都对应主机工作台入口。配对期间切回本机、换端口、旧端点返回失效令牌，均不应改写新主机状态。旧档案存储的物理移除取决于 WebKit 释放旧窗口，不能用唯一的新账号标识推断磁盘已清空。
3. Windows [capability](../clients/windows/capabilities/default.json) 仅静态允许内置连接面板调用桌面命令。工作台按窗口标签和已选来源动态授权，校验当前 URL、窗口密钥与动作，凭据写入、删除和清除只允许在内置面板执行。仅保存的档案不代表已认证。切换过程串行，独立数据目录区分来源和档案。本机检查 `/api/state` 进程号和托管 daemon 是否仍存活。失败时应能从连接面板重试。外部链接仅接受不含登录信息的 HTTP(S) 地址，Windows 交系统浏览器打开，移除原先经命令解释器处理 URL 的路径。原配对和更新入口保留。
4. **验证边界**。WebView2 的初始化脚本可能在子框架执行，脚本仅在工作台顶层入口创建调用闭包。命令看到的是窗口 URL，不能独立证明每条消息的调用帧。能访问父页的同源脚本仍受配对主机信任，试点片段禁用脚本和导航。全量前必须在真实 WebView2 验证主框架、其他文档、子框架、跨端口和旧窗口的权限。原生导航调用同步失败可保留旧连接，异步加载失败、离线恢复及真实换机仍需验证。Windows 连接层变动范围大于首个表单，建议单独评估和放行。

## 分发与 CI

- [core-ci](../.github/workflows/ci.yml) 在主干推送和 PR 跑 macOS `./verify.sh`。Windows 2022 跑 [跨平台检查](../scripts/verify-windows.ts)、Rust 无默认特性测试和带桌面特性的二进制编译检查。新增 Rust 测试随该命令执行。当前工作流没有自动执行下述 WKWebView 快照或 WebView2 交互。
- 内部预发布与外部分发分开。[公开发布脚本](../scripts/public-release.sh) 通过 [公开导出](../scripts/export-public.sh) 更新公开仓库 main，打 `vX.Y.Z` 触发 [macOS](../.github/workflows/macos-release.yml) 和 [Windows](../.github/workflows/windows-release.yml) 发布。常规版本来自根 package.json，build 取 Android versionCode。已存在的桌面标签会跳过，不能靠复用版本触发新包。Apple 证书和公证、Windows PFX 或 Azure 签名均依赖构建环境，未核查实际生产制品签名。
- Windows 可独立打 `windows-vX.Y.Z+<build>`。要求高于代码中的 Android build，实际还需高于已经分发的 Windows build，后续常规包同理。Windows 工作流还支持手动指定发布标签并复用既有制品。`publish` 作业对统一 `v*` 限定公开仓库，独立 `windows-v*` 与手动 `publish_tag` 条件没有同一仓库限制，私仓也可能触发发布。标签来源的 main 可达性检查只覆盖公开仓库的相应标签事件。测试标签只构建。Android 另有 `--with-android` 和 [独立发布工作流](../.github/workflows/android-release.yml)。[iOS 脚本](../scripts/ios-release.sh) 更新元数据，Apple 渠道单独交付。
- [Pages](../.github/workflows/pages.yml) 在公开仓库按发布事件、成功的工作流等触发，从最近 50 个 Release 的候选中按 build、时间选择桌面元数据，排除草稿和预发布。独立 Windows 标签还需匹配版本、Setup、ZIP 和摘要。无桌面候选时保留仓内对应 JSON，前置 Android 步骤缺少 APK 则会失败。需核对 Pages 实际的 `macos.json`、`windows.json` 及下载摘要，再验证已安装客户端读到更高 build。仅有 Release 页面不足以证明客户端已更新。

## 验收记录

以下命令在工作树根运行。macOS 测试需要图形会话，使用开发壳，勿加安装或 DMG 参数。

```sh
bun run build:web
bash clients/macos/build.sh
bun scripts/draft-model-macos-smoke.ts
bun scripts/draft-model-macos-smoke.ts --bundled
bash clients/macos/tests/connection-logic.sh
bash clients/macos/tests/updater-logic.sh
bash clients/macos/tests/pet-events.sh
bash clients/macos/tests/upgrade-retry.sh
cargo test --locked --manifest-path clients/windows/Cargo.toml --no-default-features
cargo check --locked --manifest-path clients/windows/Cargo.toml --bins
cargo test --locked --manifest-path clients/windows/Cargo.toml --lib
```

[macOS 快照测试](../scripts/draft-model-macos-smoke.ts) 隔离用户目录和应用标识，固定工作台资源，逐次核对同一可执行文件摘要。测试代理只给主文档添加自动打开入口的操作，屏蔽启动语言上报。[本地测试站](../scripts/draft-model-fixture.ts) 复用主机页面生成器，固定目录与两个合成模型。每次重新启动同一应用，通过 `--url` 加载测试站。模拟远程模式使用不同的本机服务端口、合成令牌和 HttpOnly 会话 Cookie。每轮应有一次远程握手，本机零次。

| 检查项 | 结果 | 证据与限制 |
|---|---|---|
| macOS 本机工作台 | 通过 | 同一 WKWebView 壳连续看到初版、标题增加「· A」、再增加「Preview B」、退回初版、关闭后只剩原两项。每次启用请求一次对比页，禁用零次，270 px 内容区无横向溢出 |
| macOS 模拟远程 | 通过 | 同样五轮，核对远程模式、主机来源、握手、Cookie 对脚本不可见、子页禁脚本与模型数量。未用真实外网、配对记录或 DMG 更新 |
| macOS 内置运行时 | 通过 | `--bundled` 从 HEAD 归档后在隔离目录解包，用自带 Bun 运行真实 HTTP 路由、目录、页面和打包工作台。其他业务 API 用只读桩。开发壳展示对比列表，关停后 404、原列表可用。未启动真实安装器 |
| macOS 点击选定、真机双主机切换、升级安装 | 未测 | 两个脚本模式均可追加 `--pick` 验证回填。当前图形会话窗口无法接收输入，退出 77。两台回环测试主机、桌宠事件、更新逻辑和模拟安装失败后重试另测通过 |
| Windows 本机运行时 | 通过 | [Rust 测试](../clients/windows/tests/draft_model_delivery.rs) 用最小 ZIP 跑正式解包逻辑，代号同时写入 daemon 与 Web 入口。依次投放 10/A、10/B、11/B、11/C、12/C，读回 A、A、B、B、C，恢复指针为 11 |
| Windows 内置主机同包连续更新 | 不适用 | 正常供给方式将服务与 Web 打入同一制品，以上两次同 build 替换均未生效 |
| Windows 远程来源选择逻辑 | 通过 | 同一 build 的 Rust 桥接状态从本机切到两台合成主机再切回。验证同源判断及状态未投射令牌。仅覆盖状态投影和 URL 逻辑 |
| Windows WebView2、真实下载和安装 | 未测 | 当前环境为 macOS arm64。Rust 无默认特性 25 项单测、2 项交付测试、2 项更新助手测试通过。另跑带桌面特性的 26 项库测试及二进制编译检查。未运行 Windows UI，未证明远程两次改页已在 Windows 呈现 |

补验 Windows 时，在隔离用户环境分别安装前后两个递增 build，记录安装包、运行时指针和实际 `/api/state`。远程模式保持应用摘要不变，连接已验证的测试主机，逐轮比对页面、草稿选定、切回原列表及换主机后的来源，再断开并恢复连接。任何漏项都应保持未测，直到有对应证据。流式长会话、输入法、附件和后台恢复需单独验收。
