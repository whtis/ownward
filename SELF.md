# SELF.md — 给演进 agent 的 Ownward 自述

你正在修改 Ownward 自己的代码。Ownward 是单人使用的个人工作台：daemon（bun/TS）+ web 工作台（`/` = 前端 `web/`，Preact + signals，Bun 打包）+ macOS / iOS / Android 客户端（`clients/`）。你在一个隔离 worktree 里工作，改完提交后默认走 `own stage --ship --ref <当前分支>` 自动完成 4519 预发布冒烟验证并发布到生产（除非用户明确要求只停在预发布预览或仅分支验收）。

## 架构一页纸（V4）

五层，依赖只许向下：前端 / 客户端 → daemon 的 HTTP 契约 → Kernel → Runner。V4 核心架构规范见 `ARCHITECTURE.md`，
逐文件的说明见下面「模块地图」。

| 层 | 一句话 | 从哪进 |
|---|---|---|
| Runner | 独立 launchd 进程，Unix socket 严格 IPC；只收 normalized command、只产 event，重启只出检查计划、不自动 replay | `src/runner/`、`src/providers/claude-code/`、`src/providers/codex/`、`src/providers/agy/` |
| Kernel | 任务 / 会话 / Run / 审批 / 决定 / Connector 的唯一事实层，策略与授权都在这里判 | `src/kernel/`、`src/runs/`、`src/sessions/` |
| daemon | Bun.serve 127.0.0.1:4517：API + SSE + 静态前端 + Shift 排班 + 插件网关；把 Kernel 投影成客户端要的形状 | `src/daemon.ts`、`src/server.ts`、`src/workbench.ts`、`src/config/`、`src/orchestrator/`、`src/shift/`、`src/plugins/` |
| 前端 | Preact + signals 写 TSX，Bun 打包出 `web/dist`；`web/public/` 原样提供 | `web/` |
| 客户端 | macOS WKWebView 壳 + 阿柴桌宠；iOS / Android 四标签原生端（对话 / 工作 / 今日 / 更多），同一套 API / SSE | `clients/macos/`、`clients/ios/`、`clients/android/`（规则 12「三端一张表」） |

四个关键入口（判定和投影各有一个归属）：

- **审批** `src/kernel/approval/`：一条审批 = 一个 Decision（`decision.ts`，判定只有 `judge` 一份）；`ApprovalService`（`service.ts`）是唯一入口，
  **Web 和移动端作答走 `POST /api/decisions/:id`**（`src/approvals/routes.ts`），飞书本人按钮也进入 `decide`，已收敛返回 409。推 SSE `decision`。见规则 13。
- **一件事投影** `src/work-items.ts`：判列 / 标题 / headline / family 在服务端算（用例表 `src/work-items.test.ts`）；
  `GET /api/work/items[?since=]` 与 SSE `work` 共享 `src/work/snapshots.ts` 的实例号及单调版本，详情 `src/work-item.ts`（`GET /api/work/items/:id`）。
- **输入提交** `src/kernel/sessions/turn-submission.ts` 汇合直发、接力和出队，`input-authority.ts` 在会话写锁内复核输入权并开始写入 Runner。
- **决定回传** `src/kernel/approval/notices.ts`：人的决定 `record()` 成 Notice → agent 下一轮首条消息带「【用户的决定】」信封（`notice-envelope.ts`）；
  取用只在 `src/kernel/sessions/turn-notices.ts takeTurnNotices`，由 `TurnSubmission.postTurn` 调。

架构检查见 `scripts/architecture.test.ts`，由 `./verify.sh` 执行，检查受控操作引用、Runner 实际依赖闭包与架构索引路径。

三端解码样例：`test/contract/payloads/` 存放 iOS（`clients/ios/OwnwardTests/PayloadDecodeTests.swift`）与 Android（`clients/android/app/src/test/kotlin/ai/ownward/app/data/PayloadDecodeTest.kt`）共用的解码测试样例（V4 移除全量响应形状快照，不再锁死后端迭代）。验证门见 `./verify.sh`（6 步：TS 打包 / 根 `tsc` / 全量单测 / 冷启动 / API 探活 / Web 构建+`tsc`+路由探活）。

前端：`web/src/` 源码、`web/public/` 不经打包的静态文件、`web/index.html` 手写壳、`web/dist/` 构建产物（不进 git）。
构建只定义在 `scripts/build-web.ts`（`bun run build:web`）；路由表只在 `src/server.ts webStaticRoute`
（`/` 壳、根上单段文件 dist → public、`/verticals/<id>/` 与插件自定义页；旧 `/legacy/` 与 `/next/` 均 404）。

客户端：`clients/macos/`（`clients/macos/README.md`，WKWebView + 内置阿柴桌宠 + DMG 自引导）、`clients/ios/`（`clients/ios/README.md` 发版）、`clients/android/`（`clients/android/README.md` 发版）；与 web 的共享表（审批卡、工作列表、主助手、今日、来源、折叠、深链）见规则 12。

改代码与上线：隔离 worktree 改并提交 → `own stage --ship --ref <分支>`（自动跑 `./verify.sh` + `:4519` 预发布 + 无头 Chrome `stage-smoke.ts` 冒烟 → 自动合入 `master` 并 `install.sh` 上生产；多 feature 并发规则详见 `AGENTS.md`）。不知道某件事在哪，先查文末「新人索引」。

通用角色定时职责、统一 Shift 调度与外部网关配置：见 `docs/role-automations.md` 与 `docs/configuration.md`。

## 版本线（2026-10-29 起）

- **V1 冻结在 tag `v1-final`**（3ca1fcf，桌面端改版前最后一个生产版本），之后不再维护。
- **V2 冻结在 tag `v2-final`**（fcf099e，2026-11-04 的 master），之后不再维护。
- **V3** 完成五层 / 四个 seam / Preact 新前端 / 移动端对齐 / 删除旧 web（`web/*.js` 与 `/legacy/`）。
- **V4（当前 `master`）**：架构规范见 `ARCHITECTURE.md`，**不为 V1–V3 留兼容包袱**——移除 `role-main` / `consult-role` / `shelf` / `routines` / `proactive` / `wake-guard` / `chat.ts` / 内置 `gmail` & `stock` 源与 `data/releases/` 快照部署；新增 `src/config/` 原子热重载、`src/orchestrator/`（内联双脑论证）、`src/rooms/`（多角色协作室）、`src/shift/` 统一定时调度、`src/plugins/` + `src/portfolio/` 插件与只读资产网关、`src/providers/agy/`、异步引导，以及统一到 `clients/{macos,ios,android}/` 的四端客户端。回退旧版前务必先备份 `data/` 和 vault。

## 模块地图（逐文件）

