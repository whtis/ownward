# Ownward 数据盘点与恢复基线

> 状态：阶段 0 基线（2026-08-15）。本文记录当前代码实际读写的数据，不代表目标架构。
> 阶段 0.5 的 schema、迁移与 spool 改造必须以此为输入，不能边迁移边猜文件含义。

## 口径

- **Owner** 是唯一有权解释和写入该数据的现有模块；“外部”表示 Ownward 只读第三方原生数据。
- **可靠性**分为关键状态（丢失会影响恢复或用户资产）、可重建索引、观测/缓存和秘密。
- 当前大部分 JSON 没有显式 schema/version。除本文注明的原子写外，不能假设崩溃一致性。
- `data/`、`config.json`、`prompts/owner.md` 均 gitignored；代码仓库不是它们的备份。
- Vault 是用户可直接编辑、可选 Git 同步的 Markdown 资产；恢复策略与 `data/` 不同。

## `data/`：运行状态与本地资产

| 路径 | Owner / 读者 | 可靠性与当前 schema | 当前保留 | 恢复与核验 |
|---|---|---|---|---|
| `state.json` | `util.ts`；sources、server | 关键运行状态；无版本 JSON 对象，含 source health/cursors | 永久覆盖，临时文件 + rename 原子写 | 从同机备份恢复；缺失会重建空状态，但可能重复拉取或丢健康游标 |
| `queue.jsonl` | `spool.ts` / `triage.ts` | 关键待处理事件；每行 `OwnwardEvent`，无版本 | 成功取件后清空；失败 requeue | 与 `events/` 对账重放。当前 claim/ack 语义不完整，阶段 0.5 前不能宣称 at-least-once |
| `queue.processing.*.jsonl` | `spool.ts` | 临时在途批次；无版本 | 取件流程内短暂存在 | 崩溃遗留需人工与 queue/events 对账；阶段 0.5 改为可恢复 processing+ack |
| `events/YYYY-MM-DD.jsonl` | `spool.ts`；obsidian/triage | 原始事件事实层；每行 `OwnwardEvent`，无版本 | 代码无清理，按日永久累积 | queue 丢失时的主要重放来源；按 event id/时间窗去重后重放 |
| `feed.jsonl` | `feed.ts`；server SSE/dashboard | 观测/通知流；每行 `FeedEntry`，无版本 | 代码无清理，读取侧截尾 | 可丢弃并从新事件继续；不能用作业务恢复真相 |
| `actions.json` | `actions.ts` | 关键人工行动状态；无版本 JSON 数组 | 完成项仍保留，整表覆盖 | 从备份恢复并与事件/审批审计对账；不可由 feed 完整重建 |
| `approval-rules.json` | `approval.ts` | 安全关键授权规则；无版本 JSON 数组 | 用户删除前永久 | 只从可信备份恢复；不确定时宁可清空并重新审批 |
| `approval-audit.jsonl` | `approval.ts`、`flight-record.ts` | 安全审计；无版本 append-only JSONL | 代码无清理 | 从备份恢复；只用于审计，不能反推授权规则 |
| `tasks.json` | `dispatch.ts`；workbench/routines/attention | 关键 Task 注册表；无版本 JSON 数组，临时文件 + rename | 代码无自动清理 | 第一恢复入口；与 `tasks/*.{session,codex}.json`、log 和外部 transcript/rollout 对账 |
| `tasks/<id>.session.json` | 已移除（见批 1）；存量只读数据 | Claude 会话关键 meta + 最近消息；无版本，整文件覆盖 | session cleanup 策略处理前保留 | `toolSessionId` 是原生恢复 ref；公开身份当前为 task id。消息最多保存最近 400 条，完整历史以 Claude transcript 为准 |
| `tasks/<id>.codex.json` | 已移除（见批 1）；存量只读数据 | Codex 关键 meta：rollout/home/cwd/control/access；无版本 | session cleanup 策略处理前保留 | 用 rollout id 到对应 Codex home 找原生 JSONL；缺 meta 时不能仅靠 mode 猜 rollout |
| `tasks/<id>.log` | dispatch/agent sessions；CLI/workbench | 观测日志，含 `OWNWARD_EXIT` 文本标记 | cleanup 前保留 | 可丢；用于诊断/旧任务收尾，不能代替 Session 状态 |
| `runs.jsonl` | `runs/repository.ts`；Provider sidecar / 未来 runner | 关键 Run 事实；schema 1 append-only，`accepted→dispatching→started→terminal`；兼容旧 `accepted→started` | 永久保留，跨进程锁 + fsync 追加 | dispatching owner 重启收敛 `unknown_outcome`，绝不自动重放；坏行/未来 schema fail closed，仅允许备份后修复截断尾行 |
| `runner/commands.jsonl` | `runner/journals.ts`；未来独立 Runner | 安全关键命令接收事实；schema 1、严格字段 allowlist；只含 blob ref/hash/bytes，不含输入正文 | append-only，跨进程锁 + 短写循环 + fsync | `commandId` 同内容幂等、冲突拒绝；accepted 不代表可重放，重启后须查询/人工确认；坏尾仅可备份后有限修复 |
| `runner/inputs/<sha256>.blob` | `runner/journals.ts` | 命令敏感正文；content-addressed，文件 0600、目录 0700，最大 8MiB | 随 command journal 保留；本阶段不自动 GC | 读取时以 journal 的 sha256/bytes 核验；不得把正文复制回日志或 JSONL |
| `runner/events.jsonl` | `runner/journals.ts`；未来独立 Runner/daemon | 规范 Provider 事件事实；schema 1、严格 allowlist，delta/审批正文外置 | append-only，跨进程锁 + 短写循环 + fsync | `eventId` 同内容幂等、冲突拒绝；坏行/未来 schema fail closed，仅允许备份后修复截断尾行 |
| `runner/payloads/<sha256>.blob` | `runner/journals.ts` | delta/审批/错误详情等敏感事件 payload；0600、content-addressed、最大 8MiB | 随 event journal 保留；本阶段不自动 GC | 以 ref/hash/bytes 对账；缺失或 hash 不符即损坏，不得降级成空文本 |
| `runner/quarantine/` | `runner/journals.ts` 显式维护接口 | orphan blob 隔离区，目录 0700；不是垃圾桶 | 人工核验并清理前永久保留 | 先 audit，且只允许隔离最新审计仍确认的 orphan；绝不自动删除或隔离 journal 正在引用的 blob |
| `runner/.blob-maintenance.write.lock*` | `runner/journals.ts` | blob 写入、journal ref 建立与 quarantine 共用的短期跨进程锁及 recovery 现场 | 正常调用结束即释放；仅歧义现场保留 | 固定锁序 blob→command/event journal，禁止反向；dead PID + grace 才回收 |
| `runner/*.tmp`、`runner/*/*.tmp` | journal/blob 原子写路径 | 崩溃现场，不是有效记录 | audit 单列，禁止启动时自动清理 | 与 journal ref/hash、活跃 PID 对账后人工隔离；不能按 mtime 直接删 |
| `runner/*.backup.*` | journal 尾修复 | 修复前完整原件，0600 | 人工确认修复与备份策略前保留 | `kept-newline` 表示事件保留只补换行；`dropped-tail` 表示丢弃截断尾，必须可追溯 fingerprint |
| `tasks/img/*` | 已移除（见批 1）；存量只读数据 | 临时输入图片 | 正常 turn 退出即删；异常可能遗留 | 不恢复；确认无活进程引用后清理 |
| `chats/<id>.json` | `chat.ts` | 关键用户 Chat 资产；当前内部对象无全局版本 | 用户删除前永久 | 与 attachments 按 chat/message attachment id 对账；角色引用失效要显式报错，不能静默删消息 |
| `chats/attachments/<chatId>/*` | `chat-images.ts` | 关键 Chat 二进制附件；类型/大小约束由代码定义 | 随 chat 删除 | 与 chat JSON 双向核验；孤儿附件可隔离后清理，不可先删后验 |
| `pinned-sessions.json` | `pinned-sessions.ts` | 用户索引；无版本 JSON 数组，引用 task/CC/Codex | 用户取消置顶前永久 | 可从备份恢复；逐条验证 ref，坏引用应展示为失效而非误绑新会话 |
| `capture.json` | `capture.ts` | 可重建收割 checkpoint；无版本 map | 永久覆盖 | 可由外部会话文件 size/mtime 重建；丢失可能导致重复收割，需幂等标记 |
| `dismissed-projects.json` | `dismissed-projects.ts` | 用户偏好索引；无版本集合 | 用户恢复项目前永久 | 从备份恢复；丢失只会让已隐藏项目重现 |
| `pr-ignored.json` | `github-pr.ts` | 用户偏好索引；无版本集合 | 用户恢复前永久 | 从备份恢复；丢失会重新显示已忽略 PR |
| `lark-chats.json` | `lark-state.ts` | Connector 本地映射/状态；无版本 | 永久覆盖 | 从飞书重新观察或备份恢复；重建前避免错误关联聊天 |
| `lark-digest.json` | 已移除（阶段 A 下线 `lark-digest.ts`）；存量遗留文件 | 旧飞书日报候选聚合状态 | 不再读写 | 无需恢复；确认无外部引用后可清理 |
| `stages/*` | 已移除（阶段 A 下线 `ActionStage` / `StageArtifact`）；存量遗留文件 | 旧行动项预制草稿产物 | 不再读写 | 无需恢复；确认无外部引用后可清理 |
| `routines.json` | `routines.ts` | 用户配置资产；无版本 JSON 数组 | 用户修改前永久 | 必须备份；不能由执行结果可靠反推 |
| `routines/`、`routines-work/` | `routines.ts` | 执行状态及工作目录，重要性依具体 routine | 代码按任务使用 | 先恢复配置，再按目标文档与任务记录核验，禁止自动重复外部写入 |
| `strategy/` | `strategy/engine.ts` | 领域关键状态与扫描缓存混存；无统一版本 | 代码无统一清理 | positions/thesis 需与券商/Vault 事实核验；扫描缓存可重建。迁移前需由 strategy Vertical 再细分 |
| `secrets/gmail*.json` | `scripts/gmail-auth.ts`、Gmail source | 秘密；OAuth client/refresh token JSON | 用户撤销或轮换前 | 只从加密备份恢复；权限应为仅用户可读；日志/文档不得包含内容 |
| `secrets/api-token.txt` | `server.ts` | 秘密；远程访问 bearer token | 文件存在即复用 | 丢失则重新生成并让所有客户端重新认证；不可从日志恢复 |
| `boots.json` | `crash-guard.ts` / daemon / rollback | 安全运行状态；当前 generation/pid/healthyAt + 120 秒意外失败窗口及 rollback lease | listening 后标 healthy，但观察窗内短命仍计失败；helper bootstrap 成功才建短租约，过期可重试 | 可丢；丢失会失去 crash-loop 证据，不影响用户资产 |
| `restart-intent.json` | `restart.ts` / deploy helper / daemon | 短期控制状态；schema 1，绑定精确上一代 generation+pid | 最长 120 秒、无论校验成败单次消费 | 可丢；陈旧/不匹配 intent 不会清 crash 计数 |
| `deploy/*.plist` | `deploy-helper.ts` | 一次性 launchd job 定义；0600，显式 KeepAlive=false | 每次 restart/apply/rollback 唯一 label | 可删；执行日志在 `logs/ai.ownward.deploy.*.log` |
| `daemon.pid` | daemon/CLI | 临时运行状态 | 当前进程生命周期 | 不备份；启动时以真实进程校验，不能盲信旧 PID |
| `logs/daemon-life.json` | `daemon.ts` | 观测/生命周期状态 | 覆盖更新 | 可丢；用于诊断，不作为业务恢复依据 |
| `logs/*.log` | daemon、apply/rollback、CLI | 观测日志，可能含命令输出 | 当前无统一轮转 | 需要容量策略；恢复非必需，分享前脱敏 |
| `role-suggestions.json` | `role-auto.ts` | 用户偏好索引：被忽略的跨项目建议 `{dismissed: {key: 忽略时刻}}` | 保留最近 200 条 | 丢失只会让忽略过的建议重新出现 |
| `role-context/<taskId>.md` | `dispatch.ts`（terminal 任务） | 可重建缓存：交给 `--append-system-prompt` 的角色记忆，0600 | 一周后下次写入时顺手清 | 无需恢复；任务已启动就不再读 |
| `cc-hook-settings.json` | `dispatch.ts`、Claude hook script | 可重建集成配置，包含本机绝对路径 | 覆盖生成 | 从当前 ROOT 重新生成，禁止跨机器原样恢复 |

