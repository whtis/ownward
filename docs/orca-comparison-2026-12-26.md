# 并行交办之后，Orca、Alma 和 Ownward 怎么接手？

2026 年 12 月 26 日 · 接续[上次 Alma 对比](alma-comparison-2026-12-25.md)。本文的 Ownward 基线已包含父会话作答、动态协作摘要、移动端接手和派发队列。文末的 P0–P2 是本次调研提出的新建议。

## 先选自己最常做的事

| 你的主要工作 | 优先考虑 | 为什么 |
| --- | --- | --- |
| 同时看几个分支，改页面，逐行审代码，再让原作者改一轮 | **[Orca](https://orca.dev/docs)** | 一个工作区里能对照终端、对话、改动和浏览器。可以把具体行或页面元素连同意见一起发回去。 |
| 让一个助手统一接收研究、例行工作和多机器上的编程任务 | **[Alma + herdr](https://alma.now/docs/features/herdr)** | Personal 管交办和回报，Lead 汇总多个执行线程，Boards 管编程卡片的开工和验收。 |
| 多个项目有固定负责人，常在桌面、手机和飞书之间审批、追问、查旧决定 | **[Ownward](../ARCHITECTURE.md)** | 会话按事情分，项目记忆按角色和范围延续。你可以留在协调会话答子任务，也可以从跨日看板回到执行记录。 |

**我的建议是继续用 Ownward 做日常入口。** 这轮更值得补的是两件事。第一，执行者暂时停下时，告诉你在等谁、谁会再跟进。第二，你看完三处改动后，能一次把意见交回去，下一轮知道哪几处还要复验。Orca 在这两个环节都有可借鉴的具体做法。

## 同时交代三件事，第二天怎么找回来

沿用上次的例子。A 修登录弹窗，卡在「兼容到哪个版本」。B 比较两个存储方案，报告已出。C 查构建失败，已经提交修复，正等 CI 重跑。你在手机上只想回 A 一句“只改桌面端”，第二天再验收。

| 动作 | Orca | Alma + herdr | Ownward 内部版 |
| --- | --- | --- | --- |
| 交办 | A、C 各开一个工作区，B 单开 Bot 对话。同一目标下要明确依赖和负责人，可用编排命令组织任务。 | 在 Personal 交办，普通研究分到工作线程，编程用 herdr。围绕同一目标可交给 Lead。 | 无关事项各自新建，或用 Web 队列批量开工。同一目标交给主助手，单派进入执行会话，多派保留协调会话。 |
| 手机上答 A | 在 Agents 找到对应主机和工作区。支持的会话在聊天里回答，也能切到终端看原始提示。Bot 向主人发起的决定另有 Needs you。 | Lead 面板可答线程提问、工具审批及支持的终端选项。普通补充要求发给原线程。 | Web 父会话可直接答归属明确的子请求。原生端从看板或审批入口处理。额外指令发到 A 的会话。 |
| 找回 B | 默认 Agents 动态流有最近回复预览，点回原窗格。Bot 工作看对应事项和原对话。只有落在工作区的文件才去文件树找。 | 从 Personal 的 Today 按日期找运行，点回输出位置。同一 Lead 下也可从汇报和线程详情找。 | 从「新结果」或父会话的「已回报」打开 B。若已读，查「最近看过」或搜索原会话。 |
| 确认 C 用不用管 | 如果执行者已经停下，Bot 事项可标 Waiting，写明在等哪次构建。若还有执行者在排查，应继续显示 In progress。 | Lead 可区分 PR 待审、等合并、已收尾、CI 失败。Boards 上的 Review 表示待验收。 | PR 详情能显示「检查进行中」「等别人」等状态。会话看板的分类还不能直接回答 C 是在跑代码还是只等外部结果。 |

这里的关键是 **A 需要你，B 需要阅读，C 需要有人跟进**。如果 C 的 CI 失败且需要你决定是否回退，它才应当带着具体问题回到「需要你」。如果执行者还在改代码，则继续显示工作进展。

建议让 C 的摘要直接说明下一步。例如「构建 #482 正在重跑 · 12:20 已检查 · 完成后更新本会话」，点构建号可看原始记录。没有订阅时应显示「尚未跟踪」，避免承诺无人负责的提醒。这里的构建号和时间为示例。

核对路径见 Orca 的[手机操作](https://orca.dev/docs/mobile)、[动态流](https://orca.dev/docs/activity)和[Bot 事项规则](https://github.com/stablyai/orca/blob/v1.4.323/src/cli/skills/guides/orca-cli/references/items.md#L22-L50)，Alma 的[Personal](https://github.com/yetone/alma/blob/348cde44ba7ca615347eb0c446a49707c2658ac9/electron/skills/bundled/personal-agent/SKILL.md#L12-L48)、[Today](https://github.com/yetone/alma/blob/348cde44ba7ca615347eb0c446a49707c2658ac9/desktop-native/internal/app/td_today.go#L15-L21)和[Lead](https://github.com/yetone/alma/blob/348cde44ba7ca615347eb0c446a49707c2658ac9/docs/lead.md#L119-L159)，Ownward 的[会话看板](../web/src/today/board-model.ts)、[子请求核对](../web/src/work/ChildDecision.tsx)、[协作摘要](../web/src/work/collaboration-progress.ts)、[移动端说明](mobile-chats.md)和[PR 状态](../web/src/pr/model.ts)。

## Orca 也要看两遍吗？

**回复一个 Bot 问题时可以留在原处。想查全部运行进度时，得先分清入口。** Orca 同时维护工作区、Bot 事项和 Agent 事件，这三者的状态含义不同。

| 入口 | 适合回答的问题 | 会漏掉什么 |
| --- | --- | --- |
| [Agents 动态流](https://orca.dev/docs/activity)，默认开启 | 我离开期间谁做完了，谁卡住了？按线程看预览，点回原工作区和窗格。 | 动态流记录 Agent 事件。完成一轮只说明当前回合结束，不能据此确认 PR 已合入。 |
| [Bot Home](https://orca.dev/docs/bots) | 这位 Bot 负责哪些事？哪些等我，哪些在等 CI 或别人？可在卡片答复。 | 视角限定在该 Bot。长期工作可以另开对话，共享同一 Bot 的记忆、身份和技能。 |
| [Activity 收件箱](https://orca.dev/docs/activity#experimental-activity-inbox)，实验功能 | 哪些消息要读，哪些请求要答？Bot 事项可在浮层里处理，待回答项不可直接清除。 | 排除运行中的工作和派出的子执行者。该版本正常启用还要求打开实验性 App rail，预览期例外。见[开关判断](https://github.com/stablyai/orca/blob/v1.4.323/src/renderer/src/lib/activity-center-enabled.ts)和[清除规则](https://github.com/stablyai/orca/blob/v1.4.323/src/renderer/src/components/activity/inbox/activity-inbox-entry-state.ts)。 |
| [Agent Dashboard](https://orca.dev/docs/model/agents-sessions#agent-dashboard)，旧版实验功能 | 用列查看待答、工作中、结束和空闲的 Agent。 | 官方明确新用户已无法开启，原先启用的人关掉后也会失去开关。 |

对 Ownward，继续把「总览、会话看板、定时排期」留在今日就够了。已有的「需要你」适合清理请求，「跟进中」适合扫整个局面。给父会话保留子任务的处理入口，比再建一份动态流更能减少重复查看。

### 最有用的细节是给等待设置后续动作

Orca 的 Bot 可以在等待说明中关联 PR、构建和负责再次检查的自动化。仍有未答问题时，即使另一个执行者开工，也保留 Needs you。只有符合条件、靠备注记录且没有后续唤醒安排的 Waiting 事项，才会在等待满三天后收到一次回访评论。暂停的 Bot、已关联有效自动化的事项等会被排除。这条规则没有给所有任务设置三天重试。

对应实现见[状态约定](https://github.com/stablyai/orca/blob/v1.4.323/src/cli/skills/guides/orca-cli/references/items.md#L39-L44)、[保留未决提问的测试](https://github.com/stablyai/orca/blob/v1.4.323/src/main/bots/bot-items-waiting.test.ts#L67-L93)、[回访调度](https://github.com/stablyai/orca/blob/v1.4.323/src/main/bots/bot-item-waiting-check-back.ts)和[候选筛选](https://github.com/stablyai/orca/blob/v1.4.323/src/main/bots/bot-item-waiting-check-back-sql.ts)。

## 做工程任务时，Orca 多走了哪几步？

### 从并行开工到交回修改

1. **同题试两套实现。** Orca 官方给出的流程是从同一基线建几个工作树，给不同 Agent 相同需求，比较改动后选一份。它需要人比较和选择。Ownward 的[双脑论证](../src/orchestrator/debate.ts)已有方案质询，执行层也有[工作树隔离](../src/dispatch.ts)，但比较方案与比较两套实际代码是两个步骤。[Orca 同题并行教程](https://orca.dev/docs/recipes/parallel-agents)
2. **跨仓改同一个功能。** Orca 的 Task Folder 可在共同目录下为选中的仓库分别建工作树，统一分支名。Alma 的 herdr 工作区在特定目录布局下也支持多个相邻仓库各开工作树。Ownward 的普通派发以主仓创建工作树，额外授权目录不会因此各自创建隔离副本。三个客户端目录若本来就属于一个仓库，单工作树足够。[Orca 多仓规则](https://github.com/stablyai/orca/blob/v1.4.323/docs/site/content/docs/model/multi-repo-projects.mdx) · [Alma 工作树](https://github.com/yetone/alma/blob/348cde44ba7ca615347eb0c446a49707c2658ac9/website/docs-src/features/herdr.md#L65-L73) · [Ownward 目录处理](../src/dispatch.ts#L239-L275)
3. **看完再一次退改。** Ownward 的[改动面板](../web/src/work/Drawer.tsx#L97-L116)能把[文件和行号](../web/src/conversation/diff.ts#L72-L77)插入输入框。Orca 可以框选同一段改动中的连续多行，逐处写意见，最后选一个 Agent 接收整批。页面问题还可点选元素，带上选择器、截图或可定位的源文件。[批量代码评审](https://orca.dev/docs/review/annotate-ai-diff) · [Design Mode](https://orca.dev/docs/browser/design-mode)

官网称批注可在修改后继续跟踪。发布版也有[送达后移除已发送意见、保留随后编辑内容的测试](https://github.com/stablyai/orca/blob/v1.4.323/src/renderer/src/store/slices/diff-comments/diff-comment-delivery-cleanup.test.ts#L102-L114)。本次核对了批量发送的文档和实现，未验证各种发送路径是否都能保留逐条复验历史。

### 谁负责启动下一件事？

| 场景 | Orca | Alma | Ownward |
| --- | --- | --- | --- |
| 五件独立任务，最多同时做两件 | 编排层把一次协作、任务和每次派发分开记录。协调者负责安排执行者，Run 自身不调度。忙碌 Bot 的后续消息排队也只作用于该对话。没找到可直接设为「这五件同时跑两件」的对应界面，不能据此认定所有入口都做不到。 | 普通新建 Board 默认并发 5，可改为 2，关闭自动运行则为 0。等待用户的卡仍占进行中名额，回合停止转待验收。 | Web 派发队列初始暂停，默认 2，可调 1–6。只计算本队列派发的工作。等人或执行结果未知会占位，成功后从队列移出，原会话保留。 |
| B 要等 A 定好接口才可以开始 | 能指定前置任务，也能让一项工作等到某个问题有了结论再开始。执行者提问、报告或停止可唤醒协调者。 | Lead 可接收线程报告，处理编程任务之间的协调。单靠 Boards 的并发数无法表达 A 的验收条件。 | 交给同一目标下的协调会话，或先验收 A 再交办 B。队列按加入顺序开工，前一件失败也可能给下一件腾出名额。 |
| 工具请求批准 | 在确实触发权限提示时，默认由人允许。用户可另开协调者代批，具体由执行机设置决定。 | Lead 面板按当前问题核验，提问已变更时拒收旧答案。 | Web 父会话核对任务、会话、轮次和问题后，复用原审批流程。审批依旧要人点，跨端处理过的请求不能再答。 |

来源包括[Orca 编排协议](https://orca.dev/docs/cli/orchestration)、[Orca Bot 追问](https://orca.dev/docs/bots#talk-to-it)、[Alma Boards](https://github.com/yetone/alma/blob/348cde44ba7ca615347eb0c446a49707c2658ac9/docs/board.md#L33-L44)、[Alma Lead](https://github.com/yetone/alma/blob/348cde44ba7ca615347eb0c446a49707c2658ac9/docs/lead.md#L119-L130)、[Ownward 队列](../src/today/dispatch-queue.ts)、[五项并发测试](../src/today/dispatch-queue.test.ts)和[父会话测试](../web/src/work/child-decision-dom-smoke.test.ts)。

两个使用条件会影响选择。

- **机器和手机。** Orca 支持本机、SSH、Remote Orca Server 和用户云账号下的临时虚拟机。配对手机可看多台主机、回复终端、审查改动并暂存或提交。宿主机重启后，恢复窗口和历史不代表原进程仍在。Alma 可经 herdr 连接多机和查看终端。Ownward 的重点是连接工作台、找到请求、看执行记录和答复。[Orca 运行位置](https://orca.dev/docs/ways-to-run) · [移动端](https://orca.dev/docs/mobile) · [重启行为](https://orca.dev/docs/model/session-restore) · [Alma 远程工作区](https://alma.now/docs/features/herdr) · [Ownward 远程访问](remote-access.md)
- **权限和记忆。** Orca 的 Bot 有自己的记忆、定时任务和外部入口。官方说明默认聊天权限为 Full access，继承它的 Bot 可能不会停下来问你。Slack、GitHub、Linear 和 Webhook 等接入经过 Orca Cloud。Ownward 的队列限定工作区权限，普通会话权限另看配置，管理员允许时角色会话也可能拥有完整权限。长期项目的决策、现状和候选按项目与范围管理。比较时应分别看执行权限、外部消息和记忆存放位置。[Orca Bot 权限与数据流](https://orca.dev/docs/bots/security) · [Ownward 角色协作](collaboration-workflow.md) · [队列配置](configuration.md#看板派发队列) · [项目记忆](../src/project-memory.ts)

## 下一轮建议

| 优先级 | 最小改动 | 怎样验收 |
| --- | --- | --- |
| **P0 · 在会话里说明正在等谁** | 先复用[已有 PR 订阅](../src/pr-watch-runner.ts#L119-L149)。在执行卡、父会话和看板显示「等 CI」「等评审」、关联 PR 和最近检查时间。仅在有证据时显示，状态过旧提示刷新。保留「需要你」的优先级。 | 用 A、B、C 做验收。只有 A 计入待答，B 能取回报告，C 显示对应检查。C 新增提问后马上浮出。CI 事件和他人评论只作上下文，不自动开工、放行或重发。 |
| **P1 · 把多处意见一次交回** | 在改动页暂存跨文件的行段批注，带代码片段、版本和收件会话。发送前预览，修改后回到原处核对。 | 两个文件三条意见，只发一轮。切换任务不串稿。代码发生位移时能重定位，定位不准时要求复核。网络重试不能多发。 |
| **P2 · 同题双方案，按需打开** | 对高风险且易验证的问题，手动选两个引擎，从相同提交各建工作树，跑同一组已有检查，并排展示差异、失败项和耗时。 | 两边不互写，其中一边失败不影响另一边。用户选择后才进入正常的评审和发布流程。记录多跑一次的成本及是否改变选择。 |

**只做一项就选 P0。** 它能直接解决“还要不要点开 C 再看一遍”，可以先用已有 PR 数据验证。先不增加另一套收件箱，不把协调者代批设为默认，也不在所有任务上自动跑两套实现。

## 实施记录

上述三项已在 Ownward 后端与 Web 工作台实现。使用方法和边界见[跟踪 PR、批量退改和双方案](configuration.md#跟踪-pr批量退改和双方案)。表中的产品现状保留调研时的基线。对比使用两个引擎的首轮，不会自动合入代码。批注保留在当前标签页。原生应用没有新增独立的批注或双方案界面。

## 核对范围

- **Orca** 取 [stablyai/orca](https://github.com/stablyai/orca) 的[桌面正式版 v1.4.323](https://github.com/stablyai/orca/releases/tag/v1.4.323)与对应[源码 d0ea8932](https://github.com/stablyai/orca/tree/d0ea8932dcc60124d16507afa9c7b3b31a541d27)。手机功能依据官方说明，仍标为 Beta。[Android 0.0.84](https://github.com/stablyai/orca/releases/tag/android-v0.0.84) 在 GitHub 标记为预发布，不能据此推断两个应用商店的上架版本。
- **Alma** 取 [v0.4.3082 发布记录](https://github.com/yetone/alma-releases/releases/tag/v0.4.3082)和[同版本源码](https://github.com/yetone/alma/tree/348cde44ba7ca615347eb0c446a49707c2658ac9)。Personal 与 herdr 的执行路径分开比较。
- **Ownward** 取调研当日已合入父会话作答、移动端接手与派发队列后的主干快照；Web 和后端已在本机生产生效。原生 iOS、Android 对照已测试的源码，尚未分发新包。本次查阅资料和实现，未安装实跑 Orca、Alma 或 herdr，未做速度、费用、可靠性或模型能力排名。
