# 草稿模型对比试点验收记录

2026-12-30 · 基线 4.14.0 · [审计、成本与按需发版](multi-client-audit-2026-12-30.md) · [共享只读详情页验收](shared-info-pages-results.md) · [会话迁移可行性实测](session-migration-feasibility-2026-12-30.md) · [桌面供给链与回退](ownward-desktop-delivery-audit.md)

## 用同一份页面验证什么

[隔离测试站](../scripts/draft-model-fixture.ts)使用产品渲染器和两个合成模型。固定目录、工作台构建和客户端，每次重新打开对比页。初版只有原始标题。第一次只给标题加「· A」，第二次保留 A 并增加「Preview B」，再恢复初版。标记只加入页面响应体，不依赖新客户端分支判断。测试站不写真实配置、会话或凭据，忽略启动语言与在线上报，拒绝并记录其余业务写请求。此试验证明服务内容可以跟随重新取页生效，未执行两次生产部署或签名发包。

- **主机来源**检查页面来自当前选定的测试站。仅验证选择逻辑、解包或指针时，页面来源仍记未测。
- **同包两次更新**要求按上述顺序看到两次内容变化，未替换客户端。预期必须更新包的内置服务单列原因。
- **点选回填**要求从初始 `gpt-test / high` 选择 `gpt-mini`，回到原生或工作台草稿显示兼容深度 `low`，无消息发送、持久化配置修改或隐含 Fast 切换。
- **回退**要求页面恢复初版，实验关闭时能回原列表。指针恢复不代表界面或安装流程通过。

| 端 | 主机来源 | 同包两次更新 | 点选回填 | 回退 | 证据或限制 |
| --- | --- | --- | --- | --- | --- |
| Web | 通过 | 通过 | 通过 | 通过 | 本机 Google Chrome，1280×800、375×800、320×568。每档固定顶层文档，校验可视区、横向滚动和 44 px 点击区。合成点击被忽略，浏览器鼠标事件回填成功 |
| iOS | 通过 | 通过 | 通过 | 通过 | iPhone 17e 模拟器 iOS 26.5，HTTPS 假主机配对，重启读回凭据之后同一进程验四轮。另测拒绝重定向、换主机和令牌失效 |
| Android | 通过 | 通过 | 通过 | 通过 | API 36 模拟器，Debug 假令牌和 adb reverse 回环测试，测试站要求正确 Bearer。四轮截图及回填通过。正式版 HTTPS 真机未测 |
| macOS 源码 | 通过 | 通过 | 未测 | 通过 | 本机 WKWebView，固定壳与 Web 资源，每轮重启，270 px 可用宽度无横向溢出。图形会话未激活，无法验证原生鼠标事件 |
| macOS 内置 | 通过 | 不适用（服务随应用包更新） | 未测 | 通过 | 正式打包脚本解出的 Bun、服务 HTTP 入口、模型目录、页面及 Web 资源，在开发壳验证启用、关停后 404 与原列表。未安装 DMG，未验证安装器或升级 |
| macOS 远程 | 通过 | 通过 | 未测 | 通过 | 同一源码壳模拟远程，逐轮检查远程握手、HttpOnly Cookie、来源和关闭后原入口。未连真实异地主机 |
| Windows 内置 | 未测 | 不适用（按 build 解包，同号替换两次均未生效） | 未测 | 未测 | Rust 正式解包逻辑通过，依次读到 A、A、B、B、C。指针恢复到 11，安装器、进程恢复和 WebView2 页面未测 |
| Windows 远程 | 未测 | 未测 | 未测 | 未测 | Rust 桥状态从本机切到两台合成主机再切回，来源判断通过，未投射令牌。无 Windows 运行环境，未验证实际连接和页面 |

## 复跑与判断

本轮 32 项中通过 20 项、未测 10 项、有理由不适用 2 项，清单内遗漏与最终失败均为 0。默认检查退出码为 0，严格检查因 10 项未测退出 1。设备性能和安装器另列，不包含在这 32 项中。满足受控试点记录要求，尚不足以全量开启。本机 Android 最终包截图和布局在 `clients/android/app/build/pilot-3scb-secure/ui3/`，Chrome 与 macOS 运行输出在 `clients/macos/build/pilot-3scb/`。本机 build 产物不进 Git，清理构建目录后可用下列命令重做。

