# AGENTS.md — Ownward 配置与进阶指南

> 写给帮用户配置/改造 Ownward 的 AI agent（人也能读）。目标：不用读全部源码就能安全地完成
> 「开启某个事件源 / 改通知行为 / 换目录 / 加 routine」这类配置任务。
> 改 Ownward 自身代码前，先读 `SELF.md`（架构一页纸 + 修改守则 + 已知陷阱）。

## 这是什么

事件驱动的个人工作台（macOS）：bun/TS daemon 监听事件源 → `claude -p` 分流决策 →
需要行动的事变成 Action、过程数据落 vault（markdown）；界面是 daemon 内嵌的 web 工作台
（http://127.0.0.1:4517：`/` 是前端 `web/`（V3，Preact + signals，Bun 打包出 `web/dist`，设计真相 `web/DESIGN.md`；
V2 的纯静态旧工作台与 `/legacy/` 已在 V3 删除）。零 npm 运行时依赖（preact 只在 devDependencies，打进产物）。

开箱即用（只需 `claude` CLI，零外部账号）：编码任务派发（`own work`）、AI 对话、
Action 行动队列、会话自动收割、心跳提醒、笔记、macOS 通知。
飞书 / Gmail / GitHub / 股票是可选接入，默认全关。

## 配置体系（最重要）

两层 JSON，递归合并；**对象合并，数组和标量整个替换**：

- `config.default.json` — 进 git 的全量默认值。**不要改它**（改了会跟上游冲突）
- `config.json` — 本机覆盖层，gitignored，`install.sh` 生成。**所有个性化都写这里**，只写要覆盖的键（若部署配置了 `OWNWARD_V4_OVERLAY` / `OWNWARD_CONFIG_OVERLAY`，该文件会作为第三层覆盖叠加在 `config.json` 之上）

改完配置可在主仓库根目录运行顶层 `bash install.sh`；**改代码则默认走 `own stage --ship --ref <分支>` 自动预发布验证并上线**（先在 `../dev` + `:4519` 跑通 `verify.sh`、独立 staging `Runner+daemon`、核心接口探活与无头 Chrome 真页面冒烟 `stage-smoke.ts`，全绿后自动快进合入 `master`、推送 `origin/master`、排空升级 `ai.ownward.v4.runner` 与 `ai.ownward.v4.daemon` 并回收 `:4519`）。不要直接单独调用 `launchd/install.sh` 或只 kickstart daemon；它们不会配对升级 Runner。

### 键参考（按功能分组）

| 键 | 默认 | 说明 |
|---|---|---|
| `owner.name` | `""` | 称呼。注入 AI 对话/日报/routine 草稿（「我是谁」）|
| `timezone` | `auto` | 所有时间显示与定时判断（`auto` 自动检测系统 IANA 时区，`install.sh` 首次初始化也会把本机时区写入 `config.json`）|
| `lang` | `auto` | 界面语言：`zh` \| `en` \| `auto`（`auto` 跟随浏览器）。`/api/state.lang` 回它，新前端壳 HTML 的 `<html lang>` 按它改写；浏览器里显式选过的语言（localStorage `ownward-lang`）仍优先 |
| `quietHours` | `23:00–08:00` | 静默时段：通知降级为日志，早上心跳补提醒 |
| `vault.root` | `~/Documents/ownward-vault` | 所有 markdown 落盘的根（见「vault 结构」）|
| `vault.workRemoteMatch` | `""` | 非空则开启工作/私人分流：git 远程含此串的项目=work，其余=private；留空不分流全部平铺 |
| `vault.workRemoteExclude` | `[]` | 分流排除：远程含 workRemoteMatch 但仍按私人处理的子串（如公司组织下的个人项目 `"acme/ownward-fork"`）|
| `vault.projectRoutes` | `[]` | 项目口径（`src/project-routes.ts`）：`[{project, label, about, scope}]`，写清哪类工作归哪个项目、对外叫什么。收割时模型按内容在这些项目里判归属（只认列出的 slug，拿不准不改，不跨 scope），优先于「会话碰了哪个仓库」；日报和 routine 写稿时也带上这段，按 `label` 称呼。业务拆仓（巡检从 voice-bot 拆到巡检平台）后在这里加一条，不用改代码 |
| `vault.autoSync` | `false` | vault 是 git 仓库时，daemon 定期自动 commit+push |
| `notify.macos` | `true` | macOS 原生横幅通知 |
| `notify.lark` / `notify.larkUserId` | `false` / `""` | 飞书 DM 兜底通知（人不在电脑前）；larkUserId 是自己的 open_id（`ou_` 开头）|
| `notify.suppressWhenActive` | `true` | 工作台窗口正聚焦时不推横幅/飞书（人就在看 feed）；客户端每 30s 上报一次聚焦态 |
| `notify.cooldownMin` | `30` | 同一件事（同 key）的推送冷却，防多轮接力任务反复播报 |
| `notify.workbenchUrl` | `""` | 飞书卡片按钮里的工作台地址（手机点得开的外网/内网地址）；留空用 `http://localhost:<port>` |
| `notify.appLinks` | `true` | 飞书卡片上加「在 App 打开」按钮（`ownward://` 深链，格式见 `src/app-links.ts`）：审批 / 提问卡单独一行放在回调按钮下面，通知卡紧跟在指向某件事或今日页的工作台按钮后面；没装移动端 App 时关掉（桌面点了没反应）|

> **通知分级**（`src/notify-policy.ts`）：`act` = 需要你决定或动手 → 飞书卡片（标题说事 + 上下文行 + 可点按钮）；
> `fyi` = 知道就行 → macOS 横幅 + feed；`silent` = 只留档 feed。飞书只收 act。
> 窗口聚焦、静默时段、同 key 冷却三种情况都只压推送，feed 永远留档。