```
src/daemon.ts        入口：启动事件源 + triage/heartbeat 定时器 + dispatch 看护 + HTTP server；
                     死因留痕 data/logs/daemon-life.json：上一代怎么没的（signal=有人重启 /
                     uncaughtException=自己崩 / 无记录=被 SIGKILL 或 OOM）启动时打进日志。
                     KeepAlive 会把崩溃和主动重启抹成同一副样子，没这个就查不出来
src/config/          V4 原子热重载配置：index.ts（三层合并与热更新）、schema.ts（校验）、cli-probe.ts（探测 agy/claude/codex 可用 CLI）、routes.ts（设置与引导接口）
src/sources/         内置事件源：lark.ts（bot 长连接+user 轮询+静音过滤）、github.ts（内置 gmail/stock 源已在 V4 退役）
src/spool.ts         事件队列 (data/queue.jsonl)，原始层落 data/events/
src/triage.ts        批量分流：llmJson 决策 → notify/log/丢弃
src/heartbeat.ts     心跳：上下文包（日历/GitHub/待处理行动/队列/近期通知/记忆）+ prompts/heartbeat.md → 主动提醒（{ message }；V4 已移除旧 observations/shelf）
src/llm.ts           决策引擎封装（支持 claude / codex / codebuddy / agy，缺 CLI 自动探测回退），严格 JSON 输出，prompts/owner.md（有则前置）
                     + prompts/decision-rules.md 注入 system prompt
src/notify.ts        通知路由：feed + macOS 横幅 + 飞书兜底（lark 来源不回发飞书）；飞书卡头 / 正文由 lark-cards.ts noticeCardContent 切
                     （首行够短当标题，过长在分句边界取短标题、正文留全文，不复读；红色看全文）
src/app-links.ts     移动端深链唯一拼接处：appLink(kind,id) → ownward://item/<id>?view=chat | ownward://decision/<id> | ownward://today；
                     飞书卡片（src/lark-cards.ts）按 notify.appLinks 加「在 App 打开」按钮，iOS / Android 按同一格式注册 scheme 并解析
src/feed.ts          通知流存储 (data/feed.jsonl)，dashboard 数据源
src/actions.ts       Action 状态层：「需要 owner 行动的事」一等对象；只做确定性准入（不让 AI 猜）；
                     状态机 open → snoozed(到时回 open) / processing → resolved / dismissed
src/engine-router.ts V4 动态引擎路由：单次显式指定 > 全局活跃引擎档位 > 角色偏好 > 派发默认值 > 本机探测兜底
src/assistant-control.ts 主助手会话控制操作与局部引擎/模型隔离
src/assistant.ts     主助手「Ownward」的对话线（data/assistant/thread.jsonl）。默认（assistant.mode=session）把每句话发进
                     Ownward 主会话（org-main.ts；clientMutationId=assistant:<这句 id>、solo），sweepOrgMainTurns 按命令终态把这一轮最后一句
                     + 这一轮的派发卡（台账 userMsgId）投影回线程；支持一件事一张卡（threadId 归并）与事卡级独立引擎/模型会话；
                     失败 / 被停 / 未知也有一条 error 回话，没下发的按 orphan。派发卡带 requestId，
                     结论从 main-requests.jsonl 的 reported 投影（只带一次）。在途另记 orgPending，重启按 bridge / 队列找回，不算 orphan。
                     /api/assistant 返回 mode（实际生效：session / simple）。
                     主会话起不来才走下面的老路径，那条回话标 mode: "simple"——
                     老路径（降级分派）：你说一句话 → llmJson 按 prompts/assistant-simple.md 判断交给哪个角色 →
                     直接派新任务（dispatchTask 点名角色，同一道 allowedRoots 闸，git 仓库照常开 worktree）/
                     追加到那个角色已有的会话 / 拿不准找谁才出选角色卡。它自己不干活。模型给的角色、任务 id 必须在上下文白名单里，
                     对不上降级成问人（planFromDecision 纯函数，有单测）。对话记录 data/assistant/thread.jsonl（只追加）；
                     每句话都要有下文：失败说原因，daemon 重启丢了在途的那句读出来是 orphan，界面给「重发」（规则 9）。
                     派出去的活第一轮收尾后结论带回这条对话（sweepAssistantReports，10s 电平触发，一条派发只带一次）；人在子会话接着聊的不转发
                     dispatchToRole 是角色时间线「开新任务」走的口子：只认在册、未归档的角色 id，不过模型
                     交给角色的指令被模型改写过（isModelWritten：和用户原话不一样）就给任务打 modelInput，追加的话先打再发（红线 4）
                     一句话从哪来回话回哪：user 消息带 origin（目前只有飞书私聊），append 落盘后 deliver 把每条回话送回去（失败只记日志，规则 10）；
                     daemon 启动 assistantRecoverOrphans 给飞书来的 orphan 补一句「请重发」（手机上没有重发键，规则 9）
src/lark-work.ts 同事私聊（assistant.lark.workIntakeBotId，默认关闭）只接指定主助手的非本人消息，先于插件和主助手，triage 跳过。业务直接登记，操作须本人拍板，私事与敏感请求拒绝。data/lark/work/ 按绑定和消息去重。批准后仅以工作区权限开独立任务，不订阅 PR、不自动回传结果。
src/lark-assistant.ts 飞书私聊 → 主助手（assistant.lark.enabled）：准入是规则——私聊 + 你本人 + 文字 + 不是「排查 / 纠正」（support 先判）；
                     接管 = assistantSend(text, cid=lark:<message_id>, origin)，projectOne 不再 touchChat、triage 不再分流。回话形状 outboundFor：
                     reply / 失败 → 文字；dispatch / follow → 带「打开任务」的通知卡；report → 整段 markdown（结论原话按 REPORT_MAX_CHARS 裁 + 落款，不进卡，
                     lark-cli --markdown 包成 post）；每条都引用原消息回（lark-cards sendToChat 带 replyTo 走 +messages-reply；失败只记日志不退回直接发，免得超时后发成两条）；
                     ask → 选角色卡（按钮 t=assistant → handleCardAction →
                     assistantChoose，与 /api/assistant/choose 同一入口）。预发布安全覆盖关掉它（回话发的是真飞书）
src/pr-watch.ts      Thread 订阅直通的纯逻辑：PR 快照对比（新的人工反馈、当前提交 CI 变红 / 变绿，刚订阅时现有的都记为看过）、写给 agent 的话、谁的话算数
src/pr-watch-runner.ts 推进（daemon 3 分钟）：本人的评论发进去、别人的攒进 threadInbox。不靠 GitHub 通知：通知不带评论内容，也对不上 CI 是哪个提交
src/memory-select.ts 记忆按需取：任务原文切词（英文标识符 2 分、中文二字词 1 分），挑相关的决策 / 日志条目；README 拆分定位/架构与已知陷阱（已知陷阱独立保底不被自动现状挤出）。
                     roles.ts roleMemoryCore / project-knowledge.ts projectMemoryCore 拼核心记忆并严格收口在 budget 内，roles.memoryMode=full 退回老档
src/compact-policy.ts 跨引擎压缩双上限纯逻辑（零 daemon 依赖，供 daemon 与 Runner 共用）：min(ctxWindow×compactWindowPercent%, 按引擎绝对上限)，主会话封顶 100k
src/session-compact.ts 长会话轮间自动 /compact：支持 Claude / Agy / CodeBuddy（后两者须宣告 compact 命令），限流每轮最多 2 个且维护轮不改写任务终态
src/watchdog.ts      看门狗（daemon 1 分钟）：后台任务 stuckMinutes 没动静 → 打断并提醒一次；同一任务 1 小时内再卡 → 开 Action 找人。
                     工具在跑（toolMinutes 内）不算卡
src/delegation.ts     普通角色事项的同 scope 协作工具（Claude / Agy / Codex 统一经 /mcp/agent）：稳定 request_key → 原 main-requests 台账 → 创建时冻结父/root关系；workspace 权限、真实目录校验、三层/十六任务上限（已移除单角色活跃任务并发上限）。read_delegations 只读直接回报；新回报随用户下一轮附上，同 clientMutationId 冻结信封，持久排队/发送后才记已读，不进人工决定 Notice。没有后台自动唤醒父事项
src/collaboration-view.ts 协作树及主卡聚合的纯投影：子仍运行父显示等待，异常保持可见；本轮结束/已有回报不等于验收或上线。workbench 详情 collaboration + WorkItem.collaboration，前端 work/Collaboration.tsx 可跳子事项、展开原文；列表/计数有父卡时只数父一次
                     无仓库角色长期沟通用 ~/.ownward/workspaces/<运行时命名空间> 下的独立目录（workspaceKind=scratch），不对 vault 给 workspace 写权、不跑 git reset/clean/maintain。历史 mainNoRepo 只读保留，不再后台自动清理。所有在岗角色可打开，不再看 mainSession 名单
src/orchestrator/    内联双脑方案论证：debate.ts（Proposer vs Critic 异构审视与论证摘要卡）、tools.ts（debate_plan MCP 工具）
src/plugins/         V4 统一插件与远程连接器：loader.ts（~/.ownward/plugins 文件约定加载器与飞书触发路由）、mcp-oauth.ts（远程 HTTP MCP OAuth 2.1 + PKCE，内置 IBKR / 长桥）、mcp-gateway-tools.ts（只读 MCP 网关，硬拦截写/交易操作）、stdio-mcp.ts（本地 stdio MCP 桥接）、schema-sanitize.ts、custom-views.ts（自定义视图与侧栏固定）
src/portfolio/index.ts 双券商（IBKR + 长桥）只读资产汇总与 portfolio_overview MCP 工具
src/onboarding.ts    异步引导与持久化导入队列（配合 onboarding-index.ts / onboarding-scan-worker.ts），确认后即进工作台、后台索引并支持重启恢复与目录撤销
src/observed-projects.ts 外部会话（cc-sessions / codex-sessions / agy-sessions）按目录与关联 worktree 归属项目/角色，配合 observation-window.ts 与 dev-routes.ts 支持旁观与接管续聊
src/approval-policy.ts 审批策略：一次工具调用要不要问人（纯函数 judgeToolUse / judgeBash）。工作区里的常规动作放行，合主干 / 发版 / 部署 /
                     对外发消息 / 工作区外面 / 打印凭据问人；拿不准的问人。heredoc 正文单独扫，$(…) 里的递归判，引号里的 > 不算重定向。
                     当前分支和 gh pr merge 的目标分支由 approval-sweep 现查（查不到就问人）。用例取自生产 30 天真实审批，改规则先补用例
src/verify-commands.ts  认「验证类」命令（verify.sh / own stage / bun test / pytest / cargo test / tsc --noEmit…）并判退出码可不可信。
                     按 shell 操作符切段（引号内不切），测试命令必须在命令位置上（cat verify.sh、提交信息里的字样不算——它们退 0 不代表通过）；
                     明确不跑测试的（gradle -x test、mvn -DskipTests、--collect-only / --no-run / --help）也不算。
                     exit = 退出码就是结果；pass-only = 前后还 && 了别的，只信通过；none = 接了管道（没 pipefail）/ 任何 || / ; / 后台 /
                     rtk 非 proxy 子命令（实测 rtk test 把失败吞成 0），只说跑过。Claude 适配层按 tool_use_id 配 Bash 命令与 tool_result：
                     失败以「Exit code N」开头才算真跑过（被拦 / 被拒的不记），run_in_background 不记，超时记看不出；Codex 用 exit_code。
                     投影成 DevMsg.verify = {label, scope, ok: true|false|null, trust}。汇报卡的 ✓ / ✗ 只能来自这里，不从输出文本猜（规则 9）
src/goals.ts         本周长效目标：解析 memory/goals.md 当前周段的 `- [ ]` 待办（「## 历史」以下不算），今天页勾选只翻
                     [ ]↔[x] + 刷 updated_at（原子写），不改正文；id=文本哈希，文件被别处改过时旧 id 如实失败（409）
src/stewards.ts      领域管家在岗状态：在岗角色 × 运行任务 / open 行动项 / 主目录 git 脏否 / 项目 log/ 新鲜度，现算不落盘；
                     归属只认确定性线索（task.roleId、项目名、行动项 id 段与链接路径段），busy > attention > normal
src/obsidian.ts      vault 写入（摘要 + 关键原文）
src/capture.ts       自动收割：定时扫描 ~/.claude/projects 全部 transcript，刚沉寂的实质会话自动总结，
                     按 git 远程分流（vault.workRemoteMatch，未配置则不分流）——替代旧的手动 session wrap
                     cwd 在 vault 里的一律算内部不收（Ownward 主会话、停用的无仓库主会话的 transcript 不当第一人称素材，红线 4）
src/command-report.ts 一条命令有结论了吗：按命令终态判，不按消息时间戳。主会话台账和主助手带回共用（judgeCommand / reportFromCommand）；要对得上命令，追加的话必须带 clientMutationId + solo 独占一帧
src/agent-mcp.ts     Agent MCP 网关（/mcp/agent）与异步任务台账（data/roles/main-requests.jsonl）：V4 移除长期角色主会话 role-main 与 consult-role，保留 /mcp/agent 鉴权（按 token→session→kind 校验）与台账巡检 sweepAgentLedger（含并发单飞与 dirty 尾重跑）
src/agent-tool-registry.ts daemon 侧 MCP 工具注册表（按 org-main / task / room-member 过滤 + 跨引擎 Schema 严格校验），统一加载 org-main / ask-user / delegation / orchestrator / rooms / shift / plugins / portfolio 模块
src/assistant-tools.ts 主会话 MCP 按 sessionId、runId、commandId 跟踪在途工具，仅复用本轮白名单内的相同只读快照。assistant-queue-hint.ts 只提示同话题还有后续消息，不传排队正文或改变投递顺序。
src/org-main.ts      助手编排（kind=org-main）。Web 的 newThread:true 使用 card:<根发言 id>|<模型选择或 auto>，首次发送才创建 Runner，会话内排队，跨会话并行。共享入口保持原来的按日滚动策略。
                     cwd=vault 根、不开 worktree、永远 noShell，工具超时由配置派生。核心工具（/mcp/agent，kinds=org-main）：
                     list_roles / list_tasks（只读）、propose_role（原地建角建议）、dispatch_task / follow_task（id 只认服务端查表；已移除每角色活跃任务数上限；verbatim 原文照转；
                     模型写的打 modelInput；记 main-requests.jsonl 带 userMsgId），并组合 ask_user / orchestrator / shift / plugins / portfolio 工具。
                     orgMainOutgoing：首轮 / 指令或名字变了带 prompts/assistant.md 信封，未读结论随下一句带上。
                     它不是一件活：不进最近会话 / 看板、不收割、不开失败卡、不被看门狗打断
src/agent-tools.ts   三引擎跨端 /mcp/agent 工具注入约定（零 daemon 依赖，Runner 直接引用）：Runner 读 data/agent-tools/<sessionId>.json，
                     Claude 走 --mcp-config + --allowedTools + --disallowedTools（含屏蔽临时 Cron 与 noShell 工具）、
                     Agy 走 ACP mcpServers（+ 额外 stdio MCP 预加载）、
                     Codex 走 --config mcp_servers.ownward.*（含 bearer_token_env_var 与 default_tools_approval_mode="approve"，确保 noShell 只读 / approval_policy="never" 下编排工具不被审批拦截，同时保持原生 shell/沙箱隔离）
src/ask-user.ts      ask_user（只给 Ownward 主会话 org-main）：派活前遇到会改变做法的决策点，一次问用户 1–4 道题（每题 2–4 个选项、推荐项 + 一句说明）。
                     只落台账 data/assistant/asks.jsonl（ask-ledger.ts：格式 / 校验 / 纯文本兜底）、立刻返回「这一轮到此结束」；assistant.ts 在那一轮终态时
                     投影成主对话里一条 askUser 回话（正文是纯文本兜底，移动端 / 飞书照着打字回），对不上哪一轮的 sweepStrayAsks 补。
                     提交 = 一条带 answers.askId 的 user 消息（POST /api/assistant/send），同一张卡只认第一次；网页卡 web/src/assistant/AskUserCard.tsx 按需 import()
src/role-proposals.ts 原地建角建议卡与审批落地（propose_role）
src/role-sessions.ts / src/role-workspace.ts 角色工作区按真实 roleId 分页会话列表与独立工作区目录管理
src/harvest.ts       任务过程收割 → vault 笔记（含旁观会话手动落盘 harvestObservedSession）
src/memory.ts        Memory 层：vault 的 memory/ markdown 文件即真相（用户直接看改）；
                     LLM 只能写 _candidates/ 候选（带证据），正式记忆由人合并；支持 POST /api/memory/candidates 统一安全合并追加全局候选（文件锁 + 全文指纹去重）；
                     内置轻量每日记忆提取（sweepDailyMemoryExtract / runDailyMemoryExtract，配置 memory.dailyExtract，按 scope 物理隔离 memoryExtractV2 状态、无证据不调模型）：
                     work 与 private 双侧仅在证据于单条同项目本人开发记录全段顺序命中、正文忠实且与已有决策无冲突时自动记入 projects/<slug>/decisions.md（带 <!-- auto:id -->、14 天可撤销），冲突/他人消息/modelInput/Shift 一律退回候选；完成后惰性刷新当日活动项目的自动现状 status.md
src/roles.ts         Role 层：两层研发组织落在 <scope>/roles/<id>/。type=lead 职能负责人（跨项目原则）/
                     type=project 项目专家（绑一个主项目当开发入口，主项目记忆每轮强制注入）；
                     记忆包读整个项目目录（project-knowledge.ts），chat / task 两档预算；V3 起 manifest 可选
                     origin（auto=自动建的）与 dirs（本机工作目录，派任务时 dirs[0] 当主目录）；V4 起
                     origin=domain（领域角色：项目专家形状，主项目是 vault 里没有代码目录的虚拟项目）与
                     history（曾用名：改名前的项目 slug，记忆包里单独一档「历史记录」，不许与 projects 重叠）；
                     旧 role.json 无 type 按 lead 读。组织约束（挂靠同 scope 在岗 lead、无环、
                     一个项目只留一个在岗专家、归档 lead 先安置下属）只在写入路径校验，
                     单份 manifest 的自洽性在读取路径校验（磁盘一律当外部输入，坏的整份作废）
src/project-memory.ts 项目知识候选与正式晋升：<scope>/projects/<slug>/_candidates/ → 人工晋升进
                     decisions（decisions.md）/ operations（operations.md）/ pitfalls（README.md ## 已知陷阱，区间保留写入；兼容旧 README 目标）；
                     项目知识只住项目目录，不复制进角色；精确判重保留小数/负号，同主题数值或极性反转判冲突不吞掉
src/project-status-doc.ts / src/project-status.ts 项目自动现状快照：<scope>/projects/<slug>/status.md（managed: true，确定性读取经 allowedRoots 授权主仓库默认主干已合入提交 + 已验证完成任务与收割，按 input_hash 惰性更新、检测外部手改自动暂停覆写、笔记接口服务端只读拦截）
src/role-auto.ts     自动角色：往一个 git 仓库派任务（/api/work、own work 缺省 role=auto）就有它的项目 Owner
                     （type=project + origin=auto + dirs=主检出目录，没有就建）；跨了几个项目且没有角色同时管时，
                     派发弹窗/角色页问一句要不要建跨项目角色（type=lead，人点头才建）。人建的角色只读不改，
                     归档的 Owner 不自动顶替，跨 work/private 合不成一个角色。dispatch.autoRole=false 整体关掉。
                     默认一个仓库一个 Owner，有几个模块也不拆；领域没分开的历史遗留单体仓库才拆：建一个 dirs 指向仓库的领域角色，
                     派到这个仓库时先按描述匹配它（不归、拿不准、没判完都交给 Owner；预览一律标 by=task，客户端才会重新预览并按预览结果提交），它的 worktree 从 origin 默认分支开（worktree-base.ts）。建它走 POST /api/roles/domain 带 dirs，界面表单没有这一项：这是一次性声明，不是常规操作。
                     该不该拆算不出来（跨模块提交比例 5% 和 6% 分不开），由人建角色来声明，不要做成自动拆。
                     主目录不是仓库（~/workspace、~）→ 按任务描述匹配领域角色（matchDomain：模型有把握才替人选，
                     拿不准预览给候选、派发时不替人挑；结果按描述缓存 30 分钟、同描述并发只问一次）。领域角色的 scope
                     建时定死，收割（harvest/capture 的根目录会话）按它分流——工作的活进 work/。曾用名：老仓库
                     （cockpit）由现在的 Owner 接，但不登记成它的工作目录，日志仍记在老项目名下
src/project-identity.ts 目录 → 项目身份（自动角色的主键）：必须是 git 仓库；linked worktree 归主检出
                     （git-common-dir）；slug=主检出目录名小写（与 harvest 记日志的 slug 同源），远程名作别名
src/project-knowledge.ts 项目记忆的读侧：README（定位/架构 + 独立保底已知陷阱，空骨架跳过）→ status.md（≤14 天 fresh / 15–30 天 stale / >30 天过期自动降级）→ decisions → operations → log/ 近期工作日志
                     → 其它文档目录，严格按 budget 硬上限压成摘要。README 骨架文本（含新旧兼容占位符）只定义在这里（capture 建、这里判）
src/role-context.ts  角色记忆进任务的「信封」：拼在首条消息最前面（Runner options 是严格白名单且键序是
                     Session 身份，append-system-prompt 也活不过 resume）。**所有展示首条消息的地方都必须拆信封**：
                     kernel 投影器换成一行 system(name=role) 提示，cc-sessions / transcript-history 拆掉再取标题与认领。
                     首条消息前面可能叠两层信封（角色记忆 + 用户的决定，顺序不定）：拆用 splitEnvelopes / stripRoleContext，别只认一层
src/vault-sync.ts    vault git 兜底同步（vault.autoSync 开启时）：定期 commit+push 到远端，失败静默重试不阻塞
src/shift/           V4 统一 Shift 定时调度器（data/shifts.json，支持 at / every / cron+tz / dates 四种原语、
                     isolated / persistent 会话、silent / announce / main 投递、休眠单次补跑、连续失败 5 次自动暂停、
                     最近 30 条运行记录、日历视图投影及 shift_* MCP 工具；替代旧 routines 与 role-automations）
src/schedules.ts     macOS 定时任务采集：launchd plist（plutil 转 JSON）+ crontab，运行态 launchctl list
src/dispatch.ts      编码任务派发（terminal/claude-bg/codex-bg + worktree）
src/task-outcome.ts  任务一个 run 收尾后的失败单口径（daemon reapOne 调）：0 结案 task-fail:<id>、130 / 143 人按的停只发 fyi、
                     不开单也不算 task-end-notice 的失败翻转、其余非零开 decide
src/skills/          角色 Skill 沉淀与管理：index.ts（读写/扫描）、role-envelope.ts（角色 Skill 注入）、routes.ts（API 路由）
src/runs/            Run append-only 事实层：accepted → dispatching → started → terminal；dispatching 表示投递结果
                     尚不可证明，owner/runner 重启必须收敛 unknown_outcome，绝不自动 replay；旧 accepted→started 可读
                     accepted/dispatching durable append 是 send/spawn 硬闸，失败时禁止越过 Provider 边界
src/runner/          独立 Runner IPC：Unix socket + 0600 capability + versioned 严格 envelope + 1MiB frame；
                     commands/events 两份 append-only journal，敏感输入/输出只进 0600 content-addressed blob；
                     accepted/dispatching 重启后只生成检查计划、绝不自动 replay；event 必须绑定 durable command，
                     sequence/started/terminal 严格；blob/quarantine 固定共用维护锁，锁序只能 blob→journal；
                     client timeout/断线只表示结果未知，重连按 commandId 查询；testing/fake-provider 有 runtime+import 双门，只供契约测试。
                     launchd runner plist/install/uninstall/health 已就绪；顶层 install.sh 先安全升级 Runner 再重启 daemon，
                     daemon 自身的 launchd/install.sh 仍不得触碰 Runner；unknown 结果用原 commandId 查询；
                     卡死命令只能按精确 commandId + `MARK_UNKNOWN_OUTCOME` 显式收敛，活跃 Runner 拒绝，原 journal 与 0600 审计都保留
src/providers/claude-code/ Runner 内 Claude Code Adapter：只收 normalized command、只产 normalized event；
                     start/resume/interrupt/approval-response/add-dir/set-access/new-session 经 durable hard gate，审批策略留在 Kernel；
                     Session mutex 防配置/发送竞态，control 等真实 ack；delta/usage/notice best-effort，关键 event 失败 abort→unknown；
                     图片走预授权 attachment blob（IPC 仍 1MiB），stdout/stderr 有界，shutdown 回收全部 Claude child
src/providers/claude-code/ 同一 Adapter 参数化承载 codebuddy（腾讯 CodeBuddy，CLI 是 Claude Code 协议克隆）：
                     providerId option 换 id 注册，命令换 `codebuddy`；CLAUDE_CODE_/CODEBUDDY_ 前缀环境都剥；
                     transcript 是私有格式（~/.codebuddy/projects，非 CC 帧）→ readHistory 显式拒绝；
                     CLI 无 --permission-prompt-tool（审批桥，真 claude 的 help 也不列它，探测=带旗标跑 --help 看退出码）→
                     standard 退化 --permission-mode acceptEdits 且不声明 approval 能力；
                     注册 opt-in（providers.codebuddy.enabled===true 才启），不进发布门/canary（第三方登录态易过期）；
                     CLI 装在 nvm 目录，runner launchd PATH 只见 ~/.local/bin → 用户机上放了自适应 wrapper ~/.local/bin/codebuddy
src/cli-catalog.ts    Claude Code / CodeBuddy 的档位与型号：跑 `<cli> --help` 解析 `--effort` 档位、CodeBuddy 的
                     「Currently supported」型号（内存缓存 6h，失败回退内置快照）；Claude 型号 = 别名 + ~/.claude.json
                     的 additionalModelOptionsCache。src/provider-catalog.ts 把三家拼成 /api/providers/catalog
src/codex-catalog.ts  Codex 模型目录：读 CLI 自己缓存的官方模型表 $CODEX_HOME/models_cache.json（型号/各档思考深度/
                     默认档/「Fast」档），按 mtime 复用解析结果；缓存缺失或损坏才用文件里的内置快照。别再手写型号表——
                     web/src/new/catalog.ts 与安卓/iOS 的内置表只是离线兜底，服务端 /api/providers/catalog 到达后覆盖
src/providers/agy/   Runner 内 Antigravity ACP 适配器（adapter.ts / protocol.ts / transcript.ts）：走 stdin/stdout JSON-RPC ACP，
                     支持流式增量、审批、model/effort/access/add-dir/new-session、自动压缩与空闲 TTL、额外 stdio MCP 预加载，
                     以及 noShell 严格 CLI 设置隔离（阻止原生 command/write_file 同时保留 ownward MCP）
src/providers/codex/ Runner 内 Codex 适配器：每轮独立 `codex exec --json`，resume 只凭显式 nativeRef/cwd/options；
                     CODEX_HOME 是 Provider option，不从 task mode 猜；默认补 128 KiB `project_doc_max_bytes`（尊重用户更大值）；
                     按 `engine` 压缩策略动态透传 `model_auto_compact_token_limit`（结合 config.toml/目录窗口与 70% 双上限，尊重用户更严格阈值，Runner 热重载生效）；
                     CLI 父 options 全放 `resume` 前且正文经 `--` 隔离；无可验证审批协议所以不声明 approval。
                     `noShell` 主会话强制 `features.shell_tool=false` + `approval_policy="never"` + `--sandbox read-only`（不给 `--add-dir` / bypass），
                     由 `agent-tools.ts` 注入 `mcp_servers.ownward.default_tools_approval_mode="approve"` 放行 Ownward 编排工具。
                     独立进程组、15min 可配置 idle watchdog、SIGINT→有界 SIGKILL 回收 descendants；图片临时物化纳入 runner audit
src/agy-catalog.ts   Antigravity 模型与思考深度目录探测，配合 cli-catalog.ts / codex-catalog.ts 由 src/provider-catalog.ts 拼成 /api/providers/catalog
src/kernel/connectors/ Connector Runtime：严格 manifest/API/namespace/capability；stable upstream id、whole-batch
                     预校验、durable checkpoint、spool evidence 重建 dedupe、背压、secret 白名单与正文脱敏。
                     内置源（lark/github）只经 ctx.publish，Action/卡片/未读由 durable policy consumer 投影。WorkBuddy/DeepSeek 是 Provider
                     Vertical 的 bypass 派发需 manifest 显式声明 tasks:full-access，且仍受全局 allowFullAccess 双门约束
src/kernel/approval/ 审批 seam（V3 P1.1）：一条审批 = 一个 Decision（id `${taskId}:${requestId}`，kind tool/bash/question，
                     policy {verdict, why}，state pending → decided / expired，outcome by policy/rule/human/timeout/all-access + via）。
                     ApprovalService 是唯一入口：approval-requested 一到（consume 钩子 → onRequested）按 档位 → 策略 → 规则 判
                     （decision.ts judge，纯函数）——能自动答的当场 respondApproval 记 decided、不进 pending、不弹任何东西；
                     只有要问人的才写 pending Decision、才发横幅 / 飞书卡（卡上带 policy.why）/ SSE `decision`。人工作答只走 decide
                     （幂等，已收敛 409 DECISION_ALREADY_SETTLED；高危命令 remember 只许 session，否则 400）；60s sweep 是同一条链的兜底
                     （补漏、6h 超时 expired、轮次结束 / 别处答过的对账）。持久化 data/kernel/decisions.jsonl 只追加、按 id 折叠
                     （journal 投影给不出 by / why，也没有「判过要问人」这一位——没它列表就会先闪「待批准」）。会话 DTO 的 pending[]
                     从 Decision 投影（带 decisionId / policy / rememberLimit；未判的 90s 内不露，超了照常露，防这条链坏了把审批藏起来）。
                     会话档位 approvalMode：ask（默认）/ never（每条都问，SessionRecord.approvalMode 落盘）/ all-access（= access full）。
                     接口：GET /api/decisions[?state&taskId]、GET|POST /api/decisions/:id、POST /api/dev/approval-mode；
                     飞书审批卡携带 decisionId 直调 decide（无 decisionId 的旧卡直接记日志忽略）
src/kernel/approval/notices.ts 决定回传（V3 P1.3）：人对一件事的决定（决策卡选项 / 拒绝审批的理由 /
                     POST /api/work/items/:id/note 补一句）一律 record() 成一条 Notice，data/kernel/notices.jsonl 只追加
                     （create / consume / release 三种行，notices-index.ts 增量折叠，跨进程领取时复核消费归属）。agent 下一轮首条消息最前面带「【用户的决定】」几行
                     （notice-envelope.ts，展示侧拆成一行 system(name=decision)「已告诉 agent：…」）。取用只有一个函数
                     kernel/sessions/turn-notices.ts takeTurnNotices：TurnSubmission.postTurn（/api/dev/send、
                     主助手追加、PR 转发、忙时队列 flush 全汇到这）。
                     先记消费再发：确定被拒 release 回未消费，结果未知保持（同一 identity 重试原样再带）；斜杠命令不带。
                     新加一个「人做决定」的入口就调 record()，别自己往会话里塞话
src/kernel/sessions/ service.ts 保留 KernelSessionService 门面。input-authority.ts 校验输入权及 controlVersion，
                     turn-submission.ts 提交，queue-recovery.ts 恢复与出队，runner-snapshot.ts 读一致日志，
                     session-history.ts 负责历史与缓存。稳定 DTO、SessionRepository.providerId 唯一分发、cwd/access/control
                     由 Kernel 校验；Runner 是唯一会话执行写链，历史 `source: "legacy"` 身份保持只读可见且按需导入初始历史；
                     Runner consumer 以稳定 command/run/session id 分页补读事件并双写 kernel/sessions.json+runs.jsonl；控制命令也先留
                     Kernel bridge acceptance，完成后凭当时授权 roots/access 重验再持久化 grant；控制权是 SessionRepository durable lease
                     读 socket 失败降级到本地 journal 并显式 stale，写仍 fail closed；turn 幂等只认 HTTP clientMutationId
src/usage-stats.ts   用量台账（SQLite，data/index/usage.sqlite）：GET /api/stats（设置页「用量」）只读它。只收 turn 级 usage
                     （request 级每次工具往返都重报缓存读取，加起来翻几十倍）；events.jsonl 按字节偏移 + 末条 eventId 增量读，
                     对不上（归档重写过）就全量重扫，eventId 主键幂等；archive/ 只在建库时扫一次。daemon 60s 一扫，库坏=删库重建。
                     费用取 result 帧的 model_usage_since_last_result（这条 result 的增量）：modelUsage / total_cost_usd 是 CLI 进程累计，
                     一个进程出多条 result（挂起等子代理汇报）时会重复计费。usage 的新字段不进 kernel 会话状态 tokens（runner-consumer 只挑老键）
src/session-index.ts 会话派生索引（SQLite+FTS5，data/index/sessions.sqlite）：侧栏 /api/dev/recent 与 /api/search
                     只读它，不再逐会话重放 journal；扫描按来源签名（runner 会话=该会话事件/命令尾巴+历史/归档文件
                     指纹；legacy/codex=文件 size:mtime）跳过没变的，daemon 5s 一扫；schema 变/库坏=删库重建，
                     POST /api/index/rebuild 手动重建。真相仍是 journal/session.json/rollout。
                     KernelSessionService 的状态缓存也按会话签名（不再用 events.jsonl 的 mtime——那会让任何
                     追加把全部会话缓存作废），投影器常驻只 apply 新事件（2026-09-13：原 states(all) 读 31k blob
                     整段阻塞 3.8s，daemon 每两分钟卡死 4-6s）
src/cc-sessions.ts   CC 会话旁观：~/.claude/projects 全量 transcript 列表 + 增量读（配合 codex-sessions.ts / agy-sessions.ts）
src/runner/agent-images.ts 会话图片仓：工具结果/transcript 里的图片块落 data/runner/agent-images/<key>/
                     （内容寻址 sha16 + wx 幂等，Runner 与 daemon 两个进程都写，无锁；全仓配额 GC），
                     journal payload 与消息只带 /api/agent-image/ URL——二进制绝不进 journal（1MiB 帧上限）
src/github-pr.ts     PR 工作台（gh CLI：列表/详情/diff/approve/merge）
src/calendar.ts      今日会议（lark-cli calendar agenda）+ 会前 10min 提醒
src/repo-panel.ts    引擎任务验收（git status/diff/commit/push/开 PR/清 worktree）
src/workbench.ts     工作台 API 分发入口与共享工具（各域路由见 src/{vault,lark,today,work,gateway,approvals,assistant,roles,rooms}/routes.ts）
src/vault-notes.ts   笔记 tab 的服务端：vault 索引、全文搜索、反链、图片（只放行位图，realpath 防符号链接越界）、
                     带 mtime 基线的保存（磁盘在别处被改过回 409，不静默覆盖收割追加）、「最近打开/收藏」存
                     data/notes-prefs.json（vault 相对路径，手机电脑共用）。前端 web/src/notes/model.ts 的纯函数
                     按 test/web-notes-cases.ts 那张表测（web/src/notes/model.test.ts）：阅读视图的待办/标题序号必须与切换 / 大纲一一对应
src/image-input.ts   入站图片的唯一判据：类型白名单 + 魔数嗅探 + 规范 base64 + 张数/单张/合计上限。
                     会话附件（kernel/sessions 落 Runner blob）统一走此校验
src/lark-state.ts    飞书会话元数据（预览/未读）
src/server.ts        Bun.serve：静态 UI + API + SSE (127.0.0.1:4517)；新前端壳 HTML 发出去前按 config.lang 改写 <html lang>（shellHtmlWithLang）
src/cli.ts           own CLI（配合 src/cli-helpers.ts）：status/doctor/logs/ask/work/tasks/task(show|send|stop)/done/roles/engine/shift/shares(publish|list|update|rollback|visibility|reset-code|delete)/git-hygiene/worktrees/stage/skills/plugins/approvals/runner-compact/test-notify/triage-now/heartbeat-now
src/release-train.ts / src/release-train-worker.ts 持久化批量合车发布队列（`data/rooms/release-queue.json` + 单例 `ai.ownward.delivery.train-<repoHash>` launchd worker）：同仓多交付卡并发上线合并为单次 verify-dev + promote-dev，支持冲突隔离、语义验证失败自动二分定位坏分支与异常中断自动恢复
scripts/stage.sh     V4 预发布与自动发布编排（`own stage [--ref <分支>] [--reset] [--ship]` / `verify-dev` / `promote-dev`）：双构建指纹（`runnerBuildIdentity` 仅哈希 `src/runner/entry.ts` 依赖闭包、`daemonBuildIdentity` 哈希全仓 `src/`+`web/`）、`$DEV/data/staging/.stage.lock` 并发锁（支持合车器可重入）、`verify.sh`、独立 `ai.ownward.staging.{runner,daemon}`（端口 4519）、API 探活、`stage-smoke.ts` 真 Chrome 冒烟；`promote` 在 Runner 指纹未变时跳过排空 5s 热切 daemon/Web，Runner 需升级且忙碌时立即移交单例 `$STATE/rollout.json` + `ai.ownward.staging.promote` 生效器并释放锁
scripts/stage-config.ts 预发布安全配置生成：基于生产 `config.json` 覆盖端口 4519、隔离 `data/staging-vault` 与 `-staging` worktree，关闭通知/事件源/外发
scripts/stage-smoke.ts 前端页面无头冒烟（`stage.sh` 第 6 步自动调用）。
                     daemon 读到 prerelease.enabled 仍不起碰共享状态的后台任务——新加定时任务时想清楚它碰不碰共享状态（vault、~/.claude、飞书、调模型），碰就放进 if (!staging)
src/util.ts          共用小工具 + 配置分层加载（config.default.json ← config.json 递归合并）
src/paths.ts         vault 路径唯一真相：所有落盘目录从 config.vault.root 派生（scope 分流开关也在这）
clients/macos/       macOS 桌面端：WKWebView 壳 + 内置阿柴悬浮桌宠（Pet/）+ 独立 DMG 自引导安装（DesktopSetup.swift / bundle-runtime.sh / smoke-dmg.sh）。
                     build.sh [--install] 出 ~/Applications/Ownward.app；默认连 4517，`defaults write ai.ownward.desktop url` 改；
                     --snapshot 截图模式验证 WebKit 下的页面与报错。说明见 clients/macos/README.md。
clients/ios/         iPhone 端（iOS 26+，SwiftUI + Liquid Glass，四标签：对话 / 工作 / 今日 / 更多）；build.sh + project.yml 构建，scripts/ios-release.sh 登记更新元数据，说明见 clients/ios/README.md。
clients/android/     Android 端（Jetpack Compose，四标签：对话 / 工作 / 今日 / 更多）；gradlew 构建，scripts/android-publish.sh + .github/workflows/android-release.yml 发版，scripts/android-release.sh --from-github 回填 daemon，说明见 clients/android/README.md。
web/                 前端（V3 起唯一的 web 工作台；V2 的纯静态旧 web/*.js 与 /legacy/ 在 V3 P3.2 删除，W1–W6 期间的新前端目录随之改名为 web/）：
                     Preact + @preact/signals 写 TSX（web/src/），Bun 自带打包器出静态产物 web/dist（gitignored，不提交）。设计真相 web/DESIGN.md。
                     preact 只在 devDependencies，打进框架 chunk——运行时零 npm 依赖不变。路由表只有一处：server.ts webStaticRoute（纯函数，
                     src/web-routes.test.ts）：`/`、`/index.html`（任意 query）回 dist/index.html；根上单段文件先找 dist（main.js / boot.js /
                     main.css / chunk-*.js，main.js 里 import("./chunk-…") 按根解析），找不到再找 web/public/（不经打包器原样提供：
                     style.css 皮肤 token、i18n-en.js 英文词典、i18n.js + strategy.html 策略扩展页 /strategy、icon.svg、manifest.webmanifest），
                     都没有就 404（旧 web 的 /tasks.js、/legacy/…、/next/… 一律 404，verify 第 6 步逐个探）。
                     dist 没建出来时 `/` 回 503 提示 `bun run build:web`，不假装有页面。Host/Origin 校验与远程 token 鉴权对这些路由照常生效。
                     路由解析与旧参数兼容在 web/src/route.ts；服务端拼链接（util.ts taskLink 等）只拼新形状 `?tab=work&item=<id>&view=chat`。
                     **快捷键表**在 web/src/shortcuts.ts（SHORTCUTS + 纯函数 resolveKey，按 ? 看；⌘K 面板里也有入口），焦点陷阱 / 回位在 a11y.ts。
                     **窄屏断点**：壳 640px（左轨变底部一排、抽屉变全屏 sheet），工作页 759px（列表 / 一件事只显示一个，返回键 = history 后退），
                     1023px（抽屉变浮层）；软键盘让位 viewport.ts（visualViewport → --kb-inset）。
                     首屏先后 first-screen.ts：看板 / 详情 / 会话先走，额度 / 扩展入口 / 置顶这些等首屏画完再拉；闲下来预取左右相邻 tab 的 chunk。
                     英文词典是 web/public/i18n-en.js：web/src/i18n-coverage.test.ts 守「100% 有译文」与 {N} 占位一致，
                     缺了跑 `bun scripts/i18n-web.ts` 看清单；删了界面串后跑 `bun scripts/i18n-web.ts --prune` 清掉没人引用的键
                     （词典分三段：① web/src 的界面串 ② 服务端 `字段: "静态中文"` 回给界面、前端 t() 整串查的 ③ 策略页 strategy.html 经 i18n.js 消费的）。
                     构建命令只定义在 scripts/build-web.ts（bun run build:web）：两次打包——web/src/boot.ts → boot.js（iife，head 里同步，
                     只回放皮肤）+ web/src/main.tsx 与锚点 web/src/framework.ts → main.js + chunk-*.js（ESM + --splitting，type=module；CSS 由入口带出成 main.css），
                     手写的 web/index.html 拷进 dist 时在 main.js 那行前插 modulepreload（资产全写根路径 /main.js、/boot.js、/main.css）——产物 = index.html + boot.js + main.js + main.css + chunk-*.js。
                     **分块（2026-11-07）**：main.js 只是壳（轨 / 路由 / 全局状态 / 通知 / 快捷键 / 通用「…」菜单 MoreMenu.tsx）；preact + signals 一块（framework.ts 锚出来，
                     不引别的 chunk，名字跨版本稳定）；各 tab 与页面走 lazy.tsx / pages.tsx 分块（含插件中心 web/src/plugins/ 与声明式自定义视图），再往下是弹层、面板、new/pane.tsx 的特殊页；设置页每个分节再各一块（settings/SettingsPage.tsx BODY，导航项悬停 / 聚焦预取，控制面草稿与 ApplyBar 留在页里共用）。
                     默认路由「工作」那块和它的静态依赖由构建写进 index.html 的 modulepreload（scripts/build-web.ts PRELOAD_ROUTES，从 metafile 算）；别的 chunk 在 import() 时 Bun 运行时自己补 modulepreload。
                     服务端缓存（server.ts webStaticCache）：chunk-*.js 是内容哈希，immutable 一年；其余 no-cache + ETag（304）。
                     **规矩**：① 组件里不许 import CSS，样式只进 web/src/styles.ts（顺序即层叠顺序；chunk 里 import 的 CSS 会被拆成没人加载的 chunk-*.css，styles.test.ts 守）；
                     ② 壳里的模块别静态引页面 / 组件（会把整块拽回 main.js）：用动态 import() 预热（例：app.tsx 预取新建选择器时并行准备工作页、草稿和派发表单，保证键盘确认后立即可输入）；
                     ③ 壳只要一个大模块里的一小块时按职责拆文件（例：work/decision-phase.ts 从 decision-model.ts 拆出），Bun 是整个模块落进一个 chunk 的。
                     预算两条，数只定义在 verify.sh 第 6 步：main.js 原始 80KB / gzip 30KB；首屏 JS（main.js + modulepreload 的 chunk）gzip 88KB。
                     **坑**：Bun 1.4.2 的 HTML 入口（bun build index.html）会解析 /style.css、/i18n-en.js 这类根路径引用，
                     磁盘上找不到就整包失败，--external 和 onResolve 插件都拦不住，所以不用 HTML 入口。
                     boot.js 是 head 里的同步 classic script：skin.ts 在首屏绘制前回放 ownward-skin-boot（逐字复刻旧 index.html
                     那段，含 /skin-asset/ 壁纸）；main.js 是模块脚本，解析完才挂载。皮肤 token 直接 <link> /style.css（web/public，纸墨 / 石墨两轨），
                     web/src/app.css 只放壳自己的 nx- 样式；英文词典读 /i18n-en.js 挂的 window.I18N_EN，语言偏好 key 沿用 ownward-lang。
                     **界面语言（W6）**按 config `lang`（zh | en | auto）：daemon 发壳时把 `<html lang="zh-CN">` 改成 zh-CN / en / auto（server.ts
                     shellHtmlWithLang，/api/state 也回 `lang`），i18n.ts 的 resolveLang（用例表 i18n.test.ts）按 localStorage 显式 zh / en >
                     壳上 lang > 浏览器语言（只有壳上是空或 auto 才看）定界面语言——auto 必须写成 auto 而不是留着 zh-CN，否则跟浏览器永远不生效。
                     地址只有一种形状 ?tab=&item=&view=（route.ts 纯逻辑 + router.ts pushState/popstate signal）；
                     item 的前缀决定中间栏画什么（new/route-kinds.ts）。assistant 与旧 new:assistant 是新建入口，new:consult:<id> 是跨事项提问草稿，as:<根发言 id> 是独立会话。
                     new:role:<id> 为指定角色草稿，new:dir 为目录派发表单，cc:<id> 旁观外部会话。
                     目录：role-workspace/ 角色工作区（桌面左侧列会话、中间原生聊天、右侧当前角色事项可整列关闭；点角色直达长期聊天、角标直达待处理事项；右栏默认关且单独记开合，按实际聊天空间 ≥480 占一列、否则右侧顶层 sheet（aria-modal/data-overlay，Escape 只关自己、Tab 不进背后聊天；手机列表页不渲染活动 sheet 只留偏好），窄屏错误提示独占一行，开合不进地址；左侧角色栏任意宽可开合；GET /api/work/role-sessions 按真实 roleId 分页，历史角色与无角色分开；过程面板为主区浮层，默认收起）；
                     work-library 旧入口重定向至新建会话。work/ 工作页（ListRows.tsx / SidebarGroups.tsx 按 DESIGN §6 画分组行、家族 ×n、peek 原地三键，
                     纯逻辑 list-model.ts；Peek.tsx = 列表 peek + 手机胶囊；壳状态（分组 / 组开合 / peek / 列表抽屉）在 state/work.ts 只进 localStorage；
                     输入区 meters.tsx ComposerQuota 与详情共用 quota-store.ts，跟随会话或草稿引擎。侧栏只切换派发默认值。键盘表 shortcuts.ts 按 DESIGN §8：1–6 / j k ↑↓ / Space / ⌘G / ⌘1）、
                     new/ ＋ 新建与派发（含 catalog.ts 引擎能力表 = 旧 workDialogChoice 的纯函数移植）、
                     assistant/ 主助手（model.ts = 旧 asThreads）、observe/ 「全部」模式与旁观、roles/ 角色选择与名片；
                     today/ 今日页（DESIGN.md §7）。TodayPage.tsx 总览、SessionBoard.tsx 会话看板（todayView=board）、Calendar 定时排期。看板聚合工作项与待决策列表，保留各项请求，详情和追问回原会话。
                     NeedsYou.tsx「需要你」= workItems needs-you 代表条 × pendingDecisions × 行动项（model.ts needsYou 合并去重，同一 sessionId 一张；Decision 卡三个键只走
                     submitDecision，复用 work/DecisionKeys.tsx）；bits.tsx 字形 / 分区头 / 卡壳；ActionCard.tsx 行动项；
                     headline / family 由 A 块服务端投影给出，合并前 model.ts 按可选字段读（没 headline 退回原话前 24 字，没 family 当代表条）；
                     「今天已收口」暂取看板上当天 done 的工作项（还没有飞行记录接口），右栏「项目」只列有动静的（看板计数 + /api/roles/stewards 未提交数）。
                     时间一律走 time.ts，时区取 /api/state 的 timezone（= config.timezone）；SSE 重连 3s×n 封顶 30s（V2 旧 web 同口径）。
                     类型检查单独一份 web/tsconfig.json（DOM lib + react-jsx/preact），根 tsconfig 不含它——verify.sh 第 6 步
                     构建 + tsc -p + 探活（壳、dist 与 web/public 的根文件、旧 web 文件与 /legacy/、/next/ 都 404、--path-as-is 穿越、dist 里不许有 chunk-*.css）
                     + 体积预算（main.js 原始 < 80KB、gzip < 30KB；首屏 JS gzip < 88KB）；第 3 步的 *dom-smoke.test.ts 在 web/ 下每个文件单独一个 bun 进程跑。
                     stage-smoke 抓前端各页（scripts/stage-smoke.ts SMOKE_PAGES），再用 CDP 校验角色工作区各档布局、面板默认收起与手动浮层、统一侧栏收起/恢复与窄屏浮层（layoutChecks）。
                     整套截图：`bun scripts/web-shots.ts --base <地址> --out <目录> [--dark] [--en] [--widths 1440,1280,1024] [--only 片段]`（只 GET，对预发布也安全；出 png + index.txt；别和 verify 并发，第 6 步重建 dist 会拍到白页）；CDP 封装在 scripts/cdp.ts。
                     审批（W1b → W6 请求坞）：对话里不再画审批卡——work/Dock.tsx（+ dock.css）接管输入框位置，这件事当前唯一待处理的 Decision
                     （会话 pending[] 按 at 最早的那条，其余只报「队列里还有 n 个」）：头部锁 + 「需要你批准：运行命令 / 写文件 / 回答」+ 等待时长 +
                     风险芯片；正文 等宽原文 · 为什么问你 · 三个键（允许一次 ⏎ / 本任务都允许 / 拒绝 esc）+ 更多 ▾（2 小时 / 总是，必须点按）；
                     ≤640 变底部卡（没有「总是」）。三个键是 work/DecisionKeys.tsx，列表 peek 与今日页「需要你」卡复用同一个（rememberLimit 决定灰哪档）。
                     作答只调 POST /api/decisions/:id（state/decisions.ts submitDecision，规则 13），以回包的 decision 为准：409 DECISION_ALREADY_SETTLED
                     显示「已在别处处理」、400 / 503 摆服务端 msg，不假成功；decisionId 为空（判定链没过）只显示「正在判定…」、会话改 2s 轮询，
                     不退回旧的 dev 审批接口。SSE `decision` 到了就刷当前会话和列表「等你」行（那一句话读 GET /api/decisions?state=pending）。
                     设置 → 审批（settings/ApprovalsSection.tsx）：四道人工门 · 策略（后端没有开关的不画死开关）· 已记住的授权一张表（范围 / 命令模式 /
                     角色·项目 / 批于——规则带 taskId（approval.ts RuleOrigin，W6 起 decide 时记下），没有的算「旧规则」，可「导出并清空」=
                     POST /api/approvals/revoke-many，整张表先备份再撤、记一条审计）· 最近已决定。
                     纯逻辑在 work/decision-model.ts（有单测）
                     W6 新设计（DESIGN.md，2026-11-04）主区与面板（C 块）：主区永远是「头卡 + 对话」——work/Item.tsx 标题区（headline + 原话副标题 + 芯片行）、
                     work/ReportCard.tsx 汇报卡（有结论）/ work/RunningCard.tsx 进行中卡（在跑 / 等你），纯逻辑在 work/card-model.ts（标题兜底、流水线步、头行结果、指标、检查页判据、
                     「这一轮在做」；有单测）；对话 work/ChatView.tsx 是 Linear 式评论流（滚动 work/follow.tsx：一律从最新消息开始、人在底部才跟随、离底一屏浮出「↓ 最新」、End / Home，
                     主助手 / 旁观 / 随便问共用，冒烟 work/follow-dom-smoke.test.ts），审批卡不再进对话——对话与输入框之间是请求坞 work/Dock.tsx
                     （C 块只放占位：firstPendingFor + 现有 DecisionCard；D 块换成真坞，接口 `<Dock sessionId />` 不变），输入框 work/Composer.tsx 在坞里有东西时降级
                     （dockBusy），并导出 focusComposer / insertIntoComposer 给「追问」与「评论这一行」。面板 work/Drawer.tsx 四页 过程 / 改动 / 任务 / 检查（旧「审批」页删掉，
                     「仓库」页并进改动页）：改动页读 GET /api/dev/repo（work/repo-state.ts 按会话缓存 20s）+ /api/dev/repo/diff（本轮 / 本任务）+ /api/gh/pr/diff（对 main，要先有 PR），
                     diff 解析是纯函数 conversation/diff.ts（有单测）；样式 work/conversation.css（主区）+ work/panel.css（面板）。地址：view=conclusion|chat|process 三页签取消，
                     route.ts 只把 view=process 映射成 drawer=process；drawer=process|changes|task|checks|off（off = 人关了，刷新不再按「≥ 1440 默认开过程页」的规则弹开；
                     repo 是 changes 的别名，approval 解析到就丢），面板此刻开在哪页看 state/drawer.ts panelTab（resolveDrawer 有单测）。冒烟 work/main-dom-smoke.test.ts。
prompts/decision-rules.md  triage/heartbeat 的决策规则（行为即配置）；GitHub 只有「自己 PR 的 CI 失败 / request changes、指派的 review、直接 @」进通知
prompts/owner.md           owner 个人画像（gitignored，install.sh 生成，前置注入所有决策；模板 prompts/owner.example.md）
prompts/heartbeat.md       心跳检查清单（行为即配置，阈值以此为准）
prompts/assistant.md       Ownward 主会话编排规则（查记忆 / 派新任务 / 追加 / 问用户 / 双脑论证 / Shift；行为即配置）
prompts/assistant-simple.md 主会话不可用或 assistant.mode="simple" 时的降级一次性分派规则
config.default.json        全量默认配置（进 git）；config.json 是本机覆盖层（gitignored）
AGENTS.md                  仓库开发与配置约定；完整配置表和运维手册见 docs/configuration.md
```