此外，数据目录可能出现模块的临时文件（例如原子写 `.tmp`）。恢复时只采用完整主文件；临时文件应先隔离并与主文件校验，不能简单按 mtime 覆盖。

## 仓库外的 Provider 原生会话

| 路径 | Owner | 可靠性 / schema | 保留与恢复 |
|---|---|---|---|
| `~/.claude/projects/**/*.jsonl` | Claude Code；Ownward 的 `cc-sessions.ts` 只读 | Claude 原生 transcript，外部 schema，可能随 CLI 升级 | 由 Claude Code 决定保留。恢复时用 `.session.json.toolSessionId` 或 terminal `ccSessionId` 定位；解析失败必须降级，不可改写原文件 |
| `~/.codex/sessions/**/rollout-*.jsonl` | Codex；`codex-sessions.ts` 只读 | Codex 原生 rollout，外部 schema | 用 `.codex.json` 的 `home + rolloutId` 定位；找不到时标记不可恢复，不扫描“最像的”会话误绑 |
| `~/.codex-alt/sessions/**/rollout-*.jsonl` | 备用 Codex home | 同上 | 恢复命令必须保留对应 `CODEX_HOME`；不能只保存 rollout id |

身份链的当前真相是：Ownward 公开 session identity 暂等于 `task.id`；Provider 私有 ref 分别是 Claude `toolSessionId`、Codex `home + rolloutId`；terminal 的 `ccSessionId` 是显式链接。最近会话列表是运行时派生视图，不是第四份存储。

