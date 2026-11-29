# Ownward V4 Architecture Specification

> **定位**：面向单人/极客开箱即用的多引擎 AI 操盘工作台（macOS Local Gateway + Web Workbench + 可选多端）。
> **核心哲学**：**Daemon 只提供极简、正交、符合行业标准的运行时原语，业务与编排智能留在 Prompt、Markdown 记忆与文件级 Skill/Plugin 中。**

---

## 1. 核心设计铁律（告别 V1–V3 历史包袱）

1. **身份（Identity）与会话（Session）严格解耦**
   - `TIS.ME`（总管）与各 `Role`（项目专家 / 领域角色）是**持久身份**（职责 Prompt + 目录授权 + Vault Markdown 记忆），**绝不是一条永生不灭的上下文窗口**。
   - **彻底移除 `role-main`（角色长期会话）**与永生单实例 `org-main`。
   - 日常随手对话走 `TIS.ME` **滚动主通道**（每日凌晨或空闲超时自动翻篇，每次新开自动继承当前活跃引擎）；复杂事项走独立的 **Topic（话题操盘会话）**；角色干活走独立的 **Worker Session（工作线会话）**。跨会话连续性由 Vault Markdown 记忆与台账承载。

2. **运行时意图优先的动态引擎路由（Active Engine First）**
   - 引擎与模型解析严格遵循四级优先级（高 → 低）：
     1. **单次显式指定**：派发工具参数（`engine` / `model` / `effort`）或聊天框单次选择；
     2. **全局活跃引擎档位（Active Engine Profile）**：工作台顶栏一键切换（如今日主力 `agy` 或 `claude`），原子写盘毫秒级热生效；
     3. **角色专属偏好（`role.json`）**：默认留空！仅当某角色强依赖特定模型能力时填写；
     4. **系统自动探测兜底**：启动时自动探测本机已登录可用的 CLI（`agy` / `claude` / `codex`）。
   - **三引擎同权 MCP 注入**：Ownward 内部工具通过统一适配层同时支持 `claude`（`--mcp-config`）、`agy`（ACP `session/new` & `session/resume` 的 `mcpServers`）与 `codex`（`-c mcp_servers`），并在启动参数中屏蔽 CLI 自带的临时会话级 Cron 工具避免混淆。

3. **标准原语优先，禁止自造私有方言与重型状态机**
   - 定时调度统一采用标准 5 段 Cron（`croner`），不手写日期循环；
   - Agent 反向调用与结果回传一律走 **MCP Tool + HTTP Loopback RPC**，废除正文内嵌 ```` ```ownward-result``` ```` / ```` ```ownward-stage``` ```` 等易碎代码块契约；
   - 本地配置 `config.json` 采用原子写 + 内存热重载，废除全仓复制发布快照（`data/releases/`）、120 秒强制观察窗、付费 OAuth Canary 与部署事务 Saga。

4. **开箱即用（Core）与高阶能力（Advanced）分层**
   - **2 分钟上手**：`install.sh` 自动装依赖、自动探 CLI、5 秒拉起服务；首访 Web 仅需确认引擎与代码根目录即可直接对话干活；Day 1 零角色时 `TIS.ME` 直接拉起通用 Worker 干活并自动沉淀项目角色。
   - **外部连接器与自动收割默认全关**：飞书、GitHub PR 盯梢、外部 `~/.claude` 会话收割均为显式 Opt-in 高级项。
   - **多端解耦**：macOS 壳、iOS、Android 归入 `clients/` 作为可选客户端消费统一的精简 Gateway API（~20 个核心接口），不再用 54 份快照锁死后端迭代。

---

## 2. 四大核心子系统

### 2.1 Session & Provider Gateway (`src/gateway/`, `src/providers/`, `src/runner/`)
- 保留经过实战检验的独立 `Runner` 进程（守护 Agent 子进程跨越 daemon 重启）及 `claude` / `codex` / `agy` 协议适配层与模型目录探测（`catalog`）。
- 统一审批坞（`Decision Dock`）：保留 `approval-policy.ts` 纯函数风险分级（工作区内常规读写测试自动放行，合主干/发版/越界/凭据硬门问人）。
- 会话全文索引（`sessions.sqlite`）只索引用户与助手正文消息（标准分词 + 30 天滚动清理），不索引大体积工具原始输出。

### 2.2 Topic × Master 总管操盘与多角色协作 (`src/orchestrator/`)
融合滚动主会话通道与 `Channel × Master` 操盘闭环：
- **核心实体**：
  - `Topic`（话题）：复杂任务的隔离容器，持有 `{ id, title, state, plan: { goal, boundaries, acceptanceCriteria }, masterSessionId, lines[] }`。
  - `Line`（工作线 / Dispatch）：一条单焦点委派，持有稳定 `dispatchId`、`targetRoleId`（无角色时为默认 Worker）、`workerSessionId`、`engine/model`、`status`、`rejectCount`、`accepted`、`outcome`。
