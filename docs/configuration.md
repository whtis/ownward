# Ownward 配置与运维手册

以下文件路径均相对于仓库根目录。修改代码的开发流程、验证门禁与安全红线见 [AGENTS.md](../AGENTS.md)。

## 配置键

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
| `notify.workbenchUrl` | `""` | 飞书卡片按钮里的工作台地址，留空用 `http://localhost:<port>`。经反代从公网授权 IBKR 时，填浏览器使用的 HTTPS 根地址（含非默认端口），反代须保留该 Host。 |
| `notify.appLinks` | `true` | 飞书卡片上加「在 App 打开」按钮（`ownward://` 深链，格式见 `src/app-links.ts`）：审批 / 提问卡单独一行放在回调按钮下面，通知卡紧跟在指向某件事或今日页的工作台按钮后面；没装移动端 App 时关掉（桌面点了没反应）|

> **通知分级**（`src/notify-policy.ts`）：`act` = 需要你决定或动手 → 飞书卡片（标题说事 + 上下文行 + 可点按钮）；
> `fyi` = 知道就行 → macOS 横幅 + feed；`silent` = 只留档 feed。飞书只收 act。
> 窗口聚焦、静默时段、同 key 冷却三种情况都只压推送，feed 永远留档。

| 键 | 默认 | 说明 |
|---|---|---|
| `dashboard.port` | `4517` | 服务端口 |
| `dashboard.listen` | 只监听 127.0.0.1 | `"all"` 监听 0.0.0.0 开放远程：非本机请求需令牌（`data/secrets/api-token.txt` 自动生成）。浏览器首访出令牌输入页，验证后换 HttpOnly cookie；API 走 `Authorization: Bearer`；同 IP 10 分钟 40 次错误凭证封 10 分钟；`/logout` 清会话。真上外网务必套 TLS（cloudflared/tailscale funnel），代理带 `x-forwarded-proto: https` 时 cookie 自动加 Secure |
| `heartbeat` | on / 30min | 主动提醒（清单：`prompts/heartbeat.md`）|
| `triage` | 20min / 50 | 事件分流批频率与批量 |
| `llm.engine` | `claude` | 决策引擎；`codex` 可整体切换到 codex exec |
| `llm.claudeModel` | `sonnet` | 决策用模型（分流/总结类活，`haiku` 更省）|
| `llm.roleMatchModel` | `haiku` | 主目录不是仓库时按任务描述匹配领域角色用的模型（派发弹窗边打字边预览，同一段描述缓存 30 分钟）|
| `llm.skillAnalysisModel` | `haiku` | 设置页「Skills → 让 Agent 整理」用的模型：只看元数据、输出严格 JSON，haiku 够用且快 |
| `chat.providers` | claude+codex | 对话 tab 可选的供应商/模型 |
| `roles.mainSession` | 兼容旧配置 | 所有在岗、无冲突角色均可打开长期沟通。`architecture.allowFullAccess=true` 时，新建/缺失后重建的角色主会话和 `start_task` 子任务默认 full-access；普通后台派发绑定角色且权限留空时同样默认 full-access，显式 safe、无角色和未获 full-access capability 的扩展仍为 workspace。已有会话保留原权限；终端接管、跨角色协作和定时职责仍按各自权限入口。代码角色使用独立 worktree；无仓库角色使用源码及 vault 之外的独立目录，记忆只读注入。`roles.mainSessionNoShell` 继续决定主会话是否能用 shell；实际工具注入沿用 Claude Code harness |
| `roles.mainSessionNoShell` | `false` | 主会话不给 Bash / Edit / Write / MultiEdit / NotebookEdit（子代理同样拿不到），查代码靠 Read / Grep / Glob，要跑命令就开任务。对照实验用。改完走安装；已经起来的 CLI 进程不受影响，要等 Runner 重启或 `/new` 后的下一次 spawn |
| （Thread 订阅，无开关） | — | 任务订阅自己的 PR（`src/pr-watch.ts` / `src/pr-watch-runner.ts`）：仓库面板开 PR、派发原文里带 PR 链接时自动订阅，daemon 3 分钟 `gh pr view` 一次。订阅者本人的评论当一句追加发进去，别人的评论和 CI 只攒着、人下次说话时带上。机器人评论不算。已订阅 PR 的 GitHub 通知不再开「待 review」、不进分流。任务页输入框上方能退订（`POST /api/tasks/unsubscribe`）；PR 关闭或订阅满 14 天自动不再看 |
| `roles.memoryMode` | `core` | 任务首条消息 / 主会话带的角色记忆。`core`（P3）：项目现状 + 已知陷阱 + 按任务原文挑出的相关决策和日志，其余只给目录和绝对路径，agent 要细节用 Read 去读（生产 60 个任务实测：中位数 6963 字 → 约 1.6K 字）；`full`：老的全量档，不管问什么都按固定顺序塞满预算 |
| `engine.compactAtTokens` | `200000` | 长会话按绝对 token 压缩（`src/session-compact.ts`）：空闲的 Claude / Antigravity（agy 须在 `session-updated.commands` 里宣告了 `compact`）后台会话上下文超过它就发一次 `/compact`，同一会话 15 分钟内不重复；每轮巡检（120s）最多发 2 个（主会话优先、其余最近活动的优先），不齐射；发送失败不锁死同一占用、过冷却期会重试；`/compact` 维护轮不改写 `endedAt` / `exitCode`、不触发 `flight` 与 `harvest`。上下文只认 request 级**正值** usage（Magpie 等兼容网关 assistant 帧报 0、`message_delta` 才给真值，adapter 会补采；agy 的 `/compact` 那一轮不报占用、成功发 `compact_ok` 清零）。只在轮次之间生效——单轮内部的上下文增长靠引擎自己的压缩。0 关闭；`engine.autoCompact=false` 也关 |
| `providers.agy.mcpServers` | `[]` | agy acp 在 `session/new` / `session/resume` 时**同步**预加载的额外 stdio MCP：`[{name, command, args, env}]`（`env` 可写对象或 `[{name,value}]`；保留名 `ownward` 不许占）。用途：agy 插件 MCP（如 agy-fast）在 ACP 冷启时异步加载、第一轮工具表里没有（2026-12-01 实测：首轮 NONE、第二轮才出现）。名字写成插件注册时的同名（agy-fast 是 `agy-fast_fast`，工具名才是 `mcp_agy-fast_fast_*`，插件随后加载也不会重复注册）；`command` 写绝对路径（launchd 的 PATH 不含 nvm）|
| `providers.agy.idleTtlMs` | `1200000` | 空闲的 `agy acp` 常驻进程（连同它拉起的 MCP 子进程）多久没活动就回收，`nativeRef` 保留，下一句自动 `session/resume`（多 2–6 秒冷启）。0 = 不回收 |
| `providers.pi.enabled` | `false` | 启用 pi（`@earendil-works/pi-coding-agent`）作为可派发引擎。opt-in 默认关闭；支持流式输出、续聊、中断、会话内 `set-options` 与 `--fork`，不支持沙箱/审批/额外目录/图片入参与主会话 MCP 编排 |
| `providers.pi.command` | `["pi"]` | pi 启动命令（argv）。launchd 的 PATH 不含 npm-global / nvm，建议写绝对路径 |
| `dispatch.worktreeRoot` | `~/.ownward-worktrees` | bg 编码任务的隔离 worktree 存放处 |
| `dispatch.autoRole` | `true` | 人派的任务（工作台 / 手机 / `own work`）缺省由角色接：按目录匹配这个 git 仓库的项目 Owner，没有就自动建（vault `<scope>/roles/owner-<项目>/`），它的记忆（角色原则 + 项目 README/决策/近期工作日志）随首条消息带给 agent；跨几个项目时派发弹窗问要不要建跨项目角色；主目录不是仓库（`~/workspace` 这类）时按任务描述匹配「领域角色」（角色页「新建领域角色」，管没有仓库的那类活，拿不准就让人手选）。默认一个仓库一个 Owner，有几个模块也不拆；只有领域没分开的历史单体仓库才拆：`POST /api/roles/domain` 建一个 `dirs` 指向仓库的领域角色，派到这个仓库时先按描述匹配它，其余归 Owner。`false` 关闭；单次派发选「不用角色」或 `own work --no-role` |
| `dispatch.autoApprove` | 关 / `main master release release/*` | 审批策略（`src/approval-policy.ts`）：任务在自己工作区里读、改、跑测试、提交、推分支、开 PR、合 integration 都由 Kernel 自动放行，只有推 / 合进 `protectedBranches`、打 tag、发 release、部署、`own stage promote`、发飞书消息、碰工作区外面、凭据路径（如 Python `dotenv_values(".env")`；`source .env` 只加载不打印，放行）才弹审批卡，卡上写明为什么。判成要问人的是硬门，必须逐次确认，不能「记住」；只有策略未判定时规则才可能自动放行。每次自动放行记审计（`by: policy`）。会话切到「全部放行」时 CLI 不再走审批通道，这些门也就不在了 |
| `approval.highRisk` | `session` | 高危命令（`src/approval.ts` 的 `HIGH_RISK_PATTERNS`：rm -rf、force-push、pkill、sudo、curl \| sh…）能记多宽：`session` = 只许记到本任务（没有「2 小时」「总是」）；`always-ask` = 每次都问，连本任务也不能记（`rememberLimit` 回 `none`，已记的本任务高危规则也不再放行，`POST /api/decisions/:id` 带 remember 回 400 `DECISION_REMEMBER_TOO_BROAD`）。只有这两档，不认识的值按 `session`——**不存在比本任务更宽的高危档位**。四个 `approval.*` 键都能在设置 · 审批 →「策略」里改，审阅后事务化重启生效 |
| `approval.precheck` | 关 / `codex` / `45` | Codex 预审：`{enabled, engine, timeoutSec}`，请求到人之前先让 Codex 判一次风险，结果进坞的「为什么问你」。引擎目前只认 `codex`，超时 1–600 秒 |
| `approval.mobileQuickAllow` | `true` | 手机胶囊「允许一次」：只对策略判「问」且非高危（`rememberLimit = any`）的请求开放；`false` 时胶囊只给「看」。网页端 `capsuleFor()`（`web/src/work/list-model.ts`）读 `/api/state.approval` |
| `approval.oneAtATime` | `true` | 请求坞同一件事同时只显示一个待处理请求，其余排队；`false` 时同一件事的请求一起列出 |
| `share` | `~/.ownward/share` / `passcode` / `30` 天 | 外部分享 HTML 静态托管（`src/share.ts`）：非项目类产物通过 `publish_share` 工具发布到 `share.root`，与 Ownward 主 Token 彻底解耦，提供三档权限——凭码访问 `https://<workbenchUrl>/share/code/<token>`（默认，自动生成 6 位去歧义码、单页 `HttpOnly` 签名 Cookie 与 `IP + token` 退避限速）、持链免登 `/share/link/<token>`、私密仅本人 `/share/private/<token>`（向下兼容历史 `/share/auth/<token>`、`/share/<token>` 与 `visibility="auth"`，fail-closed 自动映射为 `private`）；严格保留无 `allow-same-origin` 的沙箱 CSP 与 SVG 禁脚本策略，目录型分享通过短期签名子资源前缀完整加载独立 CSS/JS/图片；支持传 `share_id` 原子原地更新（复用原 URL、权限、访问码与访客 Cookie，每个分享最多保留最近 3 版历史快照并支持 `POST /api/shares/:id/rollback` 一键回滚）；`defaultExpireDays` 为 0 表示永久有效（`expiresAt: null`，免受 30 天自动清理），并支持工作台「资料库 → 分享」（含同来源重复分组与显式确认清理旧版）及 `GET/PATCH/DELETE /api/shares`、`POST /api/shares/batch-delete`、`own shares` 全生命周期管理 |
| `gitHygiene` | 开 / 每日 `23:00` | 多项目 Git 清理提醒（`src/git-hygiene.ts`）：确定性扫描活跃角色目录、`includeRoots`（默认 `~/workspace/{work,private}`，排除 `ref`/`scratch`/`private/ownward/dev`）与 Ownward worktree；识别 P1（未提交改动、未推送提交、未完结 merge/rebase、残留 dirty/unmerged/orphan worktree）与 P2（已合并/上游 `[gone]` 分支、陈旧未合分支与 Stash）；按状态指纹去重冷却（默认 3 天），含 P1 时自动生成 Share HTML 清单并经飞书卡片（`quietExempt` 不受 23:00 静默时段误吞）、macOS 横幅与主对话提醒；支持 `own git-hygiene [--json] [--notify]` 手动触发 |
| `watchdog` | 开 | 看门狗（`src/watchdog.ts`）：后台任务 `stuckMinutes`（8）分钟没动静就打断并提醒一次，1 小时内再卡开 Action 找人（卡带「中断本轮 / 再等等」，网页坞里可直接拍板）；工具调用在跑、或主线程已答完只是挂着等后台子代理汇报（投影 `awaitingBackground`），都按 `toolMinutes`（30）算，不到不算卡——8 分钟就打断会连后台任务一起停掉；普通后台任务若持续活跃但单轮连续运行超过 `maxTurnMinutes`（默认 120，0 关闭），也会开 Action 提示疑似陷入长循环（不自动强杀，点击「再等等」或提醒后 1 小时冷却）。主会话（Ownward 主会话、角色主会话）也看静默卡住：按「这一轮在跑」判，推一把只中断这一轮、不接话（由现有投影给那句话「被打断」的下文），再卡开「主助手这一轮卡住了 / 角色「x」的主会话卡住了」卡（不触发 `long-turn`）。|
| `dispatch.worktreeRetentionDays` | `0` | 干净且已落地的 worktree 几天没动就自动回收（daemon 每天扫一次；有未提交改动或未落地提交的永不自动删）；0 关闭。手动：`own worktrees` / `own worktrees clean`，或工作台「系统」页 |
| `activeEngine` | 跟随默认 | Web 侧栏底部选择全局默认引擎、模型及思考深度。任务内切换绑定当前会话；新建派发框、主助手新卡与卡内追问的手选值随本次发送，发送成功后清空。 |
| `dispatch.defaults` | 五项均为空 | 派任务弹窗预填：`{dir, provider, model, effort, permission}`；`permission` 留空时，后台任务绑定角色且全局授权开启则 full-access，无角色则 workspace；显式 safe 始终为 workspace。`provider` 同时作为新后台任务、角色主会话、主助手和随便问的默认引擎，角色显式设置及已有会话绑定优先；设置页「AI 引擎 → 派发默认值」可编辑，描述留空=开「待命会话」进会话再说。思考深度不再提供笼统的「默认」档位，各入口直接展示与保存引擎/模型声明的真实档位标识（兼容旧配置中留空的 `effort`，未声明时不猜测） |
| `chat.codexEffort` | `""` | 对话 tab 的 Codex 默认思考深度；留空跟随引擎，合法值由所选模型决定 |
| `engine.autoCompact` | `true` | 引擎会话上下文超阈值自动 /compact |
| `staging.*` | off | 行动项预处理（草稿/Review 简报）：静置后单任务调度、日预算硬限、人工终审 |
| `support.*` | off | 排查助手（P0，只给你本人）：你私聊机器人「排查 …」→ 在 `support.roles`（现有 work 角色）里路由、`support.excluded` 是不处理清单 → 以该角色身份跑一次性 `claude -p` 沙箱（dontAsk + 隔离设置 + 只放行 `allowedCommands`，`denyRead` 凭据拒读）→ 结论卡片；判对/判错写回角色项目日志，「纠正 …」进项目候选 |
| `assistant.mode` | `session` | 主助手怎么处理你说的话。`session`：发进长期存在的「Ownward 主会话」（`src/org-main.ts`，默认共享一条，事卡指定引擎时按该卡及模型选项另建 Runner 会话，第一次发送时才建；cwd 是 vault 根、没有 shell，只用 Read / Grep / Glob 看角色与项目记忆，用 `list_roles / list_tasks / consult_role / dispatch_task / follow_task / ask_user` 问角色、派活、追加、派活前一次问清决策点（主对话里一张选项卡）），这一轮结束后把最后一句和派发卡投影回主对话；主会话起不来（Runner 不在、建不出来）就自动走老路径，那条回话标 `mode: "simple"`。`simple`：一律走老路径（一次性 llmJson 分派，规则在 `prompts/assistant-simple.md`）|
| （主助手新对话，无开关） | — | 主助手标题栏「新对话」、⌘⇧O、或在主助手里打 `/new` `/clear`（飞书私聊同样）→ `POST /api/assistant/new`：主会话 new-session 丢上下文重开、`mainMemoryHash` 清空（下一句重新带指令信封），`thread.jsonl` 追加一条 `divider: true` 的分隔线。主助手还在处理某句、或主会话这一轮在跑时拒绝（409）。界面默认只画最后一条分隔线之后的；分隔线之后回来的旧任务结论连同它那一问一起带进来；「查看更早的对话」接上之前的。移动端不认识 `divider` 字段，照正文画「—— 新对话 ——」 |
| `assistant.model` | `opus` | Ownward 主会话的模型（只在第一次建会话时用；已建好的会话改型号要在会话里 `/model`）|
| `assistant.consultTimeoutSec` | `300` | `consult_role` 同步等角色答复的上限（秒）；主会话的 MCP 工具超时 = 它 × 1000 + 30 秒，改完下次 spawn 生效 |
| `assistant.wakeGuardMinutes` | `10` | 结论送达兜底（`src/wake-guard.ts`，daemon 1 分钟一次）：对方已到终态（派出去的任务 / 主会话这一轮 / 角色答完了解情况 / 迟到答复那一轮）超过这么多分钟、结论还没送到等它的那一方（主会话台账、主对话、了解情况台账）→ 先调现有巡检重送一次，还没到开一张 `wake:<对象>` 卡（「重新送一次 / 知道了」，同一个对象只开一次，送到自动关）。判定只看记录里的时间，重启后照样成立。同一类 24 小时内要靠重送的到 3 件，另开一张「常规巡检可能卡住了」（`wake:health:<类>:<时刻>`，「重启 daemon / 知道了」，24 小时内同一类只提醒一次）——重送成功的对象不开卡，巡检卡死时只能靠它看出来。`0` 关闭 |
| `assistant.lark.enabled` | `false` | 飞书私聊 → 主助手（`src/lark-assistant.ts`）：你本人私聊机器人的文字消息交给主助手按 `prompts/assistant.md` 分派，它的每条回话引用你那条原话回到同一个私聊（引用失败只记日志，不改成直接发——超时时请求多半已到，再发就是两条）——直接回答 / 失败是一行文字，派了 / 追加了是带「打开任务」的卡，拿不准交给谁是带候选按钮的选角色卡（点了和网页同一个入口），任务的结论原样整段回来（markdown 渲染，最多 6000 字，末尾一行落款写谁办的、任务链接），可以直接转发。只认你本人（`notify.larkUserId`）的私聊，别人的、群里的照旧走 triage；「排查 …」「纠正 …」仍归排查助手（开着 `support` 时它先判），图片 / 文件回一句「只收文字」。接管的消息不再进 triage、不计飞书 tab 未读。需要 `connectors.lark.enabled` + 机器人订阅了 `im.message.receive_v1` 与 `card.action.trigger`。预发布的安全覆盖会把它关掉 |
| `strategy.*` | off | 股票策略引擎（论点卡/仓位规则/止损监控），高度个人化，默认关 |
| `sources.*` | 全关 | 四个事件源，见下节 |

