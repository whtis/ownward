# Ownward Android

Jetpack Compose 客户端有「会话 / 事项 / 今日 / 更多」四个标签，全局审批条接收请求。
「会话」按最近活动排列，顶部可搜索主助手话题、角色任务和归档内容。点右上角「＋」新建，长按会话或用行尾菜单置顶、归档和恢复。
新建主助手会话会开启独立话题。本次发言只派给一个任务且主助手已结束协调时，当前页面直接打开执行会话。多个任务保留在原话题。可从任务的「过程与改动 → 任务」查看主助手原话题。
Codex 输入区的「默认 Fast」按钮单击保存新会话与分叉的全局默认档位，开启后用强调色与勾号表示；已有线程仍保留原档位。按钮按服务端目录确认模型能力，回到前台时与 Web 设置同步。保存期间暂缓 Codex 或引擎尚未确定的发送，失败保留草稿。
「今日 → 会话看板」跨日展示需要你处理的请求、异常、新结果、进行中、置顶和最近看过的会话。长按任务可调整置顶。浏览看板不会标为已读，来源无法确认的请求在原卡片上处理。
两端共用的检索规则和验收场景见[移动会话说明](../../docs/mobile-chats.md)。

约定见仓库根 `SELF.md` 规则 12「移动端」几段与 `docs/app-guidelines.md`。

## 开发

```bash
cd clients/android
ANDROID_HOME=~/Library/Android/sdk ./gradlew :app:testReleaseUnitTest :app:assembleDebug :app:lintDebug
```

- 单测是纯 JVM（不需要设备），共享用例表与 web / iOS 一一对应；界面语言由 gradle 经系统属性 `ownward.lang=zh` 钉成中文。
- 词典：用户可见文案一律写成 `tr("中文", "English")`（`ui/Lang.kt`）。`LangCoverageTest` 扫 `src/main/kotlin` 下所有 `.kt`，
  含汉字或全角标点的字面量不在 `tr` 第一个参数、又不在白名单里就红；旧页面（派发表单 / 论证 sheet / 旁观页）按条数封顶，只许减。
- 联调：`bun scripts/dev-web.ts <端口>` 起隔离 daemon，`adb reverse tcp:<端口> tcp:<端口>`，App 里填 `http://127.0.0.1:<端口>`
  （daemon 本机模式只认 127.0.0.1 的 Host）。模拟器上 `adb exec-out screencap` 可能是白屏，用 `adb emu screenrecord screenshot <目录>`。

## 发版

**本节只是说明，发版由维护者本人执行。** 涉及两个脚本和一个 workflow，都在仓库根：

| 步骤 | 在哪 | 做什么 |
| --- | --- | --- |
| 1. bump + tag | `scripts/android-publish.sh` | 改 `clients/android/app/build.gradle.kts` 的 `versionCode` / `versionName`，提交 `release(android): …`，打附注 tag，push |
| 2. 构建签名 APK | `.github/workflows/android-release.yml` | tag 触发：校验 tag 与代码一致、还原签名、`assembleRelease`、验签、出 `android.json` 与 `SHA256SUMS`、发 GitHub Release |
| 3. daemon 分发 | `scripts/android-release.sh --from-github [tag] [说明]` | 在生产 checkout 里从 `whtis/ownward` 的 Release 下载 APK + `android.json`，校验 SHA256，放进 `data/app/` |

### 版本号与构建号（`scripts/android-publish.sh`）

- `versionCode = YYYYMMDDN`：今天日期 + 当日序号。当前 `versionCode` 前 8 位就是今天 → 序号 +1；否则从 1 开始。每次发版自动改，不手改。
- `versionName` 按渠道：alpha `X.Y.Z-alpha.YYYYMMDD`、beta `X.Y.Z-beta.YYYYMMDD`、stable `X.Y.Z`，日期跟发版日走。
  `X.Y.Z` 默认沿用当前值，只有 `--version X.Y.Z` 明确给出才改（且要与根 `package.json` 的 `version` 一致，见 `docs/public-maintenance.md`）。
- 渠道：`--channel alpha|beta|stable`，不给就沿用当前 `versionName` 的渠道（没有 `-` 后缀即 stable）。
  - 渠道只能前进 alpha → beta → stable；同一个 `X.Y.Z` 上往回走（如 stable → alpha）直接报错，要先 `--version` 升版本号。
  - stable 必须已有同版本的 beta tag（`android-v<X.Y.Z>-beta.*`）。
- tag：`android-v<versionName>+<versionCode>`（例 `android-v1.8.2-alpha.20261104+202611041`），workflow 会核对 tag 与 gradle 里的版本一致。
- 只允许在公开仓库 `whtis/ownward` 的 `main` 上、工作区干净时执行；先推分支再推 tag（tag 指向的提交不在远端分支上时不触发 workflow）。
  `--dry-run` 只打印将要发的版本，`--no-push` 只提交和打 tag，`-n "说明"` 写进 tag 注释（也会成为 `android.json` 的 `notes`）。

### 签名

- 本机：`~/.ownward/android-signing.properties`（`storeFile` / `storePassword` / `keyAlias` / `keyPassword`），`build.gradle.kts` 读到就用，
  读不到 release 回落 debug 签名（只保证任何机器都能出包）。密钥不进仓库。
- CI：四个 secrets `ANDROID_KEYSTORE_BASE64` / `ANDROID_KEYSTORE_PASSWORD` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASSWORD`，
  workflow 还原成同样的 `~/.ownward/` 两个文件。正式 tag 缺 secrets 直接失败；产物是 debug 签名（`CN=Android Debug`）也失败。

### `android.json` 与「检查更新」

- workflow 生成 `{"ok":true,"versionName":…,"versionCode":…,"notes":…,"sha256":…}`，与 APK、`SHA256SUMS` 一起挂在 GitHub Release 上；`android-release` 完成后通过 `workflow_run` 自动触发 `.github/workflows/pages.yml` 刷新公开 Pages 元数据。
- App「设置 → 检查更新」并发请求公开 Pages 的 `https://whtis.github.io/ownward/android.json` 与 daemon 的 `/api/app/android`，按更高的 `versionCode` 择优（避免任一通道滞后掩盖新版）；同版本时优先走 `downloadUrl`，直链下载失败自动回退 daemon 的 `/app/ownward.apk`，并校验 SHA-256。
- 服务端 `versionCode` > 本机 → 弹窗「以后再说 / 立即更新」；带 `force_update: true` 时不给「以后再说」。

### 四端统一正式发行

四端升版时，先在内部合流提交中对齐版本和构建号，通过预发布并导出公开快照。在公开仓库的该次 `main` 提交上打附注标签 `android-v<versionName>+<versionCode>` 并推送。工作流会核对 Gradle 的两个值、构建签名 APK 并触发 Pages 刷新。发行说明见 [中文版](RELEASE_NOTES.zh.md) 和 [English](RELEASE_NOTES.en.md)。

在生产检出运行 `scripts/android-release.sh --from-github <tag>`，核对 `data/app/android.json` 的版本以及 APK 的 SHA-256。GitHub 的 Latest 由四端统一发行的 `vX.Y.Z` 记录承载，Android 安装包使用独立的 `android-v*` 下载链接。