- **闭环流转**：
  1. **对齐或直派**：小需求直接 `dispatch_line`；复杂需求先对齐三要素，或触发对话内 **双引擎红蓝推演（`debate_plan`）** 并行调异构模型生成分歧拍板卡，拍定后原地转入拆线并写入项目 `decisions.md`。
  2. **异步派工与自动唤醒（`deliverPending`）**：子会话完成当前轮并调 `complete_line`（或进程自然终态兜底）写台账后，若父会话（`TIS.ME` 或委派方角色会话）空闲则**立即注入 `<ownward-dispatch-result>` 唤醒**；若正忙则在当前轮结束时自动 sweep 注入。
  3. **Watcher 独立核验与原会话打回**：`TIS.ME` 拉起只读 `watcher` 对照 `acceptanceCriteria` 验产物与测试退出码；未通过则带原 `dispatchId` **续派同一 `workerSessionId`** 打回重修（保留完整上下文，最多自动打回 2 次，超限上报人工）；通过则 `accept_line`，全线合格后向用户汇总交付。

### 2.3 Unified `Shift` 定时调度 (`src/shift/`)
融合极简 Shift 排班骨架与标准 Cron 的投递/会话语义：
- **单一数据源**：`data/shifts.json`（含最多 30 条轻量运行指针 `ShiftRunRef { startedAtMs, endedAtMs, status, sessionId, error? }`）。
- **三种时间规则**：`{ kind: "at", at }`（一次性 ISO 或相对时间） | `{ kind: "every", everyMs, anchorMs }`（防漂移间隔） | `{ kind: "cron", expr, tz }`（`croner` 标准 5 段 Cron + 时区）。
- **会话与投递模式**：
  - `sessionMode`: `"isolated"`（默认，每次全新干净会话，监听 `turn-idle` 秒级回收进程） | `"persistent"`（复用固定会话承接跨日进度）。
  - `delivery`: `"silent"`（默认后台静默，仅连续失败告警） | `"announce"`（摘要直推飞书/系统通知） | `"main"`（结果交回 `TIS.ME` 决策）。
- **容错与笔记本休眠语义**：`<ownward-shift-fire>` 信封消除“真人刚发话”幻觉；完全继承角色与活跃引擎的正常目录和权限（不强降 `safe`）；合盖唤醒后对错过的周期**自动补跑一次**再推至未来；单条规则连续失败 5 次自动暂停（绝不出现 `unknown` 永久卡死）。
- **双入口**：MCP 工具（`shift_add / shift_list / shift_update / shift_cancel / shift_history`）+ Web 日历/列表页手动新建、启停、删除与点击查看历史对话抽屉。

### 2.4 极简文件约定插件系统 (`src/plugins/` & `~/.ownward/plugins/`)
- 零独立 IPC 宿主进程。一个插件仅是一个目录 `~/.ownward/plugins/<plugin-id>/`（参考示例 [examples/plugins/oncall-triage](examples/plugins/oncall-triage)）：
  - `plugin.json`：声明触发器（如入站消息前缀 `"排查"`、定时钩子、允许的只读命令白名单如 `["ops-cli"]`、绑定的角色范围）；
  - `SKILL.md`：注入给执行会话的领域指令；
  - `index.ts` / `scripts/`（可选）：注册 MCP 工具、HTTP 子路由或飞书消息处理器。
- 个人或团队特定的线上初筛、值班工作流全部外置为标准插件，不耦合进核心仓库。

---

## 3. V4 目标目录结构

```text
ownward/ (v4-main)
├── ARCHITECTURE.md          # 唯一架构真源
├── install.sh               # <5s 零门槛安装：bun install + CLI 自动探测 + 启动服务
├── verify.sh                # 快速验证门：tsc + bun test + web build
├── config.default.json      # 精简默认配置（热重载，无私人/公司耦合项）
├── prompts/                 # TIS.ME 操盘手、Watcher 核验、双脑推演等核心系统提示词
├── src/
│   ├── daemon.ts            # 极简入口：配置热加载 + Runner 连接 + Gateway HTTP/SSE + Shift 调度
│   ├── config/              # 配置加载、原子写热更新、本机可用引擎自动探测与 ActiveEngine 状态
│   ├── catalog/             # claude / codex / agy 模型与思考深度探测
│   ├── providers/           # claude-code / codex / agy 统一 Runner 适配器（含三端统一 MCP 注入）
│   ├── runner/              # 独立子进程守护 IPC 与事件日志
│   ├── approval/            # 风险判定纯函数与 Decision 状态机
│   ├── vault/               # 兼容现有 Vault 的角色/项目 Markdown 记忆读写与按需注入
│   ├── orchestrator/        # TIS.ME 滚动会话、Topic × Line 操盘状态机、deliverPending 自动唤醒、双脑推演
│   ├── shift/               # 统一 Shift 调度器 + MCP 工具集
│   ├── plugins/             # ~/.ownward/plugins 文件约定加载器与消息触发路由
│   ├── connectors/          # 可选连接器（飞书私聊/卡片/日历、GitHub PR 监听，默认关闭）
│   └── gateway/             # ~20 个精简 HTTP REST + SSE 接口与静态资源服务
├── web/                     # Preact + Signals 工作台（顶栏引擎快切、对话/话题主区、角色库、Shift 日历、首访引导卡）
└── clients/                 # 可选客户端（与核心安装解耦）
    ├── macos/               # WKWebView 桌面壳
    ├── ios/                 # SwiftUI 客户端
    └── android/             # Jetpack Compose 客户端
```