初版试点经独立评审后补了响应大小限制、关闭对比页返回原列表和测试站鉴权检查。完整 `./verify.sh` 最终通过，Bun 合计 3,373 项通过，根与 Web 类型检查通过，daemon 冷启动 249 ms，API 和静态路由正常。实验说明改为随设置页加载后 main.js 为 81,480 B，gzip 为 27,944 B。复跑途中旧的项目记忆测试曾把随机候选编号中的 `6h` 误当成决策正文，单例和整套重跑均通过，未修改该测试或记忆逻辑。

### 连接层修复后复验

Windows、macOS、iOS、Android 四端连接加固按平台分开验证。完整 `./verify.sh` 最终通过，Bun 共 3,373 项，根与 Web 类型检查、DOM 冒烟、包体预算、API 和静态路由探活均通过。daemon 冷启动 213 ms，main.js 81,480 B，gzip 27,944 B。高负载并行验证时两条 Claude Runner 合约测试曾在等待终态时超时，该文件 57 项单独重跑及随后全套重跑均通过。未改测试阈值。

- 两端手机都要求当前连接有效。配对、目录和取页禁跳转，开页重查主机。受控测试不使用生产凭据和用户资料。独立复核已确认修复同源令牌轮换失败后 Cookie 串用、切主机迟到回包、Android 临时令牌随页面保存、iOS 旧档案迁移失败、Windows 首窗争锁和过早提交导航的问题。
- Chrome 三档宽度复跑通过。macOS 原生双主机测试使用不同回环端口，覆盖重定向不触达、无效会话、缺少登录 Cookie、钥匙串失败、换址另建数据存储、API 旧响应和分享页无工作台桥。两种模式各五轮快照的测试副本 SHA-256 为 `359d52b89d0f46df09ee19a19416f9a498ca45b8538ca9f705a557749b48c83a`。内置服务用试点分支的主机代码打出运行时归档，摘要为 `b903b95f0fb8ffc31c46fca3210efe45bf0f6266bb19847b1538f83500db9a6f`。其余业务 API 仍走只读测试站。
- macOS 可选的 `--pick` 测试只向测试进程自己的窗口派发事件。首次测试未回填，诊断发现 WebView 隐藏、窗口不能接收输入。本机最终三种模式均报告 UNTESTED（退出码 77），没有放宽可信点击检查或注入选中值。交互式桌面仍需补验。
- Windows 在 macOS arm64 上运行 `cargo check --locked --offline --bins`、无默认特性测试（25 单测、2 交付、2 更新助手）和带桌面特性的 26 个库测试。后者含前者的库测试，不能相加计数。动态 URL 授权、重定向、跨端口隔离、凭据回退与旧窗口拒绝均通过逻辑验证。原生 WebView2 交互未测。
- iPhone 17e 模拟器 iOS 26.5 的最终 XCUITest 用时 117.425 秒。Debug 动态库前后 SHA-256 均为 `c58aadc53d53ef093051a8483fd6bb1c6f08601452b674ad929c597a43730105`。在 `clients/ios/build/pilot-59019.xcresult` 记录了四张截图、8 次取页（正常四轮、关闭、非法、302、401），业务写入和跟随重定向均为零。首尾截图逐字节一致，PNG SHA-256 均为 `7dc0d78cb87d740c63af3b035317b55cf163656d8187a257ab39c06d6f8b7774`。另测配对返回 302 或空对象、状态 401 拒绝继续取页、目录 302、旧主机/未知版/关闭后原列表、编辑至另一个 TLS 端口时留空令牌零请求、输入新凭据才配对。单测 321 项通过。A→B→A 迟到结果用连接对象身份单测，未做实机竞态验证。
- Android 16 API 36 arm64、WebView 133、720×1600 通过，最终 Debug APK SHA-256 为 `3a2f9c3cb1fb5170cb8be583836b163a3bcc632344544b7b798177bba623c1ab`，Release JVM 测试 323 项通过。最终包在 4 核 3 GiB 模拟器上完成四轮、点选、非法页、关闭、旧版及未知版。前一中间包在 2 核 2 GiB 新设备首次加载 WebView 约 6 秒出现 ANR，另一次并行高负载运行提前停止。
- 使用同一最终 APK 新建 2 核 2 GiB 低配模拟器复测。一次在首次取页时跳过 132 帧（约 2.1 秒），回填和旧版通过后因测试时限提前结束。另一次 ADB 离线导致截图不完整。最终在同配置的新设备用配套 SDK 的 ADB 跑完整流程，10 组截图齐全，包含未知版本降级，应用摘要首尾一致、业务写入零、未出现 ANR。首次打开仍跳过 74 帧（约 1.2 秒）。记录见 `clients/android/app/build/pilot-3scb-secure/cold-full-sdk/README.md`。低配真机需单测首次加载耗时、输入响应和内存压力，试点不应据此全量开放。
- **阶段二–四后续加固与复验**：
  - **Android 低配冷启优化**：新增 `HostWebViewRuntime` 按需后台预热（仅在主机声明支持共享页时于 `Dispatchers.IO` 调用 `WebView.getWebViewClassLoader()`，并在 Dialog 首帧提交后并行完成取页与预热）。在同规格全新 2 核 2048 MiB `720×1600` Android 16 模拟器复测新 Debug APK（SHA-256 `08d0c2e59e15bc0d0f4fd89ba93c7feb45ec0ddad161b503e33a6a0acf72c507`），`WebViewFactory: Loading com.google.android.webview` 移至后台 IO 线程（`PID 6057 / TID 6114`）执行，装载瞬间零主线程掉帧、零 ANR，`draft-model-smoke.py` 10 组全过，Release JVM 单测增至 326 项全过。
  - **iOS 换源并发崩溃修复与三页联验**：模拟器回归暴露换主机时 `OwnwardClient.close()` 立即 `invalidateAndCancel()` 导致并发收尾中的 SSE `events()` 在 `CFNetwork` 抛未捕获 ObjC 异常（`SIGABRT`）。已改为加锁 `closed` 标记 + 立即取消在途任务、`deinit` 释放 `URLSession` 并补单测（总计 325 项通过）。iPhone 17e iOS 26.5 模拟器 XCUITest（`clients/ios/build/pilot-15989.xcresult`，`Ownward.debug.dylib` 前后摘要均为 `5abc6ec69185fc0820fe602ba351f88f32cd7f6df5753f9dee9885ce5d081c82`）完整通过草稿对比、新增「模型能力详情」与「额度说明」只读共享页及换端口无崩溃验证。
  - **macOS 交互点选定位**：确认当前宿主桌面处于锁屏态（`CGSSessionScreenIsLocked=Yes`），因此 `--pick` 按预期返回退出码 77；同步在 `DraftModelPick.swift` 补齐 `activate(ignoringOtherApps: true)`、焦点恢复与明确的状态日志，待解锁图形会话即可复验。
  - **第二批只读共享页与会话迁移实测**：详见[共享只读详情页验收](shared-info-pages-results.md)与[会话迁移可行性实测](session-migration-feasibility-2026-12-30.md)。

