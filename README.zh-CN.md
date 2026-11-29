# Ownward

[English](README.md) | 简体中文

> Your work, carried forward.

![Ownward：本地 AI 工作台，把任务、角色编排和项目记忆放在同一个闭环里](docs/assets/ownward-hero.svg)

Ownward 是一个本地优先的 AI 工作台（**macOS** 主力支持，兼容 Linux 前台/自管服务模式）：你可以从 Web、原生桌面窗口、4-Tab 手机客户端或 Terminal 交代事情，由 **Antigravity（`agy`）**、**Claude Code（`claude`）**、**Codex（`codex`）** 或 **CodeBuddy** 执行；执行过程、代码改动与最终结论会自动沉淀回同一个项目的本地 Markdown 记忆库（Vault）。

它解决的不是“再做一个聊天框”，而是 AI 研发与日常协作最容易断掉的那一段：**人离开电脑后，任务仍能继续推进与审批；引擎限流或换模型时，上下文不必重讲；下一次派活或排班巡检时，角色直接带着上一次留下的项目真相开工。**

> **运行边界**：代码、凭据、Markdown 记忆与 Agent CLI 始终留在你自己的机器上；手机端只是远程控制与审批面，绝不在手机上复制或执行代码。

## 先看懂：它是什么，不是什么

| Ownward 是 | Ownward 不是 |
| --- | --- |
| 本地常驻后台服务（daemon）+ 独立进程级执行器（Runner） | IDE 或代码编辑器替代品 |
| Antigravity / Claude Code / Codex / CodeBuddy 的统一控制面 | 恶意代码的强安全沙箱 |
| 支持角色分工、专题操盘（Topic × Master）与持久化排班（Shift）的协作台 | 云端托管的代码执行服务 |
| 把每次 Run、diff、验证结果与结论写回本地 Markdown 的记忆层 | 各家模型 API 的中转代理或加速器 |

真正执行命令的 Agent 运行在你的本机账户下并继承当前用户权限；后台 `worktree` 用于隔离 Git 检出目录，但**不是操作系统权限边界**。

## 90 秒看懂 V4 工作流

![Ownward 架构总览：多端入口、daemon/Kernel、独立 Runner/Providers 与本地 Markdown Vault](docs/assets/architecture-overview.svg)

一次完整的工作闭环分为六步：

1. **输入**：从主对话、手机、Terminal 交代要办的事，或由飞书 / GitHub / Gmail / Shift 排班触发事件。
2. **分流**：确定性规则与分流器把“需要你拍板或回复的事”提炼成行动卡（Action），普通噪声只留通知流。
3. **执行**：主助手匹配项目或领域角色，由独立 Runner 驱动 `agy`、`claude`、`codex` 或 `codebuddy` 执行；复杂跨模块事项可拉起 **Topic × Master** 操盘手拆解子任务并做内联双脑论证。
4. **记录**：每轮执行生成可追溯的 Run 与 Flight Record（目标、工具轨迹、diff、验证结论）。
5. **把关**：高危命令走请求坞 / 手机胶囊条审批；预制回复草稿须由人点击才对外发送；可复用的长期知识先落 `_candidates/`，经人确认后才晋升为正式记忆。
6. **延续**：下一次续聊、新派事项或 Shift 定时运行，角色自动携带最新项目记忆，不必翻旧聊天记录。

![Ownward 工作闭环：采集、分流、执行、记录、人工把关，再把上下文带入下一次任务](docs/assets/workflow-loop.svg)

### V4 的三层对话结构

V4 取消了脱离工作区的旧式纯聊天框，所有对话都围绕真实上下文展开：

- **主对话（大管家）**：全局统一入口。只读查阅 Vault 记忆、向在岗角色同步了解情况、帮你把事派给合适的角色，或在拿不准时给你选项卡拍板。
- **角色与专题（Role Hub & Topic × Master）**：每个 Git 仓库自动拥有项目 Owner，无仓库事务归领域角色；遇到多步复杂工程，Master 操盘手会先做反方双脑挑刺（Debate），再派发并行 Worker 并做 Git/测试客观核验。
- **事项会话（Task Session）**：绑定真实仓库或隔离 `worktree`，支持流式旁观、高危审批、同引擎无损切模型/思考深度，以及跨引擎接力。

### 核心术语速查

