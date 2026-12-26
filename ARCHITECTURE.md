# Ownward V4 架构与模块索引

Ownward 是单人使用的事件驱动工作台。桌面端和移动端共享 HTTP 与 SSE 契约。daemon 负责接入和调度，Kernel 管理会话、执行记录与授权，Runner 在独立进程中运行引擎。角色、项目记忆与任务台账可以跨会话延续。

这里记录当前实现与需要保持的约束。逐文件说明见 [SELF.md](SELF.md)，部署与运维见[配置手册](docs/configuration.md)，涉及写入与发布的改动遵守 [AGENTS.md](AGENTS.md)。

## 当前实现

### 进程与数据归属

```text
浏览器 / macOS 壳 / iOS / Android
        │ HTTP 请求和 SSE 推送
        ▼
daemon ── server.ts → workbench.ts → 各域路由
        │              事件源、排班、插件、主助手
        ▼
Kernel ── 会话与输入队列、Run、审批与决定
        │ Unix socket（Windows 上使用命名管道）
        ▼
Runner ── 命令与事件日志 → Provider → 引擎子进程
```

daemon 与 Kernel 运行在同一进程，CLI 也能访问部分本地仓库。Runner 在 daemon 重启后仍能继续执行。Runner 无需加载工作台、审批策略、角色管理或笔记写接口。进程间共享的协议、信封格式和观测接口应保持轻量。

| 需要查的问题 | 生产入口 | 回归依据 |
| --- | --- | --- |
| 启动、鉴权、路由与 SSE | [daemon](src/daemon.ts)、[HTTP 服务](src/server.ts)、[工作台路由表](src/workbench.ts) | [人工写入与远程鉴权](src/server-remote-auth.test.ts)、[静态资源](src/web-routes.test.ts) |
| 引擎选择与配置 | [配置合并](src/config/index.ts)、[引擎解析](src/engine-router.ts)、[CLI 探测](src/config/cli-probe.ts) | [配置](src/config/config.test.ts)、[引擎路由](src/engine-router.test.ts) |
| 事件与提醒 | [连接器运行时](src/kernel/connectors/runtime.ts)、[事件队列](src/spool.ts)、[分流](src/triage.ts)、[检查点](src/triage-checkpoint.ts) | [队列恢复](src/spool.test.ts)、[分流异常](src/triage.test.ts) |
| 主助手和协作 | [主通道](src/org-main.ts)、[Agent MCP](src/agent-mcp.ts)、[工具注册表](src/agent-tool-registry.ts)、[同范围委派](src/delegation.ts)、[双脑论证](src/orchestrator/debate.ts)、[协作室](src/rooms/engine.ts) | [委派权限](src/delegation-boundary.test.ts)、[双脑论证](src/orchestrator/orchestrator.test.ts)、[协作室](src/rooms/rooms.test.ts) |
| 排班和插件 | [Shift 服务](src/shift/service.ts)、[运行状态](src/shift/run-state.ts)、[排班仓库](src/shift/store.ts)、[插件加载](src/plugins/loader.ts) | [排班](src/shift/shift.test.ts)、[并发恢复](src/shift/concurrency.test.ts)、[插件](src/plugins/plugins.test.ts) |
| PR 跟踪与改动批注 | [订阅游标](src/pr-watch-runner.ts)、[事项投影](src/work-items.ts)、[批注定位](web/src/work/review-notes.ts)、[预览和退改](web/src/work/ReviewPanel.tsx) | [PR 证据](src/pr-watch.test.ts)、[看板](web/src/today/board-model.test.ts)、[批注与重试](web/src/work/review-notes-dom-smoke.test.ts) |
| 同题双方案 | [发起和首轮对比](src/today/comparisons.ts)、[选择记录与交付限制](src/today/comparison-store.ts)、[对比页](web/src/today/CompareRuns.tsx) | [隔离与选择](src/today/comparisons.test.ts)、[用户操作](web/src/today/compare-dom-smoke.test.ts) |
| 独立任务排队 | [今日路由](src/today/routes.ts)、[派发队列](src/today/dispatch-queue.ts)、[任务登记](src/dispatch.ts) | [并发、重启与幂等](src/today/dispatch-queue.test.ts)、[角色与权限](src/role-defaults.test.ts)、[看板操作](web/src/today/dispatch-queue-dom-smoke.test.ts) |
| 角色、记忆与笔记 | [角色路由](src/roles/routes.ts)、[每日提取](src/memory.ts)、[项目决策](src/project-memory.ts)、[项目现状](src/project-status.ts)、[笔记路由](src/vault/routes.ts) | [自动提取](src/daily-memory.test.ts)、[候选晋升](src/project-memory.test.ts)、[托管现状](src/project-status.test.ts)、[笔记写入](src/vault-notes.test.ts) |
| 引擎执行与恢复 | [Runner 入口](src/runner/entry.ts)、[IPC 服务](src/runner/server.ts)、[命令与事件](src/runner/journals.ts)、[引擎适配器](src/providers/) | [IPC](src/runner/ipc.integration.test.ts)、[事务安装](src/runner/install-runner.test.ts)、[依赖闭包](src/runner/build-identity.test.ts) |