## 修改守则

1. **不要破坏数据契约**：data/ 下的 jsonl/json 格式、API 响应结构、SSE 事件名——web 前端、移动端与 API 是同一契约的两端，改必须同步改；
   改到三端解码样例覆盖的接口时同步维护 `test/contract/payloads/` 并在两端跑解码测试
2. **人工审批门是设计，不是缺陷**：evolve 上线审批、routine 草稿人审、memory 候选人工合并——这三道门不许自动化掉
3. **prompts/ 是注入型行为配置**：每次决策调用全文进 system prompt——改动要克制体积；
   规则写给小模型（haiku）读：短句、无歧义、给例子；时间阈值只写在 prompts/heartbeat.md，不要两处定义
4. **风格**：中文注释说"为什么"，代码自解释"是什么"；运行时零外部依赖是底线（bun 标准库 + 系统命令；
   typescript/@types/bun 是 devDependencies，只喂 verify 的类型检查门，不算破例）
5. **已知陷阱**（血泪，别再踩）：
   - bun build / bun run **不做类型检查**：对象字面量漏必填字段、改接口不改调用这类错静默放行
     （2026-07-29 曾因此丢了一天日报：收割 push 里误删 text 字段，夜里 digest 崩掉且占坑不重试）。
     verify.sh 的 tsc --noEmit 步骤是唯一拦截点，别删；worktree 里它会自动 bun install dev 依赖
   - lark-cli event consume 把 stdin EOF 当退出信号 → spawn 必须 stdin:"pipe"
   - Bun.serve 默认 idleTimeout 10s 掐 SSE → 已设 120
   - claude -p 必须 DISABLE_OMC=1 + --disallowedTools 全禁（sonnet 会想调工具）
   - Bun spawn 的 cwd 不存在时报 ENOENT 'claude'（误导性），先 mkdirSync
   - launchctl bootout 后立即 bootstrap 会 EIO → install.sh 已带重试
   - 一次性部署/回滚绝不能用 `launchctl submit`（它会推断 KeepAlive，脚本结束后约 30 秒再次执行），
     也不能由 daemon `nohup`/派生 updater（bootout 会连进程组一起杀）。统一走 `deploy-helper.ts` 生成的
     独立 launchd plist：`RunAtLoad=true`、`KeepAlive=false`。主动重启 intent 必须绑定 boots.json 中精确的
     healthy generation+pid，单次消费；server 真正 listening 后才 markHealthy，但观察窗内短命仍算启动失败。
     rollback helper bootstrap 成功后才写可过期 lease，派发失败/lease 过期必须允许下一代重试。`launchd/install.sh` 只管 daemon，
     不得顺手安装/重启未来 runner。
   - launchd 不读取交互 shell 的 PATH：one-shot plist 必须注入 `OWNWARD_BUN=process.execPath` 和含其目录的完整 PATH；
     helper/schema/rollback 一律调用绝对 `$OWNWARD_BUN`，不能裸写 `bun`。
   - 派生长命后台进程不能用带 stdout 管道的 run()——子进程持有管道写端，text() 永远等不到 EOF
   - 别用 nohup 派后台任务：launchd 服务重启（kickstart -k）连坐杀整个进程组，nohup 挡不住，
     死前来不及写 OWNWARD_EXIT 标记 → 任务永远挂 running（血泪：codex-bg 挂 17 小时「运行中」）。
     bg 任务一律 managed 子进程（Bun.spawn + exited 处理器）；无 engine 标记的历史任务靠 reap 的 pid 死亡兜底；
     spawn 的 stderr 管道必须有人读（不读塞满缓冲区卡死子进程）
   - CC stream-json 协议半逆向（参考 clawos/clawd cc-integration.md）：`--verbose` 必带否则报错；
     control_response 的 updatedInput 必须 camelCase（zod strict 静默丢 snake_case）；
     isSidechain/parent_tool_use_id 帧要丢（子 agent 流污染主对话）；model='<synthetic>' 帧只丢
     "No response requested."（拒绝工具占位）——其余全是限流/登录过期/API 错等真错误，必须透出
     （曾一刀切全丢，用户对着死寂的会话连发消息不知道撞了限流）；
     AskUserQuestion 经 can_use_tool 到达，答案走 deny-message 通道回传（updatedInput+answers 形状未实证）；
     CC 卡住不响应 SIGTERM，杀进程一律 SIGKILL；resume 凭 system.init 回报的 session_id；
     斜杠命令 stream-json 全认识（2026-07-29 实测）：user 帧文本发 "/xxx" 即可——能执行的直接执行
     （/compact 走 system.status 帧回报过程），headless 不可用的回 synthetic 说明文本；
     init 帧带 slash_commands 全量表（含用户自定义命令），引擎存到 s.commands 供输入框补全。
     所以 Ownward 对斜杠命令的策略是全透传，只拦自己语义的 /new（/clear 同义）；
     resume 时 CLI 会先补发上一轮遗留的后台任务通知（system.task_notification），并为它单独走一个
     **伪 turn**：init + result(`origin.kind="task-notification"`)。把这条 result 认成 turn 终结，
     runTurn 会立刻 SIGKILL CLI，而用户消息还没被 CLI 从 stdin 读走 → 消息静默蒸发、run 却记 completed、
     前端一句提示都没有，且每次 resume 复发（2026-08-31 实撞，一个会话就此报废）。
     result 必须按 origin 过滤，通知本身必须透出——agent 上一轮多半承诺了「后台跑完自动怎样」，
     而那个进程早随上一轮的 CLI 一起没了
   - Agent 子进程归独立 Runner；daemon 重启不改写 Run 结局，WorkTask 只按 Runner terminal 事件收敛
   - **同 Provider 换模型/思考深度是就地改（set-options），不是接力**（2026-09-05）：两家 CLI 原生都支持带新参数续聊
     （`claude --resume … --model/--effort`；`codex exec -m … resume <thread>`，rollout 逐轮记录的 model 随之切换）。
     接力会新建 Session 只带 40 条截断快照，原生上下文全丢。adapter 侧 options 的**键序是 Session 身份的一部分**
     （resume 快照按 JSON.stringify 比对），改完必须经各自 protocol 的 parse 重建；Runner 没有内存态时 set-options
     直接 completed——不是假成功，下一轮 resume-run 本来就显式携带 Kernel 持久化的 options
   - **终态事件 ≠ Provider 已经放手**：adapter 是先发 terminal 事件、再在 finally 里回收进程与
     `session.turn`。这中间的百来毫秒里，日志/`busy()` 都显示「不忙」，硬发进去却是
     PROVIDER_SESSION_BUSY —— run 立刻 failed 且一个字没产出，而命令已经进 command journal，
     消息照样上屏：用户看着自己发出去了，agent 从没收到（2026-08-31 实撞：上一轮终态
     11:20:10.317、队列 flush .441、failed .464，排队那句话就此蒸发）。
     **每个 adapter 在判忙之前都必须先等上一轮清理完**（claude 的 `awaitTerminalCleanup`，
     codex 同名方法 2026-08-31 补齐）。队列 flush 卡的正是这个点：它按终态事件触发，天生撞窗口。
   - terminal 任务的 `claude` 必须剥掉继承来的 CLAUDE_CODE_*（SESSION_ID/CHILD_SESSION/ENTRYPOINT/EXECPATH）：
     从某个 claude 会话里开出来的 Terminal.app，`do script` 新窗口会带这些变量，导致新任务被当成那个父会话的
     子会话、transcript 写进父会话目录 → Ownward 按 cwd 找不到会话（任务在 Terminal 正常跑但工作台看不到）。
     launchTerminal 已用 `env -u` 清理。terminal↔会话认领按"首条 user 消息==任务原文"确定性匹配，别用 cwd+最新 mtime（会误配 daemon 自己的 claude -p）
   - **人工写接口只认人**（评审第 2 条）：`POST /api/decisions/:id`、`/api/dev/approval-mode`、`/api/dev/set-access`、
     `/api/approvals/revoke`、`/api/approvals/revoke-many`、`/api/work/items/:id/note`、`/api/actions/choose` 要页面会话（ui_session cookie + same-origin）或远程模式的 token，本机无 Origin 的 curl 一律
     403 HUMAN_ONLY（server.ts isHumanOnlyRoute）；审批策略对命令里出现 daemon 地址（127.0.0.1 / localhost:dashboard.port）的一律问人，
     规则侧它是高危键 `ownward api`。注意 cookie 只验形状不验签发，能伪造请求头的本机进程仍过得去——真正挡 agent 的是审批那道门
