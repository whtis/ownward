# Ownward iOS

iPhone 端（iOS 26+，SwiftUI + Liquid Glass），与 `clients/android/` 同一套 daemon API、同一套色板与交互语法。
四个底部 tab（V4 定稿，从左到右）：**主对话 / 事项 / 今日 / 更多**，冷启动进「主对话」、之后记住上次停在哪；
侧边栏（☰）：＋ 新建 · 角色 · 来源 · 扩展，底部新对话与设置。
默认首页「工作」（一件事一行；一件事页分 结论 / 对话 / 过程）、＋ 新建（主助手 / 角色 / 随便问 / 指定目录）、主助手页、
全局「等你」胶囊条（Decision）、`ownward://` 深链（飞书卡片「在 App 打开」）、
「今日」（问候 + N 件待办、agent 状态、方案论证、例行、行动卡与预制草稿、本周目标、项目健康；审批不在这里）、
侧边栏「来源」（通知流 + 飞书会话只读）、Agent 会话续聊（连续工具调用折叠、排队消息可撤回、斜杠命令补全、接管租约、
跨引擎接力）、派新任务（含远程目录浏览）、旁观 terminal 任务的底层会话并接管到引擎、AI 对话（流式）、
侧边栏一步切会话。零第三方依赖。

## 构建

```bash
brew install xcodegen          # 一次性
cd clients/ios && ./build.sh   # 生成 Ownward.xcodeproj + 模拟器 Debug 构建
./build.sh --test              # 单元测试（Markdown 解析 / NDJSON / 默认值解码 …）
./build.sh --run               # 装到 iPhone 17 Pro 模拟器并启动（模拟器直连 http://127.0.0.1:4517 或 dev 的 4519）
./build.sh --open              # 用 Xcode 打开（真机：先 cp Signing.xcconfig.example Signing.xcconfig 填 DEVELOPMENT_TEAM 与 OWNWARD_BUNDLE_ID）
```

`Ownward.xcodeproj` 由 `project.yml` 生成、不进 git；改文件列表/版本号只改 `project.yml`。

## 版本

- `MARKETING_VERSION`（CFBundleShortVersionString）和 `OwnwardVersionName` 与根目录 `package.json` 的版本保持一致；`CURRENT_PROJECT_VERSION` = build `YYYYMMDDN`
  （格式与递增规则见 `docs/app-guidelines.md` §1；只有明确要求才动 X.Y.Z，发布只递增 build）。
- 版本号只改 `project.yml` 三处：`MARKETING_VERSION`、`CURRENT_PROJECT_VERSION`、`targets.Ownward.info.properties.OwnwardVersionName`；
  `Ownward/Resources/Info.plist` 是 `xcodegen generate` 按 `project.yml` 重写的产物（提交前跑一次让两边一致）。

## 发版（Alpha / Beta / Stable，用户执行；不自动发布）

`scripts/ios-release.sh` **只做最后一步**：读 `project.yml` 的 `OwnwardVersionName` 与 `CURRENT_PROJECT_VERSION`，
写 daemon 的 `data/app/ios.json`（`{ok, versionName, versionCode, notes, url?}`），手机设置页「检查更新」读 `GET /api/app/ios`
比对 build 号。它**不改**版本号 / 构建号、不签名、不归档、不上传——这些都在它前面手工做：

1. **前置（一次性）**
   - Xcode 26 + iOS 平台：`xcodebuild -downloadPlatform iOS`（本机没装 iOS 模拟器运行时，`./build.sh` / `--test` 找不到 destination）。
   - `brew install xcodegen`。
   - 签名：`cp Signing.xcconfig.example Signing.xcconfig`，填入你的 `DEVELOPMENT_TEAM`；若使用个人或外部开发者账号装真机，同时在 `Signing.xcconfig` 中取消注释并设置唯一的 `OWNWARD_BUNDLE_ID = com.yourname.ownward`（`project.yml` 将 `PRODUCT_BUNDLE_IDENTIFIER` 绑定到 `$(OWNWARD_BUNDLE_ID)`，`Signing.xcconfig` 已在 `clients/ios/.gitignore` 中忽略，不进仓库；`./build.sh` 发现缺失时会自动复制一份空模板供模拟器直接使用）。
   - 若发布官方 TestFlight：App Store Connect 上需有对应 Bundle ID（官方为 `ai.ownward.app`）。
2. **改号**（`project.yml`）：`CURRENT_PROJECT_VERSION` 改成今天的 `YYYYMMDDN`（当天第 N 次发布，`N` 从 1 起）；
   `OwnwardVersionName` 按通道写 `X.Y.Z-alpha.YYYYMMDD` / `X.Y.Z-beta.YYYYMMDD` / `X.Y.Z`；`MARKETING_VERSION` 只写纯数字 `X.Y.Z`。
   然后 `xcodegen generate`（同步 Info.plist），提交 `chore(release): …`。Stable 之前必须已有对应的 beta tag。