## Vault：用户长期资产

Vault root 由 `config.vault.root` 决定；启用 work/private 分流时多一层 scope。以下均为关键用户资产，Owner 是对应领域模块与用户本人共同构成的“文件即真相”，schema 主要是 Markdown/frontmatter，未统一版本化。

| 路径族 | 内容 | 保留 / 恢复 |
|---|---|---|
| `ownward/YYYY-MM-DD.md` | triage/工作台摘要 | 长期保留；从 Vault Git/文件备份恢复，必要时可由原始 events 部分重建 |
| `[scope/]inbox/YYYY-MM-DD.md` | 会话自动收割 | 长期保留；与 capture checkpoint、原生 transcript 对账，避免重复段落 |
| `[scope/]projects/<slug>/README.md`、`log/` | 项目真相与演进日志 | 长期保留；优先从 Vault Git 恢复，不以 tasks/log 覆盖人工编辑 |
| `[scope/]daily/` | 自动日报 | 长期保留；可由 inbox/projects 部分重建，但外部发布状态需人工核验 |
| `[scope/]flights/` | 任务 prompts、审批、命令、diff、结论 | 长期审计资产；由任务、approval audit、Git 辅助核验，不保证可完整重建 |
| `[scope/]memory/` | people/preferences/commitments/goals/scope 及 `_candidates/` | 长期关键记忆；正式区只能经人工合并恢复，禁止把 candidate 自动晋升 |
| `[scope/]roles/` | 角色 manifest、原则与记忆 | 长期关键资产；跨 scope 冲突或坏 manifest 要显式隔离 |
| `research/` | URL 与 AI 摘要 | 长期保留；来源 URL 可辅助重建，人工编辑优先 |
| `staging/` | 待审核中间产物 | 临时但可能包含未发布工作；按工作流人工清理 |
| `investing/thesis/` | 投资论点卡 | 高敏感长期资产；从加密/Vault Git 备份恢复，并与真实持仓核验 |