| `dashboard.port` | `4517` | 服务端口 |
| `dashboard.listen` | 只监听 127.0.0.1 | `"all"` 监听 0.0.0.0 开放远程：非本机请求需令牌（`data/secrets/api-token.txt` 自动生成）。浏览器首访出令牌输入页，验证后换 HttpOnly cookie；API 走 `Authorization: Bearer`；同 IP 10 分钟 40 次错误凭证封 10 分钟；`/logout` 清会话。真上外网务必套 TLS（cloudflared/tailscale funnel），代理带 `x-forwarded-proto: https` 时 cookie 自动加 Secure |
| `heartbeat` | on / 30min | 主动提醒（清单：`prompts/heartbeat.md`）|
| `digest` | off / 02:00 | 自动日报（素材来自会话收割，建议用几天收割再开）|
| `triage` | 20min / 50 | 事件分流批频率与批量 |
| `llm.engine` | `claude` | 决策引擎；`codex` 可整体切换到 codex exec |
| `llm.claudeModel` | `sonnet` | 决策用模型（分流/总结类活，`haiku` 更省）|
| `llm.roleMatchModel` | `haiku` | 主目录不是仓库时按任务描述匹配领域角色用的模型（派发弹窗边打字边预览，同一段描述缓存 30 分钟）|
| `llm.skillAnalysisModel` | `haiku` | 设置页「Skills → 让 Agent 整理」用的模型：只看元数据、输出严格 JSON，haiku 够用且快 |
| `chat.providers` | claude+codex | 对话 tab 可选的供应商/模型 |
| `roles.mainSession` | 兼容旧配置 | 所有在岗、无冲突角色均可打开长期沟通。`architecture.allowFullAccess=true` 时，新建/缺失后重建的角色主会话和 `start_task` 子任务默认 full-access；普通后台派发绑定角色且权限留空时同样默认 full-access，显式 safe、无角色和未获 full-access capability 的扩展仍为 workspace。已有会话保留原权限；终端接管、跨角色协作和定时职责仍按各自权限入口。代码角色使用独立 worktree；无仓库角色使用源码及 vault 之外的独立目录，记忆只读注入。`roles.mainSessionNoShell` 继续决定主会话是否能用 shell；实际工具注入沿用 Claude Code harness |
| `roles.mainSessionNoShell` | `false` | 主会话不给 Bash / Edit / Write / MultiEdit / NotebookEdit（子代理同样拿不到），查代码靠 Read / Grep / Glob，要跑命令就开任务。对照实验用。改完走安装；已经起来的 CLI 进程不受影响，要等 Runner 重启或 `/new` 后的下一次 spawn |
| （Thread 订阅，无开关） | — | 任务订阅自己的 PR（`src/pr-watch.ts` / `src/pr-watch-runner.ts`）：流水线开 PR、仓库面板开 PR、派发原文里带 PR 链接时自动订阅，daemon 3 分钟 `gh pr view` 一次。流水线任务：新的人工评论 / 要求修改的评审、当前提交 CI 没过 → 走追加（待上线从「修改」重新走，跑着记下，已上线不管）；CI 全绿而合 integration 还没成 → 补合。普通任务：订阅者本人的评论当一句追加发进去，别人的评论和 CI 只攒着、人下次说话时带上。机器人评论不算。已订阅 PR 的 GitHub 通知不再开「待 review」、不进分流。任务页输入框上方能退订（`POST /api/tasks/unsubscribe`）；任务上线、PR 关闭、订阅满 14 天自动不再看 |
| `roles.memoryMode` | `core` | 任务首条消息 / 主会话 / 流水线各段带的角色记忆。`core`（P3）：项目现状 + 已知陷阱 + 按任务原文挑出的相关决策和日志，其余只给目录和绝对路径，agent 要细节用 Read 去读（生产 60 个任务实测：中位数 6963 字 → 约 1.6K 字）；`full`：老的全量档，不管问什么都按固定顺序塞满预算 |
| `engine.compactAtTokens` | `200000` | 长会话按绝对 token 压缩（`src/session-compact.ts`）：空闲的 Claude / Antigravity（agy 须在 `session-updated.commands` 里宣告了 `compact`）后台会话上下文超过它就发一次 `/compact`，同一会话 15 分钟内不重复；每轮巡检（120s）最多发 2 个（主会话优先、其余最近活动的优先），不齐射；发送失败不锁死同一占用、过冷却期会重试；跑着的流水线不碰；`/compact` 维护轮不改写 `endedAt` / `exitCode`、不触发 `flight` 与 `harvest`。上下文只认 request 级**正值** usage（Magpie 等兼容网关 assistant 帧报 0、`message_delta` 才给真值，adapter 会补采；agy 的 `/compact` 那一轮不报占用、成功发 `compact_ok` 清零）。只在轮次之间生效——单轮内部的上下文增长靠引擎自己的压缩。0 关闭；`engine.autoCompact=false` 也关 |
| `providers.agy.mcpServers` | `[]` | agy acp 在 `session/new` / `session/resume` 时**同步**预加载的额外 stdio MCP：`[{name, command, args, env}]`（`env` 可写对象或 `[{name,value}]`；保留名 `ownward` 不许占）。用途：agy 插件 MCP（如 agy-fast）在 ACP 冷启时异步加载、第一轮工具表里没有（2026-12-01 实测：首轮 NONE、第二轮才出现）。名字写成插件注册时的同名（agy-fast 是 `agy-fast_fast`，工具名才是 `mcp_agy-fast_fast_*`，插件随后加载也不会重复注册）；`command` 写绝对路径（launchd 的 PATH 不含 nvm）|
| `providers.agy.idleTtlMs` | `1200000` | 空闲的 `agy acp` 常驻进程（连同它拉起的 MCP 子进程）多久没活动就回收，`nativeRef` 保留，下一句自动 `session/resume`（多 2–6 秒冷启）。0 = 不回收 |
| `dispatch.worktreeRoot` | `~/.ownward-worktrees` | bg 编码任务的隔离 worktree 存放处 |
| `dispatch.autoRole` | `true` | 人派的任务（工作台 / 手机 / `own work`）缺省由角色接：按目录匹配这个 git 仓库的项目 Owner，没有就自动建（vault `<scope>/roles/owner-<项目>/`），它的记忆（角色原则 + 项目 README/决策/近期工作日志）随首条消息带给 agent；跨几个项目时派发弹窗问要不要建跨项目角色；主目录不是仓库（`~/workspace` 这类）时按任务描述匹配「领域角色」（角色页「新建领域角色」，管没有仓库的那类活，拿不准就让人手选）。默认一个仓库一个 Owner，有几个模块也不拆；只有领域没分开的历史单体仓库才拆：`POST /api/roles/domain` 建一个 `dirs` 指向仓库的领域角色，派到这个仓库时先按描述匹配它，其余归 Owner。`false` 关闭；单次派发选「不用角色」或 `own work --no-role` |
| `dispatch.autoApprove` | 关 / `main master release release/*` | 审批策略（`src/approval-policy.ts`）：任务在自己工作区里读、改、跑测试、提交、推分支、开 PR、合 integration 都由 Kernel 自动放行，只有推 / 合进 `protectedBranches`、打 tag、发 release、部署、`own stage promote`、发飞书消息、碰工作区外面、凭据路径（如 Python `dotenv_values(".env")`；`source .env` 只加载不打印，放行）才弹审批卡，卡上写明为什么。判成要问人的是硬门，必须逐次确认，不能「记住」；只有策略未判定时规则才可能自动放行。每次自动放行记审计（`by: policy`）。会话切到「全部放行」时 CLI 不再走审批通道，这些门也就不在了 |
| `approval.highRisk` | `session` | 高危命令（`src/approval.ts` 的 `HIGH_RISK_PATTERNS`：rm -rf、force-push、pkill、sudo、curl \| sh…）能记多宽：`session` = 只许记到本任务（没有「2 小时」「总是」）；`always-ask` = 每次都问，连本任务也不能记（`rememberLimit` 回 `none`，已记的本任务高危规则也不再放行，`POST /api/decisions/:id` 带 remember 回 400 `DECISION_REMEMBER_TOO_BROAD`）。只有这两档，不认识的值按 `session`——**不存在比本任务更宽的高危档位**。四个 `approval.*` 键都能在设置 · 审批 →「策略」里改，审阅后事务化重启生效 |
| `approval.precheck` | 关 / `codex` / `45` | Codex 预审：`{enabled, engine, timeoutSec}`，请求到人之前先让 Codex 判一次风险，结果进坞的「为什么问你」。引擎目前只认 `codex`，超时 1–600 秒 |
| `approval.mobileQuickAllow` | `true` | 手机胶囊「允许一次」：只对策略判「问」且非高危（`rememberLimit = any`）的请求开放；`false` 时胶囊只给「看」。网页端 `capsuleFor()`（`web/src/work/list-model.ts`）读 `/api/state.approval` |
| `approval.oneAtATime` | `true` | 请求坞同一件事同时只显示一个待处理请求，其余排队；`false` 时同一件事的请求一起列出 |
| `pipeline.coding` | 关 | 编码流水线（`src/pipeline.ts` / `src/pipeline-runner.ts`）：`enabled` + `roles`（走流水线的角色 id，写 `"*"` = 所有角色）。派给这些角色的后台 Claude 任务走 判断 → 方案 →（方案评审）→ 实现 → 自测 → 评审 →（修改）→ 推分支开 PR → 合 `integrationBranch` → 待上线，每段新会话、按 `stages.<段>.model` 换模型（**按路线再覆盖**：`routes.do`〔调研思考、不改代码，缺省 fable + high〕与 `routes.simple`〔小改动，缺省 opus + low〕覆盖「实现」段；code 路线的方案 / 方案评审 / 实现 / 修改 / 评审在段自己没写 `effort` 时，按判断段给的 `complexity` 用 `complexityEffort`〔缺省 low / medium / high〕）（缺省 判断 sonnet / 方案 fable / 方案评审 opus / 实现 opus / 自测 sonnet / 评审 opus / 修改 opus）。方案段除方案和测试命令外还给已定事项（`settled`，需求里说定的口径原样摘录）、验收标准（`acceptance`）、要改的文件和风险（`files` / `risk`）：已定事项和验收标准带进实现、评审、修改三段；评审逐条判验收（成立 / 不成立 / 看不出）并列出被改回去的已定事项，有不成立或被改回去的就算要改（评审写了通过也按要改走），看不出的不挡交付、在结论页列出来。方案标了 `risk: "high"` 或要改的文件数到 `planReviewMinFiles`（缺省 4，0 = 都审）时，写代码前先跑一段只读的方案评审，要改就带上一版和意见重写一次方案再实现（不审第二遍）。评审段可以交给 Codex：`stages.review.provider: "codex"`（`model` 空 = 跟随 `~/.codex/config.toml`，`effort` 映射到 `model_reasoning_effort`），不进任务会话，起一次性 `codex exec --sandbox read-only --ephemeral` 审改动；Codex 报错、超时（20 分钟）或回复里没有结果块，这一轮自动换回会话里的 Claude（opus）审，不多占评审轮数。自测看验证命令的真实退出码，最多 `maxTestRounds` 次回修；评审最多 `maxReviewRounds` 轮。推分支、开 PR、合 integration 由 Kernel 做；PR 目标是受保护分支（没有 integration 时）只开不合。到「待上线」或停下都开 Action + 飞书；卡带选项（待上线「标记已上线 / 先放着」、停下「从这一段重来 / 先放着」），网页坞里可直接拍板（`src/choice-handlers.ts`，与 `/api/pipeline/released`、`/api/pipeline/retry` 同一个函数）。任务页顶上有节点条，停下时可以「从这一段重来」（`POST /api/pipeline/retry`）。派发时 `pipeline: "coding" / "none"` 可显式指定。**按任务类型选模型 / 深度**（2026-11-08）：判断段除路线外给 `complexity`（low / medium / high）。`routes.do`（调研思考、不改代码，缺省 fable + high）和 `routes.simple`（小改动，缺省 opus + low）覆盖「实现」段的模型与深度；code 路线的方案 / 方案评审 / 实现 / 修改 / 评审在段自己没写 `effort` 时，按 `complexityEffort`（缺省 low / medium / high）定深度。answer 由判断段（sonnet）当轮答完。**规则可编辑**：`skip`（可跳过 `plan` / `planReview` / `review`）、`integrationBranch`（空 = 没有 integration）、`autoMergeIntegration`、`releasedWhen`（什么算上线：提交依次进了这些分支，缺省 `["main","release"]`；daemon 5 分钟查一次，认祖先关系和补丁等价；查不出来卡片上可以手动「标记已上线」）。**一个需求一个任务**：上线前在任务里说的话（人直接说、主会话 continue_task、主助手追加）是对这个改动的修改，从「修改」重新走（查询类从「判断」重来；跑着时只记下、后面每段带上）；上线后任务锁住，新需求开新任务 判断段四条路：answer（简单查询，当轮答完）/ do（不改代码但要动手或深入分析：查库出报告、写文档、跑脚本——实现段用实现的模型办完即收尾，不推 PR）/ simple / code。**路线写在脚本里**：`script`（缺省 `coding.js`，相对 `prompts/pipelines/` 的文件名，或这个目录里的绝对路径；目录外的（比如 vault 里的）不加载、流水线停下说明——脚本在 daemon 进程里执行，放哪儿就等于谁能往 daemon 塞代码）——四条路、simple 跳过方案、自测 / 评审回修和轮数上限都在 `prompts/pipelines/coding.js`，改路线改脚本不改代码（保存后下一轮生效；脚本必须可重放：无副作用、不看时间和随机数；改完跑 `bun test src/pipeline-engine.test.ts`；脚本坏了或一次重放超过 5 秒没结束，流水线停下，note 里写哪个文件哪一行）。|
| `proactive` | 关 | 主动开工（`src/proactive.ts` / `src/proactive-runner.ts`）：`rules[]` 每条 `{id, role, source: github\|lark\|gmail, match{reason[],repo,chat[],from,text}, mode: off\|observe\|auto, hint}`。observe 只放货架等人采纳，auto 直接派给角色；`dailyJudgeBudget` 每天模型判断次数、`dailyAutoLimit` 每天自动开工上限。今日页「主动开工」面板看每条规则的采纳率、手动切模式（切 auto 要确认）。|
| `watchdog` | 开 | 看门狗（`src/watchdog.ts`）：后台任务 `stuckMinutes`（8）分钟没动静就打断并提醒一次，1 小时内再卡开 Action 找人（卡带「中断本轮 / 再等等」，网页坞里可直接拍板）；工具调用在跑、或主线程已答完只是挂着等后台子代理汇报（投影 `awaitingBackground`），都按 `toolMinutes`（30）算，不到不算卡——8 分钟就打断会连后台任务一起停掉。流水线那一段被打断后自动重来一次。主会话（Ownward 主会话、角色主会话）也看：按「这一轮在跑」判，推一把只中断这一轮、不接话（由现有投影给那句话「被打断」的下文），再卡开「主助手这一轮卡住了 / 角色「x」的主会话卡住了」卡。|
| `dispatch.worktreeRetentionDays` | `0` | 干净且已落地的 worktree 几天没动就自动回收（daemon 每天扫一次；有未提交改动或未落地提交的永不自动删）；0 关闭。手动：`own worktrees` / `own worktrees clean`，或工作台「系统」页 |
| `dispatch.defaults` | 五项均为空 | 派任务弹窗预填：`{dir, provider, model, effort, permission}`；`permission` 留空时，后台任务绑定角色且全局授权开启则 full-access，无角色则 workspace；显式 safe 始终为 workspace。`provider` 同时作为新后台任务、角色主会话、主助手和随便问的默认引擎，角色显式设置及已有会话绑定优先；设置页「AI 引擎 → 派发默认值」可编辑，描述留空=开「待命会话」进会话再说。model/effort 留空 = 跟随各 CLI 自己的配置（Claude 读 `~/.claude/settings.json`，Codex 读 `~/.codex/config.toml` 顶层 `model`），弹窗「默认」会标出落到哪个 |
| `chat.codexEffort` | `""` | 对话 tab 的 Codex 默认思考深度；留空跟随引擎，合法值由所选模型决定 |
| `engine.autoCompact` | `true` | 引擎会话上下文超阈值自动 /compact |
| `staging.*` | off | 行动项预处理（草稿/Review 简报）：静置后单任务调度、日预算硬限、人工终审 |
| `support.*` | off | 排查助手（P0，只给你本人）：你私聊机器人「排查 …」→ 在 `support.roles`（现有 work 角色）里路由、`support.excluded` 是不处理清单 → 以该角色身份跑一次性 `claude -p` 沙箱（dontAsk + 隔离设置 + 只放行 `allowedCommands`，`denyRead` 凭据拒读）→ 结论卡片；判对/判错写回角色项目日志，「纠正 …」进项目候选 |
| `assistant.mode` | `session` | 主助手怎么处理你说的话。`session`：发进长期存在的「Ownward 主会话」（`src/org-main.ts`，全局一条，第一次说话时才建；cwd 是 vault 根、没有 shell，只用 Read / Grep / Glob 看角色与项目记忆，用 `list_roles / list_tasks / consult_role / dispatch_task / follow_task / ask_user` 问角色、派活、追加、派活前一次问清决策点（主对话里一张选项卡）），这一轮结束后把最后一句和派发卡投影回主对话；主会话起不来（Runner 不在、建不出来）就自动走老路径，那条回话标 `mode: "simple"`。`simple`：一律走老路径（一次性 llmJson 分派，规则在 `prompts/assistant-simple.md`）|
| （主助手新对话，无开关） | — | 主助手标题栏「新对话」、⌘⇧O、或在主助手里打 `/new` `/clear`（飞书私聊同样）→ `POST /api/assistant/new`：主会话 new-session 丢上下文重开、`mainMemoryHash` 清空（下一句重新带指令信封），`thread.jsonl` 追加一条 `divider: true` 的分隔线。主助手还在处理某句、或主会话这一轮在跑时拒绝（409）。界面默认只画最后一条分隔线之后的；分隔线之后回来的旧任务结论连同它那一问一起带进来；「查看更早的对话」接上之前的。移动端不认识 `divider` 字段，照正文画「—— 新对话 ——」 |
| `assistant.model` | `opus` | Ownward 主会话的模型（只在第一次建会话时用；已建好的会话改型号要在会话里 `/model`）|
| `assistant.consultTimeoutSec` | `300` | `consult_role` 同步等角色答复的上限（秒）；主会话的 MCP 工具超时 = 它 × 1000 + 30 秒，改完下次 spawn 生效 |
| `assistant.wakeGuardMinutes` | `10` | 结论送达兜底（`src/wake-guard.ts`，daemon 1 分钟一次）：对方已到终态（派出去的任务 / 主会话这一轮 / 角色答完了解情况 / 迟到答复那一轮）超过这么多分钟、结论还没送到等它的那一方（主会话台账、主对话、了解情况台账）→ 先调现有巡检重送一次，还没到开一张 `wake:<对象>` 卡（「重新送一次 / 知道了」，同一个对象只开一次，送到自动关）。判定只看记录里的时间，重启后照样成立。同一类 24 小时内要靠重送的到 3 件，另开一张「常规巡检可能卡住了」（`wake:health:<类>:<时刻>`，「重启 daemon / 知道了」，24 小时内同一类只提醒一次）——重送成功的对象不开卡，巡检卡死时只能靠它看出来。`0` 关闭 |
| `assistant.lark.enabled` | `false` | 飞书私聊 → 主助手（`src/lark-assistant.ts`）：你本人私聊机器人的文字消息交给主助手按 `prompts/assistant.md` 分派，它的每条回话引用你那条原话回到同一个私聊（引用失败只记日志，不改成直接发——超时时请求多半已到，再发就是两条）——直接回答 / 失败是一行文字，派了 / 追加了是带「打开任务」的卡，拿不准交给谁是带候选按钮的选角色卡（点了和网页同一个入口），任务的结论原样整段回来（markdown 渲染，最多 6000 字，末尾一行落款写谁办的、任务链接），可以直接转发。只认你本人（`notify.larkUserId`）的私聊，别人的、群里的照旧走 triage；「排查 …」「纠正 …」仍归排查助手（开着 `support` 时它先判），图片 / 文件回一句「只收文字」。接管的消息不再进 triage、不计飞书 tab 未读。需要 `connectors.lark.enabled` + 机器人订阅了 `im.message.receive_v1` 与 `card.action.trigger`。预发布的安全覆盖会把它关掉 |
| `strategy.*` | off | 股票策略引擎（论点卡/仓位规则/止损监控），高度个人化，默认关 |
| `sources.*` | 全关 | 四个事件源，见下节 |