3. **验证**：`./build.sh --test`（模拟器全量单测，含 `LangCoverageTests` 词典覆盖）；根目录 `./verify.sh` 全绿。
4. **归档上传**（要签名）：`./build.sh --open` → Xcode 选 Any iOS Device → Product › Archive → Distribute App › TestFlight
   （或命令行 `xcodebuild -project Ownward.xcodeproj -scheme Ownward -configuration Release -destination 'generic/platform=iOS' -archivePath build/Ownward.xcarchive archive`，再 `xcodebuild -exportArchive` 配一份 ExportOptions.plist）。
5. **登记**：在跑 daemon 的机器上 `scripts/ios-release.sh "发布说明" "<TestFlight 公开链接>"`
   （说明可从 `clients/ios/RELEASE_NOTES.zh.md` / `RELEASE_NOTES.en.md` 取）。手机上「设置 › 检查更新」应弹出新版本，「立即更新」打开这个链接。

## 结构

```
Ownward/App        入口（onOpenURL → 深链）+ 三 tab 壳（每 tab 一条 NavigationStack；返回有触感）+ 侧边栏路由
Ownward/Core       Lang（tr(中文, English) + 设置页语言：跟随系统 / 中文 / English）/ Models（@Defaulted 缺省解码）/ OwnwardClient（Bearer、NDJSON 流）/ Keychain 配置 /
                   轮询 / 触感 / 图片编码
Ownward/UI         色板排版 / Markdown 解析+渲染 / 打字机流式文本 / 玻璃 composer / 权限卡 /
                   Feed（工具调用折叠规则）/ Split（主对话 / 过程分轮）/ Slash（斜杠补全规则）/ Sidebar（抽屉）/
                   AppLink（Route + ownward:// 解析）/ DecisionModel（审批卡、胶囊条一键批准）/ WorkModel / ConclusionModel /
                   AssistantModel（主助手分块、ask_user 卡等你回答、「了解情况」挂哪块 / 状态字 / 计时）/ AskModel（ask_user 卡预选 / 开关 / 提交）/ NewModel（＋ 新建的联系人）/ TodayModel（今日：N 件待办、预制草稿怎么发）/
                   SourcesModel（通知流筛选、飞书会话分组）
Ownward/Features   Setup / Today（今日 + 方案论证 + 例行审稿）/ Sources（通知流 + 飞书只读）/ Agent(「工作」三列 + 任务列表 + 一件事页（结论 / 对话 / 过程）+ 派任务 + 旁观接管) /
                   New(＋ 新建 sheet + 草稿态) / Assistant(主助手页) / Approvals(胶囊条 + 面板) / Chat(列表+对话) / Settings /
                   Verticals（侧边栏「扩展」→ 内嵌 WKWebView 打开扩展页面，规则在 Core/Verticals.swift）
OwnwardTests       Swift Testing 单测（共享表一律 `@Suite(.lang(.zh))` 钉中文，见 LangTrait.swift）；
                   LangCoverageTests = 英文词典覆盖（白名单 LangAllowlist.txt 只许减）+ 动画必须走 Motion.swift
```

纯逻辑单独成文件/成函数（`Feed.swift` / `Split.swift` / `Slash.swift` / `DecisionModel.swift` / `WorkModel.swift` /
`AppLink.swift` / `AssistantModel.swift` / `AskModel.swift` / `NewModel.swift` / `ConclusionModel.swift` / `TodayModel.swift` / `SourcesModel.swift`，以及 `selectChatProvider` /
`DirPickerNav` / `handoffBlockReason`）是刻意的：这些是**多端必须同口径**的规则
（web / android / ios），各写各的迟早漂成几种行为，所以都不碰 SwiftUI，
且有与 android 逐条配对的单测。

## 调试直达（DEBUG only，截图/自动化用；Release 不编译）

```bash
xcrun simctl launch <dev> ai.ownward.app \
  -ownward.baseURL http://127.0.0.1:4519 \   # 免去手填设置页
  -ownward.debugTab work \                   # work | today | chat（老写法 agent / inbox 也认）
  -ownward.debugRoute "task:<id>" \          # settings | newchat | dispatch | roles | assistant | today | sources | role:<roleId> | chat:<id> | task:<id> |
                                             # observe:<ccId> | vertical:<href> | 任意 ownward:// 深链（和 onOpenURL 同一个 parseAppLink，
                                             # 同一套 linkPlacement 落位：设置 / 来源 / 扩展在今日栈，对话在对话 tab，其余在工作 tab）
  -ownward.debugDrawer 1 \                   # 开着侧边栏启动（抽屉没有 URL 入口）
  -ownward.debugInput "/c" \                 # 预填会话输入框（模拟器没法脚本化打字）
  -ownward.debugRoutineDraft weekly \        # 今日页启动即打开该例行的审稿页并聚焦编辑区（看键盘避让）
  -ownward.debugViewer 0 \                   # 会话页里第一组消息图片自动全屏打开第 n 张（看图查看器，UI/ImageViewer.swift）
  -ownward.debugZoom 2.5                     # ……加载完直接放大到该倍数（以中心为锚）
```

