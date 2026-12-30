# Ownward 配置与运维手册

以下文件路径均相对于仓库根目录。修改代码的开发流程、验证门禁与安全红线见 [AGENTS.md](../AGENTS.md)。

## 工作台设置

在「设置」里搜索中文名、英文名、点分键名或以斜线开头的字段路径。⌘K 也能按完整键名直达。旧版「引擎与安全」的分叉书签会定位到「模型」。值旁显示来自内置默认、本机或部署覆盖层。若存在部署覆盖，修改写到这一层，清除后回到下一层的值。浏览器语言只影响当前浏览器。

**Codex 会话分叉与加速** 位于「设置 → 模型 → 各引擎默认模型 → Codex」。关闭分叉时，从会话点击「去开启」可直接定位。保存后，点「继续分叉」才会新建会话。原会话保持运行。

- 「跟随 CLI」读取 Codex 配置的默认档位。可改为「标准」或「Fast」，只写 Ownward 的设置。Fast 可能增加用量，只有目录能确认目标模型支持时才可选。使用专用 Codex Home 的会话跟随自己的 CLI 环境。
- 新分支默认使用**发送分支第一条消息时**的设置。若父线程档位可核实且模型可用，勾选「本次分叉沿用…档位」可覆盖本次分支首轮。之后续聊保留分支自己的线程档位。模型、思考深度和加速分别设置。
- Web、iOS 和 Android 的 Codex 会话及新会话输入框模型旁常驻「默认 Fast」开关，单击即时保存：开启为 `priority`、关闭为 `default`，开启时显示强调色与勾号，关闭时恢复中性色。它仍是全局的新会话和分叉默认值，已有线程续聊保留原档位；手机按所连接服务器共享状态，返回前台刷新，切换设备不沿用旧连接的开关值；Web 设置页保留「跟随 CLI / 标准 / Fast」并同步已保存状态。保存期间禁止重复切换与抢先发送 Codex 消息（含分叉首句），失败保留真实值并提示。模型能力未知或不支持时不可开启，已开启仍可关闭。
- 输入框模型菜单另外显示本会话档位，从该线程原生记录读取，缺失或读取未完成时显示未知。Fast 表示线程选择，无法证明实际调度、速度或计费。当前 CLI 的分支首轮使用兼容参数 `-c service_tier=…`，该用法已被标记弃用，升级 Codex 后需复测。

**保存与加载**。常规改动进入草稿，经校验和审阅后应用。实验室开关、会话界面的默认 Fast 开关和浏览器偏好即时保存。端口、授权目录、启动命令和工具等高风险修改需确认影响。模型探测或后台任务在保存后就可能执行新命令，会话引擎在 Runner 重载后使用新的启动配置。命令参数、MCP 环境值只显示保留标记。更换程序或服务名后需要重新填写相应参数。外部修改导致版本不一致时，保留草稿并停止写入，核对后放弃旧草稿再编辑。GitHub 指定仓库最多 20 个，恢复全部仓库需确认。

分叉在下次操作时读取，默认模型和服务档位用于新线程，连接器配置在重连时生效。启动时读取的字段由 Runner 和 daemon 报告待加载路径。「引擎与安全」可查看已安装、已启用、实际加载状态和适配器版本。变更这些字段后，等待任务空闲再按运维流程配对升级服务。预发布隔离和飞书订阅类型数量在「部署信息」只读展示。

**旧配置兼容**。用户画像的称呼在 `prompts/owner.md` 中维护，安装程序仅在初始化画像时读取旧 `owner.name`。默认配置已移除该字段及四个引擎的占位版号，保留已有安装的数据。协作室链接统一取工作台端口。Git 清理旧 `weekdaysOnly` 按层映射为工作日频率，编辑频率时移除同层旧键。

研发工作流的模型选择、需求箱、版本验收和生产放行见[研发工作流与需求箱](development-workflow.md)。

## 配置键