思考深度按 Provider/模型校验：Claude 支持 `low/medium/high/xhigh/max`，CodeBuddy 多一档 `minimal`——两家的档位
都解析各自 `--help` 的 `--effort` 一行；CodeBuddy 的型号表也解析 `--help` 里的「Currently supported」（只在
`providers.codebuddy.enabled` 时探测）；Claude 的型号 = 别名 `fable/opus/sonnet/haiku` + `~/.claude.json` 里服务端
下发的 `additionalModelOptionsCache`（`claude --help` 不列型号）。Codex 的型号表与
各型号支持的深度**直接读 CLI 的官方缓存** `~/.codex/models_cache.json`（`codex` 每次启动都会从后端刷新，
TUI 的 `/model` 菜单画的就是它；`/api/providers/catalog` 把它下发给客户端）。缓存缺失/损坏时退回
`src/codex-catalog.ts` 里的内置快照（2026-09-05：`gpt-6-astra`/`gpt-5.6-sol`/`gpt-5.6-terra` 到 `ultra`，
`gpt-5.6-luna` 到 `max`，`gpt-5.5`、`gpt-5.3-codex-spark` 到 `xhigh`）。新型号上线不用改代码，跑一次 `codex` 即可。
Codex 的「Fast」（`service_tier = "priority"`，更快但额度消耗更高）目前跟随你的 `~/.codex/config.toml`，Ownward 不单独下发。
Claude Code 的 Fast mode 在 headless 下要 `--settings '{"fastMode":true}'` 才允许开启，且订阅未开 extra usage 的账号
会被服务端拒（init 帧 `fast_mode_disabled_reason=extra_usage_disabled`），Ownward 暂不暴露开关。
订阅额度（会话头部按引擎显示一枚徽标、系统页两家都列）走 `/api/usage`：Claude 读 OMC statusline 缓存或 Keychain 里的 OAuth token
直调 `api.anthropic.com/api/oauth/usage`（5h + 周窗口）；Codex 读 `$CODEX_HOME/auth.json` 的 ChatGPT token 调 `chatgpt.com/backend-api/wham/usage`
（窗口按套餐返回，Pro 只有周窗口）。两家 60s 缓存；API-key 模式或拿不到就不画徽标，不算错误。

