# Ownward 设置盘点与可视化方案

2026-12-27 · Web 工作台 · 调研基线 4.12.0

**实施结果**。分叉入口、Fast、设置表单、旧键整理和加载状态在同一版本交付。当前登记 132 个叶子字段，其中 130 个归入设置表单，含 30 个布尔项，审批预审引擎锁定为 Codex。另有两项部署信息只读。数组按用途提供列表、表格或多选，不要求手写 JSON。使用方法见[工作台设置](configuration.md#工作台设置)。

本页保留原来的盘点口径和设计记录，基线数据不代表改造后的数值。本机清理只涉及第四节列明的五个退役键。原有安装的称呼、版本和其他未知字段不批量删除。

## 一、改造前的现状和缺口

| 检查范围 | 结果 | 用户会遇到的问题 |
| --- | --- | --- |
| 默认配置与线上 schema v4 | 124 项，其中 118 项可编辑，6 项内部使用 | schema 从默认文件生成，代码单独读取的可选项可能没有登记 |
| 118 项的页面入口 | 29 个布尔、49 个字符串、27 个数值、13 个数组。全部有分组，47 项在「高级」内 | 29 个布尔都有勾选框。分组覆盖不能证明每个字段都容易找到、能写回或已生效 |
| 本机覆盖文件，清理前 | 77 项，67 项已登记，10 项未登记 | 其中 5 项仍有用途，5 项已退役。清理后 72 项，未登记的还剩 5 项 |
| 额外检查实现 | 至少另有 9 个本机未填写的可选或兼容键 | 需要补入口、合并重复路径或迁移旧键，详见第三节 |
| 已有入口的表单 | 当前有 5 个 JSON 文本框，另有语言作用范围等问题 | 启动命令和项目归类仍要手写结构，改界面语言也不能代替改实例默认语言 |

这些数字来自不同范围，不能相加当作缺失总数。计数按叶子路径，数组无论长度按一项。只统计此版本 Ownward 主配置。插件私有配置、环境变量、外部 CLI 配置、设备偏好及尚未合并的分支均不纳入 124 项。

### 怎么查的

- 比较线上 `GET /api/config/schema` 和 [默认配置](../config.default.json) 经 [buildSettingsSchema](../src/config/schema.ts) 生成的结果，按 [分组表](../web/src/settings/placement.ts) 检查归属。文末逐组列出字段。
- 用本机 Google Chrome 打开 10 个含配置的分节，在 DOM 找到 115 个不同字段。当前后台引擎下隐藏的 `llm.codexModel`、`llm.agyModel`、`llm.codebuddyModel` 在设置搜索中均能找到下拉框。直接定位这三项后，随着临时定位参数清除，控件会再次消失。
- 比对本机覆盖文件、合并结果、运行时读取、安装脚本、历史变更和测试，复核不在 schema 的路径。未对生产实例逐项改值，没有对全部插件和任意动态路径作穷尽性承诺。
- 178 项配置、设置、会话和适配器测试及 28 项设置页 DOM 冒烟通过。这些测试说明现有行为，后文的拟议功能还需单独验收。

## 二、从会话直接设置 Codex

**复用现有开关。** 改造前的 [本机入口](http://127.0.0.1:4517/?tab=settings&item=system&field=%2Fproviders%2Fcodex%2Ffork) 在桌面和窄屏均能聚焦。输入「分叉」或 `fork` 可找到，「会话分叉」和 `providers.codex.fork` 查不到。当前 [会话服务](../src/kernel/sessions/service.ts) 把关闭状态报为不支持，[前端](../web/src/new/relay-entry.tsx) 仅展示文字。

| 用户动作 | 建议反馈 |
| --- | --- |
| 在分叉关闭时点「分叉」 | 显示「Codex 会话分叉已关闭」和「去开启」。服务端给出明确原因及设置路径，客户端只允许跳到已登记的设置项 |
| 到达设置页 | 聚焦「模型 → Codex → 会话分叉」。提示「从最后一轮完整对话创建分支，原会话继续运行」。沿用原有审阅与应用，保留原会话的输入草稿 |
| 已确认生效 | 显示「返回原会话并分叉」。用户再次确认后发起一次，防止重复点击新建多条任务 |
| 当前引擎不支持、还没完成一轮、目录未授权 | 按实际原因提示，仅在开关关闭时显示「去开启」。保持服务端能力、目录与权限检查 |

按字段路径定位，保留原「引擎与安全」书签。设置搜索和 ⌘K 共用中文名、旧名、英文名、点分路径和 JSON Pointer 索引。跳到条件隐藏项时，保持可见至离开该节，注明何时可用，不能顺手更改活跃引擎。

### Fast 单独设计

「模型 → Codex」将默认档位和分叉分别展示。

```text
会话分叉      [ 开 ]                         下次分叉生效
默认服务档位  [ 跟随 Codex CLI ▾ ]            新会话和新分支首轮
              可选「标准」「Fast」，Fast 可能增加用量
默认模型      [ 跟随 CLI ▾ ]    思考深度  [ 跟随模型 ▾ ]
```

改造前的 [适配器](../src/providers/codex/adapter.ts) 在分支首轮[复制至最后完整轮次](../src/providers/codex/fork.ts)，以新线程 ID 执行 [exec resume](../src/providers/codex/protocol.ts)。Ownward 没有复制独立的父会话 Fast 设置。用隔离目录、真实 Codex CLI 和本地模拟服务检查生成请求，观察到下表。表中「标准」指请求没带 `priority`。

| 父会话 | 分支首轮时 CLI 默认 | 分支首轮 | 分支同一线程续聊 |
| --- | --- | --- | --- |
| Fast | 标准 | 标准 | 标准 |
| 标准 | Fast | Fast | Fast |
| Fast | Fast | Fast | Fast |

续聊实测包含首轮后切换隔离环境默认档的情况。结论限于本机 Codex CLI 0.180.0-alpha.5.1、支持 Fast 的模型和同一分支线程。没有向真实服务发起计费验证，不能据此推断账号权益、服务端调度或实际速度。

- 新增字段 `providers.codex.serviceTier`，默认「跟随 CLI」，使用该会话自己的 Codex Home。分支首轮先看用户本次明确选择，再看 Ownward 默认，最后跟随 CLI。已有分支保留自身档位。父档可确认且模型支持时才提供「本次沿用父会话」，不自动增加用量。
- 复用 [模型目录](../src/provider-catalog.ts) 的 `fast` 能力提示。区分「模型支持」「已请求 Fast」「服务端确认」三个状态。未知时显示未知，不根据默认值给旧会话打 Fast 标签。
- 先在隔离环境验证显式标准和 Fast 对新建、分叉及恢复线程的实际请求都有效。无法可靠控制的路径只显示状态，不提供无效选择。本机 Fast 保持跟随 CLI。隔离环境用当前真实 CLI 和模拟服务另行验证了显式档位、父档覆盖及同线程恢复。

## 三、哪些项要补，哪些该合并

### 本机仍在使用、没有登记的 5 项

| 字段 | 建议入口和控件 | 约束与依据 |
| --- | --- | --- |
| `connectors.github.repositories` | 连接器 → GitHub，选择「全部仓库 / 指定仓库」和可增删的列表 | [通知查询](../src/github-notifications.ts) 上限 20 个 `owner/repo`。指定模式不能为空，清空回全部会扩大范围，须明示并确认 |
| `llm.fallbackEngine` | 模型 → 后台 AI，备用引擎下拉 | [实际逻辑](../src/llm.ts) 只在符合降级条件、已安装且与主引擎不同时使用。未设、`false`、`off` 均关闭，兼容旧值 |
| `providers.codebuddy.enabled` | 引擎与安全 → CodeBuddy，启用开关 | [Runner 注册](../src/runner/entry.ts) 要求显式开启。分开展示已安装、已启用、已加载 |
| `providers.codebuddy.command` | 同一张卡片，启动程序与有序参数列表 | 复用下文命令编辑器。保存后提示待 Runner 加载 |
| `providers.agy.mcpServers` | 引擎与安全 → AGY，逐项编辑本地工具服务 | [解析规则](../src/agent-tools.ts) 限 stdio。校验名称、重名、保留名 ownward、命令和参数。环境变量值只写，既有值可保留、替换或清除 |

### 在实现中另查到的 9 个可选或兼容键

| 字段 | 处理 |
| --- | --- |
| `providers.codebuddy.defaultModel`、`providers.codebuddy.defaultEffort` | [路由](../src/engine-router.ts) 已动态读取。与其他引擎共用模型和深度联动选择器，保留留空跟随的语义 |
| `providers.agy.idleTtlMs` | [AGY](../src/providers/agy/adapter.ts) 空闲回收用时长控件，默认 20 分钟，0 表示关闭。保留原始毫秒精度 |
| `assistant.consultTimeoutSec` | 主助手 → 高级，工具等待秒数。说明[调用端](../src/org-main.ts) 默认 300 秒，另留 30 秒返回时间 |
| `llm.codebuddyBin`、`llm.agyBin`、`llm.piBin` | 归并到引擎卡片。分清[后台调用](../src/llm.ts)、Runner 和 [CLI 探测](../src/config/cli-probe.ts)。保留确有差异的后台路径覆盖，提示 AGY 已有命令优先。Pi 仅供探测，统一路径后迁移 |
| `server.port` | [协作室链接](../src/rooms/tools.ts) 改读实际工作台端口 `dashboard.port`，验证非默认端口，避免再放第二个端口框 |
| `gitHygiene.weekdaysOnly` | [旧频率兼容](../src/git-hygiene.ts)。仅在同层未指定 frequency 时将 true 迁移为 weekdays，保留覆盖层优先级，界面只留频率选择 |

### 已经有位置，仍需改造

| 现状 | 建议 |
| --- | --- |
| 四个 `providers.*.command` 需写 JSON | 程序路径单列，参数逐行增删、排序，保留重复参数、空格和顺序。不要拼成 shell 字符串或自动执行。新接 CodeBuddy 复用 |
| `vault.projectRoutes` 当前需写 JSON，空数组还可能被当成普通字符串列表 | 按[项目规则](../src/project-routes.ts) 固定为「项目标识、显示名、归属说明、工作或私人范围」表格，支持新增和行级报错，禁止重复标识 |
| `assistant.mode`、`roles.memoryMode`、`connectors.lark.groupPolicy` 可填自由文本 | 用「会话 / 简单」「核心 / 完整」「未静音群 / 仅私聊 / 全部」枚举，前后端共用合法值 |
| `lang` 在通用页有语言入口 | [当前控件](../web/src/settings/lang.ts) 修改浏览器偏好并上报界面语言。单列[实例默认语言](../src/server.ts)，标注作用范围 |
| `approval.precheck.engine` 只有 Codex 一个合法选项 | 在审批预审处只读显示当前引擎，保留状态 API。真正支持多引擎时才提供选择 |

## 四、清理边界

本机已从覆盖层删除以下 5 个旧键。清理前仅将这五项备份为可合并的 JSON 片段。核对前后合并结果，其他项保持一致。飞书订阅短暂重连后恢复，Runner 与 daemon 进程未更换。这五项已退出默认配置，其他实例无需批量清理。

| 旧键 | 退役依据 |
| --- | --- |
| `engine.compactThreshold` | 已由[窗口比例与绝对阈值](../src/compact-policy.ts)取代 |
| `connectors.lark.pollMin` | [飞书](../src/sources/lark.ts) 使用事件订阅。保留 GitHub 轮询周期 |
| `llm.skillAnalysisModel` | 旧技能分析配置退出，[配置测试](../src/config/config.test.ts) 覆盖退役语义 |
| `llm.engines` | 旧垂直业务引擎表随 V4 移除。保留当前后台引擎与备用引擎 |
| `staging.enabled` | 旧预制动作配置随 V4 移除。预发布隔离使用独立的 `prerelease.enabled` |

**仍保留的项。** 6 个内部字段中，`prerelease.enabled` 和 `connectors.lark.eventKeys` 属于部署隔离、事件订阅，只显示诊断状态。四个 `providers.*.version` 不选择实际适配器版本，但可能参与 [Runner 构建指纹](../src/runner/build-identity.ts)。先改为读取运行状态中的真实版本，经旧配置兼容和配对升级测试后移除占位字段。另有 `owner.name` 仍由[安装程序](../install.sh)写入，未确认现有业务读取。建议核对称呼需求后统一移除无效提示和安装提问，保留用户已有数据。

禁止按「不在默认文件」「值等于默认值」自动删除。未知键可能来自更高版本或插件。迁移只针对有明确替代关系或退役证据的路径，先预览影响，再按原层备份、写入、复查。回滚只合并被移除的字段，不能用片段覆盖整个文件。

## 五、怎样避免再次遗漏

1. **在现有 schema 上补齐字段定义。** [schema](../src/config/schema.ts) 允许显式登记无默认值的可选字段。记录路径、别名、分组、控件、类型、单位、合法值、消费模块、生效时机和敏感级别。数组按语义指定参数列表、仓库列表或表格，不靠默认空数组猜类型。每个可编辑项只有一个主入口，其他位置只跳转。
2. **保存前说明写到哪一层。** 区分内置默认、本机、部署覆盖和本设备。沿用[现有草稿流程](../web/src/settings/control-store.ts)和[服务端校验](../src/config/index.ts)，用 sourceDigest 防止并发覆盖。清除覆盖时预览实际回退值。有独立即时保存机制的项目，如实验室和设备语言，明确标识。
3. **分开显示已保存与已生效。** 当前 schema 只将工作台端口与监听地址标为需重启。按下表补齐生效方式，以进程回报为准。没有确认就显示「待加载」，不自动打断在办任务。
4. **先解决敏感字段再开放编辑。** 命令、MCP 服务、授权目录等按高风险处理，服务端校验并要求确认。参数和环境值可能含凭据，快照、差异、搜索、日志和错误都不能回显。保留值用服务端引用合并，禁止将脱敏占位符写回。维持现有人工审批边界。
5. **给发布检查补反向覆盖。** 保留[现有归组测试](../web/src/settings/sections.test.ts)，再查代码读取但未登记、已登记却没有消费者的字段。动态读取通过显式清单补充。新增键须归入用户可编辑、部署只读、凭据专管或兼容退役之一。测试搜索、定位、修改、重载和恢复，禁止新增用户可编辑的 JSON 文本框。

| 用户看到的生效方式 | 典型字段和核验方式 |
| --- | --- |
| 下次操作 | 分叉开关由会话服务执行时读取。检查加载后的值，切换开关不影响既有任务 |
| 新会话或新分支首轮 | 默认模型、拟议的 Fast 档，检查实际新线程参数和请求 |
| 连接器重连 | [连接器](../src/connectors.ts) 会对配置差异重建订阅。保存前提示影响，保存后查看订阅与队列状态 |
| 待服务重新加载 | 引擎注册、启动命令、AGY 工具和空闲回收在 Runner 启动时读取。[知识库根和分流](../src/paths.ts)、[部分定时器](../src/daemon.ts) 也要核对启动时取值。维护窗口统一配对加载，失败保留旧配置并提示恢复 |

## 六、同一版本的验收范围

| 范围 | 交付 | 过关条件 |
| --- | --- | --- |
| 1 · 从问题到设置 | 分叉错误跳转、别名、旧书签、条件字段定位及生效提示 | 桌面和窄屏均可从被拒绝的分叉回到原任务继续，保留输入，无重复任务，权限拒绝无错误引导 |
| 2 · 补齐日常配置 | 可选字段登记、GitHub 范围、备用引擎、CodeBuddy、时长与项目归类 | 用现有安装和空配置各做一轮保存与恢复。默认行为不变，指定仓库不意外扩大，后台降级可关闭 |
| 3 · 命令与工具 | 高风险确认、凭据保护、参数和 MCP 表单、待生效状态 | 本机仍使用的 5 个漏项都有入口，可编辑项手填 JSON 降为 0。含重复参数、空列表和模拟密钥的用例通过，活跃任务不受影响 |
| 4 · 合并与退役 | 统一路径和端口、兼容迁移、退役无效项，持续做双向覆盖检查 | 每个遗留路径有明确归属。恢复前一层、并发编辑、跨版本回滚和非默认端口通过验证 |

另验 Fast 的选择优先级、默认与实际线程档位的区别、未知状态和不支持 Fast 的模型。下方清单仅作改造前后的比较。

## 附录 · 改造前 118 个已登记可编辑字段

按当前工作台分组列出，下表不包含内部字段。★ 表示默认收在「高级」。每一行的数字依次为字段数和其中的布尔项数。

| 设置分节 | 分组 | 项 / 布尔 | 配置路径 |
| --- | --- | ---: | --- |
| 通用 | 称呼与时区 | 3 / 0 | `owner.name`、`timezone`、`assistant.name` |
| 通用 | 语言 | 1 / 0 | `lang` |
| 通知 | 通知渠道 | 4 / 2 | `notify.macos`、`notify.lark`、`notify.larkUserId`、`notify.workbenchUrl` |
| 通知 | 静默时段 | 2 / 0 | `quietHours.start`、`quietHours.end` |
| 通知 | 打扰程度 ★ | 5 / 2 | `notify.larkSkipSources`、`notify.suppressWhenActive`、`notify.activeWindowSec`、`notify.cooldownMin`、`notify.appLinks` |
| 审批 | 策略 | 6 / 3 | `dispatch.defaults.permission`、`approval.highRisk`、`approval.precheck.enabled`、`approval.precheck.timeoutSec`、`approval.mobileQuickAllow`、`approval.oneAtATime` |
| 模型 | 当前活跃引擎 | 3 / 0 | `activeEngine.provider`、`activeEngine.model`、`activeEngine.effort` |
| 模型 | 各引擎默认模型 | 8 / 0 | `providers.claude-code.defaultModel`、`providers.claude-code.defaultEffort`、`providers.codex.defaultModel`、`providers.codex.defaultEffort`、`providers.agy.defaultModel`、`providers.agy.defaultEffort`、`providers.pi.defaultModel`、`providers.pi.defaultEffort` |
| 模型 | 主助手 | 2 / 0 | `assistant.provider`、`assistant.model` |
| 模型 | 派发默认 ★ | 3 / 0 | `dispatch.defaults.provider`、`dispatch.defaults.model`、`dispatch.defaults.effort` |
| 模型 | 后台 AI ★ | 6 / 0 | `llm.engine`、`llm.claudeModel`、`llm.codexModel`、`llm.agyModel`、`llm.codebuddyModel`、`llm.roleMatchModel` |
| 模型 | 审批预审 ★ | 1 / 0 | `approval.precheck.engine` |
| 主助手 | 主助手 | 2 / 1 | `assistant.mode`、`assistant.lark.enabled` |
| 主助手 | 角色 | 1 / 0 | `roles.memoryMode` |
| 主助手 | 心跳 | 2 / 1 | `heartbeat.enabled`、`heartbeat.intervalMin` |
| 主助手 | 事件分流 ★ | 2 / 0 | `triage.intervalMin`、`triage.maxBatch` |
| 派发 | 派发默认值 | 3 / 1 | `dispatch.watchSec`、`dispatch.autoRole`、`dispatch.defaults.dir` |
| 派发 | Worktree | 1 / 0 | `dispatch.worktreeRetentionDays` |
| 派发 | 卡住巡检 ★ | 4 / 1 | `watchdog.enabled`、`watchdog.stuckMinutes`、`watchdog.toolMinutes`、`watchdog.maxTurnMinutes` |
| 派发 | 上下文压缩 ★ | 7 / 1 | `engine.autoCompact`、`engine.compactAtTokens`、`engine.compactWindowPercent`、`engine.compactByProvider.claude`、`engine.compactByProvider.agy`、`engine.compactByProvider.codex`、`engine.compactByProvider.codebuddy` |
| 派发 | 自动放行 ★ | 2 / 1 | `dispatch.autoApprove.enabled`、`dispatch.autoApprove.protectedBranches` |
| 派发 | Git 清理提醒 ★ | 12 / 2 | `gitHygiene.enabled`、`gitHygiene.frequency`、`gitHygiene.weekday`、`gitHygiene.schedule`、`gitHygiene.includeRoots`、`gitHygiene.excludePatterns`、`gitHygiene.ignoreRepos`、`gitHygiene.activeGraceMinutes`、`gitHygiene.staleBranchDays`、`gitHygiene.staleStashDays`、`gitHygiene.cooldownDays`、`gitHygiene.postToAssistant` |
| 派发 | Worktree 根目录与其它 ★ | 1 / 0 | `dispatch.worktreeRoot` |
| 实验室 | 实验功能 | 1 / 1 | `labs.rooms` |
| 连接器 | 飞书机器人绑定 | 1 / 0 | `connectors.lark.bots` |
| 连接器 | 连接器配置 | 5 / 3 | `connectors.lark.enabled`、`connectors.lark.inboxSync`、`connectors.lark.groupPolicy`、`connectors.github.enabled`、`connectors.github.pollMin` |
| 知识库 | 知识库 | 5 / 1 | `vault.root`、`vault.workRemoteMatch`、`vault.workRemoteExclude`、`vault.projectRoutes`、`vault.autoSync` |
| 知识库 | 外部分享（Share HTML） | 3 / 0 | `share.root`、`share.defaultVisibility`、`share.defaultExpireDays` |
| 知识库 | 每日记忆提取 | 7 / 3 | `memory.dailyExtract.enabled`、`memory.dailyExtract.time`、`memory.autoTriage.enabled`、`memory.autoTriage.undoRetentionDays`、`memory.autoStatus.enabled`、`memory.autoStatus.staleDays`、`memory.autoStatus.expireDays` |
| 引擎与安全 | Provider | 9 / 5 | `providers.claude-code.enabled`、`providers.claude-code.command`、`providers.codex.enabled`、`providers.codex.command`、`providers.codex.fork`、`providers.agy.enabled`、`providers.agy.command`、`providers.pi.enabled`、`providers.pi.command` |
| 引擎与安全 | 后台 AI 命令路径 | 2 / 0 | `llm.claudeBin`、`llm.codexBin` |
| 引擎与安全 | 架构权限 ★ | 2 / 1 | `architecture.allowFullAccess`、`architecture.allowedRoots` |
| 引擎与安全 | 工作台网络 ★ | 2 / 0 | `dashboard.port`、`dashboard.listen` |
| **合计** | | **118 / 29** | |