| 键 | 默认 | 说明 |
|---|---|---|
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
| `triage` | 20min / 50 | 事件分流频率与批量。模型返回的 `notifications` 和 `log` 必须都是数组，字段与来源按本批校验。异常结果整批回队，两个空数组表示无需动作。 |
| `llm.engine` | `claude` | 后台决策与摘要引擎：`claude` / `codex` / `agy` / `codebuddy` |
| `llm.claudeModel` | `sonnet` | `llm.engine=claude` 时的后台默认模型（分流/总结类活，`haiku` 更省）|
| `llm.codexModel` | `gpt-5.6-sol` | `llm.engine=codex` 时的后台默认模型（亦作 `~/.codex/config.toml` 未设默认型号时的回退）|
| `llm.agyModel` | `""` | `llm.engine=agy` 时的后台默认模型；留空跟随 `agy` CLI 默认 |
| `llm.codebuddyModel` | `""` | `llm.engine=codebuddy` 时的后台默认模型；留空跟随 `codebuddy` CLI 默认 |
| `llm.roleMatchModel` | `haiku` | 主目录不是仓库时按任务描述匹配领域角色用的模型（跟当前 `llm.engine` 配套，留空跟随后台默认模型；同一段描述缓存 30 分钟）|
| （角色主会话，无开关） | — | 所有在岗、无冲突角色均可打开长期沟通。`architecture.allowFullAccess=true` 时，新建/缺失后重建的角色主会话和 `start_task` 子任务默认 full-access；普通后台派发绑定角色且权限留空时同样默认 full-access，显式 safe、无角色和未获 full-access capability 的扩展仍为 workspace。已有会话保留原权限；终端接管、跨角色协作和定时职责仍按各自权限入口。代码角色使用独立 worktree；无仓库角色使用源码及 vault 之外的独立目录，记忆只读注入 |
| （Thread 订阅，无开关） | — | 任务订阅自己的 PR（`src/pr-watch.ts` / `src/pr-watch-runner.ts`）：仓库面板开 PR、派发原文里带 PR 链接时自动订阅，daemon 3 分钟 `gh pr view` 一次。仅将本人已发表的新反馈作为追加消息，接收失败时按原请求号重试。其他人的评论与 CI 作为上下文，最多保留 20 条，随下次对话成功提交或排队后清除。归档期间暂停，机器人评论与评审草稿跳过。单次快照或累计反馈标识超过 400 条时跳过本轮并记日志。已订阅 PR 的 GitHub 通知不再开「待 review」、不进分流。任务页输入框上方能退订（`POST /api/tasks/unsubscribe`）；PR 关闭或订阅满 14 天自动不再看 |
| `roles.memoryMode` | `core` | 任务首条消息 / 主会话带的角色记忆（与 `full` 共用 `readProjectKnowledge` 统一读层）。`core`（P3，主项目 1200 字硬上限）：README 定位与架构（150）+ 自动现状 `status.md`（300，超 30 天自动退出常驻注入，无快照时兜底老 `README ## 现状`）+ 已知陷阱（180 独立保底，永不被现状挤没）+ 按任务原文挑出的相关决策（260，紧凑裁剪正文+来源不因长证据整条跳过）与排障（120）及日志/目录；`full`：全量档，按固定顺序塞满预算 |
| `engine.compactAtTokens` | `180000` | 长会话自动压缩的默认绝对上限（`src/compact-policy.ts` + `src/session-compact.ts`）：生效阈值取 `min(模型实际窗口 × compactWindowPercent%, 引擎绝对上限)`，主会话 `org-main` 额外封顶 `100000`。Claude / Antigravity / CodeBuddy 后台会话在轮次之间空闲超阈值时自动发 `/compact`（agy 与 codebuddy 须在 `session-updated.commands` 里宣告了 `compact`），同一会话 15 分钟冷却、每轮巡检（120s）最多发 2 个且主会话优先，维护轮不改写 `endedAt` / `exitCode`；上下文只认 request 级**正值** usage（Magpie 等兼容网关会从 `message_delta` 补采）。Codex 走无状态 `codex exec`，由 Runner 启动时自动按同一套公式透传 `--config model_auto_compact_token_limit=<N>`（尊重 `~/.codex/config.toml` 里更严格的上限，支持配置热重载）。0 关闭未单独覆盖的引擎；`engine.autoCompact=false` 关闭全部引擎 |
| `engine.compactWindowPercent` | `70` | 窗口比例上限（0–95 整数百分比，0 表示不按窗口百分比封顶，只看绝对上限）：自动适配 128k/200k 小窗口与 1M 大窗口（如 200k 窗口 70% = 140k，早于引擎原生线；1M 窗口受绝对上限封顶，不拖到 700k+）|
| `engine.compactByProvider` | `{claude:0, agy:0, codex:220000, codebuddy:0}` | 按引擎覆盖绝对 token 上限（`0` 表示沿用 `engine.compactAtTokens`）。Codex 默认 `220000`，配合 70% 窗口比例可在 272k 模型下约 190k、在 500k/872k 扩展窗口下 220k 触发原生压缩，守住 >272k 长上下文计价阶梯 |
| `providers.codex.fork` | `false` | 允许从最后一个完整轮次分叉 |
| `providers.codex.serviceTier` | `auto` | 跟随 CLI、标准（`default`）或 Fast（`priority`） |
| `providers.codebuddy.enabled` / `command` | `false` / `["codebuddy"]` | 开启和配置 CodeBuddy 对话引擎 |
| `llm.fallbackEngine` | `off` | 后台 AI 发生可重试错误时尝试已安装的备用引擎，兼容旧值 false |
| `llm.agyBin` / `llm.codebuddyBin` / `llm.piBin` | `""` | 后台程序路径或探测路径。Antigravity 已自定义引擎命令时优先该程序。pi 此项只影响探测。Runner 启动以各引擎命令为准 |
| `assistant.consultTimeoutSec` | `300` | 主助手工具等待秒数，调用方另留 30 秒返回时间 |
| `providers.<id>.defaultModel` / `defaultEffort` | `""` | 各引擎（`claude-code` / `codex` / `codebuddy` / `agy` / `pi`）在 Ownward 内的默认真实模型与默认思考深度，可在「设置 → 模型 → 各引擎默认模型」直接下拉选择并热生效；切引擎、派发或未显式指定模型时优先采用（按实时目录软校验，退市时自动回退 CLI 自身配置或目录首项），选择器不再展示笼统的「默认模型」空项 |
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
| `share` | `~/.ownward/share` / `passcode` / `30` 天 | 外部分享 HTML 静态托管（`src/share.ts`）：非项目类产物通过 `publish_share` 工具发布到 `share.root`，与 Ownward 主 Token 彻底解耦，提供三档权限——凭码访问 `https://<workbenchUrl>/share/code/<token>#code=<passcode>`（默认，自动生成 6 位去歧义码，访问页支持从 `#code=` 及 `?code=` / `?pwd=` 静默 POST 自动解锁并经 `history.replaceState` 清理地址栏，同时保留纯链手动输码、单页 `HttpOnly` 签名 Cookie 与 `IP + token` 退避限速）、持链免登 `/share/link/<token>`、私密仅本人 `/share/private/<token>`（向下兼容历史 `/share/auth/<token>`、`/share/<token>` 与 `visibility="auth"`，fail-closed 自动映射为 `private`）；严格保留无 `allow-same-origin` 的沙箱 CSP 与 SVG 禁脚本策略，目录型分享通过短期签名子资源前缀完整加载独立 CSS/JS/图片；支持传 `share_id` 原子原地更新（复用原 URL、权限、访问码与访客 Cookie，每个分享最多保留最近 3 版历史快照并支持 `POST /api/shares/:id/rollback` 一键回滚）；支持直接修改/缩短/延长有效期、指定具体到期日期及与永久有效（`expiresAt: null`）双向切换。到期停止访问，保留记录、内容与历史快照，直到本人删除。工作台「资料库 → 分享」支持行尾菜单和批量归档、恢复、永久删除（`POST /api/shares/organize`，每次最多 200 份，归档不改变外链权限或期限），管理列表传 `includeArchived=1` 可包含已归档分享。保留同来源分组及 `GET/PATCH/DELETE /api/shares`、`POST /api/shares/batch-delete`、`own shares` 全生命周期管理 |
| `memory.dailyExtract` | 开 / 每日 `00:05` | 轻量每日记忆与项目决策提取（`src/memory.ts` `sweepDailyMemoryExtract`，不生成日报，覆盖全部 `ALL_SCOPES` 物理隔离）：到达 `time`（`< 12:00` 提刚结束的前一自然日，`>= 12:00` 提当天）后按 scope × 日期落盘去重（`state.json` 的 `memoryExtractV2`，落盘完成后才标完成），先完整解析当日 `inbox/` 再过滤 `modelInput` / `shiftJobId` / `routine` 任务；证据在单条同项目本人开发记录中逐字命中、数值/极性一致且与已有决策无冲突的项目决策自动记入 `projects/<slug>/decisions.md`（带 `<!-- auto:id -->`、精确判重、冲突退回候选、角色页 14 天内可撤销）；全局候选经 `appendGlobalMemoryCandidates` / `POST /api/memory/candidates` 原子合并追加，与整理员 Shift 互不覆盖；当日无证据时不调用模型 |
| `memory.autoStatus` | 开 / 过时 `14` 天 / 退出 `30` 天 | 项目自动现状快照（`src/project-status.ts`）：基于项目已绑定仓库默认主干已合入提交与近期已完成 `WorkTask`/`log/` 确定性生成独立 `projects/<slug>/status.md`（`managed: true`、零 LLM 成本、不扫未合并 worktree、领域角色仅输出「近期活动」、空骨架不生成）；按 `input_hash` 在收割与每日提取后惰性刷新；服务端 `/api/vault/save` 对托管 `status.md` 只读拦截（403 `VAULT_READONLY`），检测到外部 Obsidian 手改（`body_hash` 漂移或 `managed: false`）自动暂停覆写；角色页支持「立即刷新」「暂停/开启」与「恢复自动生成」 |
| `gitHygiene` | 开 / 每周五 `17:00` | 多项目 Git 清理提醒（`src/git-hygiene.ts`）：确定性扫描活跃角色目录、`includeRoots`（默认 `~/workspace/{work,private}`，排除 `ref`/`scratch`/`private/ownward/dev`）与 Ownward worktree；识别 P1（未提交改动、未推送提交、未完结 merge/rebase、残留 dirty/unmerged/orphan worktree）与 P2（已合并/上游 `[gone]` 分支、陈旧未合分支与 Stash）；支持 `frequency`（`weekly` / `weekdays` / `daily`，默认 `weekly`）、`weekday`（`mon`–`sun`，默认 `fri`）与 `schedule`（`HH:MM`，默认 `17:00`，按配置时区）；按状态指纹去重冷却（默认 3 天），含 P1 或每周汇总时自动生成 Share HTML 清单并经飞书卡片（`quietExempt`）、macOS 横幅与主对话提醒；支持 `own git-hygiene [--json] [--notify]` 手动触发 |
| `watchdog` | 开 | 看门狗（`src/watchdog.ts`）：后台任务 `stuckMinutes`（8）分钟没动静就打断并提醒一次，1 小时内再卡开 Action 找人（卡带「中断本轮 / 再等等」，网页坞里可直接拍板）；工具调用在跑、或主线程已答完只是挂着等后台子代理汇报（投影 `awaitingBackground`），都按 `toolMinutes`（30）算，不到不算卡——8 分钟就打断会连后台任务一起停掉；普通后台任务若持续活跃但单轮连续运行超过 `maxTurnMinutes`（默认 120，0 关闭），也会开 Action 提示疑似陷入长循环（不自动强杀，点击「再等等」或提醒后 1 小时冷却）。主会话（Ownward 主会话、角色主会话）也看静默卡住：按「这一轮在跑」判，推一把只中断这一轮、不接话（由现有投影给那句话「被打断」的下文），再卡开「主助手这一轮卡住了 / 角色「x」的主会话卡住了」卡（不触发 `long-turn`）。|
| `dispatch.worktreeRetentionDays` | `0` | 干净且已落地的 worktree 几天没动就自动回收（daemon 每天扫一次；有未提交改动或未落地提交的永不自动删）；0 关闭。手动：`own worktrees` / `own worktrees clean`，或工作台「系统」页 |
| `activeEngine` | 跟随默认 | 全局默认引擎、模型及思考深度，可在 Web 侧栏底部选择器或「设置 → 模型」中双向同步修改。任务内切换绑定当前会话；新建派发框、助手会话与后续追问的手选值随本次发送，发送成功后清空。 |
| `dispatch.defaults` | 五项均为空 | 派任务弹窗预填：`{dir, provider, model, effort, permission}`；`permission` 留空时，后台任务绑定角色且全局授权开启则 full-access，无角色则 workspace；显式 safe 始终为 workspace。`provider` 同时作为新后台任务、角色主会话、主助手和随便问的默认引擎，角色显式设置及已有会话绑定优先；设置页「模型 → 派发默认」可编辑，描述留空=开「待命会话」进会话再说。思考深度不再提供笼统的「默认」档位，各入口直接展示与保存引擎/模型声明的真实档位标识（兼容旧配置中留空的 `effort`，未声明时不猜测） |
| `engine.autoCompact` | `true` | 自动压缩上下文总开关（控制 Claude / Antigravity / CodeBuddy 轮间 `/compact` 与 Codex 启动透传原生阈值）|
| `assistant.mode` | `session` | `session` 使用 `org-main` 编排角色。Web 新建会话首次发送时分配独立 Runner 上下文。主会话直接处理普通问答和获授权的查询，需要执行时优先续办。相同话题同一角色只有一个可续任务时，另开须说明独立执行原因（`separate_reason`）。追加仍核对话题归属与权限。默认工作目录为 vault 根，不开放 shell。Runner 无法启动时回退到 `simple` 一次性分派，规则见 `prompts/assistant-simple.md`。 |
| 新建与续聊 | 无开关 | Web 侧栏「新建会话」直接打开输入框。首次发送用 `POST /api/assistant/send` 并携带 `newThread: true`，续聊用 `threadId`。在助手输入框发送纯文本 `/new` 或 `/clear` 只切到新建页。原共享客户端仍支持 `POST /api/assistant/new`，旧分隔线和历史记录保持可读。 |
| `assistant.provider` | `""` | Ownward 主会话专用引擎（`claude` / `codex` / `agy` / `codebuddy`，不含无 MCP 编排协议的 `pi`）；留空则跟随当前活跃引擎与派发默认 |
| `assistant.model` | `""` | Ownward 主会话专用模型（需搭配 `assistant.provider` 使用；未指定引擎时仅作 Claude 兜底回退，留空跟随引擎默认）|
| `assistant.lark.enabled` | `false` | 飞书私聊 → 主助手（`src/lark-assistant.ts`）：你本人私聊机器人的文字消息交给主助手按 `prompts/assistant.md` 分派，它的每条回话引用你那条原话回到同一个私聊（引用失败只记日志，不改成直接发——超时时请求多半已到，再发就是两条）——直接回答 / 失败是一行文字，派了 / 追加了是带「打开任务」的卡，拿不准交给谁是带候选按钮的选角色卡（点了和网页同一个入口），任务的结论原样整段回来（markdown 渲染，最多 6000 字，末尾一行落款写谁办的、任务链接），可以直接转发。只认你本人（`notify.larkUserId`）的私聊，别人的、群里的照旧走 triage；图片 / 文件回一句「只收文字」。接管的消息不再进 triage、不计飞书 tab 未读。需要 `connectors.lark.enabled` + 机器人订阅了 `im.message.receive_v1` 与 `card.action.trigger`。预发布的安全覆盖会把它关掉 |
| `assistant.lark.workIntakeBotId` | 空（关闭） | 填入已开启的主助手绑定 ID 并开启 `assistant.lark.enabled` 后，同事私聊由独立入口受理。业务需求、问题反馈直接进入工作台，工作操作由本人选择允许执行、拒绝或自行处理。私人、凭据和越权请求拒绝。按本地规则分流，最长 1100 字，富文本只读文字。回执引用原消息，任务结果不自动外发。本人、群聊和其他机器人不变。 |
| `assistant.lark.workflowDraftBotId`、`assistant.lark.workflowDraftRoleId` | 均为空 | 仅当两个值都匹配已绑定的主助手机器人和目标项目 Owner 时，本人私聊 `/需求草稿 正文` 才可入箱。需已开启协作室。只保存，不派发，不回消息。详见[需求箱](development-workflow.md#飞书私聊收集)。 |
| `connectors.*` | 全关 | 内置事件连接器（飞书、GitHub），见下节 |

## 模型目录与思考深度

Ownward 启动 Codex Provider 时为项目指令预留 128 KiB。本机 Codex 配置顶层的 `project_doc_max_bytes` 达到或超过该值时沿用配置；原生终端直接运行 Codex 使用自身的预算。

思考深度与模型目录统一由各家 CLI 动态拉取（`/api/providers/catalog`，支持 `?refresh=1` 强制刷新，默认缓存 6 小时，前后端不再硬编码写死具体模型清单）：
- **Claude Code**：档位与别名解析 `claude --help`，自定义与账号扩展型号读取 `~/.claude.json`（`additionalModelOptionsCache`）及 `~/.claude/settings.json`（`modelPicker.options`、`availableModels`、`model`、`effortLevel`）；
- **Codex**：优先实时执行 `codex debug models` 拉取当前完整模型清单与各模型思考深度，失败时回落 `$CODEX_HOME/config.toml` 的 `model_catalog_json` 与 `$CODEX_HOME/models_cache.json`。多个版本的 CLI 可能共用并覆盖这份缓存。Runner 遇到目录里没有的型号或档位组合时，会用会话对应的 Codex Home 向 CLI 复核。核实后保留原型号和档位，只提交一次请求。仍无法确认时拒绝执行，并显示待核实的组合；
- **Antigravity (`agy`)**：实时执行 `agy models` 拉取模型族与思考深度，读取 `~/.gemini/antigravity-cli/settings.json` 的默认项（仅在 `providers.agy.enabled` 开启时探测）；
- **CodeBuddy**：解析 `codebuddy --help` 的 `Currently supported` 与 `--effort` 档位，读取 `~/.codebuddy/settings.json`（仅在 `providers.codebuddy.enabled` 开启时探测）；
- **pi**：实时执行 `pi --list-models` 解析 `provider/model` 型号、`thinking` / `images` 能力，读取 `~/.pi/agent/settings.json` 的默认项；支持 `off/minimal/low/medium/high/xhigh/max` 七档思考深度（`thinking=false` 的型号仅放行 `off`；仅在 `providers.pi.enabled` 开启时探测）。

Codex 新会话默认跟随对应的 Codex CLI 配置。在[工作台设置](#工作台设置)中选择「标准」或「Fast」可覆盖这个默认值。Fast 对应 `service_tier = "priority"`，可能增加用量。已有会话续聊沿用该线程的档位。

Claude Code 的 Fast mode 在 headless 下要 `--settings '{"fastMode":true}'` 才允许开启，且订阅未开 extra usage 的账号
会被服务端拒（init 帧 `fast_mode_disabled_reason=extra_usage_disabled`），Ownward 暂不暴露开关。
Claude 和 Codex 的订阅额度来自 `/api/usage`，均缓存 60 秒。Claude 优先读 OMC statusline 缓存，必要时用 Keychain 里的 OAuth token
请求 `api.anthropic.com/api/oauth/usage`（5h 和可选的周窗口）。Codex 用 `$CODEX_HOME/auth.json` 的 ChatGPT token
请求 `chatgpt.com/backend-api/wham/usage`，只取账号的主、次窗口，按模型单独计量的额度不计入这里。
输入框按会话引擎或当前草稿展示已用比例，点击可查看重置和更新时间。前台约每分钟查询，Claude 的 OMC 快照最多沿用 15 分钟。切换账号后上游缓存可能暂未更新。Codex 会话绑定的目录与额度来源不同，或新建时额度源指向非默认账号，就不显示该账号的百分比。侧栏保留派发默认值选择器，任务抽屉按会话引擎取数，系统运行页列出各家。历史 token 和折算费用另见「用量统计」。

AGY 额度通过 `GET /api/usage?provider=agy` 单独按需查询，要求开启 `providers.agy.enabled` 并使用原版 agy 1.5.22+（单个可执行文件，默认 `agy`）。请在本机 CLI 登录。Ownward 只运行 `agy --version` 和 `agy usage --json` 查询额度，由 CLI 管理认证。输入区按当前模型所属的 Gemini 或 Claude/GPT 组显示 5h 和周窗口已用比例。组别未知时可点开查看各组。仅在有实际重置时间时显示重置提示。「系统状态 → 运行状态 → 订阅额度」和任务抽屉也可查看详情。仅报次数、使用 API key 或账号不返回比例时，不估算剩余额度。

查看时每分钟请求一次，daemon 合并并发查询，通常缓存 5 分钟，刷新失败清空并等待 1 分钟，遇到限频等待 15 分钟。切换本机 CLI 账号后请留意更新时间，缓存过期后才会重新读取。详见[额度来源、政策核查与上游风险](agy-quota-2026-12-26.md)。

## 角色协作

普通后台事项（有角色绑定，非外接任务）可用 `list_collaborators / delegate_task / read_delegations` 做同 scope 协作。派工使用稳定 request_key，父/root身份创建时冻结；工作页“协作进展”展示原文回报并可跳子事项，子任务仍在运行时主卡显示等待。回报随用户下一轮消息带回原事项，不在后台自动唤醒。细节、边界及验证见[角色协作流程](collaboration-workflow.md)。

## 看板派发队列

在 Web 的「今日 → 会话看板 → 派发队列」选择角色和目录，或只指定已授权的目录。默认每行一件，取消「按行拆分」可写一件多行任务。每批最多 20 件，每件最多 10000 字，队列最多保留 100 件。排队适用于彼此独立的工作，有先后依赖的任务应等前一件验收后再发。

初始暂停，并发上限为 2，可调为 1 至 6。点「开始派发」后按加入顺序启动，直到手动暂停。自动派发开启时，新加入的任务也会自动启动。并发只计算本队列，等待答复、审批和结果待核对的任务占用名额。暂停和降低上限保留已启动的工作。待派发的任务可以撤回，已启动的任务请打开原会话处理。

队列沿用引擎设置，按工作区权限派发，开工时复核目录、角色和范围。pi 无法限制工作区权限，需切换引擎后再加入。预发布环境和后台 AI 暂停期间不会自动开工。派发接口 `POST /api/today/dispatch-queue` 需要人工身份。队列保存在数据目录的 `dispatch-queue.json`，请勿手动修改。

成功的任务移出队列，结果可从看板或会话找回。失败记录可移除。服务重启后会用任务标记找回已派发的工作，不会自动重发。遇到「待核对」先查看原会话和执行记录，确认状态后再释放名额，避免同时启动两份相同工作。

## 跟踪 PR、批量退改和双方案

### 看会话在等谁

在执行卡、父会话的协作进展或「今日 → 会话看板 → 跟踪 PR」查看已订阅 PR 的检查时间和链接。明确有排队或运行中的检查才显示「等 CI」，有待评审证据时显示「等评审」。仍在执行的会话保留运行状态。需要你答复时，请求优先，原报告仍能打开。

后台沿用约 3 分钟一次的巡检，最多跟踪 14 天。超过 10 分钟没有新证据，点 PR 或构建链接到 GitHub 核对。没有快照、退订、关闭和合并分别显示。其他人的评论和 CI 变动不会自行向引擎发消息或放行。本人新评论沿用原订阅的处理规则。

### 把几处意见一次交回

打开任务的「改动」，点一行，按住 Shift 点同一改动块的另一行。触屏可点「选多行」再点结束行。写完意见点「暂存批注」，切换文件继续添加。点「预览退改」核对收件会话、路径、补丁版本、行号和片段，再点「一次退改」。意见合为一条消息。网络响应不确定时用原批次重试，先核对会话再决定是否放弃重试。

批注按标签页、事项和会话隔离。刷新改动后，原片段仍唯一时可跟随位移，重复或缺失时请重新选行。发送后可以逐条返回原处复验。旧轮次和 PR 的片段也要能在当前任务补丁中找到。只有文件名的未跟踪文件暂不可批注。批注草稿没有跨设备同步，清除网站数据或关掉标签页前请先处理。

### 需要比较两个引擎时

在「今日 → 会话看板 → 双方案对比」选已授权的 Git 仓库根目录，指定初选 A 和备选 B，选仓库已有的检查并填写共同需求。可选引擎来自已启用且检测到安装的 Claude Code、Codex 和 Antigravity。开始时冻结当前 HEAD，原目录未提交的更改不会进入试跑。两个任务分别从该提交新建工作树，以工作区权限执行，不绑定角色，不走派发队列。预发布和后台 AI 暂停时不能发起。

两个引擎收到相同的要求和检查命令。服务端只采信首轮中这条命令的可信退出码，并对首轮树做 `git diff --check`。缺失回执、改写了命令或只收到文字说明都标为未确认。可以分别打开原会话、检查失败项和查看改动。对比只统计首轮，B 的用量是额外开销。令牌数与费用来自用量台账，可能稍后补齐，未上报的费用保留为未知。

选中只记录保留 A 或改选 B。选择前系统重新核对工作树、分支、首轮版本和待答状态。已追问或被改动的方案不能按旧版本入选。检查失败或未确认时仍可明确选入人工评审，请先核对原因。未入选的任务不能通过工作台提交、推送、开 PR 或触发交付。入选后在原任务按正常流程复验和发布，系统不会替你合并或删除另一份结果。

`POST /api/today/comparisons` 需要人工身份。数据目录的 `comparisons.json` 保存试跑、首轮结果和选择记录。重启会按派发身份核对已有任务，不能确认的启动不会重发。

## 开启事件源

在「设置 → 连接器」开启对应事件源，并准备对应的 CLI 或凭据。保存后检查连接器是否已重连。
装好后 dashboard「系统」tab 的健康区能看到每个源最近一次心跳。

### 飞书（lark）

依赖 `lark-cli`（长连接收消息 + 读写文档/日历）。步骤：
1. 安装并登录 `lark-cli`（`lark-cli auth login`，user 身份）
2. `config.json`：`connectors.lark.enabled: true`
3. 想要飞书 DM 兜底通知：`notify.lark: true` + `notify.larkUserId` 填自己的 open_id
   （查法：`lark-cli contact +me` 或问管理员）
4. 心跳的「今日日历」也来自 lark-cli，未配置时该项自动降级为「获取失败」，无副作用

### GitHub

依赖 `gh` CLI：`gh auth login` 后 `connectors.github.enabled: true`。
轮询 notifications（PR review 请求/CI 失败等），PR 工作台（合码 tab）也走 `gh`。

GitHub 的 `connectors.github` 可设 `repositories: ["owner/repo"]`，只请求对应仓库 notifications endpoint；心跳遵循同一开关与白名单。

### 其他外接源

邮件、行情等按需通过 `~/.ownward/plugins/` 文件约定插件或远程 MCP 连接器接入，主仓默认仅内置飞书与 GitHub 两个连接器。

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

同一条规则每次只运行一轮。手动试跑与定时触发共用执行记录，试跑不会消耗一次性排期。运行中改期、修改角色或切换目录对后续执行生效，换角色或目录会解除原持久会话绑定。本轮结果沿用触发时的名称与投递设置。删除规则不会中断已经派发的任务。

## 本机面板插件

在宿主机上打开「插件 → 已安装 → 本地标准插件 → ＋ 接入本地目录」，选择可信的解压目录，用「软链接入插件库」安装。插件以本机用户权限运行，只安装自己信任的代码。点击该行的面板按钮即可使用，在面板右上角可固定到左侧栏。使用同一行的开关停用，或点行尾进入详情，选择「移除软链接 → 确认解除」。插件目录和业务数据会保留。

面板插件在 `plugin.json` 中声明 `localPanel`，其中 `id` 等于安装目录名，`title` 是打开按钮的文案，`platform` 可限定操作系统。安装包还须提供 `index.js`、`index.html`、`panel.js`、`panel.css`。只有正式环境的 daemon 调用 `index.js` 导出的 `startLocalPanel(ctx)`，详见 [LocalPanelContext 和 LocalPanel](../src/plugins/local-panels.ts)。每次发版应更新插件版本号。插件可在执行前用 `ctx.active()` 核对状态，并用 `ctx.installation` 区分正常重启与重新安装。

面板及操作只接受同源且由本机工作台签发的页面会话，不向通用 HTTP 处理器、MCP、角色技能或远程客户端提供业务操作。浏览器打开面板后以 JSON 向相对地址 `./action` 提交操作，宿主将会话摘要交给插件。仅刷新列表不会重新启动同一实例。通过 CLI 安装或更新后在「插件」页点「刷新」。

原内置的个人投递功能已拆分为[可选本地插件](../plugins/boss-applications/README.md)。升级宿主后，安装插件并重新预览确认才会恢复自动执行。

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
own shares <list|publish|update|rollback|visibility|expire|reset-code|delete>  # 分享全生命周期管理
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