## 角色协作

普通 Claude 后台事项（有角色绑定，非流水线或外接任务）可用 `list_collaborators / delegate_task / read_delegations` 做同 scope 协作。派工使用稳定 request_key，父/root身份创建时冻结；工作页“协作进展”展示原文回报并可跳子事项，子任务仍在运行时主卡显示等待。回报随用户下一轮消息带回原事项，不在后台自动唤醒。细节、边界及验证见 `docs/collaboration-workflow.md`。

## 开启事件源

每个源都是 `config.json` 里把 `sources.<name>.enabled` 设 `true` + 装好对应 CLI/凭据，重启 daemon。
装好后 dashboard「系统」tab 的健康区能看到每个源最近一次心跳。

### 飞书（lark）

依赖 `lark-cli`（长连接收消息 + 读写文档/日历）。步骤：
1. 安装并登录 `lark-cli`（`lark-cli auth login`，user 身份）
2. `config.json`：`sources.lark.enabled: true`
3. 想要飞书 DM 兜底通知：`notify.lark: true` + `notify.larkUserId` 填自己的 open_id
   （查法：`lark-cli contact +me` 或问管理员）
4. 心跳的「今日日历」也来自 lark-cli，未配置时该项自动降级为「获取失败」，无副作用

### GitHub

依赖 `gh` CLI：`gh auth login` 后 `sources.github.enabled: true`。
轮询 notifications（PR review 请求/CI 失败等），PR 工作台（合码 tab）也走 `gh`。