6. **验证**：改完在 worktree 根目录跑 `./verify.sh`，全绿才 commit；提交信息用中文 conventional commits。
   - **验证门自己必须与环境解耦**（2026-08-22 血泪）：daemon/runner 起的 shell 会导出生产的
     `OWNWARD_SOURCE_ROOT/CONFIG_ROOT/BUILD_IDENTITY`（CONFIG_ROOT 还指向冻结的 release 快照），
     从这种 shell 里跑测试等于"拿生产的源码根验 worktree"，稳定假红 10 条且看起来像真 bug。
     verify.sh 开头已把这几个变量全 unset，别加回来，也别在别处只覆盖 DATA_ROOT 就当隔离好了。
   - **手动起 dev 服务同样要清 `OWNWARD_*`**（2026-11-02 实撞）：从生产 Runner 派生的 shell 带着生产的 CONFIG_ROOT，只设 `OWNWARD_DATA_ROOT` 就起 `dev/src/daemon.ts`
     读到的是生产配置：连接器和外接 vertical 先起来（飞书消费者已连上），最后才在绑 4517 时失败退出，活了不到一秒。要重启 dev 就走 `stage.sh`，或照它开头 unset 全部 `OWNWARD_*`。
   - **并发测试不许断言时限**：journal 锁等待只有 50ms，是按生产并发（单实例 Runner）定的；
     多进程抢锁时 `RUNNER_JOURNAL_BUSY` 是契约内结果。测试要按契约重试后断言"不丢不重"，
     直接断言"全都能在 50ms 内拿到锁"会随机假红（整套测试并行跑时机器一忙就挂）。
   - **`bun test` 的路径参数是子串匹配，必须传绝对路径**：传相对路径时，bun 会把子目录里的同名测试全跑一遍，verify.sh 已统一拼 `$PWD/` 前缀。
   - **测试不许吃运行环境的 config.json**：`CONFIG_ROOT` 默认就是 checkout 根目录，主检出那份是
     真实生产配置（`allowFullAccess: true`、3 条 allowedRoots）。依赖"某开关是关的"的断言必须自己
     `cfg.x = ...` 钉死并在 finally 还原；spawn 子进程要显式传 `OWNWARD_CONFIG_ROOT` 指向空目录
     （只吃 config.default.json）。踩过两条：SessionService 的 bypass 拒绝断言、terminal adopt 的
     receipts 落盘断言，都是在 worktree 绿、主检出红。