若 `vault.autoSync` 开启，Git 远端可作为版本恢复来源，但不能假定每次本地写入已 push；恢复前先保存当前目录副本，再查看 reflog/remote。若未开启，Ownward 当前不提供 Vault 备份。

## 配置与 Prompt

| 路径 | 可靠性 | 恢复 |
|---|---|---|
| `config.default.json` | 代码版本内默认 schema，随 Git 发布 | 从对应代码版本恢复；不可拿新版默认值覆盖旧本机配置后直接保存 |
| `config.json` | 关键本机覆盖，可能含账号标识/目录；gitignored，无版本 | 从私密备份恢复或按默认模板重建；升级应只递归合并读取，不反向写坏未知字段 |
| `prompts/owner.md` | 私密用户画像；gitignored | 从私密备份恢复；缺失时用 example 重建，不从会话自动推断并落盘 |
| `data/routines.json` | 见上，属于配置但位于 data | 与 config 一并备份和恢复 |

## 阶段 0 恢复验收场景

1. **Claude 任务**：`tasks.json` + `.session.json` + Claude transcript 三者一致时，daemon 重启后公开 session id 不变，能生成正确 resume；缺 transcript 时仍展示已保存消息并明确不可完整恢复。
2. **Codex 任务**：`tasks.json` + `.codex.json` 能保留 `home/cwd/rollout/control`；rollout 存在时续聊，缺失时显示不可恢复，绝不误绑同 cwd 的其他 rollout。
3. **Terminal adopt**：只有 hook/match 已写入的 `ccSessionId` 可作为身份；外部会话仍 active 时不得双端接管。
4. **输入权**：`observing` 重启后仍为 observing，并展示原生 CLI 恢复命令；恢复行为不得暗中改回 ownward。
5. **审批**：待审批与 audit/rules 分开核验；未知或丢失的待审批默认拒绝，不能因恢复失败自动批准。
6. **坏文件**：截断的 tasks/chat/meta 不得触发空表回写；先隔离、报告，再从 last-good/备份/外部原生数据恢复。
7. **事件失败**：在阶段 0.5 processing+ack 完成前，用 `events/` 与 queue 人工对账证明没有静默丢失；不能仅凭测试把当前实现标记为 at-least-once。
8. **整机恢复**：代码版本、`data/` 私密备份、Vault、Provider 原生 home 四组分别恢复后做引用完整性报告，再允许 daemon 写入。

## 阶段 0.5 前的明确缺口

- 没有全局 `data/schema.json`，也没有未知新 schema 的 fail-closed 闸门。
- JSON/JSONL 类型多为隐式 TypeScript 结构，缺少逐文件版本与 migration id。
- queue processing 没有 durable ack/checkpoint；恢复依赖人工对账。
- Task、公开 Session identity、Provider native ref 尚未形成单一 Repository。
- `data/` 没有内置备份、校验清单、保留/轮转或一键 restore dry-run。
- 外部 CLI transcript schema 不受 Ownward 控制，解析器需要 fixture 与兼容失败诊断。

阶段 0.5 只能 copy-forward：先备份和 dry-run，写新格式后双读核验；在回滚窗口结束、引用数量与摘要一致前，不删除本文列出的任何旧文件。