### Gmail

一次性 OAuth（约 10 分钟）：
1. Google Cloud Console → 新建项目 → 启用 Gmail API
2. OAuth consent screen → External → Test users 加自己的邮箱
3. Credentials → OAuth client ID → **Desktop app** → 拿 client_id/client_secret
4. `bun scripts/gmail-auth.ts <client_id> <client_secret>` → 浏览器授权，
   refresh token 存 `data/secrets/gmail.json`（gitignored）
5. `sources.gmail.enabled: true`，重启 daemon。多账号：重复第 4 步生成 `gmail-<名>.json`

### 股票（stock）

`sources.stock.enabled: true` + `watchlist` 填长桥格式代码（`TSLA.US`、`300308.SZ`）+
`checkTimes` 检查时刻。只做定点行情检查；`strategy.*` 是另一层（论点卡+仓位规则），
需要券商持仓数据源（`strategy.positionsCmd` 配一个输出 JSON 的命令），没有就别开。

## Prompt 体系（行为即配置）

后台决策的行为全部由 `prompts/` 下的 markdown 定义，整体注入 `claude -p` 的 system prompt，
**改行为改文件即可，不用动代码**：

- `prompts/owner.md` — 个人画像（gitignored，install.sh 生成）。**前置**注入所有决策；
  写清「谁的消息重要 / 什么该忽略 / 文风」，通知分级立刻变准。模板：`prompts/owner.example.md`