7. **不要动**：data/（运行时数据）、launchd Label `ai.ownward.v4.daemon` / `ai.ownward.v4.runner`（客户端 kickstart 与调度保护写死）、端口 4517（客户端写死）、三道人工审批门（见第 2 条）
8. **安全护栏（双模型评审后加固，别删）**：
   - server.ts 入口的 Host + Origin 校验是 localhost API 唯一的 CSRF/DNS-rebinding 防线——删了任何
     恶意网页就能 fetch 打 4517 派任务=RCE。原生客户端不带 Origin（放行），本地 web 同源（放行），
     只拦跨站/伪造 Host。listenAll 远程模式走 token 鉴权，不受这层影响。
   - vault 路径校验必须 `startsWith(VAULT_ROOT + "/")`（不是裸 VAULT_ROOT）——否则同前缀目录（vault-evil/）越界。
   - 飞书卡片回调 handleCardAction 是正向断言 operator==本人才放行（不是「不等才拒」）——别改回负向过滤。
   - codex 追问轮起始 writeFileSync(logFile, "") 清空是有意的：清掉首轮 OWNWARD_EXIT，否则 reap 二次
     触发通知/收割（codex log 极小，旧标记一直在 2000 字节尾窗内）。codex 引擎状态机与 claude 对称：
     首轮 OWNWARD_EXIT+reap（通知一次），追问轮 updateTask 静默收敛。
