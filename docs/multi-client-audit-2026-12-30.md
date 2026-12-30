# Ownward 多端架构审计与第一批迁移

2026-12-30 · 基于 4.14.0 源码基线与多端共享页试点。仓库版本号不证明某一渠道已经分发。本文与[试点结果及复跑方式](draft-model-results.md)、[共享只读详情页验收](shared-info-pages-results.md)、[会话迁移可行性实测](session-migration-feasibility-2026-12-30.md)、[桌面详细审计](ownward-desktop-delivery-audit.md)配套使用。

## 决策建议

继续用 Preact 工作台。把频繁变化的展示、比较规则、适用范围放在提供服务的主机上。先接入少数、输入输出很窄的页面。首个例子是从新会话草稿选择 Codex 模型，各端从同一台主机获得相同的列表、Fast 支持和可选深度。人点一项后，仍由现有选择器决定深度和应用时机。用这个边界可以在不改变权限、会话身份和发消息流程的情况下，测出客户端能否跟随主机变化。

**节省的是同一页面的重复实现。分发成本取决于主机装在哪里。** 源码部署需要更新每台提供页面的主机。手机或桌面连接这些远程主机，适配一次后可沿用客户端包。Windows 安装版、便携版与 macOS 内置版把主机装在应用包内，正常升级仍需新的宿主制品。先保留这条可靠的更新路径。另建独立运行时更新渠道要解决签名、原子切换、权限、回退和双版本支持，暂不建议启动。

## 核查到的实现