## 模型目录与思考深度

Ownward 启动 Codex Provider 时为项目指令预留 128 KiB。本机 Codex 配置顶层的 `project_doc_max_bytes` 达到或超过该值时沿用配置；原生终端直接运行 Codex 使用自身的预算。

思考深度与模型目录统一由各家 CLI 动态拉取（`/api/providers/catalog`，支持 `?refresh=1` 强制刷新，默认缓存 6 小时，前后端不再硬编码写死具体模型清单）：
- **Claude Code**：档位与别名解析 `claude --help`，自定义与账号扩展型号读取 `~/.claude.json`（`additionalModelOptionsCache`）及 `~/.claude/settings.json`（`modelPicker.options`、`availableModels`、`model`、`effortLevel`）；
- **Codex**：优先实时执行 `codex debug models` 拉取当前完整模型清单与各模型思考深度，失败时回落 `$CODEX_HOME/config.toml` 的 `model_catalog_json` 与 `$CODEX_HOME/models_cache.json`；
- **Antigravity (`agy`)**：实时执行 `agy models` 拉取模型族与思考深度，读取 `~/.gemini/antigravity-cli/settings.json` 的默认项（仅在 `providers.agy.enabled` 开启时探测）；
- **CodeBuddy**：解析 `codebuddy --help` 的 `Currently supported` 与 `--effort` 档位，读取 `~/.codebuddy/settings.json`（仅在 `providers.codebuddy.enabled` 开启时探测）；
- **pi**：实时执行 `pi --list-models` 解析 `provider/model` 型号、`thinking` / `images` 能力，读取 `~/.pi/agent/settings.json` 的默认项；支持 `off/minimal/low/medium/high/xhigh/max` 七档思考深度（`thinking=false` 的型号仅放行 `off`；仅在 `providers.pi.enabled` 开启时探测）。
Codex 的「Fast」（`service_tier = "priority"`，更快但额度消耗更高）目前跟随你的 `~/.codex/config.toml`，Ownward 不单独下发。
Claude Code 的 Fast mode 在 headless 下要 `--settings '{"fastMode":true}'` 才允许开启，且订阅未开 extra usage 的账号
会被服务端拒（init 帧 `fast_mode_disabled_reason=extra_usage_disabled`），Ownward 暂不暴露开关。
订阅额度（会话头部按引擎显示一枚徽标、系统页两家都列）走 `/api/usage`：Claude 读 OMC statusline 缓存或 Keychain 里的 OAuth token
直调 `api.anthropic.com/api/oauth/usage`（5h + 周窗口）；Codex 读 `$CODEX_HOME/auth.json` 的 ChatGPT token 调 `chatgpt.com/backend-api/wham/usage`
（窗口按套餐返回，Pro 只有周窗口）。两家 60s 缓存；API-key 模式或拿不到就不画徽标，不算错误。

