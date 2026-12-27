# Ownward 桌面、iOS 与 Android 能力对照

2026-12-27 核对，改动前基线为 4.12.0 发布快照。桌面指 [macOS 壳](../clients/macos/Ownward.swift)加载的 Web 工作台。手机指原生 App，手机浏览器仍走 Web。表格按用户可操作的页面、实际请求和服务端限制核对。只有后端接口、数据模型或历史展示的功能，不计为有操作入口。以下是代码核对，未逐项完成真机实测。原生新增入口需安装包含本次改动的客户端。

## 最容易混淆的四项

| 能力 | 桌面原有入口 | iOS 原有入口 | Android 原有入口 | 本次变化 |
| --- | --- | --- | --- | --- |
| 从任务分叉 | 过程与改动 → 任务 → 分叉 | 只显示分叉历史分隔线 | 只显示分叉历史分隔线 | 两端加「会话操作 → 分叉」，Android 任务页也可分叉。三端确认时说明共用目录 |
| 看本次会话的订阅额度 | 任务抽屉。左下角展示派发默认引擎，可能与会话不同 | ⋯ → 任务详情 | 顶栏信息按钮 → 任务详情 | 输入区显示本次引擎和窗口已用比例，点开看重置和更新时间。Android 的任务详情、置顶和归档收进 ⋮ 菜单 |
| 跨引擎查看订阅额度 | 系统状态 → 运行状态 → 订阅额度 | 没有集中页 | 没有集中页 | 桌面保留集中查看。手机随会话或草稿选择查看 |
| 过去 7 天或 30 天用量 | 用量统计，可看会话、token 和按 API 价折算的费用 | 无看板 | 无看板 | 本次未增加历史统计。折算费用与实际订阅账单是两种口径 |

### 三种读数怎样区分

- **账号额度**表示当前登录账号在指定计费窗口内已用的比例。只显示上游实际返回的窗口，例如 Codex 可能仅返回周窗口。一个账号的多段会话会共享额度。
- **模型组额度**来自 AGY 当前 CLI 登录，按 Gemini 或 Claude/GPT 展示。无法识别当前型号时可展开看各组，不合并百分比。CodeBuddy、pi 暂无可显示的订阅读数。
- **上下文**表示当前会话占用的模型上下文空间。压缩上下文不会重置周额度。历史 token 及折算费用另走 `/api/stats`。

输入区在前台约每分钟查询。Claude 和 Codex 服务端缓存 60 秒，Claude 还可能使用 15 分钟内的 OMC 快照。AGY 正常缓存 5 分钟，限频后等待 15 分钟。点击详情可以核对数据时间。窗口已过重置点会撤下，查询失败或没有读数不会写成 0%。本机登录切换后仍可能短暂看到上一份缓存。

### 分叉的边界

分叉沿用引擎、对话上下文、权限和工作目录。原会话可继续工作，排队消息和审批留在原处。新会话保留最近 2,000 条可见历史，用户首次发言时才继续运行。**并行改同一个文件仍会互相影响。** 需要独立代码副本时应新建工作树任务。

后台任务需有可用原生历史。Claude 和 pi 支持，Codex 取决于 `providers.codex.fork`。主会话、无原生历史、重置中的会话、只读记录、AGY 和 CodeBuddy 不可分叉。换引擎继续同一任务可用「接力」。分叉确认仍由服务端检查目录、权限和实时状态。

## 其他工作能力

下表列出当前入口。未列为本次变化的项目均保留原有范围。