深链（Release 也有）：`xcrun simctl openurl booted "ownward://item/<id>%232?view=conclusion"`，格式以 `src/app-links.ts` 为准：
`ownward://item/<id>?view=chat|conclusion|process`、`ownward://decision/<taskId%3ArequestId>`、`ownward://today`。
还没配服务器时先进设置页，配完再跳。

## 语言与无障碍（M4）

- 文案就地写 `tr("中文", "English")`；设置 › 显示 › 语言（跟随系统 / 中文 / English，存 `ownward.lang`），换了就重建视图树并回到设置页。
  V3（M1–M3）新页与外壳（tab、侧边栏、设置、胶囊条、审批卡、工作 / 一件事 / 今日 / 来源 / ＋ 新建 / 主助手）全部双语；
  V3 之前的旧页（派发表单、会话页细节、方案论证、角色页、旁观页、对话页……）还在白名单里，英文界面上仍是中文，翻一条删一条。
  服务端下发的文本（reason、结论、标题）照原样显示，不翻。
- Dynamic Type：`Font.ow*` 挂系统文字样式，默认字号下与原磅值相等。辅助功能字号（AX1–AX5）下胶囊条变圆角卡两段竖排、
  审批卡「允许 / 拒绝」放不下就竖排（ViewThatFits）、今日行动卡头行与操作竖排、工作行 / 一件事头部放宽行数；头像圆封顶 xLarge。
- VoiceOver：工作行合成一句「标题 · 谁 · 状态」（`workRowAccessibilityLabel`，时间放 value）；胶囊条 label「等你处理」+ value「N 个等你，最早的：…」；
  审批卡「记住多久」是一组单选（选中带 isSelected，禁用的读原因），「允许 / 拒绝」的 hint 说清记住多宽 / 理由会不会告诉 agent。
- 减弱动态效果：动画只许走 `UI/Motion.swift`（`withOWAnimation` / `owAnimation` / `presentOW`），开着时列表增删、高亮、抽屉、sheet 都不动画；
  `LangCoverageTests.动画都走减弱动态的入口` 盯着没人直接写 `withAnimation` / `.animation(`。

## 与 Android 的差异点

- 聊天 delta 走自适应打字机（落后越多越快），codex 一次整段也能连续吐字；Android 是整段跳变。
- 触感：发送/返回/完成/新待决/错误；Android 无。
- 更新检查读 `/api/app/ios`（Android 是 `/api/app/android` + APK 自更新）；iOS 只能跳转安装页。
- **抽屉只能点 ☰ 拉出，不做左滑边缘手势**：左边缘是系统返回手势的地盘，抢过来会把 NavigationStack
  的滑动返回废掉。详情页的 ☰ 挨在系统返回键右边（Android 是拿 ☰ 替掉返回键，iOS 那颗得留着跟滑动返回配对）。
- **列表搜索走原生 `.searchable`**（下拉露出搜索栏），Android 是点顶栏放大镜原位替换标题；
  抽屉里没有 NavigationStack，仍用自绘的 `SearchField` 药丸。过滤口径三处共用 `searchHit`，
  同一个关键字结果一致——统一的是口径，不是呈现。
- 长按复制走 `.contextMenu`（iOS 标准长按菜单），Android 是 `combinedClickable` + 震动 + Toast。
- 撤回排队消息失败时用自绘的 Toast 浮条，Android 用 Snackbar；两边都不能挂在错误横幅上——
  会话页 2.5s 一轮轮询，refresh 成功就把 error 清空，挂上去的提示活不过一次轮询。

## 踩过的坑

- ⚠️ **Swift 的 `"abc".contains("")` 返回 `false`**（走 `range(of:)`），而 Kotlin 的 `contains`、
  JS 的 `includes` 都返回 `true`。斜杠补全照抄那两端的写法，结果是「打完 `/` 一条候选都不弹」。
  `Slash.matches` 里显式挡了空查询，`SlashTests` 有用例钉着。
- `/api/cc/session` 的成功体**不带 `ok` 键**（只有失败时才写 `ok:false`）。Swift 的 `@Defaulted var ok: Bool`
  会落 `false`，于是每一页都被判成读取失败、旁观页永远空白。`CcPage` 用 `Bool?` + `isOK { ok ?? true }`。