| 术语 | 白话解释 |
| --- | --- |
| Role | 长期负责某个仓库（项目 Owner）、跨仓或无仓库领域的 Agent 身份与专属记忆 |
| Task / Session | 你交办的一件事及其持久对话上下文（支持中断、恢复、接力） |
| Topic × Master | 复杂专题线：由一个 Master 操盘手统筹拆解 Worker、发起内联双脑论证并验收收口 |
| Shift | V4 统一持久化排班调度器（支持 `cron` / `every` / `at`、重启补跑一次与指数退避） |
| Action | 今日页上需要你确认、回复（可带预制草稿）或拍板的待办卡 |
| Flight Record | 任务结束后的可审计档案：目标、工具调用摘要、diff、测试与结论 |
| Plugin | 放在 `~/.ownward/plugins/<id>/` 下的零样板文件约定插件（工具、路由、消息钩子与 `SKILL.md`） |
| Provider | Antigravity（`agy`）、Claude Code（`claude`）、Codex（`codex`）、CodeBuddy 等底层执行引擎 |

## 3 分钟跑起来

### 1. 环境要求

- **macOS**（主力推荐，自动配置 LaunchAgent 常驻服务与原生窗口壳）或 **Linux**（前台 / 用户级服务模式）
- [Bun](https://bun.sh)（未安装时 `./install.sh` 会自动引导安装）
- Git（macOS 可通过 Xcode Command Line Tools 安装）
- 登录**任意一个** Agent CLI 即可开箱即用：**Antigravity（`agy`）**、[Claude Code](https://claude.com/claude-code)（`claude`）、[Codex CLI](https://github.com/openai/codex)（`codex`），或可选的 [CodeBuddy](https://copilot.tencent.com)

Ownward V4 会在运行时自动探测本机已安装的 CLI——即使本机**只装了单一 CLI**（例如只有 `agy` 或只有 `codex`，未装 `claude`），主对话、任务派发与后台摘要都会自动落到可用引擎。尚未安装任何 CLI 时 `./install.sh` 也能正常启动工作台，后续装好任一 CLI 即可在顶栏切换使用。

### 2. 一键安装并打开工作台

**macOS（推荐，自动注册常驻 LaunchAgent）：**

```bash
git clone https://github.com/whtis/ownward.git
cd ownward
./install.sh
open http://127.0.0.1:4517
```

**Linux / 前台模式 / 自定义进程管理（跳过 `launchd`）：**

```bash
git clone https://github.com/whtis/ownward.git
cd ownward
./install.sh --no-launchd && bun run daemon
# 在另一终端（或 systemd --user 单元）启动独立 Runner 执行后台会话：
bun src/runner/entry.ts
```

`./install.sh` 会依次完成 `bun install`、`bun run build:web`（构建 `web/dist`）、初始化 `data/logs` 与 `0700` `data/secrets`、生成本地 `config.json`（默认语言与时区自动跟随系统）与 `prompts/owner.md`、软链 `~/.local/bin/own`，并在 macOS 上启动 `ai.ownward.runner` 与 `ai.ownward.daemon`。

> **可选 macOS 原生桌面窗口**：如果你喜欢独立 Dock 图标与原生菜单栏而非浏览器标签页，可执行 `clients/macos/build.sh --install`（零第三方依赖，直接生成 `~/Applications/Ownward.app`）。

### 3. 配对 4-Tab 原生手机客户端（iOS / Android）

V4 原生客户端采用统一四底栏（**主对话 / 事项 / 今日 / 更多**），支持全局审批胶囊条、三元组引擎半屏面板、角色主页、排班启停与 Vault 笔记读写：

1. 在 Web 工作台「设置 → 系统」将 `dashboard.listen` 设为 `"all"` 并保存。
2. 保存时会自动生成 `0600` 权限的 `data/secrets/api-token.txt`；首次从 `"local"` 切到 `"all"` 时按提示重启一次 `ai.ownward.daemon`。
3. 通过可信加密网络（如 Tailscale 或带 TLS 的反向代理，**切勿将 `4517` 裸露到公网**）接入，在手机端填入 `http://<tailscale-ip>:4517` 与 `api-token.txt` 中的令牌即可。

### 4. 命令行直派（`own` CLI）

```bash
# 前台打开终端会话，适合随时交互
bin/own work ~/workspace/example "修复登录页闪退"

# 后台在隔离 worktree 执行，自动跑完收割结论
bin/own work ~/workspace/example "补全单元测试" --bg
bin/own work ~/workspace/example "重构路由层" --bg --codex

bin/own status       # 查看 daemon 与队列状态
bin/own tasks        # 查看任务列表
bin/own logs         # 查看 daemon 日志
bin/own done <id>    # 收割已结束的终端任务
```

## 核心能力亮点

### 三元组实时引擎切换与跨引擎接力

顶栏与会话头部的三元组面板（**引擎 · 模型 · 思考深度**）支持 `<5ms` 热切换：

- **同引擎改配不丢上下文**：在同一引擎内切换模型或思考深度（如 `/model opus`、`/effort high`）原地生效，下一轮直接续接同一个原生会话。
- **跨引擎有界接力**：遇到某家限流或想换另一家做交叉 Review 时，一键将会话接力给其他引擎。Ownward 会注入有界近期历史并提示新引擎先核对当前 Git 状态，绝不盲目重放旧命令；「会话谱系与恢复命令」完整保留每一棒的原生会话 ID 与终端恢复命令。
- **外部 CLI 会话旁观与一键接管**：你在外部终端直接跑的 `agy`、`claude`、`codex` 会话会自动出现在「来源 → 外部会话」中，支持实时只读旁观，空闲时可一键接管进 Ownward 继续在手机或网页端续聊。

```text
Antigravity (agy) ──限流/换视角──→ Claude Code ──同工作区接力──→ Codex / CodeBuddy
         └────────────── 原生会话谱系、Run 与 Flight Record 全程可回溯 ──────────────┘
```

### Shift 统一排班与例行回报归并

定时巡检、每日简报、周期对账统一由 **Shift** 管理（`cron` 表达式、固定间隔 `every`、单次定时 `at`）：

- 进程离线期间错过的排班在重启后最多安全补跑一次（`catch-up-once`），绝不雪崩补发；连续失败自动指数退避。
- 自动排班产出的事项在「事项 → 自动运行」与「今日 → 例行回报」中按同名任务自动折叠为 `×N` 摘要，不淹没人工主线。

### 本地 Markdown 记忆库（Vault）

默认位于 `~/Documents/ownward-vault/`，纯普通 Markdown 文件，天然兼容 Obsidian、Git 与任意编辑器：

```text
~/Documents/ownward-vault/
├── ownward/             # Ownward 每日运行流水
├── roles/<id>/          # 角色职责说明、原则（principles）与长期决策
├── projects/<slug>/     # 项目 README、演进日志与当前真相
├── flights/             # 每次任务的可审计 Flight Record
└── memory/              # people / preferences / commitments / goals
    └── _candidates/     # 模型提炼、等待人工确认晋升的候选记忆
```

## 数据归属与安全边界

| 数据类别 | 默认位置 / 去向 | 说明 |
| --- | --- | --- |
| 配置、会话索引、排班、日志 | 本机 `data/` | `config.json`、`data/`、凭据与 Vault 均在 `.gitignore` 中，切勿提交到公开仓库 |
| 项目与角色记忆 | 本机 Markdown Vault | 纯本地文件，可自由用 Git / Obsidian 检索、编辑与备份 |
| 模型输入与工具调用 | 所选 CLI 对应的模型服务商 | 遵循 Google / Anthropic / OpenAI / 腾讯各自账号与服务条款 |
| 远程访问鉴权 | 默认仅绑定 `127.0.0.1:4517` | 开启 `listen: "all"` 后强制校验 Bearer Token / 同源会话，需配合 Tailscale 或 TLS |

四条核心安全红线：

- 默认仅本机回环可访问；开启 `dashboard.listen="all"` 会监听 `0.0.0.0`，必须配合加密隧道或反向代理。
- Agent 继承当前系统用户的本地文件与命令权限；日常推荐使用 `safe`（策略自动放行只读操作、高危命令询问人工），仅在明确知晓风险时开启 `allowFullAccess`。
- 后台 `worktree` 仅隔离 Git 工作树，不构成系统级沙箱隔离。
- 关键动作始终保留人工门禁：高危命令执行、预制草稿对外发送、候选记忆正式晋升。

详见 [SECURITY.md](SECURITY.md) 与 [远程访问指南](docs/remote-access.md)。

## 支持矩阵

| 能力 | Antigravity (`agy`) | Claude Code (`claude`) | Codex (`codex`) | CodeBuddy |
| --- | :---: | :---: | :---: | :---: |
| 工作台内派发、流式续聊、审批与收尾 | ✓ | ✓ | ✓ | ✓ |
| 同引擎切换模型 / 思考深度 | ✓ | ✓ | ✓ | ✓ |
| 任务会话跨引擎有界接力 | ✓ | ✓ | ✓ | ✓ |
| 统一 MCP 工具注入（编排 / Shift / 插件） | ✓ | ✓ | ✓ | ✓ |
| 统一 Run / Flight Record 沉淀 | ✓ | ✓ | ✓ | ✓ |
| 外部终端会话自动发现、旁观与接管 | ✓ | ✓ | ✓ | — |

多端入口与可选扩展：

- **Web 工作台**：daemon 内置提供，默认 `http://127.0.0.1:4517`（中英双语自适应）。
- **macOS 原生窗口壳**：执行 [clients/macos/build.sh](clients/macos/build.sh) 构建轻量 WebKit 原生应用（说明见 [clients/macos/README.md](clients/macos/README.md)）。
- **Android 客户端**：从 [GitHub Releases](https://github.com/whtis/ownward/releases) 下载签名 APK，或按 [clients/android/README.md](clients/android/README.md) 本地构建。
- **iOS 客户端**：支持 Xcode 真机编译安装（自签配置见 [clients/ios/README.md](clients/ios/README.md) 与 [Signing.xcconfig.example](clients/ios/Signing.xcconfig.example)）。
- **可选连接器（默认全部关闭）**：飞书（消息分流、日历日程、主助手私聊交互卡片）、GitHub（通知与 PR 审查合并工作台）、Gmail（邮件分流与回信草稿），配置说明见 [AGENTS.md](AGENTS.md)。
- **文件约定插件**：在 `~/.ownward/plugins/<id>/` 放入 `plugin.json` + 可选 `index.ts` + `SKILL.md` 即可挂载专属工具、HTTP 路由与消息前缀钩子，详见 [examples/plugins/oncall-triage](examples/plugins/oncall-triage)。

## 常见排错速查

| 现象 | 排查步骤 |
| --- | --- |
| 浏览器打不开 `4517` | 运行 `bin/own status` 与 `bin/own logs`，确认端口未被占用且前端已构建（`bun run build:web`） |
| 终端提示找不到 `own` | 将 `~/.local/bin` 加入 `PATH`，或直接运行仓库内的 `bin/own` |
| 某个引擎显示未安装 | 确认对应 CLI 在终端可运行并已登录，可在工作台顶栏三元组面板实时切换可用引擎 |
| 后台任务卡住不动 | 检查 `ai.ownward.runner` 状态与 `bin/own logs`；结果未知的轮次不要盲目手动重放 |
| 手机 App 连不上 | 确认 `dashboard.listen` 已设为 `"all"` 并已重启 daemon，且通过 Tailscale / HTTPS + `api-token.txt` 连接 |

## 开发与验证

Ownward 采用 Bun + TypeScript 编写服务端与独立 Runner，前端 `web/` 使用 Preact + Signals 打包为极轻量的 `web/dist`（首屏 `main.js` < 80KB，运行时仅依赖轻量 `croner` 解析排班时区）。daemon 重启前会自动执行平滑 drain，不断在途会话。

```bash
bun install --frozen-lockfile
./verify.sh
```

`./verify.sh` 覆盖 Bun 打包检查、服务端与前端 TypeScript 严格类型检查、2,400+ 项单元与 DOM 冒烟测试、空目录 `<3s` 冷启动探活、核心 API 与静态路由安全校验。修改代码前请先阅读 [ARCHITECTURE.md](ARCHITECTURE.md) 与 [SELF.md](SELF.md)，贡献规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 文档地图

- **快速上手**：本 README → [3 分钟跑起来](#3-分钟跑起来) → [SECURITY.md](SECURITY.md)
- **架构规范与自述**：[ARCHITECTURE.md](ARCHITECTURE.md) · [SELF.md](SELF.md)
- **配置与连接器接入**：[AGENTS.md](AGENTS.md)
- **远程手机配对指南**：[docs/remote-access.md](docs/remote-access.md)
- **插件开发示例**：[examples/plugins/oncall-triage](examples/plugins/oncall-triage)
- **原生客户端构建**：[clients/ios/README.md](clients/ios/README.md) · [clients/android/README.md](clients/android/README.md) · [clients/macos/README.md](clients/macos/README.md)
- **版本记录与路线**：[CHANGELOG.md](CHANGELOG.md) · [ROADMAP.md](ROADMAP.md) · [CONTRIBUTING.md](CONTRIBUTING.md)

## License

[Apache License 2.0](LICENSE)
