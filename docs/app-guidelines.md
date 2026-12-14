# App 通用约定（移动端 / 桌面端）

Ownward 的 iOS、Android（以及以后任何客户端）都遵守这份约定。它从作者的全局开发规范
（`~/.claude/rules/dev-guidelines.md` 第 1 节）搬进仓库，成为项目内的硬要求：
改客户端时先对照这里，公开仓库导出时**不得**改写其中的署名与链接。

## 1. 版本与构建号

- 版本号与根目录 `package.json` 的 `version` 一致（见 `docs/public-maintenance.md`「Version parity」）。
  三通道格式：Alpha `X.Y.Z-alpha.YYYYMMDD`、Beta `X.Y.Z-beta.YYYYMMDD`、Stable `X.Y.Z`；
  发布流程 Alpha → Beta → Stable，Stable 必须有对应的 beta tag。
- 构建号 `YYYYMMDDN`：当天日期 + 当日递增序号（从 1 开始），纯整数、无点号，每次发布 +1。
  - Android：`versionCode`；iOS：`CFBundleVersion` / `CURRENT_PROJECT_VERSION`。
  - iOS 的 `MARKETING_VERSION` 只能纯数字点分（App Store 校验），带渠道的版本串放 `OwnwardVersionName`。
- 不要用 semver 的 `+build` 元数据表示构建：比较时被忽略，更新器分不出两个构建。
- **只有用户明确要求才动 X.Y.Z**；发布只递增构建号。bugfix → patch，新功能 → minor，大版本 → major。

## 2. 自动更新与检查更新

客户端默认采用**后台静默检查 + 非打扰轻入口**（详见 `docs/auto-update-design.md`），同时在设置页「关于」保留手动「检查更新」入口：

- **数据来源与择优**：
  - macOS：查公开 Pages `macos.json`（或 daemon `/api/app/macos`），含 DMG `downloadUrl` 与零依赖原子自更新包 `updateUrl` / `updateSha256`。
  - Windows：查公开 Pages `windows.json`（或 daemon `/api/app/windows`），含免管理员安装器 `Ownward-Windows-x64-Setup.exe` `downloadUrl` 与脱离进程原子自更新包 `Ownward-Windows-x64.zip` `updateUrl` / `updateSha256`。
  - Android：并发查公开 Pages `android.json` 与 daemon `/api/app/android` 取更高 `versionCode`（同版本优先直链，失败回退 daemon `/app/ownward.apk`，带 SHA-256 校验与进度）。
  - iOS：并发查公开 Pages `ios.json`（可选）与 daemon `/api/app/ios` 取更高 `versionCode`。
- **静默节流与非打扰原则**：
  - 后台静默检查（macOS 启动 10s + 每 4h；移动端启动 3s + 回前台 12h 节流）失败不报错、发现新版**不弹模态弹窗**。
  - macOS（打包版）在后台自动下载并校验 `.zip`（要求非空 SHA-256 + 签名校验），就绪后在侧栏底部浮出低调「重启更新」胶囊（支持退出时自动安装）；点击弹出轻量 Popover，不打断正在运行的 Agent 任务。
  - Android 在非计费 Wi-Fi 且空间充足、SHA-256 非空时静默预下载 APK；移动端采用三层克制提示：顶层空闲且无审批条时每构建号最多展示一次 5s 底部轻胶囊 → 「更多」Tab 强调色小圆点 +「更多」页顶部内联更新卡 → 点击展开 Bottom Sheet。
  - 点 `×` /「跳过此版本」记录构建号静音，直到下次发版；不使用 `--attention` 琥珀暖色或危险红，避免与审批/故障混淆。
  - 仅服务端标记 `force_update` / `forceUpdate` 或 `localBuild < minRequiredBuild` 时才弹出不可关闭的强制更新提示。
- **「关于」页展示规范**：
  - 「检查更新」行的副标题写更新状态（检查中 / 下载进度 / 已就绪 / 可更新至 x.y.z / 提示语），**不要重复当前版本号**——当前版本只在页脚出现一次。检查结果就近显示在「关于」区，不要混进服务器配置的保存提示。

## 3. 署名与链接

设置页底部居中两行（`FutureBuilder`/`Bundle` 读版本，别写死）：

1. `{AppName} v{version} ({buildNumber})` — 小号次要色
2. `© {year} Tis Wu · Apache-2.0` — 同字号，60% 不透明度

两行间距 4，页脚下方留 16。Ownward 以 Apache-2.0 开源，所以第二行写许可证而不是
"All rights reserved"；作者署名 **Tis Wu** 是要求，公开仓库导出不得替换成 "contributors"。

「关于」区还要有两条外链，整行可点：

- 源代码：`https://github.com/whtis/ownward`（副标题 `github.com/whtis/ownward · Apache-2.0`）
- 项目主页：`https://whtis.github.io/ownward/`

## 4. SwiftUI 数字插值陷阱

`Text("\(intValue)")` 会按 locale 加千位分隔符（`LocalizedStringKey` 插值）：年份 `2026` 显示成
`2,026`，构建号 `20260309` 显示成 `20,260,309`。凡是进 `Text` 的数字都用 `String()` 包一层：
`Text("© \(String(year)) Tis Wu")`。`print()` 和普通字符串插值不受影响。