| 工作场景 | 桌面 | iOS | Android |
| --- | --- | --- | --- |
| 主助手独立话题及历史续聊 | 支持 | 支持 | 支持 |
| 指定角色新派、续聊、按目录派发 | 支持 | 支持 | 支持 |
| 查历史、定位归档和恢复单条会话 | 支持 | 支持 | 支持 |
| 置顶、已读、未读与跨日待处理 | 支持 | 支持 | 支持 |
| 选多个会话生成「一起问」草稿 | 支持 | 无入口 | 无入口 |
| 闲置会话建议与批量归档 | 支持 | 单条处理 | 单条处理 |
| 发送图片和文件、忙时排队、撤回和中断 | 支持 | 支持 | 支持 |
| 会话调整模型、思考深度及跨引擎接力 | 支持，受引擎能力限制 | 支持 | 支持 |
| 释放和接管输入权 | 支持 | 支持 | 支持 |
| 查看过程、按轮看改动、引用代码 | 支持，还可按主干对照及行内评审 | 本次任务或最近一轮，可引用行或块 | 本次任务或最近一轮，可引用行或块 |
| 点选多条消息生成分享图片 | 支持 | 正文下方「分享」→ 调整 → 预览 → 系统分享 | 同 iOS，Android 14 及以上支持系统截屏回调唤起预览 |
| 选字与复制整条消息 | 支持 | 长按正文选字，点「复制」保留 Markdown | 同 iOS |
| 查看外部会话并接管 | 支持 | 支持 | 支持 |
| 从旁观页面手动收割外部会话 | 支持 | 无入口 | 无入口 |
| 审批、回答问题、切换审批档位 | 支持 | 支持 | 支持 |
| 查看与撤销记住的授权 | 支持单条和批量撤销 | 任务内查看 | 任务内可单条撤销 |
| 会话中追加可写目录、切 Codex 沙箱 | 支持，受权限限制 | 无同等入口 | 无同等入口 |
| 任务内退订 PR、查看飞行记录 | 支持 | 无同等入口 | 无同等入口 |
| 父会话直接处理子任务请求 | 协作进展内可答 | 从具体任务或审批入口处理 | 从具体任务或审批入口处理 |
| 批量派发队列、协作室管理 | 有管理页，协作室需开启实验功能 | 可接手已派任务 | 可接手已派任务 |
| 角色记忆候选、插件和服务端配置 | 可管理，保留人工审批 | 无完整管理页 | 无完整管理页 |
| 定时任务 | 可编辑计划、查看和运行 | 查看生效计划、运行记录及立即运行 | 查看生效计划、运行记录及立即运行 |
| 本周目标 | 查看、勾选和确认草稿 | 查看和勾选 | 查看进度 |
| 笔记检索和编辑 | 支持，另有新建、随手记与反向链接 | 支持检索和编辑 | 支持检索和编辑 |
| 资料库与已有分享管理 | 支持 | 支持 | 支持 |
| 飞书消息 | 已启用时可查看、手动回复 | 只读 | 只读 |
| 主机和操作方式 | 本机工作台、多栏与键盘快捷键 | 原生服务器连接、触控和全局审批 | 原生服务器连接、触控和全局审批 |

## 如何复核

- 桌面会话可从[任务抽屉](../web/src/work/Drawer.tsx)、[输入框](../web/src/work/Composer.tsx)、[侧栏](../web/src/work/SidebarMatters.tsx)、[旁观](../web/src/observe/ObserveView.tsx)和[任务扩展操作](../web/src/work/gaps.tsx)逐项检查。另见[订阅额度](../web/src/settings/StatusSection.tsx)、[历史用量](../web/src/settings/UsageSection.tsx)和[授权规则](../web/src/settings/ApprovalsSection.tsx)。
- iOS 从[任务详情](../clients/ios/Ownward/Features/Agent/TaskDetailView.swift)、[过程与改动](../clients/ios/Ownward/Features/Agent/SessionSheets.swift)、[额度](../clients/ios/Ownward/Features/Engine/ComposerQuota.swift)和[今日](../clients/ios/Ownward/Features/Today/TodayView.swift)进入。Android 对应[任务详情](../clients/android/app/src/main/kotlin/ai/ownward/app/ui/TaskDetailScreen.kt)、[过程与改动](../clients/android/app/src/main/kotlin/ai/ownward/app/ui/SessionSheets.kt)、[额度](../clients/android/app/src/main/kotlin/ai/ownward/app/ui/ComposerQuota.kt)和[今日](../clients/android/app/src/main/kotlin/ai/ownward/app/ui/TodayScreen.kt)。
- [网关](../src/gateway/routes.ts)的 `GET /api/dev/messages` 提供绑定引擎和可选的 `forkUnavailableReason`、`quotaUnavailable`。[分叉](../src/kernel/sessions/service.ts)复用 `POST /api/dev/fork`。只在返回新的 `task.id` 后跳转，不自动发送消息。
- 新话题参考 `/api/state` 的 `assistantEngine`，旧话题参考 `/api/assistant?threadId=…` 的 `replyEngine`。新派优先手选、全局指定，再用角色的 `draftEngine`。服务端预览只用于显示。Codex 的 `nonDefaultAccount` 表示[额度来源](../src/provider-usage.ts)使用非默认目录，只有目录匹配的已有会话可以在输入区显示该读数。