9. **不许假成功（借鉴 raft.build 的 wake 契约，成本最低收益最高的一条）**：
   「你的意思是丢弃时，不要回答收到。」返回 ok / 2xx 只能表示**事情真的做了，或已确定性排队去做**。
   - 反例都在本仓库发生过：CC 的 `model='<synthetic>'` 帧一刀切全丢——用户对着死寂的会话连发消息，
     不知道撞了限流；codex-bg 被 launchd 连坐杀掉却没留退出标记，任务挂了 17 小时「运行中」。
     两个都是同一类 bug：**上层以为成功了，实际什么也没发生**。
   - 具体要求：① 接口被迫存在但没实现时，显式报错/记日志，**绝不静默 no-op**；
     ② 丢弃必须可观测——队列溢出、批量截断、过滤掉的帧，都要有日志或计数，不许悄悄少几条；
     ③ 失败要分类（认证失效 / 忙 / 协议不匹配 / 注入失败），别一律吞成「成功」或「未知错误」；
     ④ 有兜底机制不等于可以不做对：reap 的 pid 兜底、terminal 的 15 分钟沉寂兜底都是**后备**，
     不是「主路径可以不可靠」的许可证。
10. **两条投递通道语义相反，别统一**（同上来源）：
   - 「必须被处理的」= spool/queue.jsonl 事件、actions（确定性准入的待办）、agent 唤醒/退出上报：
     至少一次，消费成功前不许丢，失败要留给下轮重试。
   - 「观测用的」= feed.jsonl 通知流、健康指标、飞行记录：**至多一次，容忍丢失**，
     绝不允许为它加重试/ack 机制去和关键路径抢资源，也绝不允许它阻塞主流程
     （cc-hook 的收尾是 fire-and-forget 就是这个原因：harvest 要调模型，不能卡住钩子的 3s 窗口）。
   - 想给观测路径加可靠性之前，先回来改这一条——两条通道的可靠性等级是设计，不是遗漏。
