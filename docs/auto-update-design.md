# Ownward 全端自动更新与非打扰提示方案（macOS / Android / iOS / Web）

> 目标：参考 OpenAI Codex 桌面客户端（以及 Linear / Cursor 一脉相承的现代工具范式），将 Ownward 从“手动去设置页点检查 + 模态弹窗 + 手动拖 DMG”升级为**后台静默检测、静默预下载、无打扰轻入口、一键原子更新**的全端方案。
>
> 约束基准：严格遵循 [web/DESIGN.md](../web/DESIGN.md) 视觉纪律与 [docs/app-guidelines.md](./app-guidelines.md) 跨端约定，零重量级第三方依赖（保持 macOS `swiftc` 零依赖构建）。

---

## 1. 现状诊断（基于当前代码）

| 平台 | 当前入口 | 检查机制 | 下载与安装 | 核心痛点 |
| --- | --- | --- | --- | --- |
| **macOS 桌面端** (`clients/macos/DesktopUpdater.swift` + `Ownward.swift`) | 菜单栏 / 阿柴桌宠 / 设置→关于 | 仅 `bundled` 模式启动 8s 后查一次（24h 节流），`source` 模式跳过 | 点击后才下载 DMG，下完自动打开 DMG + 弹 `NSAlert` 叫用户手动拖入 Applications | 1. 后台发现新版直接 `NSApp.activate()` + `NSAlert.runModal()` **抢焦点打断用户**<br>2. 没有后台预下载，且必须手动拖 DMG 重开<br>3. 侧栏/主界面没有任何低噪常驻感知入口 |
| **Android** (`clients/android/.../SettingsScreen.kt` + `App.kt`) | 仅「更多 → 系统设置 → 检查更新」 | **100% 手动**；`App.updateAvailable` 仅在手动查完点「以后再说」后才变 `true` | 并发查 Pages `android.json` + daemon `/api/app/android` 取高版本，下完拉起系统安装器 | 1. 永远不会主动检查与提示<br>2. 底部「更多」Tab 无角标，入口太深<br>3. `site/android.json` 当前 `sha256` 为空，下载缺少进度条与 Wi-Fi 预下载 |
| **iOS** (`clients/ios/.../SettingsView.swift` + `ServerConfig.swift`) | 仅「更多 → 系统设置 → 检查更新」 | **100% 手动**；`AppSettings.updateAvailable` 同上 | 仅读 daemon `/api/app/ios`，跳转 TestFlight / 分发页 | 1. 永远不会主动检查与提示<br>2. 只依赖 daemon 本地 `data/app/ios.json`，未与公开静态源双通道互补<br>3. 当前红点用 `OW.danger`，视觉语义偏告警 |
| **Web 浏览器** (`web/src/settings/AboutSection.tsx`) | 仅「设置 → 关于与更新」 | 手动点击拉 `/api/app/macos?remote=1` | 外链下载 DMG | 浏览器场景下 daemon 升级后旧页签无刷新提示 |

---

## 2. 参考 Codex 客户端的核心设计原则

Codex 桌面客户端（Electron + Sparkle 范式）让人觉得“顺滑不烦人”的关键，不是换了个弹窗样式，而是**翻转了提示时机与打扰层级**；同时针对 Codex 被社区吐槽过的“重启误杀进行中任务”“卡死不重拉起”痛点，结合 Ownward 架构做针对性增强：

1. **零模态打断（Zero Modal Interruption）**
   - 后台自动检查**永不弹出模态对话框、永不抢窗口焦点、永不覆盖聊天/输入框**。
   - 仅两种例外：用户主动点击菜单/按钮触发的即时反馈；服务端下发强制断代升级（`forceUpdate` 或 `localBuild < minRequiredBuild`）。
2. **先静默准备，就绪后再轻露面（Download First, Reveal Quietly When Ready）**
   - 桌面端（及 Android Wi-Fi 环境）：发现新版时不打扰，后台静默下载、SHA-256 校验、解压预热；**只有真正 Ready 可以秒级安装时，才在边缘露一个低调胶囊**。
   - 蜂窝网络 / iOS（无法预下载）：仅拉几百字节元数据，克制展示“有新版本”，不偷跑流量。