引擎解析依次考虑单次指定、全局活跃档位、角色偏好、派发默认值和本机探测。已建立的会话使用持久化的 Provider 身份。切换同一引擎的模型或思考深度走原会话重配，跨引擎才创建接力会话。

角色是长期身份，任务绑定具体会话。主助手支持滚动主通道和独立事卡会话。角色工作区也有长期沟通入口。协作工具依照调用会话授予，工具参数不能自行声明身份。插件约定见[本地示例](examples/plugins/oncall-triage)。

关键事件先入队，分流验证整批模型输出后才执行。检查点只能防止副作用完成后、确认消费前的部分重复，不能保证外部通知恰好一次。通知流属于观测数据，不阻塞关键流程。SQLite 会话索引可重建，执行结果以命令与事件为准。

### 输入权与一轮执行

1. [会话网关](src/gateway/routes.ts) 经[组合入口](src/session-service.ts) 调用 [KernelSessionService](src/kernel/sessions/service.ts)。服务门面管理会话生命周期、引擎切换、控制命令和事件协调。
2. [输入授权](src/kernel/sessions/input-authority.ts) 统一核验会话身份、任务归属、控制权及工作目录。[会话仓库](src/sessions/repository.ts) 持久化可选的 `controlVersion`。释放后即使马上重新接管，上一代仍在准备的请求也会失效。
3. [提交](src/kernel/sessions/turn-submission.ts) 管理判忙、命令预占和回执。[队列](src/kernel/sessions/input-queue.ts) 按任务切分，按消息 ID 撤回。[队列恢复](src/kernel/sessions/queue-recovery.ts) 在重新接管后可继续投递仍在队列的消息。合并帧在[桥接记录](src/kernel/sessions/bridge-store.ts)中保留成员散列，重试可以找回同一回执。
4. [Runner 客户端](src/runner/client.ts) 在第一次调用 socket 写入时执行 Kernel 提供的同步校验。校验和首次写入共用会话写锁，等待连接、等待回包和做快照都在锁外。写入零字节后再次尝试要重新检查。写出部分帧后必须按原帧收尾，结果不明时查回执，禁止自动重放。
5. [事件消费](src/kernel/sessions/runner-consumer.ts) 将 Runner 事实投影到 Kernel。[日志快照](src/kernel/sessions/runner-snapshot.ts) 读取一致的命令与事件集合，[历史投影](src/kernel/sessions/session-history.ts) 负责缓存、分页和历史拼接。读取历史不能提交一轮命令。

回归入口包括[输入权与跨进程抢占](src/kernel/sessions/input-authority.test.ts)、[排队与重试](src/kernel/sessions/input-queue.test.ts)、[会话服务](src/kernel/sessions/service.test.ts)和[消息投影](src/kernel/sessions/projector.test.ts)。

### 审批、用户决定与受控写入

- **工具审批**统一由 [ApprovalService](src/kernel/approval/service.ts) 执行。[judge](src/kernel/approval/decision.ts) 负责判断。Web 与移动端经 [POST /api/decisions/:id](src/approvals/routes.ts) 作答，飞书按钮由[本人身份校验后的回调](src/lark-cards.ts)进入同一服务。已经收敛的决定返回 409。审批结果直接经 Runner 回给引擎。
- **用户决定回传**由 [NoticeService](src/kernel/approval/notices.ts) 写入 `kernel/notices.jsonl`。[进程内索引](src/kernel/approval/notices-index.ts) 按会话和任务找到相关记录，[轮次入口](src/kernel/sessions/turn-notices.ts) 在投递前领取。确定拒收才归还，结果未知保留原归属。斜杠命令不附加决定。参见[领取与恢复](src/kernel/approval/notices.test.ts)及[并发与文件变化](src/kernel/approval/notices-index.test.ts)。
- **人工写入**在 [HTTP 入口](src/server.ts) 经过统一判定或由入口向域路由注入 `humanWriteDenial`。工具作答、切权限、撤销授权规则、候选晋升或丢弃、自动决定撤销、托管现状手动刷新与开关、笔记写入和[报告草稿确认](src/report-drafts.ts)都需要人的授权。保留[选择处理器](src/choice-handlers.ts)对演进及发布操作的来源限制，预制草稿外发仍需人工点击。
- **今日审核**由[今日路由](src/today/routes.ts)受理。[候选审核](src/today/memory-review.ts)按来源和内容摘要重新核对每一条，工作与个人各自限定写入位置。角色和项目复用既有晋升与丢弃逻辑。跨周归档需要用户确认预览过的目标文件版本。关闭或推迟提醒只改 Action。已恢复异常和旧周提醒通过[今日列表](src/today/action-view.ts)过滤，保留原始记录。参见[候选测试](src/today/memory-review.test.ts)和[恢复测试](src/today/recovery.test.ts)。
- **可自动写入的例外**限于既有证据规则允许的本人项目决策、独立托管的项目现状，以及进入待审池的候选。正式合并不能由插件、模型或计划任务直接触发。工作和私人范围由[路径规则](src/paths.ts)区分，文件访问遵守 [vault 路径校验](src/vault-path-guard.ts)。