### 复跑命令与初版证据

在仓库根执行以下命令。构建与设备脚本需要各自的原生工具链。脚本不执行发布或审批。首次接入跑完相关平台，后续更新按[变更范围](multi-client-audit-2026-12-30.md#按变更选择发布对象)选择需要更新的制品，保留未改包设备再测兼容性。每次复制本表，填入对应提交、客户端 build 或摘要、环境、截图或日志位置和结果。

```sh
bun test --timeout 30000 src/draft-model-page.test.ts scripts/draft-model-matrix.test.ts
(cd web && bun test src/new/draft-model-dom-smoke.test.ts)
bun run build:web
bun scripts/draft-model-smoke.ts
./verify.sh
```

- [真实服务路由测试](../src/draft-model-page.test.ts)单独启动隔离的 daemon HTTP 入口，验证无鉴权 401、关闭 404、启用 v1、关闭后 404、目录条目不变、名称转义。另测错误方法、版本和取目录期间撤回。服务契约样例由同一渲染器生成，Web、Swift 和 Kotlin 各自拒绝非法内容、目录外选项和未知版本。
- [Chrome 脚本](../scripts/draft-model-smoke.ts)及两端手机测试模拟缺失能力字段和只提供 v2 的主机，预期保留原列表。另从 `git archive v4.14.0` 构建旧 Web 和旧 iOS 应用，连接启用 v1 的测试站，均用原列表回填 GPT Mini 和 low，未请求共享页。旧 Web 在 375 px 下运行。旧 iOS 在独立模拟器配对 HTTPS 主机，Debug 二进制摘要前缀 `d5b853317bad`，确认无新入口、无 WebView、无业务写入。未执行真实消息发送。
- 同样用 4.14.0 基线的 Android 源码离线构建历史 Debug APK，SHA-256 前缀 `337aefff2fa7`。在 API 36 模拟器全新安装，连接提供 v1 的回环测试站，无对比入口，原生列表能选 GPT Mini 并确认草稿显示 low，业务写入为零。这些是用旧源码重建的兼容性样本，未抽查各发布渠道的历史签名制品。
- [iOS 用例](../clients/ios/pilot-smoke/run.sh)用独立模拟器，临时 CA 仅安装在该模拟器，退出后清理。配对重启后检查 4 次正常取页、关闭、非法片段、302 以及重新打开选择器后的旧版、未知版和关闭状态。应用 Debug 动态库 SHA-256 前后均为 `315071b2458ac52b793bf2567a17bc5d498a085e45ecfcd69c5ac09876ae37ab`。本机记录 `clients/ios/build/pilot-43209.xcresult`，单测 317 项通过。
- [Android 用例](../clients/android/draft-model-smoke.py)需要英文空白模拟器，先确认序列号。脚本只向显式指定、未安装 Ownward 的模拟器安装 Debug APK。WebView 重复打开时 UIAutomator 有时丢失可访问性子节点，脚本改为按初版标题边界比较标题与正文像素，回退后点选原位置并检查原生草稿。已人工对照截图，完整无障碍体验仍需另测。Release JVM 单测 319 项通过，Debug APK SHA-256 为 `54615bac440c13034352f9ed71976925db7f27c8dde9faa3defea1967383d689`。
- [macOS 脚本](../scripts/draft-model-macos-smoke.ts)用源码壳，单次运行 10 轮可执行文件 SHA-256 保持为 `28b28308123c704e19c023b60dc91c77806eb9af83b64490664b0ccac8938922`。Swift 连接和更新逻辑通过。[Windows 用例](../clients/windows/tests/draft_model_delivery.rs)在 macOS 上跑 Rust 无默认特性测试，合计 21 项通过，覆盖 10/A、10/B、11/B、11/C、12/C 及指针恢复。详见[桌面验收](ownward-desktop-delivery-audit.md#验收记录)。

```sh
(cd clients/ios && bash build.sh --test)
bash clients/ios/pilot-smoke/run.sh
(cd clients/android && ./gradlew :app:testReleaseUnitTest :app:assembleDebug)
# 将 emulator-5554 换成空白模拟器的实际序列号。输出目录须尚未存在。
python3 clients/android/draft-model-smoke.py emulator-5554 "$TMPDIR/ownward-model-$$"
bash clients/macos/build.sh
bun scripts/draft-model-macos-smoke.ts
bun scripts/draft-model-macos-smoke.ts --bundled
# 在可接收输入的图形会话里对上述两条分别追加 --pick
bash clients/macos/tests/connection-logic.sh
bash clients/macos/tests/updater-logic.sh
cargo test --locked --manifest-path clients/windows/Cargo.toml --no-default-features
cargo check --locked --manifest-path clients/windows/Cargo.toml --bins
cargo test --locked --manifest-path clients/windows/Cargo.toml --lib
```

[清单检查器](../scripts/draft-model-matrix.ts)默认读取本文，也可在命令后加另一份清单路径。遗漏含缺端、重复行、空证据、空项、无理由的不适用及无法识别的状态。已执行且实际不符填写「失败」，未运行或证据不足填写「未测」。默认模式遇遗漏或失败非零退出。严格模式还会因未测非零退出。两个命令仅检查记录，不能代替运行测试，也不改变现有 CI 或发布权限。

```sh
bun scripts/draft-model-matrix.ts
bun scripts/draft-model-matrix.ts --require-tested
```

## 扩大范围之前

1. 在独立 Windows 环境安装递增 build，核对 `current.json`、本机地址和真实页面。远程模式使用不变的安装包和已验证 HTTPS 测试主机，按四轮更新顺序截图并核对草稿。切换至第二台测试主机时应拒绝前一台的迟到响应，凭据不跨源。断开后恢复，再检查回退。macOS 内置版补相同安装测试及真实远程选择。
2. iOS 和 Android 以真实渠道包连接受控 HTTPS 主机，补实机、老包、失效配对、换源、后台恢复及升级测试。保留原生入口，任一来源或权限异常即关闭实验，复核[主机信任边界](multi-client-audit-2026-12-30.md#信任与原生边界)。
3. 流式长会话、输入法、附件和后台恢复均未由本页验证。后续分别建例，不能因为对比页通过就把聊天页列为通过。