| 端 | 页面与协议复用 | 资源来源与更新动作 |
| --- | --- | --- |
| Web、手机浏览器 | [依赖](../package.json)为 Preact、signals，局部使用 preact/compat。[入口](../web/src/main.tsx)和[模型选择器](../web/src/EngineTuplePicker.tsx)复用 TSX。[API](../web/src/api.ts)走 HTTP、EventSource | [Bun 构建](../scripts/build-web.ts)生成 web/dist，保留老分块一段时间。[daemon](../src/server.ts)供给入口和 web/public，入口及普通资源重新校验、哈希 JS 长缓存。首次接入更新服务和工作台后重载，之后只改 v1 内容时重开子页 |
| macOS | Swift、AppKit、WKWebView，原生菜单、通知、桌宠、连接管理、更新。工作台与浏览器相同 | 源码壳指向现有服务。DMG 含 Bun 和 runtime.tar.gz。远程窗口加载所选主机。详见[本机与远程证据](ownward-desktop-delivery-audit.md#macos) |
| Windows | Rust、Tauri v2、WebView2，原生托盘、连接、进程监督与更新。[连接](../clients/windows/src/connection.rs)与[主窗口](../clients/windows/src/main.rs)选择目标源 | 源码覆盖、包内 runtime.zip 和远端主机分别处理。[本机解包](../clients/windows/src/supervisor.rs)受 build 控制。远程主机升级不要求同步升级查看窗口，仍需验证实际 WebView2 |
| iOS | Swift 6、SwiftUI，部署目标 iOS 26。[RootView](../clients/ios/Ownward/App/RootView.swift)、[选择器](../clients/ios/Ownward/Features/Engine/EngineTupleSheet.swift)、[URLSession 客户端](../clients/ios/Ownward/Core/OwnwardClient.swift)各自编译进 App。HTTP 和 SSE 负载与 Web 共享 | [XcodeGen](../clients/ios/project.yml)生成工程。原生页面跟随包更新，本次仅为对比页加入隔离的 WKWebView |
| Android | Kotlin、Jetpack Compose、Material 3。[Gradle](../clients/android/app/build.gradle.kts)配置 minSdk 26、targetSdk 35。[选择器](../clients/android/app/src/main/kotlin/ai/ownward/app/ui/EngineTupleSheet.kt)和 [OkHttp、SSE、序列化](../clients/android/app/src/main/kotlin/ai/ownward/app/data/OwnwardClient.kt)独立实现 | APK 内原生界面跟随包更新。本次加入只接收本机内存片段的系统 WebView，无可用内核时退回原列表 |

[服务路由](../src/workbench.ts)、[模型目录](../src/provider-catalog.ts)、[会话网关](../src/gateway/routes.ts)和 [Kernel](../src/kernel/sessions/)已有跨端事实来源。[契约样例](../test/contract/payloads/)可以验证解码，无法证明入口可达、按钮会发相同参数、设备拿到新包。移动端没有被查到可直接承载任意工作台页面的通用壳。过去远程访问文档所说的扩展 WebView 注入 Cookie 不符合这次检查的手机源码，已修正[访问说明](remote-access.md)。

### 近期重复改动和实际缺口

按变更涉及的目录与文件范围统计（含测试），不能直接等同于开发人日。

| 功能 | 代码证据 | 一次实现能覆盖什么 |
| --- | --- | --- |
| 快速模式 | Web 侧涉及 11 个文件，包括 [CodexFastToggle](../web/src/new/CodexFastToggle.tsx) 和 [写入与回读](../web/src/new/codex-fast.ts)；移动端涉及 iOS 11 个文件、Android 10 个文件，已在本轮集成分支合流联调 | 新会话和分叉默认档位不能代替已有线程档位。合流后已同时编译并通过 iOS Swift 单测与 Android 340 项单测及联合 Debug APK 构建，保留 `CodexFastStore` 发送锁、digest 冲突检测与共享页取用逻辑 |
| 会话分叉 | 首版分叉涉及 Web 29、iOS 13、Android 15 个文件。此前 Web [确认框](../web/src/work/Drawer.tsx)支持显式沿用父会话档位（`inheritCodexServiceTier`），而 iOS `devFork` 和 Android `/api/dev/fork` 只传 `id` | **本轮已补齐缺口并接入第 3 张只读共享页**：iOS 与 Android 分叉确认已对齐可选 `inheritCodexServiceTier`（`priority` / `default`，默认不强制绑定），同时三端共用主机 `GET /api/providers/fork-guide-page?v=1` 展示分叉规则、共用目录警示与档位说明，权限与父会话档位仍由服务端实时复核 |
| 引用回复 | 引用回复涉及 Web 18、iOS 16、Android 14、src 14 个文件。[引用约束](../src/message-quote.ts)集中在服务端，选区、预览和各发送入口分别实现，合流时需保留引用参数 | 展示和校验用例可以复用。原生选择、跨草稿隔离、队列、重发、IME 需要独立交互验收 |

移动端快速模式详见 [codex-fast-mobile-2026-12-30.md](codex-fast-mobile-2026-12-30.md)。该改动已在本次版本正式合入，与四端连接安全加固、草稿模型对比页及三张共享只读详情页完成联合编译与单测回归，共用同一份 iOS 构建与 Android APK 构建。

## 试点如何使用与撤回

1. 先在隔离主机部署分支对应的 daemon 和 Web。默认 `labs.draftModelPage=false`。在工作台「设置 → 实验室 → 草稿模型对比」显式打开。若是手机，首次需安装含本试点的客户端，连接自己验证过的 HTTPS 根地址。不要修改现有档案地址来试连陌生主机。
2. 在新会话草稿的模型选择器选 Codex，点「对比模型」。可查看默认型号、思考深度和 Fast 支持。选择后回填草稿，手机仍需按原有按钮应用。随时可返回原列表。全局派发、已有执行会话的重配和接力入口不切换。
3. 出现问题即关闭同一实验项。新读目录不再公布能力，直接请求也返回 404。已打开的内存页面可以返回、关闭或重载，关闭开关不会抹除已选草稿。旧客户端仍用原列表。共享页未改变业务数据格式，撤页无需清除凭据。必要时按项目流程发布回退提交，已打包客户端用更高 build 的修复版。一次切换不强制撤销屏幕上已下载的页面。

### 共享的具体范围

[主机渲染器](../src/draft-model-page.ts)从现有 providerCatalog 的 codex 条目生成中英文 HTML 与自适应 CSS。只传名称、型号、档位说明和选择意图。介于手机原生面板与主机之间的约定只认这一种任务。工作台继续使用 [Preact 组件](../web/src/new/DraftModelPage.tsx)，手机只承载同一片段。该片段没有运行 React 或 Preact 的脚本，不需第二份框架运行时。将来若确实要引入 React Web 页面，先对现有 Preact/compat 的兼容性、包体、构建拆分和无脚本降级做单页实验。没有理由先迁移整站或引入 React Native。

| 情况 | 约定与降级 |
| --- | --- |
| 旧主机、新客户端 | 目录无 `draftModelPage: "v1"`、版本未知、Codex 停用或无可选项时不主动请求共享页，保留旧列表 |
| 新主机、旧客户端 | 只在开启时给目录新增可选字段，原模型条目不变。旧程序不主动进入新路径。旧客户端抽验结果见[清单](draft-model-results.md#复跑与判断)，未覆盖全部已分发版本 |
| 双方支持 | 主动点开才 GET `/api/providers/draft-model-page?v=1&lang=zh` 或 en。响应 `{version:1,html}`。每次重取且 no-store。主机检查版本、方法、开关和目录，取完再查开关。无客户端提供的模板、目标地址、选择路径或文件名 |
| 失配或故障 | 未启用返回 404，不支持的请求版本 406，方法不符 405，超长页面 422。断网、超时、认证失败、重定向、非 JSON、未知版本、目录外链接或内容校验失败均不能交付模型选择，回原界面。身份失效由现有连接层处理。协议升级必须保留 v1 或向旧壳隐藏入口 |

### 信任与原生边界

- 原生端持有凭据，配对时由用户确认目标地址和访问令牌。手机取页要求当前设备档案、非空令牌、HTTPS 根地址和系统 TLS 验证。原生请求携带 Bearer，配对、读取目录和取页均拒绝重定向，开页前重查 `/api/state` 的状态码、时间与进程号。HTTP 200 的登录页或空对象不能作为成功凭据。切换时取消旧请求，回填时复核活动连接和当前目录。Android 调试版仅为指定模拟器硬件、回环地址与固定假令牌保留例外。这里验证的是选定来源与现有登录协议，未引入证书固定或设备公钥，无法识别由用户填入、能提供有效证书并模拟协议的假主机。
- 初版试点复核发现四个客户端的换址逻辑可能复用原令牌，且 Android 密钥不可用时可能把输入保存为明文。换址后不自动沿用旧令牌。同一地址可以重用。原生连接仍支持明确选择免认证，手机试点要求已验证且持有令牌的连接。[iOS](../clients/ios/Ownward/Core/ServerConfig.swift)换源新建 Keychain 账号，写失败保留原档案及旧版迁移数据。[Android](../clients/android/app/src/main/kotlin/ai/ownward/app/data/Settings.kt)同时在探测和 DataStore 写事务内检查，Keystore 加密失败即拒绝保存，保留未变更密文。旧格式仍可读取，不批量改写存量数据。这些规则涉及整个原生连接层，关闭实验不会撤销。
- [iOS 校验](../clients/ios/Ownward/Core/DraftModelPage.swift)和 [Android 校验](../clients/android/app/src/main/kotlin/ai/ownward/app/data/DraftModelPage.kt)限定小于 64 KiB，固定样式段和无属性排版标签，唯一选项形式是指向 `https://model.invalid/pick/<slug>` 的链接。这里只编码意图。客户端必须取消实际导航，对照当前目录和当前连接，只接受主框架用户点击。其他来源、附加参数、任意文件、子框架、脚本、表单、下载、命令桥和任意 API 均不在接口内。[Apple 的脚本控制](https://developer.apple.com/documentation/webkit/wkwebpagepreferences/allowscontentjavascript)和 [Android URI 校验](https://developer.android.com/privacy-and-security/risks/unsafe-uri-loading)、[原生桥风险](https://developer.android.com/privacy-and-security/risks/insecure-webview-native-bridges)说明了为什么需要多层限制。
- Web 仅同源取页，允许 HTTPS 或本机回环。桌面远程还比对已选 serverOrigin。插入 sandbox iframe 前把链接换为本地选择标记。仅允许父工作台读取其 DOM，禁用脚本，CSP 默认拒绝外部资源，可信点击或键盘才可回填。Host、Origin、远程鉴权、人工审批门和所有写接口保持原样。配对、凭据、主机切换、断连重试、后台、文件与相机、系统通知、深链、本机进程及更新继续留在原生侧。
- 桌面壳换源隔离登录存储，校验会话握手与主窗口，收窄 Windows 动态授权和连接管理权限。[桌面记录](ownward-desktop-delivery-audit.md#扩大远程范围前的阻碍)列出限制。工作台顶层本身属于可信主机，不能把已配对主机的任意脚本都当作受隔离子页。远程页面只向受控测试主机开放，Windows 真机的导航、分区和窗口生命周期仍需验证。

### 原生改动如何单独回退

共享页试点与四个平台的原生连接加固按平台目录隔离，必要时可按平台单独回退，保留主机和其他端工作。

| 端 | 连接修复目录 | 发版前必须保留的验证 |
| --- | --- | --- |
| Windows | `clients/windows/` | 首次启动、离线重试、工作台与面板权限、不同端口 Cookie、内置升级与远端换机 |
| macOS | `clients/macos/` | 双 Cookie、旧档案重配、交互式回填、安装与升级失败恢复 |
| iOS | `clients/ios/` | 旧档案迁移、重配、过期令牌、TestFlight 实机与后台恢复 |
| Android | `clients/android/` | 加密失败、低配冷启动、HTTPS 真机、签名 APK 覆盖安装与后台恢复 |

发布前保存各端上一稳定版制品及摘要。纯页面故障先在提供页面的主机关闭实验。若新壳发生配对、冷启动、切换或重连回归，暂停受影响端分发，保持主机实验关闭，在该端恢复稳定实现并发更高 build 的修复包，复测已有档案和手动重新配对。旧版可能重新引入跨源令牌复用或明文保存风险，不要强制降级覆盖用户凭据。不要把源地址变更后的新账号回绑到旧主机。主机身份、WebView 数据隔离或旧协议兼容性不明时，保留原选择器并停止扩大试用。

## 按变更选择发布对象

| 变更 | 主机/工作台 | 手机 | 桌面 |
| --- | --- | --- | --- |
| 此次首次接入 | 提供该功能的每台主机更新服务与 Web，默认关闭 | iOS、Android 都要新包，未升级继续原入口 | 仅接页面时兼容的远程壳可刷新。本批含原生权限和连接改动，Windows、macOS 也要新包。内置服务随包更新 |
| 仅 v1 现有标签内的内容、排版、比较规则 | 更新相应主机的服务代码，再打开页面。仅构建 web/dist 不会更新服务内模板 | 已适配的包可不动，仍需跑同包回归 | 远程只更新实际提供页面的那台主机。内置服务的设备仍需更高 build |
| 仅 Web 导航、外层 Preact 交互 | 构建工作台并随主机部署，重载 | 不影响手机原生入口，若也需要此交互须另评估 | 仍按主机来源拆分 |
| 新控件超出 v1 白名单或页面协议破坏性变化 | 服务与 Web 更新，提供双版本或关闭新能力，再按客户端能力开放 | 要支持新版本需更新容器，未升级端保留原路径 | Web 校验器随工作台更新。远程壳仅在 WebView 不兼容或需要新原生能力时发包，内置主机仍需新包 |
| 新原生操作、权限或配对变化 | 先审查权限与兼容策略，若涉及接口则升级主机 | 仅更新涉及的端 | 更新受影响壳，另验权限、升级与回退 |
| 仅某端原生修复 | 无服务依赖则不更新 | 只发涉及的平台 | 只发涉及的平台。遵守发布脚本可能联动构建的限制 |

### 发布链与渠道限制

- 本地放行卡决定预发布、上线或 PR。项目 [stage](../scripts/stage.sh) 在独立检出验证，跑 4519 Runner、daemon 与 Chrome，生产切换按配对安装流程执行。该流程不会自动安装用户手机或所有异地桌面包。公开导出和外部分发另走 [public-release](../scripts/public-release.sh) 及各平台工作流。遵循[版本约定](app-guidelines.md)，本分支无版本号、签名和渠道元数据变更。
- [core-ci](../.github/workflows/ci.yml) 在主干与 PR 验证核心、Web 和 Windows。原生手机单测、设备 UI、桌面快照和跨版本升级需按清单补跑。公开 [Pages](../.github/workflows/pages.yml) 汇集 Android、macOS、Windows 的 Release 元数据，当前仓库没有自动生成 iOS 安装包的 workflow，也未见 site/ios.json。桌面标签可联动构建，Windows 独立标签与手工发布条件和公开 v 标签限制不同，见[桌面分发与 CI](ownward-desktop-delivery-audit.md#分发与-ci)。
- iOS 由 [Xcode 归档、签名和 TestFlight 或开发安装](../clients/ios/README.md)交付。[登记脚本](../scripts/ios-release.sh)只写主机 ios.json，客户端并查可选公开源与 /api/app/ios，跳安装页。[TestFlight](https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview/) 每个构建最多测试 90 天，外部测试可能需审查。按 [Apple 审核指南 2.5.2、2.5.6、4.7](https://developer.apple.com/app-store/review/guidelines/)，不得借下载代码改变应用功能，网页与特定软件分发另有要求。公开测试及送审需披露服务端可变范围、提供可用的测试主机。此次只调整既有模型选择内容，不能据此推定已通过审核。
- Android [工作流](../.github/workflows/android-release.yml)对公开仓库 android-v 版本及构建标签校验、签名、构建 APK、生成摘要和 Release。App 并查 android.json 与 /api/app/android，直链失败可回主机 APK，后台缓存仍需系统安装流程。当前是[站外分发](https://developer.android.com/distribute/marketing-tools/alternative-distribution)，用户需允许对应安装来源。若上 [Google Play](https://support.google.com/googleplay/android-developer/answer/16559646)，需移除或隔离站外自更新，遵循可执行代码和 WebView 内容限制。禁脚本试点没有新增 APK 下载或执行通道。
- macOS 现为站外 DMG/ZIP，[签名和公证](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)与 [Mac App Store 2.4.5](https://developer.apple.com/app-store/review/guidelines/) 的更新要求不同。Windows 现为 GitHub 站外 Setup/ZIP，签名取决于发布环境，若上架需另核对 [Microsoft Store 政策](https://learn.microsoft.com/en-us/windows/apps/publish/store-policies)和打包类型。没有把渠道批准、签名有效性或在线最新版本算作本次验收。

## 投入和下一阶段

以下按熟悉现有栈的工程师人日估算，含开发、评审、自动化和联调，不含排队审核、购买设备和应用商店等待。各阶段有独立停点，投入相加只适用于表内范围。

| 阶段 | 人日 | 完成或停止条件 |
| --- | ---: | --- |
| 审计和本次试点 | 4–7 | **已完成**：主机与 Web 1–2、两手机容器 2–3、跨端验证与记录 1–2。为同类工作预估，非实际工时 |
| 受控试用到可发版 | 6–11 | **本机可测项已完成**：换源与凭据隔离、Windows 桥校验、iOS 换源 `OwnwardClient.close()` 崩溃修复、Android 低配 `HostWebViewRuntime` 后台预热（WebView 装载零主线程掉帧）已验证。剩余 Windows 真机、手机实机与渠道预检估计 2–3 人日 |
| 再接 3 个同类只读页与分叉档位对齐 | 3–6 | **已完成**：在独立开关 `labs.sharedInfoPages`（默认关闭）下接入「额度说明」「模型能力详情」「会话分叉说明」三张零链接/零脚本只读共享页，并补齐 iOS/Android 分叉 `inheritCodexServiceTier` 档位继承与移动端默认 Fast 合流，详见[共享只读详情页验收](shared-info-pages-results.md) |
| 会话迁移可行性验证与 Web 长会话虚拟化 | 6–12 | **已完成**：`ChatView` 段落级窗口虚拟化将 2,420 条消息全量展开 DOM 压至 `< 1,200` 节点、滚动帧耗时压至 `< 16.6 ms`（连续滑屏均值 `< 1 ms`）；移动端继续保留原生聊天壳 + 窄边界主机共享子页，详见[会话迁移可行性实测](session-migration-feasibility-2026-12-30.md) |

一项仅改既有比较页的变化，预计主机实现 0.25–0.75 人日、回归 0.25–0.75 人日，合计 0.5–1.5 人日。独立改 Web、SwiftUI、Compose 并分别回归预计 1.5–3.5 人日。估算假定页面与动作都已接入且不用改协议，内置桌面包的构建与安装验收另计约 0.5–1 人日/平台。用接下来两次真实业务变更记录投入、漏项、失败重试和实际发包次数再校准，当前样本不足以承诺固定节省比例。

**下一批必须单测和设备实测**。长会话要测 2,000 条以上历史、SSE 乱序断线续接、阅读锚点与内存。输入要测中英文组合输入、换行与发送、软键盘遮挡和无障碍。附件要测拍摄、文件授权、取消与失败重试、草稿隔离。后台要测切前后台、系统回收、换主机迟到回包、撤销凭据与断线恢复。保留原会话路由，逐页显式开启，发现草稿丢失、重复发送、跨主机串数据或权限扩大立即回退。表单与选择器的结果不能代替这些测试。