## 角色协作

普通后台事项（有角色绑定，非外接任务）可用 `list_collaborators / delegate_task / read_delegations` 做同 scope 协作。派工使用稳定 request_key，父/root身份创建时冻结；工作页“协作进展”展示原文回报并可跳子事项，子任务仍在运行时主卡显示等待。回报随用户下一轮消息带回原事项，不在后台自动唤醒。细节、边界及验证见[角色协作流程](collaboration-workflow.md)。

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

GitHub 的 `connectors.github`（兼容未配置 canonical 时的 `sources.github`）可设 `repositories: ["owner/repo"]`，只请求对应仓库 notifications endpoint；心跳遵循同一开关与白名单。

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
项目决策有一个例外：自己开发记录里来的直接记入 decisions.md，可撤销（见 [AGENTS.md](../AGENTS.md) 红线第 4 条）。

## Skill 跨引擎同步

V4 极简 Skill 同步服务将受管目录 `~/.ownward/skills/<name>` 与 `claude` / `codex` / `agents` 的用户 Skill 目录做符号链接同步：

```bash
own skills list                  # 列出本地及受管 Skills 与同步状态
own skills sync <name>           # 纳管并同步软链到各引擎目录
own skills unlink <name>         # 解除同步链接
```

## 排班与定时职责（Shift）

