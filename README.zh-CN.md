# Ownward

[English](README.md) | 简体中文

> **AI 工具会换，工作记忆别丢。** 本地优先的多引擎 AI 开发工作台——把 **Claude Code**、**Antigravity (`agy`)**、**Codex** 的任务派发、跨引擎接力、定时排班、项目 Markdown 记忆与手机远程审批接成一条连续的工作流。

> [!IMPORTANT]
> **版本兼容说明：Ownward 4.0 不兼容 `1.x` 版本。**
> V4 重构了底层数据存储（`data/`）、配置文件结构（`config.json`）与四端通信协议，不支持从 `1.x` 原地热升级。若你正在运行 `1.x`，请先备份原有 `data/` 与笔记目录，全新拉取仓库执行 `./install.sh`，并同步更新 `4.0.0` 手机客户端；如需继续使用旧版，请检出 [`v1.8.1`](https://github.com/whtis/ownward/releases/tag/v1.8.1)。

![Ownward V4 工作台：主对话、多角色协作室与三元组引擎实时切换](docs/assets/screenshot-workbench.png)

---

## 3 分钟跑起来

**macOS 14 及以上 · Apple Silicon**　[下载 Ownward 桌面端（DMG）](https://github.com/whtis/ownward/releases/latest/download/Ownward-macOS-arm64.dmg)。将 Ownward 拖进「应用程序」并打开，窗口会显示本机服务的初始化进度，随后进入首次引导。如 macOS 拦截未经公证的安装包，请先核对发行页的 SHA-256，再到「系统设置 → 隐私与安全性」中点「仍要打开」。

**Windows 10 / 11（x64）**　[下载 Ownward 桌面端（Setup.exe）](https://github.com/whtis/ownward/releases/latest/download/Ownward-Windows-x64-Setup.exe)。免管理员权限安装到当前用户目录，内置运行时自动拉起本机服务与托盘阿柴（也可切到远程客户端模式连接远端主机）。如 SmartScreen 提示未签名安装包，核对发行页 SHA-256 后点「更多信息 → 仍要运行」即可。

**真正开箱即用**：
- **不绑定单一引擎**：本机只需登录 **Antigravity (`agy`)**、**Claude Code (`claude`)**、**Codex (`codex`)** 或 **CodeBuddy** 中的**任意一个**即可直接运行（运行时自动探测可用 CLI；即使暂未安装 CLI 也能先启动工作台）。
- **零手工预配**：自动补装 [Bun](https://bun.sh)、构建前端、跟随系统语言与本地时区生成 `config.json`，并在 `~/Documents/ownward-vault/` 初始化纯 Markdown 记忆库。

```bash
git clone https://github.com/whtis/ownward.git
cd ownward
./install.sh
```

<details>
<summary>Linux / 前台模式与多端可选入口（macOS / Windows 原生壳 · iOS · Android · CLI）</summary>

- **Linux / 前台模式（跳过 `launchd`）**：执行 `./install.sh --no-launchd && bun run daemon`，并在另一终端启动独立执行器 `bun src/runner/entry.ts`。
- **macOS 源码安装**：`./install.sh` 启动服务后会打开 Ownward.app。使用 `./install.sh --browser` 可打开浏览器版。
- **Android / iOS 四标签客户端**：Android 可在 [GitHub Releases](https://github.com/whtis/ownward/releases) 下载签名 APK，iOS 按 [clients/ios/README.md](clients/ios/README.md) 使用 Xcode 编译。在工作台「设置 → 系统」将 `dashboard.listen` 设为 `"all"` 生成 `data/secrets/api-token.txt`，通过 Tailscale 或 TLS 接入即可配对（详见 [远程访问指南](docs/remote-access.md)）。
- **`own` 命令行直派**：
  ```bash
  bin/own work ~/workspace/my-repo "修复登录页闪退"          # 前台终端交互
  bin/own work ~/workspace/my-repo "补全单元测试" --bg      # 后台隔离 worktree 执行
  bin/own status                                           # 查看服务与任务队列状态
  ```
</details>

---

## 核心体验一览

### 1. 活跃引擎秒切、跨引擎接力与多角色协同

- **三元组实时热切换**：在侧栏或会话头随时切换 **引擎 · 模型 · 思考深度**（`<5ms` 热重载）；同引擎切模型不丢上下文，遇到限流可一键带近期摘要与 Git 状态跨引擎接力。
- **双脑方案推演与协作室闭环**：面对跨服务复杂任务，总管可发起双脑反方推演（`debate_plan`）、拆解并行角色任务，或在协作室（Room）串联需求对齐、研发接力与独立只读验收（见首屏截图）。
- **外部会话旁观与接管**：你在终端直接打开的 `claude` / `agy` / `codex` 会话会自动出现在「来源」，支持实时旁观并在空闲时一键接管到网页或手机继续聊。

### 2. 隔离执行与高危命令人工把关

后台任务默认运行在独立 Git `worktree` 中。只读浏览按策略自动放行，数据库变更、删除等高危命令会自动停在底部**请求坞**（或手机端全局审批胶囊条）等待你拍板：

![事项会话：流式执行进度与高危命令审批请求坞](docs/assets/screenshot-task-review.png)

### 3. 今日总览、Shift 定时排班与本地 Markdown 记忆

将待合并 PR、候选长期记忆、日程与 **Shift** 统一排班（支持 `cron` / `every` / `at` 及离线唤醒单次补跑）收进一屏；每次任务的结论与 Flight Record 自动沉淀为普通 Markdown 文件，天然兼容 Obsidian 与 Git，下一次派活自动带入项目上下文：

![今日总览：待办审批、候选项目记忆与定时排班](docs/assets/screenshot-today.png)

---

## 引擎支持与安全边界

| 能力 | Antigravity (`agy`) | Claude Code (`claude`) | Codex (`codex`) | CodeBuddy | pi |
| --- | :---: | :---: | :---: | :---: | :---: |
| 工作台派发、流式续聊、审批与收尾 | ✓ | ✓ | ✓ | ✓ | ✓\* |
| 会话内切换模型 / 思考深度 & 跨引擎接力 | ✓ | ✓ | ✓ | ✓ | ✓ |
| 统一 MCP 工具注入（Room / Shift / 插件） | ✓ | ✓ | ✓ | ✓ | — |
| 外部终端会话自动发现、旁观与接管 | ✓ | ✓ | ✓ | — | — |

\* `pi` 没有沙箱、人工审批、额外目录与图片入参协议，`add-dir` / `set-access` / `images` / 审批请求会显式返回 `PROVIDER_CAPABILITY_UNSUPPORTED`；`pi` 默认关闭（`providers.pi.enabled: false`），开启后由 `pi --list-models` 实时拉取模型列表。

**运行与安全边界**（详见 [SECURITY.md](SECURITY.md)）：
- **数据完全留本机**：代码、凭据、本地插件（`~/.ownward/plugins/`）与 Markdown 记忆库始终留在你的电脑上；手机端仅为远程控制面，绝不在手机复制或执行代码。
- **权限透明可控**：Agent 继承当前系统用户权限（`worktree` 仅隔离 Git 目录而非系统沙箱）；默认仅监听 `127.0.0.1:4517`，开启远程访问时强制校验 Token，请务必配合 Tailscale 或 HTTPS 使用。

---

## 进阶文档与开发验证

```bash
bun install --frozen-lockfile && ./verify.sh
```

- **架构与代码地图**：[ARCHITECTURE.md](ARCHITECTURE.md) · [SELF.md](SELF.md)
- **配置与飞书 / GitHub / Gmail 连接器**：[配置手册](docs/configuration.md) · [远程访问指南](docs/remote-access.md)
- **零样板插件开发示例**：[examples/plugins/oncall-triage](examples/plugins/oncall-triage)
- **原生客户端构建**：[macOS](clients/macos/README.md) · [Windows](clients/windows) · [iOS](clients/ios/README.md) · [Android](clients/android/README.md)
- **变更记录与贡献指南**：[CHANGELOG.md](CHANGELOG.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [Apache License 2.0](LICENSE)