11. **输入队列只能按 id 撤，不能按下标改**（2026-08-22 修订，原文是「一律只读」）：
   - 队列项带稳定 `id`（`QueuedItem.id`，进程内唯一）。`GET /api/dev/queue` 是投影；
     写只开一个口子——`POST /api/dev/queue {action:"remove", queueId}`，撤一条还没发出的消息。
   - **绝不按下标操作**。客户端手里的队列是轮询快照，下标随时会因为本轮结束、队列合并发出而错位；
     按下标撤等于随机删掉另一条，而且神不知鬼不觉。当初把队列整个改成只读就是因为这个，
     不是因为「队列不该可写」——修的是身份，不是权限。
   - 撤不到（本轮刚结束、这条已经合并发出）必须回 409 `QUEUE_ITEM_GONE` 让用户看见，不许静默回 ok（同规则 9）。
   - **legacy 和 Runner 两条链都必须有队列**（2026-08-22 补）。Runner 早先没有：忙时发消息直接下 command，
     adapter 回 `PROVIDER_SESSION_BUSY` → 这条 run failed；而消息已经进了 command journal，照样显示在会话里。
     用户看着自己发出去了，agent 从没收到，全程没有一句提示——比排队坏得多。忙时一律入队，绝不硬发。
   - Runner 的队列**落盘**（`session-input-queue.json`，0600），legacy 的在内存里，区别有理由：legacy 的
     Provider 是 daemon 的子进程，daemon 一死那轮跟着死，队列没了正好；Runner 的 turn 跑在 runner 进程里，
     daemon 重启它照样在跑，内存队列这时会把排着的话悄悄丢掉——丢的正是「轮次很长」这种最需要排队的场景。
   - 队列语义（`/btw` 识别、斜杠命令独占一帧、合并顺序）只有一份实现：`kernel/sessions/input-queue.ts`。
     两条链各写各的，迟早漂移成两种行为。
   - flush 必须校验租约（`control === "ownward"`）：本轮跑着时用户释放了输入权，队列留着等重新接管，
     否则绕过「非 ownward 不许发」。发送失败原样放回队首——顺序是用户说话的顺序，不能因为一次失败被打乱。
   - 客户端重试（同 `clientMutationId`）既不许重复下发也不许重复排队：bridge 按它复用 identity，队列按它去重。
   - edit / clear 仍然不提供：edit 等于替用户改他说过的话，clear 的语义用中断（interrupt）表达更准。