3. **语义色克制（对齐 `web/DESIGN.md`）**
   - **禁止使用 `--attention`（琥珀暖色）**：该色全屏专属于“需要你批准/拍板”，更新不能与审批抢注意力。
   - **禁止使用 `--danger`（危险红）**：更新不是故障。
   - **禁止脉冲动画、渐变、emoji 图标**：使用 `1px` `--border-default` 发丝线、`--surface-2` 表面底、`--accent` 仅作线性图标或主操作钮。
4. **版本级静音 + 退出顺手装（Per-Build Dismiss & Install on Quit）**
   - 点 `×` 忽略后，记录 `dismissedBuild = release.build`，**该构建号生命周期内不再主动浮现**，直到下一次发版（或手动去设置页触发）。
   - 桌面端支持“退出时自动安装”：用户一天都不点胶囊，晚上 `⌘Q` 退出时自动完成替换，次日打开已是最新版。
5. **活跃任务保护（超越 Codex 的 Ownward 专属优势）**
   - Ownward 的 Runner 与 daemon 独立常驻：桌面壳重启本身不中断后台 Agent，但新版 `.app` 启动触发 `bootstrap.sh` 升级 bundled runtime 时需要避开运行中的任务。
   - 点击「重启并更新」前探测活跃任务数：若有运行中任务，在 Popover 内联提示“当前有 N 个任务在运行”，默认推荐「退出时自动安装」，也允许「仍立即重启」。

---

## 3. 统一状态机与元数据契约

### 3.1 全端统一更新状态机

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> checking : 定时/回前台/手动检查
    checking --> upToDate : build >= remote.build
    checking --> available : remote.build > build
    checking --> failed : 网络或校验失败（静默模式回退 idle）
    available --> downloading : 桌面自动 / Android Wi-Fi 自动 / 手动点击
    downloading --> ready : SHA-256 与签名校验通过
    downloading --> failed : 下载或校验失败（静默模式回退 available）
    ready --> installing : 用户点击「重启/安装」或桌面端退出触发
    installing --> [*] : 原子替换并重启 / 拉起系统安装器
    upToDate --> checking : 冷却到期或手动检查
    failed --> checking : 手动重试或下次冷却到期