- `prompts/decision-rules.md` — 通用分流/心跳规则（进 git）。改输出格式和分级标准在这里
- `prompts/heartbeat.md` — 心跳检查清单，增删条目即改主动提醒行为（阈值写在条目里）
- `prompts/assistant.md` — Ownward 主会话（首页「工作」看板顶上的输入框、「＋ 新建会话」里的 Ownward、会话页最顶上的「Ownward」、飞书私聊）的指令：查记忆、问角色、什么时候派新任务 / 追加 / 直接答、不替你拍板上线和外发。首轮、或文件 / 名字改了之后的下一句话随信封带给它，改完不用重启
- `prompts/assistant-simple.md` — 降级路径（主会话用不了、或 `assistant.mode = "simple"`）的一次性分派规则：严格 JSON，什么时候直接派给角色、什么时候追加到已有会话、什么时候才问你

## vault 结构

`vault.root` 下（`src/paths.ts` 是唯一真相，daemon 启动自动建骨架）：

```
<root>/ownward/YYYY-MM-DD.md          triage 摘要（Ownward 日志）
<root>/<scope>/inbox/YYYY-MM-DD.md    会话自动收割（按天）
<root>/<scope>/projects/<slug>/       项目知识层（README = 项目唯一真相 + log/YYYY-MM.md）
<root>/<scope>/daily/YYYY-MM-DD.md    自动日报
<root>/<scope>/flights/               任务飞行记录（prompts/审批/命令/diff/结论）
<root>/<scope>/memory/                记忆层（people/preferences/commitments/goals/scope，文件即真相）
<root>/research/                      研究沉淀（URL+AI 摘要）
```

`<scope>` 只在配置了 `vault.workRemoteMatch` 时存在（`work/` 与 `private/` 物理分流，
公司文档草稿只从 work 取材）；不配则没有这一层，全部平铺。
memory 目录 LLM 只能写 `_candidates/` 候选，正式记忆由人合并——不要绕过这个门。
项目决策有一个例外：自己开发记录里来的直接记入 decisions.md，可撤销（见红线第 4 条）。