[架构检查](scripts/architecture.test.ts) 会扫描生产 TS 转译后的受控符号和直接调用，核对 Runner 依赖闭包，并检查本文链接。它能发现常见的越层引用。动态拼装的符号和业务授权还要靠[真实 HTTP 测试](src/server-remote-auth.test.ts)、[审批判定测试](src/kernel/approval/service.test.ts)、[草稿测试](src/report-drafts.test.ts)与[选择处理测试](src/choice-handlers.test.ts)验证。

### 工作看板与客户端同步

[工作路由](src/work/routes.ts) 交给[服务端投影](src/work-items.ts)计算分列、标题、协作关系、置顶和计数。单项详情由[事项投影](src/work-item.ts)提供。Web 和 macOS 壳共用同一套前端。iOS 与 Android 是原生客户端。新会话列表与事项页的分工见[移动端会话与事项](docs/mobile-chats.md)。

[快照缓存](src/work/snapshots.ts) 为 `GET /api/work/items`、角色筛选、增量与 SSE `work` 帧提供同一版本来源。

| 字段 | 语义 |
| --- | --- |
| `instanceId` | 每次启动生成新的标识。不同实例之间不比较序号。 |
| `revision` | 正整数。每次新投影在开始计算前分配，缓存和共享请求复用。序号允许跳跃。 |
| `generatedAt`、`since` | 保留旧 ISO 游标协议。遇到同毫秒或时钟回拨，服务端在同一实例内推进游标。SSE 仍发送整份看板。 |

同一实例只采用更高序号。切换实例后，旧实例的帧和跨代的迟到请求不能覆盖新快照。老服务缺两个版本字段时按本地请求顺序兼容。同一连接收到版本后拒绝无版本载荷。重连后的首份完整看板可以切换服务实例或回退旧协议。只定时获取 HTTP 的页面通过最新请求判断服务回退。任何时候只带一个版本字段的快照都不生效。切换服务器或账号时重新建立同步状态。版本只适用于同一查询范围的看板，不覆盖独立的审批、任务详情或通知数据。

- [服务端并发测试](src/work/snapshots.test.ts)及[增量测试](src/work-items-delta.test.ts)、[真实 HTTP 与 SSE 首帧测试](src/work/snapshot-wire.test.ts)覆盖缓存、乱序完成、重启与时钟回拨。
- [Web 状态](web/src/state/work.ts)、[iOS 顺序判断](clients/ios/Ownward/Core/WorkSnapshotOrder.swift)和 [Android 顺序判断](clients/android/app/src/main/kotlin/ai/ownward/app/data/WorkSnapshotOrder.kt) 共用 [HTTP 样例](test/contract/payloads/work_items.json)和 [SSE 样例](test/contract/payloads/sse.json)。
- 修改字段时一起运行 [Web DOM 测试](web/src/state/live-dom-smoke.test.ts)、[iOS 解码](clients/ios/OwnwardTests/PayloadDecodeTests.swift)与[排序](clients/ios/OwnwardTests/WorkSnapshotOrderTests.swift)、[Android 解码](clients/android/app/src/test/kotlin/ai/ownward/app/data/PayloadDecodeTest.kt)与[排序](clients/android/app/src/test/kotlin/ai/ownward/app/data/WorkSnapshotOrderTest.kt)。原生端测试单独运行。

### 排班运行规则

[Shift](src/shift/service.ts) 通过 [HTTP](src/shift/routes.ts)、[MCP](src/shift/mcp-tools.ts) 和 [CLI](src/cli.ts) 管理。支持一次性 `at`、间隔 `every`、带时区的 `cron` 和指定日期列表 `dates`。时间计算见[调度规则](src/shift/schedule.ts)，字段见[类型定义](src/shift/types.ts)。

- `sessionTarget` 默认为 `isolated`，`persistent` 可复用任务。切换角色、目录或引擎选项会解除旧绑定。
- `delivery` 默认为 `announce`，另有 `silent` 与 `main`。执行失败和显式告警按各档规则投递。
- `data/shifts.json` 保留每条规则最近 30 次执行。派发前登记本轮，回填和结算核对身份。启动时对 12 小时内错过的触发补跑一次。自动执行连续失败 5 次会暂停并告警。
- 工具为 `shift_create`、`shift_list`、`shift_update`、`shift_remove`、`shift_run`、`shift_history`。

## 目标设计与演进方向

[复审与性能对照](docs/architecture-review-2026-12-17.md)记录了决定索引、会话拆分、跨端版本和依赖检查的验证范围。

后续优先让其他跨端投影复用已验证的版本语义，减少路由层对持久化细节的了解。新引擎通过 Provider 契约加入，业务扩展优先通过插件及 MCP 工具接入。新增受控写入口时应同时列出来源、授权方式、幂等依据和失败后的恢复行为，并在合入前补回归用例。

本节描述演进目标。实际可用的模块、权限和运行行为以上面的生产入口及测试为准。
