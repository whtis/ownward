# iOS / Android 会话默认 Fast 开关

## 需求与范围

延续 Web 会话主界面直接切换 Fast 的交互，给 iOS、Android 原生客户端补上同等入口。无需进入设置或打开设置弹窗。此次仅改原生客户端和说明文档，不改服务端配置定义、Runner 参数传递或客户端版本号。

开关位于输入区模型旁，覆盖主助手、新会话、角色聊天与 Codex 任务。文案为「默认 Fast」，开启显示强调色与勾号，关闭显示中性色。iOS 使用原生 Toggle，触控高度至少 44pt；Android 使用 Switch 语义，触控高度至少 48dp。两端提供开关状态、未知状态与保存中状态的辅助功能描述。

## 配置与请求链路

- 读取 `/api/providers/catalog` 的真实默认档位及目标模型 Fast 能力，加载前和能力未确认时不能开启；已经开启时可以关闭。
- 点击后读取 `/api/settings/effective`，带 `sourceDigest` 向 `/api/config` 提交唯一补丁 `/providers/codex/serviceTier`。开启写 `priority`，关闭明确写 `default`，不会用 `auto` 假装关闭 CLI Fast。
- 返回快照或回读配置确认成功后才改变显示值。冲突和错误不自动重放；保留真实状态并提示错误。旧目录回包不能覆盖新保存结果。
- 每个连接对象共享一份状态，跨页面同步；更换服务器或凭证使用新状态，关闭连接取消旧请求。回前台重新读取；Android 前台另每 60 秒刷新。
- 保存期间阻止重复点击，以及 Codex／默认引擎尚未确定的发送、回答、重发和分叉首句。已知其他引擎不受影响。Android 保存由连接生命周期持有，离开页面后仍完成确认，失败提示保留给后续页面。
- 保持原有作用范围：这是所连接服务器的全局「新会话／分叉首轮」默认值。已有线程续聊保留自己的档位；不把默认值冒充已有线程的真实状态。与 Web 设置入口共用持久化配置。

## 修改位置

- Android：`data/CodexFastStore.kt`、`data/OwnwardClient.kt`、`ui/CodexFastButton.kt` 与新会话、主助手、角色、任务输入区。
- iOS：`Core/CodexFast.swift`、`Features/Engine/CodexFastButton.swift` 与上述输入区及实际发送入口。
- 两端 README、能力表与配置手册同步说明。

## 验证

- 根目录 `./verify.sh`：PASS；3,364 个测试通过，根与 Web 类型检查、构建预算、静态路由与 API 探活通过，daemon 冷启动 260ms。
- iOS `clients/ios/build.sh --test`：321 tests / 40 suites 全通过，含新增 7 个 Fast 测试；模拟器 Debug App 构建成功。
- Android 在 `clients/android/` 执行 `ANDROID_HOME="$HOME/Library/Android/sdk" ./gradlew :app:testReleaseUnitTest :app:assembleDebug --console=plain`：328 tests / 42 suites 全通过，含新增 13 个 Fast 测试；Debug APK 构建成功。
- 独立跨端评审通过。已修复评审发现的发送旁路、切页取消保存、关闭连接竞态和失败提示丢失；复核配置作用范围、连接隔离、迟到回包和辅助功能状态。
- 测试涵盖真实 HTTP 单字段补丁、CLI Fast 显式关闭、未知能力、冲突不重试、快照确认、连点及发送锁、迟到读取、切页和连接关闭。
- iOS 专用 iPhone 17e 模拟器、隔离 HTTP fixture：主助手、新草稿和已有 Codex 任务 3 项 XCTest UI 布局测试通过。开关均能识别为 Switch / Off、点击区域约 106.7×44pt；已目检英文长模型名和键盘展开时的布局，模型、Fast、额度与发送入口可见。
- iOS 实际点击开启／关闭分别只发一次 `priority/default` 单字段补丁；503 失败保持关闭，保存期间 Fast 与发送按钮不可用。模拟器同时覆盖浅色、深色显示。
- Android API 36 模拟器、同一隔离 fixture：6 项 UI 检查通过。实际点击开启／关闭各只发一次单字段配置补丁，`checked` 随真实结果 `false → true → false`；503 失败保留关闭状态并显示错误；保存中连点不重复写入、禁发但保留草稿、确认后恢复发送；409 冲突保留真实状态且不重试；任务页立即共享状态。已目检强调色、勾号、关闭态及失败提示，触控高度约 48dp。

## 交付边界

手机浏览器使用 Web 版本；已经安装的原生 App 需要安装包含本提交的新构建才能出现开关。`stage --ship` 更新服务端和 Web，不会自动替换手机 App。本次未更新版本号、签名发布、TestFlight 或 APK 更新元数据，也未操作真实手机。

未验证真实付费 Codex 调用、实际调度速度或计费，未验证 Runner 配置监听约 80ms 窗口内的跨进程即时生效保证。未进行真机 VoiceOver／TalkBack 和辅助功能极大字号实操。