```

### 3.2 触发与节流策略

| 触发时机 | macOS 桌面端 | Android | iOS |
| --- | --- | --- | --- |
| 启动延迟检查 | 启动后 10s（避开首屏渲染与 `DesktopSetup`） | 冷启动后 3s（进入 `MainShell` 后） | 冷启动后 3s（进入 `MainShell` 后） |
| 周期/回前台检查 | 每 **4 小时**后台轮询一次 + 唤醒/窗口前置时若距上次 ≥ 4h 补查 | 回前台（`ON_RESUME`）若距上次 ≥ **12 小时**补查 | 回前台（`scenePhase == .active`）若距上次 ≥ **12 小时**补查 |
| 静默失败策略 | 完全静默，不弹 Toast，1h 退避后允许下次重试 | 完全静默，不弹 Toast | 完全静默，不弹 Toast |
| 手动检查 | 菜单栏 / 设置页随时触发，绕过节流 | 设置页随时触发，绕过节流 | 设置页随时触发，绕过节流 |

### 3.3 元数据 Schema 扩展（完全向后兼容旧客户端）

- **`site/macos.json`（及 `/api/app/macos`）**：
  ```json
  {
    "ok": true,
    "versionName": "4.8.0",
    "build": 202612081,
    "arch": "arm64",
    "minMacOS": "14.0",
    "publishedAt": "2026-12-08T10:00:00Z",
    "notes": "- 支持全端静默自动更新\n- 修复若干已知问题",
    "downloadUrl": "https://github.com/whtis/ownward/releases/download/v4.8.0/Ownward-macOS-arm64.dmg",
    "sha256": "<dmg-sha256>",
    "updateUrl": "https://github.com/whtis/ownward/releases/download/v4.8.0/Ownward-macOS-arm64.zip",
    "updateSha256": "<zip-sha256>",
    "updateSizeBytes": 48234496,
    "releaseUrl": "https://github.com/whtis/ownward/releases/tag/v4.8.0",
    "forceUpdate": false,
    "minRequiredBuild": 0
  }
  ```
  > 保留 `downloadUrl`/`sha256` 指向 DMG（兼容旧客户端与首次手动安装）；新增 `updateUrl`/`updateSha256` 指向 `.zip` 专供新客户端一键原子自更新。
- **`site/android.json`（及 `/api/app/android`）**：
  - 补齐 CI 写入完整 `sha256`（当前 `site/android.json` 为空串，自动预下载前必须确保非空强校验），新增可选 `sizeBytes`、`publishedAt`、`minRequiredBuild`。
- **`site/ios.json`（可选新增，配合 `/api/app/ios`）**：
  - 字段 `{ ok, versionName, versionCode, notes, url, publishedAt, forceUpdate, minRequiredBuild }`；iOS 端像 Android 一样并发探测公开源与 daemon `/api/app/ios` 取更高 `versionCode`。

---

## 4. UI 与交互设计（三端低打扰方案）

### 4.1 macOS 桌面端（主载体为 `web/src/app.tsx` 侧栏 + 原生菜单/桌宠联动）

#### A. 宽栏模式（248px `WideSidebar`）底部静默胶囊
仅当 `phase === "ready"`（或关闭了自动下载时的 `available`），且 `dismissedBuild !== release.build`，且 `installKind === "bundled"` 时渲染在 `.nx-sb-foot` 顶部（`系统设置` 上方）：

```text
┌────────────────────────────────────┐
│  ↑  重启更新 · v4.8.0           ×  │  ← 32px 高，--surface-2，1px --border-default
├────────────────────────────────────┤
│  ⚙  系统设置                        │
│  [Claude 4.6]  ═══ ───          ●  │
└────────────────────────────────────┘
```

- **点击胶囊**：不立刻强杀重启，而是向左上方弹出轻量 **Update Popover**（`--surface-2` + `--shadow-popover`，宽 280px）：
  ```text
  ┌──────────────────────────────────────────┐
  │ Ownward v4.8.0 已就绪                     │
  │ 当前 v4.7.0 → v4.8.0（202612081）          │
  │                                          │
  │ • 桌面端支持后台静默下载与一键重启更新       │
  │ • 修复会话列表刷新闪烁                      │
  │ 查看完整发行说明 ↗                         │
  │                                          │
  │ ⓘ 当前有 1 个任务运行中，建议退出时更新      │  ← 仅存在活跃任务时显示
  │                                          │
  │ [退出时安装]              [重启并更新]     │  ← 次按钮 / 主按钮(--accent)
  └──────────────────────────────────────────┘
  ```
- **点击 `×`**：静默隐藏胶囊并持久化 `dismissedBuild = 202612081`，仅在「系统设置」行右侧保留一个 6px `--accent` 静态圆点（悬停显示「v4.8.0 已就绪」）。

#### B. 窄轨模式（56px `SlimRail`）
在「系统设置」图标上方出现一个紧凑的 36×32 更新图标按钮（18px 线性上箭头圆环 `--accent`，无文字、无数字、无脉冲，悬停 `title="v4.8.0 已就绪，点击更新"`），点击弹出同一个 Update Popover。

#### C. 原生菜单栏 & 阿柴桌宠
- `Ownward` 应用菜单项实时同步状态：
  - `idle / upToDate`：`检查更新…`
  - `checking`：`正在检查更新…`（禁用）
  - `downloading`：`正在后台下载更新 (64%)…`
  - `ready`：`重启并更新至 v4.8.0…`
- 阿柴桌宠右键/状态栏菜单同步文案，点击不再弹老式 `NSAlert`，而是前置主窗口并打开 Update Popover（或直接确认更新）。
- **彻底移除后台检查触发的 `NSAlert.runModal()`**。

#### D. 设置页「关于与更新」（`web/src/settings/AboutSection.tsx`）
- 保留完整状态（上次检查时间、真实下载进度条、`立即下载` / `重启并更新` 按钮、发行说明）。
- 新增两个轻量配置项（仅桌面壳可见，写入 `UserDefaults`）：
  1. `自动后台下载新版本`（默认开启）
  2. `退出应用时自动安装已就绪的更新`（默认开启）
- `installKind === "source"`（源码模式）：主界面永不出现胶囊，仅设置页手动检查时展示最新公开版与 `git pull / own stage` 提示。

#### E. Web 纯浏览器访问（非桌面壳）
- 不弹出 macOS 安装包提示（浏览器端往往连着远程或自托管 daemon）。
- 额外增加**前后端版本热感知**：页面启动记住首次 `/api/state` 的 `build`，当 SSE `state` 推送的新 `build` 与其不同（说明 daemon 刚升级），在侧栏底部同一个 slot 出现极简胶囊 `↻ 刷新加载新版界面`（单次点击 `location.reload()`，点 `×` 隐藏）。

---

### 4.2 Android & iOS 移动端（绝不弹窗、绝不抢审批位）

移动端 `MainShell` 顶部已由 `ApprovalBar` 占用（需要你批准的高优事项），因此更新提示严格让位于业务与审批，采用**三层克制梯度**：

#### 第 1 层：首次就绪的单次轻胶囊（Snackbar / Bottom Pill，每构建号最多 1 次）
- 触发条件：后台检查发现新版（Android Wi-Fi 预下载已 `ready`，或蜂窝/iOS 为 `available`），且满足全部静默守卫：
  1. 当前构建号未展示过轻胶囊（`promptedBuild != release.versionCode`）且未被跳过（`dismissedBuild != release.versionCode`）；
  2. 用户停留在顶层 Tab（`assistant / work / today / more`），**不在详情页、不在输入法弹起状态、无审批弹窗展开**；
  3. 顶部没有正在展示的 `ApprovalBar`（有待审批时优先审批，延迟到下次空闲）。
- 形态：底部 Tab 栏上方 12dp 浮现细长单行胶囊（5 秒自动消失，可右滑关掉）：
  ```text
  ┌─────────────────────────────────────────┐
  │  ↑  Ownward v4.8.0 已就绪        [安装] │   (Android ready)
  │  ↑  有新版本 v4.8.0              [查看] │   (Android 蜂窝 / iOS)
  └─────────────────────────────────────────┘
  ```
- 一旦展示过（无论超时消失还是划走），标记 `promptedBuild = release.versionCode`，**不再重复弹出**，自动退化到第 2、3 层。

#### 第 2 层：「更多」Tab 微标 + 「更多」页顶部的内联更新卡
- 底部 Tab 栏「更多」图标右上角显示一个 **6dp `--accent` 静态圆点**（非红点、无数字、不脉冲），与「事项」Tab 的暖色/数字角标明确区隔。
- 打开「更多」页后，在列表最上方多出一张低调内联卡片（`1px` 边，高度 ~64dp）：
  ```text
  ┌─────────────────────────────────────────────┐
  │  ↑  Ownward v4.8.0 已就绪                ×  │
  │     后台已完成校验 · 点击即可安装      [安装] │
  └─────────────────────────────────────────────┘
  ```
  - Android 蜂窝未下载态显示：`发现新版本 v4.8.0 · 约 18 MB` + `[更新]`。
  - iOS 显示：`发现新版本 v4.8.0` + `[前往 TestFlight]`（或 `[查看]`）。
  - 点 `×`：记录 `dismissedBuild = release.versionCode`，隐藏该卡与 Tab 圆点，仅保留「系统设置 → 检查更新」里的状态行。

#### 第 3 层：点击「安装 / 查看」后的轻量 Bottom Sheet
- 不再用系统生硬的 `AlertDialog`，改用贴合移动端手势的 **Bottom Sheet**：
  - 版本对比：`v4.7.0 (202612061) → v4.8.0 (202612081)`
  - 精简更新日志（Markdown/纯文本可滚动）
  - Android 若尚未下载：主按钮「下载并安装（18 MB）」，点击后原地变为线性进度条（展示百分比与已下载 MB）+ 校验中 → 自动调起系统 APK 安装器；若已在 Wi-Fi 预下载完成：主按钮「立即安装」，点击秒拉系统安装器。
  - iOS：主按钮「前往 TestFlight 更新」（优先打开 `release.url`，未配置则提示通过 TestFlight/Xcode 更新）。
  - 次按钮：「跳过此版本」（写入 `dismissedBuild`）。

#### 紧急兜底：`forceUpdate == true` 或 `localBuild < minRequiredBuild`
- 仅用于协议不兼容或高危安全修复：弹出不可关闭的 Bottom Sheet / 原生 Dialog，隐藏「稍后/跳过」，引导完成升级。

---

## 5. 各端技术实现方案

### 5.1 macOS 桌面端：零依赖原子自更新器

#### 5.1.1 CI 构建补齐 `.zip` 自更新包（`.github/workflows/macos-release.yml` + `clients/macos/build.sh`）
- 在 `build.sh --dmg` 成功签名并验证 `Ownward.app` 后（若配置了公证则先对 `.zip` 提交 notarization 或在 staple 后对已签名公证的 `.app` 打包）：
  ```bash
  ditto -c -k --sequesterRsrc --keepParent "$APP" "$OUT/Ownward-macOS-$(uname -m).zip"
  (cd "$OUT" && shasum -a 256 "Ownward-macOS-$(uname -m).zip" > "Ownward-macOS-$(uname -m).zip.sha256")
  ```
- `macos-release.yml` 将 `.zip` 与 `.zip.sha256` 一并上传到 GitHub Release，并在 `dist/macos.json` 写入 `updateUrl`、`updateSha256`、`updateSizeBytes`。
- `pages.yml`（或发布脚本刷新 `site/macos.json` 时）保留上述字段。

#### 5.1.2 `clients/macos/DesktopUpdater.swift` 重构
1. **定时检查与节流**：
   - 启动 10s 后检查 + 4h `Timer` + 监听 `NSWorkspace.didWakeNotification` / `NSApplication.didBecomeActiveNotification`（节流 ≥ 4h）。
   - 仅 `installKind == .bundled` 执行后台自动检查。
2. **后台静默下载与预热（Stage）**：
   - 自动下载开关 `autoDownloadUpdates`（默认 `true`），退出安装开关 `installOnQuit`（默认 `true`）。
   - 优先使用 `release.updateUrl` + `release.updateSha256`；**静默自动安装强制要求 `updateSha256` 非空**（缺失则回退为仅通知可手动下 DMG）。
   - 下载目录：`~/Library/Caches/ai.ownward.desktop/updates/<build>/`：
     - 先下到 `update.zip.part` → 校验 SHA-256 → 用 `/usr/bin/ditto -x -k` 解压到 `stage/Ownward.app`
     - 校验 `Info.plist`：`CFBundleIdentifier == "ai.ownward.desktop"` 且 `Int(CFBundleVersion) == release.build` 且 `> localBuild`
     - 校验签名：运行 `/usr/bin/codesign --verify --deep --strict <stagedApp>`；若当前运行包有 Developer ID TeamIdentifier，校验新包 TeamIdentifier 严格一致。
     - 校验全部通过后标记 `phase = .ready(release, stagedAppURL)`，并持久化缓存指针（下次重开 App 无需重复下载）。
3. **安装路径与权限预检**：
   - 判断 `Bundle.main.bundleURL` 是否位于只读卷（如 `/Volumes/...`）或 App Translocation（路径含 `/AppTranslocation/`）或父目录无写权限：
     - 可直接覆盖（如 `/Applications/Ownward.app` 或 `~/Applications/Ownward.app`）：启用**一键原子重启替换**。
     - 不可直接写：优雅降级为下载并打开 DMG 引导移入「应用程序」。
4. **独立 Helper 原子替换与重启（防锁、可回滚）**：
   - 在 `installAndRelaunch(relaunch: Bool)` 中写出一个最小化的 `/bin/sh` helper 脚本到临时文件，并通过 `Process` / `setsid`（或 `nohup` 脱离进程组）拉起后立即调用 `NSApp.terminate(nil)`：
     ```sh
     # 伪代码核心逻辑（参数全部经位置参数传入，零 shell 拼接注入）
     # $1=parent_pid  $2=target_app  $3=staged_app  $4=relaunch(0|1)
     # 1. 等待 parent_pid 退出（轮询 kill -0，最多 15s；超时则放弃退出，避免破坏运行中包）
     # 2. 同目录备份：backup="${target_app%/*}/.Ownward.backup.$$"
     #    mv "$target_app" "$backup"
     # 3. 原子移入新包：mv "$staged_app" "$target_app"
     #    若失败：mv "$backup" "$target_app" 立刻回滚并退出非 0
     # 4. 清除 quarantine（仅自身下载校验过的目录必要时）并 rm -rf "$backup"
     # 5. 若 $4 = 1：open -n "$target_app"
     ```
   - **退出时自动安装**：在 `AppDelegate.applicationWillTerminate` 中，若 `phase == .ready` 且 `installOnQuit == true` 且用户未主动取消（且当前不是重启中），拉起同一个 helper（`relaunch = 0`），退出后悄悄换好新版。
   - **无缝衔接现有后端升级**：新版 `Ownward.app` 启动后，`DesktopSetup.needsUpgrade` 对比 `CFBundleVersion` 与 `~/.ownward/desktop/current`，自动执行 `bootstrap.sh` 升级 bundled daemon & runner，失败自动回滚。
5. **扩展 WebKit 桥接协议（`Ownward.swift` ↔ `web/`）**：
   - `window.__ownwardDesktop.post(action, payload)` 新增动作：
     - `checkUpdate` / `downloadUpdate` / `restartAndInstall` / `installOnQuitNow` / `dismissUpdate`（写 `dismissedBuild`） / `setPreferences`（`{ autoDownload, installOnQuit }`）
   - `ownward:desktop-update` 事件 payload 新增字段：
     - `dismissedBuild`、`autoDownload`、`installOnQuit`、`canAutoSwap`（是否支持一键替换 vs 需降级开 DMG）、`activeTaskCount`（可选由 Web 直接从现有 `workItems` 取，无需重复拉）。

### 5.2 Web / 桌面壳前端（`web/src/`）

- 新增轻量状态模块 `web/src/state/app-update.ts`（约 100 行，零外部依赖）：
  - 桌面壳模式：监听 `ownward:desktop-update` 并在首屏加载完成后调用 `post("getState")`。
  - 浏览器模式：记录首次 `daemonState.value?.build` 作为 `bootBuild`，监听后续 `daemonState` 变化，若 `build` 变化则暴露 `webReloadAvailable = true`。
- 新增极简组件 `web/src/UpdatePill.tsx`（懒加载或在 `app.tsx` 极轻渲染，守住首屏 main.js 预算）：
  - 在 `WideSidebar` 的 `.nx-sb-foot` 顶部与 `SlimRail` 的设置图标上方挂载。
  - Popover 内读取现有 `workItems` 判断是否有 `running` 任务，给出友好提示。
- 更新 `web/src/settings/AboutSection.tsx`：接入统一状态机、进度条与两个自动更新开关。

### 5.3 Android 端（`clients/android/`）

1. **新增 `UpdateManager`（挂在 `App.kt` 单例上）**：
   - 持有 `StateFlow<UpdateState>`（`Idle / Checking / Available / Downloading(progress) / Ready(file) / Failed`），取代现有零散的 `MutableStateFlow(false)` + 页面局部 `pending` 状态。
   - 持久化状态写入 `DataStore`（复用 `Settings.kt`）：
     - `last_update_check_at: Long`
     - `dismissed_update_code: Int`
     - `prompted_update_code: Int`
     - `auto_download_wifi: Boolean`（默认 `true`）
   - **自动触发**：在 `MainActivity` / `MainShell` 监听 `Lifecycle.Event.ON_RESUME`（冷启动延迟 3s + 回前台节流 12h）。
   - **Wi-Fi 后台预下载**：
     - 检测 `ConnectivityManager` 处于非计费网络（`NET_CAPABILITY_NOT_METERED`）且 `cacheDir.usableSpace > 200MB` 且 `release.sha256.isNotBlank()` 时，后台协程下载到 `cacheDir/updates/ownward-<versionCode>.apk`。
     - 启动时若该文件已存在且 SHA-256 校验通过，直接进入 `Ready`（并清理旧版缓存 APK）。
   - **扩展 `OwnwardClient.downloadApk()`**：增加 `onProgress: (downloaded: Long, total: Long) -> Unit` 回调，支持真实进度条。
2. **UI 改造**：
   - `MainActivity.kt`：底部「更多」Tab 加 6dp 蓝色微点（当 `showBadge` 为真）；顶层空闲且未提示过时触发单次轻胶囊 Snackbar。
   - `MoreScreen.kt`：顶部插入可折叠/可关闭的 `UpdateCard`。
   - 新增 `UpdateSheet.kt`：统一给「更多」卡、轻胶囊、设置页复用（替代 `SettingsScreen.kt` 里的旧 `AlertDialog`）。
   - `SettingsScreen.kt`：「关于」区接入 `UpdateManager`，新增「Wi-Fi 下自动预下载更新」开关。

### 5.4 iOS 端（`clients/ios/`）

1. **新增 `UpdateManager`（`@MainActor @Observable`，注入到 `OwnwardApp` / `RootView`）**：
   - 管理 `phase`、`availableRelease`、`dismissedBuild`、`promptedBuild`、`lastCheckAt`（存 `UserDefaults`）。
   - **双源检查**：像 Android 一样并发拉取公开 `https://whtis.github.io/ownward/ios.json`（若已发布）与 daemon `GET /api/app/ios`，取更高 `versionCode`（任一源可用即成功）。
   - **自动触发**：在 `MainShell` 监听 `.task`（延迟 3s）与 `@Environment(\.scenePhase)` 变为 `.active`（节流 12h）。
