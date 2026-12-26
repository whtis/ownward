# 同时交代三件事，Alma 和 Ownward 各怎么跟进？

> 后续对照见[Orca、Alma 与 Ownward 三方比较](orca-comparison-2026-12-26.md)。该文包含本次调研之后交付的父会话作答、移动端接手、协作摘要与派发队列，下文保留调研时的版本快照。

调研于 2026 年 12 月 25 日，12 月 26 日 11:30（北京时间）复核版本。本文对照的是个人使用场景。Alma 依据官方文档、源码和发布记录，Ownward 另核对了本机生产构建和相关测试。下文的操作路径是按实现推演的，未安装或实跑 Alma 与 herdr。

## 先看怎么选

- **选 Alma**，如果你常在一个对话里连续交代事情，想让助手整理进度，或在多台电脑上并行跑编程任务，离开工位后还想从手机接手。它可以直连模型，配合 herdr 后还能把不同机器的编程终端显示成可回复的对话。[官方功能目录](https://alma.now/docs/) · [herdr 使用指南](https://alma.now/docs/features/herdr)
- **选 Ownward**，如果你长期维护一批项目，最关心哪件事还在等你、上次由谁处理、做过什么决定、这次验证了什么。项目 Owner、独立会话、Markdown 项目记录和飞书审批能沿用同一套工作习惯。[项目角色](../src/role-auto.ts) · [项目知识](../src/project-knowledge.ts) · [飞书互动卡](../src/lark-cards.ts)
- **日常任务重叠度高。** 四个常用动作都能完成，包括并行交办、找到等自己答复的任务、回到原任务追问和取回结果。两边也都有角色协作、跨会话记忆、排班和手机入口。

最容易误判的是两边都叫「今日」。**Alma Today 按日期回答“助手替我跑了什么”，Ownward 会话看板按事项回答“还有什么没处理”。** 一件昨晚启动、今天还等你选方案的事，在 Alma 可以从运行记录或相应的待答入口找，在 Ownward 则直接留在「需要你」。Alma 的 Boards 又是第三种用途，负责给编程任务排队开工。[Today 实现](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/desktop-native/internal/app/td_today.go#L15-L21) · [Boards 规则](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/docs/board.md#L1-L45) · [Ownward 看板规则](../web/src/today/board-model.ts)

**对 Ownward 的建议是保留独立会话，把多任务的答复和汇总做得更方便。** 固定一个主对话有利于随口交办，但用户仍要知道补充要求落在哪个任务里。Alma Lead 的做法值得借鉴。留在协调页面，就能看清哪个子任务在问什么，直接回答，再看后续进展。[Lead 面板发布记录](https://github.com/yetone/alma-releases/releases/tag/v0.4.3024) · [综合汇报发布记录](https://github.com/yetone/alma-releases/releases/tag/v0.4.3019)

## 从下午交办到次日追问

假设同时交代三件事。A 是修登录弹窗，B 是对比两个存储方案，C 是查昨晚构建失败的原因。离开电脑后，A 要你确认兼容范围，B 已出报告，C 还在跑。第二天你要补一句“只改桌面端”，再找回报告。

| 你要做的事 | Alma | Ownward 内部 Web |
| --- | --- | --- |
| 同时交办 A、B、C | 可以在 Personal 主对话连续交代。普通研究可派到后台工作线程，项目编码优先发到 herdr 对话。若三件事同属一个目标，可开 Lead 统一协调。 | 无关事项各点一次「新建会话」。如果整个话题只派出一个任务，等编排结束且没有未决请求时，当前页会打开执行会话。一事派给多人时保留协调会话和子任务。 |
| 在手机上找到 A | Personal 后台请求可在主对话看到。编程任务看 herdr 的 Needs input，Lead 下的任务看面板。Today 优先列出需要关注的后台运行。 | 移动 Web 进「今日 → 会话看板 → 需要你」。桌面也能用侧栏「待处理」。看板把异常单列，排查失败时还要看「异常」。原生 App 用「事项」找待处理。 |
| 告诉 A “只改桌面端” | 若是 Lead 支持的提问，可在面板直接答。若是额外要求，打开对应对话或把补充发给原运行。Personal 有按运行 ID 追加的命令，能避免重新派工。 | 从看板打开 A，在原请求上作答，额外要求接着发给 A。多派发时要区分给具体执行者的要求和给协调者的总目标。返回看板会恢复原筛选和位置。 |
| 取回 B，确认 C 还在跑 | Personal 完成后把结论和工作线程链接带回来。Today 可按日期回看，Lead 可把同一目标的待答、完成和进行中合为一条更新。 | 看「新结果」打开 B，回「进行中」看 C。仅浏览看板不会写入已读。看过 B 后可从「最近看过」或搜索找回，想持续跟进可置顶。看过 A 的消息不会替你回答。 |

这里有两个容易影响选择的细节。

1. **Alma 的几个入口各有范围。** Today 列出例行任务、派发、入站分流和相关跟进，支持今天、昨天、更早，静默运行可以折叠。Lead 汇总它管理的线程，不能据此推断它会汇总所有无关对话。herdr 的任务可以选择合并进 Alma 侧栏，源码默认关闭。[Personal 工作规则](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/electron/skills/bundled/personal-agent/SKILL.md#L12-L48) · [Today 日期与分组](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/desktop-native/internal/app/td_today.go#L81-L92) · [侧栏合并](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/desktop-native/internal/app/hds_merge.go#L3-L30) · [后台审批卡](https://github.com/yetone/alma-releases/releases/tag/v0.4.2931)
2. **Ownward 的看板有筛选边界。** 它合并工作项和待决请求，避免把父会话的纯转述再算一次结果。跨日运行、待处理和置顶不按今天零点截断。普通自动例行默认隐藏，PR 另列，历史仍受服务端窗口限制。能定位的请求回原会话，旧请求无法确定归属时才在看板原地显示答复区。[看板界面](../web/src/today/SessionBoard.tsx) · [跨日及去重测试](../web/src/today/board-model.test.ts) · [返回位置测试](../web/src/today/board-dom-smoke.test.ts)

### 回到之前的“主对话和会话要看两遍”

Alma 可以把 Personal 主对话显示成侧栏顶部的一张卡片，在标题栏切换 Chat 和 Today。这个设计接近 12 月 22 日讨论的“把主对话置顶”。它方便连续交办，但今天的运行列表和具体工作线程仍然分开。Ownward 最终采用了另一种安排，实际界面取决于使用的客户端。

| 使用入口 | 当前能看到什么 | 对重复查看的影响 |
| --- | --- | --- |
| 内部桌面 Web、移动 Web | 「今日」已有总览、会话看板、定时排期。新话题独立，单派发就地交接，多派发保留父子关系。 | 单派发可以沿执行会话聊到底。多派发时，父级能提示子任务有事，通常还要进子会话处理。 |
| 内部原生 iOS、Android | 「会话、事项、今日、更多」仍分开。会话列表折叠部分已派发内容，独立新进展仍可找到。 | 在手机上找聊天和找待处理仍有两条路径。原生端与手机浏览器体验不同。 |
| 公开版 v4.11.0 的 Web | 主对话仍是事卡墙，今日主要是总览和定时排期。 | 旧版截图或公开仓的代码不能用来判断本机新版是否已合并看板。 |

核对入口包括[内部 Web 导航规范](../web/DESIGN.md)、[交接条件](../web/src/assistant/handoff.ts)、[今日页](../web/src/today/TodayPage.tsx)、[iOS 导航](../clients/ios/Ownward/App/RootView.swift)、[Android 导航](../clients/android/app/src/main/kotlin/ai/ownward/app/MainActivity.kt)、[移动端归并规则](mobile-chats.md)，以及公开标签中的[主对话](https://github.com/whtis/ownward/blob/v4.11.0/web/src/assistant/AssistantView.tsx)和[今日页](https://github.com/whtis/ownward/blob/v4.11.0/web/src/today/TodayPage.tsx)。

**现在就可以少看一遍。** 桌面要比较 A、B、C 的整体进度，在侧栏点「多选」，选中至少两个会话后点「一起问阿柴」（名称随主助手设置变化）。它仅复制选中会话的可见摘要，生成一份请助手比较进展和优先级的草稿。检查后再发。这个办法适合临时跨项目比较，草稿不会随着后续进展自动更新。[多选与草稿实现](../web/src/work/SidebarMatters.tsx#L571-L588)

## Alma 自带什么，herdr 负责什么

[Alma 官方指南](https://alma.now/docs/features/herdr)把 herdr 定义为承载编程 Agent 的运行时。在 Alma 里看到某个界面，不代表单装 Alma 就能启动对应的任务。反过来，不用 herdr 也能使用 Alma 的许多协作功能。

| 用途 | Alma 负责的部分 | herdr 的作用 |
| --- | --- | --- |
| 模型对话、记忆、个人助理 | 连接模型、调用工具、派发普通工作线程、安排例行任务、收回结论。也有独立的 [ACP 启动路径](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/electron/acp-launch.ts)。 | 这些路径本身不以 herdr 为前提。Personal 的[内置规则](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/electron/skills/bundled/personal-agent/SKILL.md#L19-L33)建议项目编码优先派往 herdr，不可用时由助理自己处理。 |
| 阅读和接管编程终端 | 解析支持的会话记录，显示进度、工具调用、待答状态，提供聊天和 Screen 两种视图。 | 终端窗格和其中的进程由 [herdr](https://herdr.dev/) 持有。Alma 可以[安装和启动 Herdr Core](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/electron/herdr/core-setup.ts#L9-L29)，无需一直开着 Herdr 桌面应用。关掉客户端后，执行主机仍须可用。 |
| [Boards](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/docs/board.md#L12-L49) | 管理卡片、排队、并发、验收与追问。自动运行可关闭，开启后从待办补足空位。 | 开工的卡片需要 herdr 对话。正在等待用户的卡仍在进行列，可能占用并发名额。执行停止后进入待验收，追问可回到进行中。 |
| [Lead](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/docs/lead.md#L1-L35) 与 [Legion](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/docs/legion.md#L1-L16) | Lead 管一个目标的多个线程，Legion 保存可复用的小队、分工和验收命令。 | 普通 Alma 线程可由 Lead 调度。小队成员可选择 Alma，也可选择由 herdr 托管的本机或远端编程工具。[Swarm](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/docs/swarm.md#L1-L12) 则让多个 herdr 对话在共享看板上协作。 |
| 手机接手 | [手机配对、主机连接和中继](https://alma.now/docs/guide/mobile)属于 Alma 的远程访问能力。 | 手机查看普通 Alma 对话无需 herdr，接手 herdr 任务时由执行主机继续托管进程。 |

Ownward 采用另一条运行路径。daemon 接收事件和调度，Kernel 管会话、请求和决定，独立 Runner 通过适配器驱动 CLI 并记录执行事件。daemon 重启时 Runner 可以继续工作。两边都能让任务离开当前页面运行，差别在于 Alma 配合 herdr 还能切回真实终端，Ownward 更强调把执行轮次、审批与结果关联起来。[Ownward 架构](../ARCHITECTURE.md) · [Runner 日志](../src/runner/durable-journal.ts) · [审批服务](../src/kernel/approval/service.ts)

**接管的含义也有区别。** 两边都可以用 Claude Code、Codex、Antigravity 和 pi。Ownward 另有 CodeBuddy，pi 需主动开启。[公开版引擎矩阵](https://github.com/whtis/ownward/blob/v4.11.0/README.zh-CN.md#L69-L78)列出了不同能力。Ownward 可以旁观外部 CLI 会话，符合条件时在空闲后接管输入，可在同一事项中切换引擎继续工作。内部版能旁观和归档 Antigravity App 会话，尚不能接管这类会话继续对话。接管会话输入与看到运行中终端的完整画面是两种能力。[接管条件](../src/kernel/sessions/dev-adopt-capability.ts) · [Antigravity 边界](../src/agy-sessions.ts)

## 长期使用时的差别

| 场景 | Alma | Ownward |
| --- | --- | --- |
| 固定分工与临时协作 | [多 Bot 与 Rooms](https://github.com/yetone/alma-releases/releases/tag/v0.4.2790) 可以长期分工。Bot 有自己的[记忆和例行任务](https://github.com/yetone/alma-releases/releases/tag/v0.4.2875)。工程上可用 Lead 统筹或复用小队。 | 首次给仓库派工时可建立项目 Owner，非仓库工作可由领域角色处理。同一范围内可委派和独立评审。协作室已有实现，[默认关闭](../config.default.json)。[协作流程](collaboration-workflow.md) |
| 下个月再问上次的决定 | [语义检索](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/website/docs-src/features/memory.md)结合[项目加权](https://github.com/yetone/alma-releases/releases/tag/v0.4.2962)，其他项目的记忆可以降权并标来源。另有[夜间整合](https://github.com/yetone/alma-releases/releases/tag/v0.4.2988)。 | 项目现状、人工决策、运维与日志分文件保存。[按任务选取记忆](../src/memory-select.ts)，启用分流后 work 和 private [分目录管理](../src/paths.ts)。内部版[分级处理候选](../src/memory-triage.ts)，默认撤销期 14 天，冲突和长期原则等留给人确认。 |
| 每周巡检和跟进失败 | Personal 能跑例行任务、处理外部入站消息。Lead 模式下可把失败的 CI 交回原线程，受设置、失败时间和重试次数限制。[处理规则](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/docs/lead.md#L135-L163) | [Shift](../src/shift/service.ts) 支持单次、间隔、日历规则和指定日期，有补跑和连续出错暂停机制。飞书接通后可处理提问、审批和交付放行。[调度参数](../src/shift/schedule.ts) · [飞书卡片](../src/lark-cards.ts) |
| 验收与送出结果 | Lead 要求线程说明检查了什么。Boards 将执行结束和验收分开，方便退回重做。 | 可根据[验证命令和退出状态](../src/verify-commands.ts)区分通过、失败和无法判断。需要人工确认的动作独立处理，外部阅读可用[凭码分享](configuration.md)。不同引擎支持的审批能力有差异。 |
| 离开电脑后 | 可扫码配对，访问多个已连接主机。herdr 对话还可设为 Later，到期再出现，状态[跨桌面、iOS、Android 同步](https://github.com/yetone/alma-releases/releases/tag/v0.4.3062)。 | 手机可用 Web 或原生 App，也能从飞书处理支持的请求。外网访问按[远程接入指南](remote-access.md)配置加密入口和鉴权。 |

项目加权和目录分流解决的问题不同。前者帮助找到可能相关的旧材料，后者限定去哪个范围取材。没有用同一批历史任务做检索评测，无法判断谁的召回率更高。同样，Alma [闲置会话休眠的测量](https://github.com/yetone/alma-releases/releases/tag/v0.4.3049)来自其自身环境，不能据此给两者的内存或速度排名。

## 最值得验证的改动

下表保留调研时的建议，优先级按是否能减少“同一件事来回看”排列。后续实现见[跨端接手与父会话作答](mobile-chats.md)和[看板派发队列](configuration.md#看板派发队列)。下文版本对照仍以调研时点为准。

| 顺序 | 小范围验证方式 | 怎么判断有效 |
| --- | --- | --- |
| 1. 在协调会话回答子任务 | 只针对一事多派。把具体角色、问题原文和原会话链接放在父会话中，先试普通提问，复用现有请求 ID。提交前重查归属和状态，过期就刷新。涉及审批仍由用户本人明确操作。 | 准备两个子任务先后提问，比较答完两题需要切几次页面。再从手机处理其中一题，旧页面不能错答、重复提交或清掉另一题。 |
| 2. 让手机接上同一件事 | 先让原生「事项」和「今日」沿用 Web 的规则，跨日保留未决请求，点开回到对应会话，保留会话搜索。若主要从手机处理审批，这项应先做。 | 昨晚交办、今天手机回答、桌面追问。核对同一请求只出现一次，处理后两端同步，打开消息不会替人作决定。 |
| 3. 给同一目标留一条更新中的摘要 | 在父会话更新“需要你、已完成、进行中”，每项能回到执行记录。无关项目仍用现有多选草稿，避免自动汇入一条长对话。 | 用上面的 A、B、C 走一遍，检查能否一次指出谁在等待、B 的报告在哪、C 是否在跑，以及失败能否单独看见。 |
| 4. 确认有批量需求再试排队 | 先用五件独立小任务模拟，最多同时跑两件。另设待派发区，明确等人时是否占位，保留取消入口。 | 比较逐条派工与排队的操作数，检查是否重复开工、遗漏等待或让后续任务长期卡住。 |

**第一项最值得先试。** Ownward 已有父子关系、侧栏提醒、看板和请求状态，缺的是从提示直接到答案的最后一步。Alma 的 [Lead 交互](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/desktop-native/internal/app/lead_detail.go#L1-L6)会核对提问是否已变更。问题变了就拒收旧答案，由用户重新确认。其[接口说明](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/docs/lead.md#L106-L133)也明确该处理依赖 Go 服务端。Ownward 可复用[现有提交和冲突处理](../web/src/state/decisions.ts)。不应让协调者自行批准。

有一处应保留 Ownward 自己的规则。Alma 的 [Later 实现](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/desktop-native/internal/app/hds_later.go#L3-L11)会暂时将对话从「需要你」等分组移走。如果引入稍后提醒，建议只延后普通结果提醒，让待批准、待答复和异常始终可见。

## 版本和证据边界

[Alma 主仓](https://github.com/yetone/alma)与[安装包发布仓](https://github.com/yetone/alma-releases/releases)分开管理。文中引用的 Alma 功能源码文件在[0.4.3080 升版提交](https://github.com/yetone/alma/commit/fb27d4d46deeb0f17c9261faef7ef5539b6930a8)与主仓快照 `8f39e8e8` 中内容相同。安装包实际交付以发布记录为据。

| 状态 | Alma | Ownward |
| --- | --- | --- |
| 已发布或已部署 | 截至复核时点，桌面及 Linux Server 为 [v0.4.3080](https://github.com/yetone/alma-releases/releases/tag/v0.4.3080)，Android 为 [10.47](https://github.com/yetone/alma-releases/releases/tag/android-v10.47)。发布记录可确认 [Bot 协作](https://github.com/yetone/alma-releases/releases/tag/v0.4.2790)、[Boards 与 Legion 移动入口](https://github.com/yetone/alma-releases/releases/tag/v0.4.2995)、[Lead 综合汇报](https://github.com/yetone/alma-releases/releases/tag/v0.4.3019)、[面板作答](https://github.com/yetone/alma-releases/releases/tag/v0.4.3024)和 [Later 跨端同步](https://github.com/yetone/alma-releases/releases/tag/v0.4.3062)。 | 公开 [v4.11.0](https://github.com/whtis/ownward/releases/tag/v4.11.0) 于 12 月 22 日发布。调研时内部主干仍标为 4.11.0，生产接口返回的构建指纹与本机主仓计算结果一致。新版会话、看板已在内部 Web 部署。 |
| 仅仓库可确认 | [主仓快照](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/package.json) 标为 0.4.3081，当时发布仓尚未列出此版。例如 [WSL 工作区的 Agent 休眠修复](https://github.com/yetone/alma/commit/2f4c9723cda8e69c16832cb260c944ef4f18e252)在 0.4.3080 升版提交之后。桌面 [Personal 卡片开关](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/desktop-native/internal/app/sidebar_personal.go#L51-L74)及 Today 具体跳转以代码为据，未逐项验收安装包。 | 相对公开标签，独立会话、今日会话看板和记忆分级处理在内部仓可见。它们已有内部部署依据，不能算作公开版已交付。本次未找到独立的“仅合入内仓、未部署”实例。 |
| 提案或未采纳的设想 | [Rearview 二期定向征询](https://github.com/yetone/alma/blob/8f39e8e85b925b0b10a436a86bbd3e09144d72ad/docs/rearview-design.md#L44)在设计中明确标为未实现。 | 固定单一主对话是讨论过的方案。调研时今日看板、独立会话与交接及旧请求兜底已先在内部主干交付；上文建议尚未进入当时的发布范围。 |
| 未确认 | iOS 线上具体构建、托管中继服务配额，以及多机实跑时的性能与稳定性。 | 未核验用户手机具体安装包，也未确认原生端改版或下一次公开发版日期。 |

**验证范围。** 对照公开标签 `v4.11.0` 与内部代码，按[构建指纹算法](../src/runner/build-identity.ts)核对本机服务。在隔离工作区运行[单派发交接](../web/src/assistant/handoff.test.ts)、[看板数据](../web/src/today/board-model.test.ts)共 9 个单测和 1 个独立的看板 DOM 冒烟测试，全部通过。未操作真实审批、派发或外发，未改产品代码。