## Skill 提升（项目级 → 全局）

`own skills adopt <skill目录> [--only claude,codex,codebuddy] [--keep-source|--link-source]` 只登记意向
（数据根下 `skills/adopt-requests.json`，同一目录再登记是原地更新），不改文件系统。设置页 → Skills 顶部出现「待批准的提升请求」，
点「审阅并批准」才现场扫描（请求所在项目临时并入扫描根，须在 `architecture.allowedRoots` 内）、生成 adopt 方案、
走原有的浏览器会话 + 本机在场审批与事务：内容进 `~/.ownward/skills/managed/<uuid>`，各引擎用户目录建链接。
被 git 跟踪的 skill 默认 `keepSource`（仓库原件不动，免得把指向本机的软链提交上去），否则原件换成受管链接。
存意向而不存计划：计划绑定可写根指纹、10 分钟过期，CLI 下单与人去点之间隔多久都不该失效。
`own skills requests` 列出待批准项，最后一行 `去批准 <url>`（`~/.local/bin/skill-promote` 用 awk 取第二列，别改格式）；`own skills dismiss <id>` 撤回。

## 排班与定时职责（Shift）

V4 统一使用 Shift 排班调度器（`src/shift/`，支持 `cron` / `every` / `at` / `dates`，持久化在 `data/shifts.json`，最近 30 条运行记录，连续失败 5 次自动暂停），旧 `role-automations` 与 `routines` 子系统已统一收口到 Shift。

## 运维

> 版本线：历史版本分别冻结在 tag `v1-final`、`v2-final`、`v3-final`；当前唯一研发与生产主干是 **`master`**（架构见 `ARCHITECTURE.md`）。macOS 常驻服务使用 `ai.ownward.v4.runner` 与 `ai.ownward.v4.daemon`。

```bash
bin/own status / logs / tasks         # 状态 / 日志尾部 / 任务列表
own stage --ship --ref <分支>         # 默认自动发布：合入 ../dev → verify.sh → 4519 预发布 + Chrome 冒烟 → 自动 promote 上生产
own stage --ref <分支>                # 仅预发布留守 4519 供人工点检（随后 own stage promote 上生产，own stage stop 停止）
own stage status                      # 查看生产 master、dev 待发布队列、互斥锁与 4519 运行状态
bin/own skills adopt <项目>/.claude/skills/<名>   # 登记「提成全局」请求 → 设置页 Skills 顶部审阅批准（requests / dismiss <id>）
bash install.sh                       # 仅改配置或手工重装时用：bun install + build:web + 配对重启 Runner 与 daemon
./verify.sh                           # 验证门：build + tsc + 单测 + daemon 冒烟 + API 探活 + web 资产
tail -f data/logs/daemon-v4.log       # V4 daemon 实时日志（runner 日志为 data/logs/runner-v4.log）
bash launchd/runner-health.sh         # 检查 ai.ownward.v4.runner 运行态与健康探针
scripts/android-release.sh --from-github  # 从公开 whtis/ownward Release 下载 APK 到 daemon data/app，手机「检查更新」升级
```

安卓签名：密钥在 `~/.ownward/ownward-release.jks` + `android-signing.properties`（chmod 600，不进 git，**务必另行备份**），
GitHub 侧是 repo secrets `ANDROID_KEYSTORE_BASE64 / ANDROID_KEYSTORE_PASSWORD / ANDROID_KEY_ALIAS / ANDROID_KEY_PASSWORD`。

正式发布请在主仓库（`master`）根目录运行顶层 `bash install.sh`：它会执行 `bun install`、`bun run build:web`，按当前源码与配置计算一致的 `BUILD_IDENTITY`，先排空并事务化升级 `ai.ownward.v4.runner`，再重启并观察 `ai.ownward.v4.daemon`（默认 `OWNWARD_OBSERVATION_SEC=3`；任一步失败自动回滚回上一份 LaunchAgent 定义）。
若本机已安装的 `ai.ownward.v4.daemon.plist` 指向另一源码目录（例如在隔离 worktree 误跑 `install.sh`），脚本会默认拒绝覆盖（显式迁移源码目录需传 `OWNWARD_ALLOW_SWITCH_SOURCE=1`）。

- 状态与队列都在 `data/`（gitignored，或通过 `OWNWARD_DATA_ROOT` 指向外部数据根）：`state.json`、`queue.jsonl`、`events/`、`tasks/`、`runner/`
- 自演进：`own evolve "<需求>"` 派 agent 在隔离 worktree 改 Ownward 自己 → verify → 人工审阅后上线

## 客户端约定

iOS / Android 的版本号、检查更新、设置页署名与仓库链接都按 `docs/app-guidelines.md` 来；
公开仓库导出时不得改写署名（Tis Wu）与链接。

## 改代码与自动预发布上线流程（禁止直改生产目录）

生产服务（`ai.ownward.v4.daemon` + `ai.ownward.v4.runner`，端口 4517）直接跑在主仓库根目录（`master`）——**代码改动不得直接在主仓库工作区裸改**。每次修改 Ownward 代码，统一自动执行以下闭环：