2. **UI 改造**：
   - `RootView.swift`：底部「更多」Tab 显示克制角标；空闲且未提示过该版本时在底栏上方展示 5s 轻胶囊。
   - `MoreView.swift`：列表顶部增加可关闭的 `UpdateBannerRow`；将原先 `OW.danger` 红点改为 `OW.accent` 静态圆点（同时统一 `TodayView.swift` 的设置图标角标颜色）。
   - 新增 `UpdateSheet.swift`：展示版本对比、更新说明与「前往 TestFlight 更新」/「跳过此版本」。
   - `SettingsView.swift`：复用 `UpdateManager` 与 `UpdateSheet`。

---

## 6. 安全与可靠性边界

| 风险点 | 防护措施 |
| --- | --- |
| 下载源劫持 / 任意 URL 重定向 | 严格域名 + 路径前缀白名单（仅 `github.com/whtis/ownward/releases/download/` 或同源显式镜像），校验重定向最终 URL |
| 安装包篡改 / 降级攻击 | 静默自动下载与安装**强制要求 SHA-256 非空且完全匹配**；macOS 额外校验 `CFBundleIdentifier`、`build > localBuild`、`codesign --verify --deep --strict` 及 Team ID 一致性 |
| macOS 替换中途失败导致 App 损坏 | 同卷 `mv` 备份旧 `.app` → 移入新 `.app` → 失败立刻原子回滚旧 `.app` |
| macOS 只读卷 / App Translocation | 写前探测目录可写性与路径前缀，不可写时自动降级为打开 DMG 手动拖入，不报错卡死 |
| 更新中断正在执行的 Agent 任务 | 重启前检查运行中任务数并提示「退出时安装」；同时 `bootstrap.sh` 已有 `lockf` 与失败回滚旧版 daemon/runner 保护 |
| 缓存膨胀 | 每次新版本就绪或启动确认已升级后，自动清理旧构建号缓存文件（macOS `Caches/updates/` 与 Android `cacheDir/updates/`） |
| 重复打扰用户 | 三级防打扰：`lastCheckAt`（时间节流）+ `promptedBuild`（轻胶囊每版最多 1 次）+ `dismissedBuild`（点 × 该版永久静音） |