V4 统一使用 Shift 排班调度器（`src/shift/`，支持 `cron` / `every` / `at` / `dates`，持久化在 `data/shifts.json`，最近 30 条运行记录，连续失败 5 次自动暂停），旧 `role-automations` 与 `routines` 子系统已统一收口到 Shift。支持 Web 界面、MCP 工具（`shift_*`）及 `own shift <list|run|history|enable|disable>` 轻量运维。

## 运维

> 版本线：历史版本分别冻结在 tag `v1-final`、`v2-final`、`v3-final`；当前唯一研发与生产主干是 **`master`**（架构见 `ARCHITECTURE.md`）。macOS 常驻服务使用 `ai.ownward.v4.runner` 与 `ai.ownward.v4.daemon`。

```bash
own status / doctor                   # 服务、Runner、生效引擎、CLI 与连接器诊断
own logs [-n 100] [-f] [--runner]     # 查看或跟踪 daemon / Runner 日志
own ask "<一句话>" [--wait]           # 向主助手发消息（可选阻塞等待回复）
own work <目录> "<任务>" [--bg] [--engine agy|claude|codex] [--model <m>] [--effort <e>] [--role <id>]
own tasks [--running] [--role <id>]   # 列出任务（详情/追问/中断用 own task show|send|stop <id>）
own roles [--all]                     # 列出角色与绑定目录
own engine [show|set <p>|reset]       # 查看或热切换全局活跃引擎
own shift <list|run|history|enable|disable>  # Shift 定时排班轻量管理
own shares <list|publish|update|rollback|visibility|reset-code|delete>  # 分享全生命周期管理
own stage --ship --ref <分支>         # 默认自动发布：合入 ../dev → verify.sh → 4519 预发布 + Chrome 冒烟 → 自动 promote 上生产
own stage --ref <分支>                # 仅预发布留守 4519 供人工点检（随后 own stage promote 上生产，own stage stop 停止）
own stage status                      # 查看生产 master、dev 待发布队列、互斥锁与 4519 运行状态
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
- 详细 CLI 用法随时可运行 `own --help` 或 `own help <子命令>` 查看。

预发布通过后，`promote` 会按**双构建指纹**决定是否需要重启 Runner：
- `runnerBuildIdentity` 仅覆盖 `src/runner/entry.ts` 的真实静态依赖闭包 + `providers` 配置段；`daemonBuildIdentity` 覆盖全仓 `src/` + `web/`；`macosBuildIdentity` 覆盖 `clients/macos/` + 版本号。
- 若线上 Runner 构建指纹未变（绝大多数 Web / daemon / assistant / 移动端 / 业务逻辑改动），`promote` 与 `install.sh` **跳过 Runner 排空与重启**，在数秒内直接热切 daemon/Web（且 macOS 源码未变时跳过 `Ownward.app` 重编），正在运行的长任务完全零中断。
- 若 Runner/Provider 代码确有变动且当前 Runner 忙碌或属于进程树自调用，系统**立即释放预发布锁**并把目标提交登记到 `$DEV/data/staging/rollout.json`，移交单例 `ai.ownward.staging.promote` 后台生效器（绝不 `bootout` 踩踏运行中的升级，并在最终生效后把并车等待的所有历史日志统一收敛为 `INSTALL_EXIT 0`）。

## 多分支并发发布

当同时并行推进多个特性或修复时，遵循「**开发期多 worktree 隔离 + 工作台持久化合车列车（Batch Merge Train）+ 合入与生产切换解耦**」策略：

1. **开发期互不干扰**：每个 feature 独占一个 worktree 与分支（`feat/a`、`feat/b`），各自跑单测与 `./verify.sh`（随机临时端口，零端口冲突）。
2. **工作台批量合车队列（无 900s 抢锁超时）**：在桌面/手机端连续点击多个交付卡的「预发布并上线」时，所有分支写入持久化队列 `data/rooms/release-queue.json`，由每仓库唯一的独立 launchd worker（`ai.ownward.delivery.train-<repoHash>`）成批拉齐最新 `master` 合并验证——整班车**只跑 1 次** `verify.sh` + `:4519` + Chrome 冒烟；遇到单个分支代码冲突或语义测试失败时自动隔离/二分定位坏分支，好分支照常上线。
3. **CLI 互斥锁与自动合流**：CLI 直接调用 `own stage --ship --ref ...` 时，`$DEV/data/staging/.stage.lock` 与合车器互斥协调（默认等待 30 分钟，死进程锁自动回收），并行分支无冲突时免手工 rebase 自动合入最新 `master` 验证上线。
4. **集成列车 vs 独立快车道（`--reset`）**：
   - **仅放预发布（preview）**：`stage` 预览任务不会混入 `stage-ship` 批次被顺带发生产。
   - **独立紧急快车道（`--reset`）**：若 `feat/a` 还在预发布打磨暂不上线，而紧急修复 `fix/urgent` 需要单独先发生产，执行 `own stage --ship --reset --ref fix/urgent`——`--reset` 会将 `dev` 重置回最新生产 `master` 仅验证并发布 `fix/urgent`，原 `feat/a` 分支毫发无损，稍后重跑 `own stage --ref feat/a` 即可。