12. **工具流默认折叠，但失败不许折没**（2026-08-22）：
   - 会话里连续的工具调用（Edit/Bash/Read…）在客户端折成一组，收起态只回答三件事：还在跑吗、
     跑到第几步、有没有出错。一轮几十次调用一条一行能把整屏铺满，而路径和参数是要用时才展开的东西。
   - **出错条数必须留在收起态的标题上**（`⚠️ 出错` / `⛔ 已拒绝` 计数，标红）。折叠省的是过程不是结果；
     把失败一起藏进折叠里，就是规则 9 的「假成功」换个地方犯。
   - **不许为了折得更整齐去重排消息顺序**。图片行（agent 的截图/读图）是内容不是过程，遇到就断组，
     宁可多分一组——顺序被动过的流，看的人没法信任。
   - 分组是纯逻辑，和渲染分开放（安卓 `ui/Feed.kt` / `Components.kt`，iOS `UI/Feed.swift` / `UI/Split.swift`，网页 `web/src/conversation/fold.ts` / `split.ts`）：
     分错了要么撞上展开态的 key（安卓当场炸 LazyColumn 的 key 唯一性，网页是展开态串到别人身上），
     要么悄悄吞掉一条消息，几种肉眼都看不出来，必须有测试盯着。
   - **三端（web + iOS + Android）各一份实现，就必须各一份测试、且用同一张预期表**（`web/src/conversation/split.test.ts` ↔
     安卓 `FeedTest.kt` ↔ iOS `FeedTests.swift` / `SplitTests.swift` 一一对应）。同一个会话在手机和电脑上折法不同，等于给了用户两个事实；只靠「改的时候记得同步」防不住。
     跑：`cd clients/android && ./gradlew :app:testReleaseUnitTest`、`cd web && bun test src/conversation/split.test.ts`。
     V2 的旧 web（`web/*.js` 纯静态）已删除，下面各张表里的「web」一律指 `web/src/`。
   - **移动端的审批卡与「工作」页同样三端一张表**（2026-11，V3 移动端对齐）：卡片状态机 / rememberLimit → 「记住」禁用 / 作答 body /
     档位文案与可用性 = `web/src/work/decision-model.test.ts` ↔ 安卓 `DecisionModelTest.kt`（`ui/DecisionModel.kt`）↔
     iOS `DecisionModelTests.swift`（`UI/DecisionModel.swift`）；分组 / 一句状态 / 角色色哈希 / ageText = `web/src/work/list-model.test.ts`
     ↔ `WorkModelTest.kt`（`ui/WorkModel.kt`）↔ `WorkModelTests.swift`（`UI/WorkModel.swift`）。判列只在服务端（`src/work-items.test.ts`），
     移动端按 `column` 分组、不重判。两端作答一律 `POST /api/decisions/:id`（body 补 `via:"mobile"`），只有 pending 没有 `decisionId`
     （还没被判、90s 宽限后露出来的）才回退旧 `/api/dev/decision`；409 `DECISION_ALREADY_SETTLED` 画成「已在别处处理」，不是错误。
     坑：pending 的 `at` 在 Runner 链是 ISO 串——安卓曾写死 `Long`，整份 AgentState 解码失败（现收 JsonElement，`atMs` 取毫秒）；
     iOS 的 `URLSession.bytes.lines` 吞空行，SSE 不能靠空行分帧（`SSELineParser` 读到 data 行就出帧，daemon 每帧单行 JSON）。
   - **移动端 V3 M2（一件事页 / ＋ 新建 / 主助手 / 深链 / 胶囊条）同样一张表**：主助手分块 `asThreads` = `web/src/assistant/model.test.ts`
     ↔ 安卓 `AssistantModelTest.kt`（`ui/AssistantModel.kt`）；＋ 新建的联系人分组 = `web/src/new/contacts.test.ts` ↔ `ContactsModelTest.kt`；
     `ownward://` 深链 `parseAppLink` = 服务端 `src/app-links.ts`（格式真相）↔ `RootNavigationTest.parseAppLinkSharedTable` ↔ iOS 同名表
     （编码的冒号 `%3A`、`+` 不是空格、不认识的 view 退回 chat、未知路径 / 缺 id 返回 null）；胶囊条一键批准 `quickApprovable` 是移动端加的一列
     （`DecisionModelTest`「胶囊条一键批准」↔ iOS）：只给 `policy.verdict == "ask"`、非提问、`rememberLimit` 已知且 ≠ `session` 的，高危的点了只开卡。
     `GET /api/decisions` 与 SSE `decision` 的 Decision 自带派生字段 `rememberLimit`（`rememberLimitOf` 一处算，commit 重算、旧行读时补齐；`limit=` 也认了），客户端直接使用该字段，缺失时一律按高危（不可一键批）处理，不再额外请求会话接口兜底。JVM 的 `Collator(zh)` 不做 CLDR 的汉字前置，联系人排序显式「首字是汉字的在前」再按拼音，
     否则单测和真机（ICU）排出两种顺序。过程页一次一轮（`splitTurns`：user 切轮，第一问之前的单独一轮），组内仍用 `foldToolRuns`、失败的组默认展开。
     本机没装 iOS 模拟器运行时时 `xcodebuild` 找不到 destination：纯逻辑表可以把 `Models / OwnwardClient / Feed / DecisionModel / WorkModel /
     Verticals / Lang` 软链进一个临时 SwiftPM 包在 macOS 上 `swift test`。
   - **主助手的问卡与「了解情况」也三端一张表**（2026-11-07，移动端 1.9.0-alpha）：预选 / 切换 / 能否提交 / picks / 作答正文 = `web/src/assistant/ask-model.test.ts`
     ↔ 安卓 `AskModelTest.kt`（`ui/AskModel.kt`）↔ iOS `AskModelTests.swift`（`UI/AskModel.swift`）；了解情况挂哪一块 / 2 小时窗 / 状态字 / 计数 / 计时 /
     正在问谁 = `web/src/assistant/model.test.ts` ↔ `AssistantModelTest.kt` ↔ `AssistantModelTests.swift`；「等你回答」判在服务端（`askWaiting`，
     `src/work-items.ts`），移动端按 `column` / `reason` 画。作答 = `POST /api/assistant/send` 带 `answers`，正文由服务端按 picks 重生成，
     同一张卡的 `clientMutationId` 没回包要复用；「这张卡已经答过了」算成功。主助手回话正文三端都按 markdown 画且可选字（error 与人的话保持纯文本）。
   - **移动端 V3 M2 的几张共享表**（2026-11）：深链 `parseAppLink`（格式以 `src/app-links.ts` 为准：item / decision / today，id 先解码再拆，
     decisionId 按第一个冒号拆；认不出一律不跳）= iOS `RootViewTests.linkTable` ↔ 安卓 AppLink 测试，两端同一组 URL；
     胶囊条一键批准 `capsuleQuickApprovable` = 只给 `policy.verdict=ask`、非提问、`rememberLimit` 已知且不是 session（高危）的，
     rememberLimit 直接取 Decision 自带值，缺失一律当高危（`DecisionModelTests.capsuleTable`）；
     主助手分块 `asThreads` / `asThreadState` = `web/src/assistant/model.test.ts`；＋ 新建联系人 = `web/src/new/contacts.test.ts`；
     「过程」页分轮 = `splitConversation`（iOS `UI/Split.swift`，用例原样搬自 `web/src/conversation/split.test.ts`，主对话本身仍按 Feed 折叠）。
     胶囊条的数据源是 `GET /api/decisions?state=pending` + SSE `decision`（当前会话外的也处理：新增震一次，decided / expired 移除）。后台拉取 / 本地通知不做，通知只靠飞书卡片的深链。
   - **移动端 V3 M3（今日 / 来源）同样一张表**：今日页 = 原收件箱改名（路由 `today`，旧版本记下的 `inbox` 归一到它；审批区去掉，只走胶囊条与工作页），
     纯逻辑 `ui/TodayModel.kt` = `web/src/today/model.ts`（`TodayModelTest.kt` ↔ `web/src/today/model.test.ts`：任务类不进今日 / approve 排前 /
     本周目标 / 项目健康）；页头「N 件待办」= `todayPendingCount` = 行动项 + 运行关注 + 待审报告草稿。
     `OwnwardClientTodayTest` 用 MockWebServer 断言 `/api/actions/state`、`/api/lark/*` 与 `/api/feed` 的路径与请求体。抽屉「来源」= 通知流 + 飞书只读，`ui/SourcesModel.kt` =
     `web/src/sources/feed-model.ts` + `lark-model.ts` 只读那部分（`SourcesModelTest.kt` 同表）。时间一律按 `/api/state.timezone`，设置页写明是哪个时区。
     后台拉取 / 本地通知按约定不做。
   - **契约 payload 样例是三端解码测试的共同输入**：`test/contract/payloads/<name>.json` 是隔离样例响应（无真实个人数据），供两端解码测试共用。
     安卓 `clients/android/app/src/test/kotlin/ai/ownward/app/data/PayloadDecodeTest.kt` 用 App 真在用的模型解（gradle 经系统属性 `ownward.payloads` 指到仓库根 `test/contract/payloads`），
     断言关键字段解出来且不是默认值（Decision 的 rememberLimit / policy.why、WorkItem 的 column / who.color、线程 fromOrd、会话 pending 的 question / options、SSE 帧）。
     iOS `clients/ios/OwnwardTests/PayloadDecodeTests.swift`（单独成文件好软链进 SwiftPM 包跑）读同一目录、同一组断言（路径按 `#filePath` 解软链后回推仓库根，SwiftPM 临时包里也找得到），别另造 fixture——两端各写各的样例，等于又回到「两个事实」。
   - **iOS M3 补充**（与上面安卓 M3 同表）：iOS `UI/TodayModel.swift`（`TodayModelTests.swift`，「N 件待办」那列是 `countTable`；任一来源失败页头不说「都处理完了」）、
     `UI/SourcesModel.swift`（`SourcesModelTests.swift`）、`effectiveRememberLimit`（`DecisionModelTests.limitTable`）。iOS 今日页的数据走 web
     `today/store.ts` 那批接口，`/api/inbox` 只读 vets（方案论证）；行动卡里 vet: 的不重复摆（方案论证区已有），但照算进 N。
     坑：web 的 lark 用例拿 `"1000"` 当 ts，靠 `Date.parse("1000")` 当年份才排得动，Swift 不学这个巧合，用例换成真实 13 位 ms。
     胶囊条不再补拉会话 pending[] 之后，卡上「记住的是…」那句（`remember` 只在会话 DTO 上）随之不显示，要显示需要 Decision 也带 remember。
   - **iOS 工程与发版**（`clients/ios/`；V4 升级为四标签 **对话 / 工作 / 今日 / 更多**，兼容旧偏好 `agent` / `inbox`）：
     英文文案一律 `tr("中文", "English")`，设置 › 显示 › 语言（跟随系统 / 中文 / English）；
     覆盖由 `clients/ios/OwnwardTests/LangCoverageTests.swift` 盯着——`Ownward/` 下不在 tr 里的中文字面量、tr 缺英文或英文里有汉字、白名单 `LangAllowlist.txt`
     里已不存在的条目，都红；同文件还查动画必须走 `UI/Motion.swift`（减弱动态效果）。
     坑：tr 是画的时候取值——放进全局 `let` 的标签表只算一次，换语言不变、单测之间还会互相串，一律写成计算属性；共享表单测写的是中文，
     模拟器 / CI 系统语言多半是英文，所以每个 suite 挂 `@Suite(.lang(.zh))`（`LangTrait.swift`，TaskLocal，不碰真偏好；
     工程开了 NonisolatedNonsendingByDefault，`provideScope` 的闭包参数要显式 `@concurrent`）。`Font.ow*` 改挂系统文字样式（默认字号下磅值不变），
     Dynamic Type 才真正生效。发版步骤写在 `clients/ios/README.md`「发版」：`scripts/ios-release.sh` 只写 `data/app/ios.json`，**不改**版本号 / 构建号，
     `clients/ios/project.yml` 的三处号码由人改；发布说明草稿 `clients/ios/RELEASE_NOTES.zh.md` / `.en.md`。
   - **Android 工程与发版**（`clients/android/`；V4 升级为四标签 **对话 / 工作 / 今日 / 更多**，兼容旧偏好 `agent` / `inbox`，`RootNavigationTest` 盯着）：
     旧审批卡 `PermCard` / `PermPrompt`、`/api/inbox` 的 `ApprovalItem` 已删，审批只剩 Decision 一条路（旧 `/api/dev/decision` 只在没有 decisionId 时回退）。
     界面文案一律 `tr("中文", "English")`（`ui/Lang.kt`，设置页可选跟随系统 / 中文 / English，换了重启进程）；词典覆盖测试 `LangCoverageTest.kt`：
     `clients/android/app/src/main/kotlin` 里含汉字或全角标点的字面量不是 `tr` 的第一个参数就红，白名单只放匹配服务端原文的正则 / 发给服务端的固定串 / 语言名，
     外加历史页面的未翻条数上限，只许减。单测经 gradle 系统属性 `ownward.lang=zh` 钉中文（共享表预期是中文）。
     坑：判「失败」别再靠 `msg.contains("失败")`——英文界面认不出，状态单独存。发版步骤（版本号 / 渠道 / tag / 签名 / `android.json`）写在 `clients/android/README.md`「发版」，
     发布说明草稿 `clients/android/RELEASE_NOTES.zh.md` / `.en.md`。
   - **网页会话视图（2026-10-29 起）不再在主流里折叠，而是「主对话 + 过程抽屉」**：主对话只放输入与输出
     （你的话、每段结论、截图、真错误、审批 / 提问卡），思考 / 工具 / 中途旁白 / 系统消息整段进抽屉；
     每段在主对话留一行过程入口，运行中的段换成状态条；抽屉只显示一轮（点哪轮看哪轮，没点过看最新一轮，从上到下按时间）。上面几条照样适用、换了地方：
     出错数必须出现在过程入口、状态条和抽屉页签上（标红）；真错误（system 且 name=error/warning）留在主对话。
     分段是纯函数 `splitConversation`（`web/src/conversation/split.ts`，用例在同目录 `split.test.ts`），抽屉里的工具组仍用 `foldToolRuns`。
     iOS「过程」页已跟进（`UI/Split.swift`，同一张表）；安卓主流仍按 `FeedTest.kt` 折叠。
     DOM 层（落在哪一边、面板开合）由 `web/src/work/main-dom-smoke.test.ts`（happy-dom）盯着，真浏览器由 stage-smoke 兜。
   - 坑：后台任务「跑完了」的通知在服务端被投影成 `⚠️ … → completed` + `name: "error"`（runner-consumer 的
     background_task）。按 name 一刀切会把一轮里每条后台命令都画成一排红条，`splitConversation` 专门把成功的归进过程。

13. **审批只有 ApprovalService 一个入口，禁止绕过**（2026-11，V3 P1.1）：
   - 回答一条 Runner 审批（`respondApproval`）只许发生在 `src/kernel/approval/service.ts` 里——策略 / 规则 / 档位自动答、
     人工 decide、超时、切 all-access 的当场放行全在那。`grep -rn "respondApproval(" src --include='*.ts' | grep -v test`
     只该剩它和 KernelSessionService 的 Runner 桥接（定义 + 契约声明）。新加一个能「批准」的地方（新客户端、新卡片、新快捷键），
     调 `approvalService().decide`，不要直接调会话服务——绕过去就没有 409 幂等、没有审计、没有 SSE，
     界面上同一条审批又会出现第二个事实。
   - 判断只写一份：`decision.ts judge`。sweep、onRequested、切档位都调它；别在调用点再写「这类直接放行」。
   - 「记住」规则只由 decide 写（`rememberRule`），且只给策略判 ask / 策略没开的调用；高危命令（`HIGH_RISK_PATTERNS`）只能记到本任务，
     旧的全局高危规则 matchRule 也不再认。改 `patternFor` 先补 `src/approval.test.ts` 的用例（生产规则表里攒过 `B=https://…;`、`for`、`kw()`）。
   - 看板 / 会话列表 / 今日页 / 飞书都从 Decision 投影，不再各开一份：`perm:` Action 不再新开（今日页读 `/api/decisions?state=pending`，
     升级前开过的 `perm:` 行动项按 Decision id 去重，收敛时由 sweep 收掉）。

## 新人索引（每个问题 60 秒内定位到文件）

| 问题 | 去哪看 |
|---|---|
| 审批在哪判？ | `src/kernel/approval/decision.ts` 的 `judge`（纯函数，档位 → 策略 → 规则）；`service.ts` 的 `onRequested` / 60s sweep 调它。策略本身 `src/approval-policy.ts`，记住的规则 `src/approval.ts` |
| 人工作答的唯一入口？ | `POST /api/decisions/:id`（`src/approvals/routes.ts`）→ `ApprovalService.decide`（`src/kernel/approval/service.ts`）；前端只调 `web/src/state/decisions.ts submitDecision`。规则 13 |
| 一件事怎么投影？ | `src/work-items.ts`（判列 / 标题 / headline / family，用例 `src/work-items.test.ts`）→ `GET /api/work/items` + SSE `work`；详情 `src/work-item.ts` |
| 决定怎么回给 agent？ | `src/kernel/approval/notices.ts record()` → `notice-envelope.ts`「【用户的决定】」→ `src/kernel/sessions/turn-notices.ts takeTurnNotices`（`TurnSubmission.postTurn` 调） |
| 前端怎么构建与联调？ | `bun run build:web`（`scripts/build-web.ts`）；改界面先读 `web/DESIGN.md`；验证是 `./verify.sh` 第 3 / 6 步 |
| 移动端共享表在哪？ | 规则 12：如 `web/src/work/decision-model.test.ts` ↔ `clients/android/app/src/test/kotlin/ai/ownward/app/ui/DecisionModelTest.kt` ↔ `clients/ios/OwnwardTests/DecisionModelTests.swift`；解码样例 `test/contract/payloads/` |
| MCP 编排与工具在哪？ | 网关 `src/agent-mcp.ts`、注册表 `src/agent-tool-registry.ts`、跨引擎注入 `src/agent-tools.ts`（含 Codex `default_tools_approval_mode="approve"`）、双脑论证 `src/orchestrator/`、协作室 `src/rooms/` |
| 怎么上生产？ | 隔离 worktree 改完提交 → `own stage --ship --ref <分支>`（跑 `./verify.sh`、`:4519` 预发布与无头 Chrome 冒烟，全绿后合 `master` 并升级服务；见 `AGENTS.md`） |
| 页面路由 / 静态文件在哪定？ | `src/server.ts webStaticRoute`（用例 `src/web-routes.test.ts`）；SSE 广播与事件定义见 `src/server.ts` |