---

## 7. 实施路线（建议分 3 个阶段独立交付）

1. **阶段 1：发布流水线与元数据契约（低风险前置）**
   - `clients/macos/build.sh` 与 `.github/workflows/macos-release.yml` 补齐 `.zip` 自更新包产出与 `updateUrl`/`updateSha256`。
   - 修复 `.github/workflows/android-release.yml` / `site/android.json` 补齐 `sha256` 与 `sizeBytes`。
   - 更新 `docs/app-guidelines.md` 第 2 节为新规范；补齐后端 `/api/app/macos` schema 透传单测。
2. **阶段 2：macOS 桌面端 + Web 前端（最高频使用场景）**
   - 重构 `DesktopUpdater.swift`（静默下载、签名/SHA-256 校验、原子替换 helper、退出时安装、移除后台 `NSAlert`）。
   - 扩展 `Ownward.swift` WebKit 桥接与菜单/桌宠状态同步。
   - 新增 `web/src/state/app-update.ts` + `web/src/UpdatePill.tsx` + 更新 `AboutSection.tsx`（含浏览器端前后端 build 失配刷新胶囊）。
   - 补齐 Swift 单测（`clients/macos/tests/`）与 Web DOM 冒烟测试。
3. **阶段 3：Android & iOS 移动端**
   - Android 实现 `UpdateManager` + Wi-Fi 预下载 + `downloadApk` 进度 + 三层非打扰 UI（单次轻胶囊 / 更多页卡片 / Bottom Sheet）+ 单测。
   - iOS 实现 `UpdateManager` + 双源检查 + 三层非打扰 UI + 单测。