1. **隔离开发**：在独立 git worktree（如 `~/.ownward-worktrees/<id>` 或 `~/workspace/.worktrees/<slug>`）建特性分支修改代码、补充单测并 `git commit`。
2. **本地快检**：在 worktree 根目录跑 `./verify.sh`（自动 unset 继承的 `OWNWARD_*` 环境变量），确认类型检查、单测与构建预算通过。
3. **自动预发布验证并上生产（默认必走）**：
   - 用户要求修 bug / 做改动交付时，无需等用户二次催促，直接执行：
     ```bash
     own stage --ship --ref <当前分支名>
     ```
     （若本轮刚改动了 `scripts/stage.sh` 本身，运行当前 worktree 内的 `bash scripts/stage.sh --ship --ref <当前分支名>`）。
   - 该命令自动完成六道预发布门禁（合并到 `../dev` → `./verify.sh` → 基于生产 `config.json` 生成全隔离安全配置与 `staging-vault` → 拉起 `:4519` 预发布 `Runner + daemon` → 核心 API 与 Runner socket 探活 → 无头 Chrome 跑 `scripts/stage-smoke.ts` 逐页与多断点布局冒烟），**全绿后自动执行 `promote`**：快进合入生产 `master`、推送 `origin/master`、等待生产 Runner 空闲（若当前就在生产 Runner 任务会话内则自动移交独立 `ai.ownward.staging.promote` launchd 任务免死锁升级）、执行 `bash install.sh` 事务化升级并自动停掉 `:4519` 预发布释放资源。
   - 仅当用户明确要求「先放预发布我自己看一眼、先别上生产」时，不带 `--ship` 执行 `own stage --ref <分支>`（留守 `http://127.0.0.1:4519`，用户确认后再 `own stage promote`）。

### 多 Feature 并发开发与发布策略

当同时并行推进多个特性或修复时，遵循「**开发期多 worktree 完全隔离 + 预发布期单通道自动排队**」策略：

1. **开发期互不干扰**：每个 feature 独占一个 worktree 与分支（`feat/a`、`feat/b`），各自跑单测与 `./verify.sh`（随机临时端口，零端口冲突）。
2. **并发提交自动排队（互斥锁）**：多个 Agent 同时调用 `own stage --ship --ref ...` 时，`$DEV/data/staging/.stage.lock` 会自动让后到者排队等待（最长 15 分钟，死进程锁自动回收），不会互相踩踏 `../dev` 或 `:4519`。
3. **并行分支免手工 Rebase 自动合流**：若 `feat/a` 先通过 `--ship` 合入了 `master`，排在后面的 `feat/b` 醒来时，`stage.sh` 检测到 `dev` 无未发布残留，会自动把 `dev` 对齐到最新 `master` 再合并 `feat/b` 做联合验证并快进上线；只有两分支改了同一处产生真实代码冲突时才中断提示 `git rebase master`。
4. **集成列车 vs 独立快车道（`--reset`）**：
   - **集成列车（默认）**：若 `feat/a` 跑了 `own stage --ref feat/a` 停在 `:4519` 等待人工审阅，此时 `feat/b` 跑 `own stage --ref feat/b` 会叠加合入 `dev` 一起预览验证，`promote` 时一并上线。
   - **独立紧急快车道（`--reset`）**：若 `feat/a` 还在预发布打磨暂不上线，而紧急修复 `fix/urgent` 需要单独先发生产，执行 `own stage --ship --reset --ref fix/urgent`——`--reset` 会将 `dev` 重置回最新生产 `master` 仅验证并发布 `fix/urgent`，原 `feat/a` 分支毫发无损，稍后重跑 `own stage --ref feat/a` 即可。

**派前端任务**（改 `web/` 下的 `.tsx` / `.css`）：任务原话第一句写「先读 `web/DESIGN.md`」——token、字阶、组件、布局预算、键盘、请求坞、
信息规则都在那里，照着改，不要凭印象另起一套。前端的验证门是 `./verify.sh` 第 3 步（`web/src` 单测 + `*dom-smoke.test.ts` 在 `web/` 下单独进程跑）
与第 6 步（构建 + `tsc -p web/tsconfig.json` + main.js 预算 + 路由探活）。

## Agent 作业红线（改配置也要遵守）

1. `config.json`、`prompts/owner.md`、`data/secrets/` 永不提交进 git
2. `server.ts` 的 Host+Origin 校验是 localhost API 仅有的 CSRF/DNS-rebinding 防线，不能移除
3. vault 写入越界校验必须用 `startsWith(VAULT_ROOT + "/")`（带斜杠），不能放松
4. 四道人工审批门不能自动化掉：evolve 上线 / routine 草稿写入 / memory 候选合并 / staged 预制草稿外发（发送永远需要人工点击）
   - 唯一例外（2026-10-25 用户拍板）：日报里证据能在当天会话收割/任务里逐字找到的**项目决策**——即我自己开发时做的决定——
     直接记入 `projects/<slug>/decisions.md`（带 `<!-- auto:id -->` 标记、相似去重、角色页「最近自动记入」可撤销）。
     别人消息里的、对话里存的、排查纠正、README 现状、memory/ 下的人物承诺目标，仍然只能走候选
   - evolve 待上线的卡带「上线 / 不上线」，进那件事的请求坞，人在坞里点键算人拍板；处理器（`src/choice-handlers.ts`）只认 web / lark / mobile 入口，`api` / `vertical` 来源一律 403，「上线」调的是和 `/api/evolve/apply` 同一个 `applyEvolve`
5. `verify.sh` 的 `tsc --noEmit` 不能删（bun 不做类型检查）
6. 代码改动必须走「改代码与自动预发布上线流程」：在隔离 worktree 提交后统一通过 `own stage --ship --ref <分支>`（或人工点检时 `own stage --ref <分支>` → `own stage promote`）经 `:4519` 预发布与无头 Chrome 冒烟验证后上生产

GitHub 的 `connectors.github`（兼容未配置 canonical 时的 `sources.github`）可设 `repositories: ["owner/repo"]`，只请求对应仓库 notifications endpoint；心跳遵循同一开关与白名单。
