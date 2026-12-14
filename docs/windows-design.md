# Ownward Windows 版本技术方案与落地规划

> **状态**：已拍板实施（2026-12-14 按全部推荐项落地）
> **基线**：Ownward V4（`master`）+ 锦囊工作台（`desk`）Windows 装机与自动升级实战经验复盘
> **原则**：沿用 `web/` 单一界面真源与 `docs/app-guidelines.md` / `docs/auto-update-design.md` 全端统一契约，不为历史包袱造第二套前端，免管理员用户级开箱即用。

---

## 1. 既有经验复盘：「锦囊工作台（`desk`）」Windows 打包实现与可复用资产

### 1.1 `desk` Windows 方案全貌（既有 Vertical 工作台装机工程）

在 `desk`（原「ownward 锦囊工作台 / 锦囊炼化台」）项目中，已落地过一套面向非技术顾问机的零门槛 Windows 分发体系：

| 维度 | `desk` 当时的实现方式 | 关键代码与文档 |
| --- | --- | --- |
| **界面与壳形态** | **无原生桌面窗口壳**：由 `powershell.exe -WindowStyle Hidden` 后台脚本拉起内置 `bun.exe`（Runner + daemon），再用 `Start-Process` 打开系统默认浏览器访问 `http://127.0.0.1:4517` | `scripts/windows-app/desk-run.ps1` |
| **安装包与权限** | **Inno Setup 7** 编译单文件 `Desk-Setup-<ver>.exe`；`PrivilegesRequired=lowest` **纯用户级免管理员安装**；固定 `AppId` 原地覆盖；禁用 Inno 默认 Restart Manager（`CloseApplications=no`），改由 `PrepareToInstall` 精确停服 | `scripts/build-installer-windows.ps1` |
| **三层目录隔离** | 1. **程序层** `%LOCALAPPDATA%\Programs\OwnwardDesk\`（`runtime\bun.exe` + `app\`，升级整体替换）<br>2. **配置与状态层** `%LOCALAPPDATA%\OwnwardDesk\`（`config.json`、`prompts\owner.md`、`data\`、`logs\`，经 `OWNWARD_CONFIG_ROOT` / `OWNWARD_DATA_ROOT` 注入，升级保留）<br>3. **用户档案层** `%USERPROFILE%\Documents\ownward-vault\`（重装/卸载永不触碰，带 OneDrive 目录抢锁告警） | `docs/install-windows.md`、`desk-run.ps1` |
| **进程托管与自启** | Inno 在 `{userstartup}`（用户启动文件夹）创建隐藏 PowerShell 快捷方式实现登录自启（源码装机脚本 `install-windows.ps1` 先试 `schtasks /SC ONLOGON /RL LIMITED`，非提权被拒时自动降级 `Startup` `.lnk`）；`desk-stop.ps1` 查 `Win32_Process` **仅杀 `ExecutablePath` 在当前安装目录下的 `bun.exe`**，不误伤其他 Bun 进程 | `desk-run.ps1`、`desk-stop.ps1`、`install-windows.ps1` |
| **自动更新** | **组件级增量 ZIP 原子替换 + 健康检查回滚**：拆为 `runtime`（~40MB Bun）、`ownward`（~1.2MB）、`desk`（~23MB）独立 ZIP，记入 `COMPONENTS.json`；`desk-update.ps1` 拉 `latest.json` → 语义化比版本与 `minKernelVersion` 收敛 → 全量校验 SHA-256 → 停服 → `.new` / `.old` 目录原子互换 → 探活 `/api/state` → **不通自动换回 `.old` 回滚** | `scripts/windows-app/desk-update.ps1`、`scripts/check-feed.ps1` |
| **CI 构建与防呆** | GitHub Actions 固定 `windows-2022`，钉死 `BUN_VERSION` 与 `INNO_VERSION=7.1.0`；出包前做**正向隐私扫描**（严禁 `config.json`、`owner.md`、`data\`、`.git` 进包）+**反向源码完整性校验**（逐个核对 `src\**\*.ts` 防止 `robocopy /XD` 误删 `src\release\` 同名目录）+**版本号单调性与跨平台确定性 `contentSha256` 守卫** | `.github/workflows/build-windows-installer.yml` |
| **签名与 AI 分发** | 未做 Authenticode 代码签名（首次运行需点 SmartScreen「更多信息 → 仍要运行」）；内部包通过 `-InternalAiBundle` 可选携带 portable `node.exe` + npm CLI 并解析为 `["node.exe", ".../cli.js"]` 绝对 argv 规避 `.cmd` 转义问题（明确标注禁止公开再分发） | `prepare-windows-ai.ps1`、`desk-ai-setup.ps1` |

### 1.2 已反哺进 Ownward 主干的 Windows 底座能力（2026-08）

此前在 `3e407ee6`、`aa672021`、`7258de73`、`c27adad4`、`d8f3f82b` 五次提交中，Ownward 内核已解决一批底层 Win32 硬阻断：
- **`src/fs-durable.ts`**：兼容 Windows `FlushFileBuffers` 对只读句柄与目录句柄返回 `EPERM` 的行为，保留 `tmp → rename` 原子写。
- **`src/posix-owner.ts`**：兼容 NTFS 无 POSIX `getuid` 且 `stat.mode` 恒为 `0o666` 的特性，交由用户目录 NTFS ACL 隔离。
- **`src/path-within.ts`**：提供 `sep` 感知的 `isWithin` / `isStrictlyWithin`，替代早期的 `startsWith(root + "/")`。
- **Bun Windows Named Pipe IPC**：`src/runner/client.ts` 与 `src/runner/instance-lock.ts` 已适配 Windows 下 `unix:` socket 映射为命名管道（无磁盘 socket 文件实体）以及用 `os.uptime()` 替代 `/usr/sbin/sysctl kern.boottime`。
- **`src/util.ts` `run()`**：自动补齐隐藏进程缺失的 `HOME = homedir()`，并对 `.cmd/.bat` 做 PowerShell 单引号逐参转义。

### 1.3 既有方案复用与升级取舍

- **直接复用**：三层目录物理隔离模型、Inno Setup 7 免管理员用户级安装器（`PrivilegesRequired=lowest`）、按安装路径精确匹配的进程清理防误杀、CI 双向文件完整性/隐私门禁、UTF-8 BOM（`.ps1`）与无 BOM（`.json`）铁律、将 npm CLI 解析为 `node.exe + cli.js` 绕过 `.cmd` 批处理的技巧、OneDrive 目录检测警告。
- **必须升级适配**：
  1. **补齐原生桌面壳**：`desk` 的「隐藏 PS 脚本 + 调外部浏览器」无独立窗口、无系统托盘/阿柴状态、无原生通知、无 `ownward://` 深链、无本机/远程切换，也接不上 V4 前端已写好的 `window.__ownwardDesktop` 与侧栏静默更新胶囊。
  2. **补齐常驻守护与 Runner `quiesce` 排空**：`desk-run.ps1` 只管单次拉起，进程崩溃不会像 `launchd KeepAlive` 一样自愈；`desk-stop.ps1` 升级时直接 `Stop-Process -Force` 会强杀运行中的 Agent 会话。
  3. **对齐公开版开源合规与全端统一更新契约**：`whtis/ownward` 公开版只内置 MIT 许可的 `bun.exe`（不打包第三方闭源 AI CLI 二进制，交由 V4 Web Onboarding 探测与引导安装）；更新元数据对齐 `site/macos.json` 规范产出 `site/windows.json`。

---

## 2. 运行形态建议：「双模式合一」一体包（对齐 macOS 桌面端）

| 候选形态 | 体验与适用场景 | 局限性 | 结论 |
| --- | --- | --- | --- |
| **A. 轻量远程桌面壳**<br>（仅连远端 Mac/Linux 主机） | 2–3 天可交付，本机零后端负担 | 纯 Windows 用户无常开 Mac/Linux 主机时完全不可用 | 不作为唯一形态 |
| **B. 纯本地一体包**<br>（仅连本机 `127.0.0.1:4517`） | 纯 Windows 用户双击装完即用 | 「Mac mini 主机 7×24 常驻 + Windows 办公本/台式机协同」用户被迫在本机空转一套后台，无法切换远端 | 漏掉双机主力场景 |
| **C. 双模式合一一体包**<br>（内置本地 runtime + 支持切换远程主机） | **一套 ~45 MB 安装包同时满足两类用户**：默认开箱即跑本机 `Runner + daemon`；切到「远程主机模式」时自动停掉本机双进程零空转，保留原生窗口、托盘阿柴、原生通知与深链 | 壳内需多写 ~300 行连接 Profile 与本机 Supervisor 启停切换逻辑（前端 UI 与 Bridge 已现成） | **推荐路线** |

---

## 3. 技术架构与模块改造清单

### 3.1 桌面壳与安装包（`clients/windows/`）

#### 桌面壳选型对比

| 维度 | **Tauri v2（Rust + 系统 WebView2）〔推荐〕** | C# / .NET 8 + WebView2 | Electron |
| --- | --- | --- | --- |
| **安装包总大小**（含 `bun.exe` ~40MB） | **~42–48 MB**（壳自身仅 ~5 MB） | 依赖框架 ~45 MB / 自包含 ~110 MB | **~155+ MB** |
| **常驻内存开销** | 低（共用系统 Edge WebView2） | 低–中 | 高（独立打包 Chromium + Node） |
| **前端零分叉（`__ownwardDesktop`）** | `initialization_script` 原生在 `documentStart` 注入，与 `WKUserScript` 完全一致 | `AddScriptToExecuteOnDocumentCreatedAsync` 支持 | `contextBridge` 支持 |
| **托盘 / Toast 通知 / 深链 / 单实例 / Job Object** | 官方插件 + Rust 标准库/`windows-sys` 原生直调，零黑框闪现 | Win32 P/Invoke 可调，多窗口暗色标题栏需手搓 | 成熟但过重 |
| **维护一致性** | 与 `clients/macos/` 定位一致：**约 1,200–1,500 行薄原生壳，零业务 UI 代码** | 需维护 `.csproj` 与 .NET 运行时矩阵 | 引入第二套 Node 构建链 |

#### 桌面壳核心职责（严格对齐 `clients/macos/` + `web/src/desktop-bridge.ts`）
1. **WebView2 容器与 `window.__ownwardDesktop` 桥接**：
   - 注入与 macOS 完全一致的 `DesktopBridgeGlobal`（`isDesktop: true`、`mode`、`profiles`、`version`、`build`、`post(action, payload)`）及 `ownward:desktop-update` 事件；前端 `web/` 现有设置页、连接切换、`UpdatePill` 直接复用。
   - 多窗口与登录态隔离：本机模式与各远程 `ServerProfile` 使用独立的 WebView2 `UserDataFolder` 子目录隔离 Cookie（对齐 macOS `WKWebsiteDataStore(forIdentifier:)`）；站内新窗口复用同环境，站外链接调系统默认浏览器。
   - 标题栏主题联动与离线重连页：监听页面 `<meta name="theme-color">` 同步 Win11 DWM 深浅色标题栏；本机服务启动/升级期间展示内联进度/重连页，每 2 秒探活成功后自动恢复原路由。
2. **系统托盘驻留（阿柴状态图标）与单实例深链**：
   - 关闭最后一个主窗口时**隐藏到系统托盘不退出进程**（首次轻提示一次，可在设置切换）；托盘图标按 SSE 实时叠加阿柴状态圆点（空闲 / 运行中 / 待你拍板 / 异常 / 离线），左键唤起主窗口（二期可选扩展桌面阿柴浮窗），右键提供「打开工作台 / 连接与服务器… / 检查更新… / 开机自动启动 / 退出 Ownward」。
   - 注册 `ownward://` URL Scheme 与 `single-instance` 互斥锁：点击飞书卡片或系统通知的 `ownward://item/<id>` / `ownward://decision/<id>` 时唤醒已有实例并站内路由直达。
3. **Windows 原生通知与凭证安全存储**：
   - 接入现有 SSE `desktopNotify` 通道与 `src/presence.ts`（15 分钟活跃设备优先路由），弹出 Windows Toast 原生通知，点击直达对应事卡/审批卡。
   - 远程模式 API Token 存入 **Windows Credential Manager（`CredWrite` / DPAPI）**，经 `POST /api/auth/session` 换 HttpOnly Cookie，绝不明文落盘或拼入 URL。
4. **Inno Setup 7 安装包（`clients/windows/installer.iss`）**：
   - `PrivilegesRequired=lowest` 免管理员安装至 `%LOCALAPPDATA%\Programs\Ownward\`；
   - 自动检测 WebView2 Runtime（Win10 1803+ / Win11 已内置，极少数缺失机器自动调用微软官方 Evergreen Bootstrapper）；
   - 将 `%LOCALAPPDATA%\Programs\Ownward\bin`（含 `own.cmd` 与 `bun.exe`）幂等写入用户级 `HKCU\Environment\Path`，卸载时干净移除（不动 `%LOCALAPPDATA%\Ownward\` 数据与 `ownward-vault`）。

---

### 3.2 进程托管与生命周期设计（Windows Supervisor 替代 `launchd`）

不采用传统 Windows Service（`services.exe` 需管理员提权且运行在 Session 0，无法访问用户态 CLI OAuth 登录凭证、SSH Agent 及交互式编辑器/资源管理器），改由 **`Ownward.exe` 托盘宿主内置原生 `LocalServiceSupervisor`**：

```mermaid
flowchart LR
    Logon["Windows 用户登录\n(HKCU\\...\\Run --minimized)"] --> Shell["Ownward.exe\n(系统托盘常驻 + WebView2 窗口)"]
    Shell -->|"本机模式 (mode=local)"| Sup["LocalServiceSupervisor\n(CREATE_NO_WINDOW 独立进程守护)"]
    Shell -.->|"远程模式 (mode=remote)\n自动停掉本机双进程零空转"| Remote["远程 Ownward 主机\n(HTTPS / LAN + HttpOnly Cookie)"]
    Sup -->|"1. 先拉起并探活 health.ts"| Runner["bun.exe src/runner/entry.ts\n(独立进程树，daemon 重启不断连)"]
    Sup -->|"2. 再拉起并探活 /api/state"| Daemon["bun.exe src/daemon.ts\n(127.0.0.1:4517)"]
    Runner -->|"Named Pipe + 0600 Capability"| Daemon
    Runner -->|"Job Object / taskkill /T"| Agents["claude / codex / agy 子进程"]
```

1. **故障隔离（对齐 `launchd` 双服务解耦）**：
   - `Runner` 与 `daemon` 作为两个相互独立的无窗口子进程（`CREATE_NO_WINDOW`）运行，不挂在同一个连坐销毁句柄上。
   - `daemon` 意外退出或配置变更重启时，Supervisor 以指数退避（1s → 2s → 5s，60s 内连续失败 5 次熔断并在窗口展示日志诊断）自动重拉 `daemon`，**`Runner` 及其下属 Agent 子进程保持存活不受影响**。
2. **安全升级与退出排空（对齐 `bootstrap.sh` + `install-runner.sh`）**：
   - Bundled 运行时按构建号落盘于 `%LOCALAPPDATA%\Ownward\releases\<build>\`（当前生效版本记录于 `current.json`，避免 Windows 创建目录符号链接需开发者模式权限的问题！）。
   - 当新版 `Ownward.exe` 启动检测到自身 `build > current.build` 时：
     1. 先调用旧 `Runner` 的 `src/runner/health.ts --quiesce-control-only` 检查 `activeRuns`；若有任务正在执行，窗口提示等待排空（不暴力强杀正在写代码的 Agent）；
     2. 排空后优雅停止旧 `daemon` 与旧 `Runner` → 解包新 `releases\<newBuild>\` → 执行 TS 版 `config-bootstrap.ts` → 拉起新 `Runner` + 新 `daemon` 并校验 `buildIdentity` 与 `/api/state`；
     3. 若健康检查失败，**自动切回 `releases\<oldBuild>\` 并恢复服务**，保证升级零砖机。
3. **开机自启**：
   - 通过 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 写入 `"%LOCALAPPDATA%\Programs\Ownward\Ownward.exe" --minimized`（免管理员、零 PowerShell 黑框闪现、支持在托盘菜单和设置页随时开关）。
   - 同时保留面向开发者的 `scripts/install-windows.ps1`（从源码检出直跑，供 Windows 本地开发调试）。

---

### 3.3 核心后端与前端跨平台兼容改造清单（逐文件级）

基于对当前 V4 代码库的逐文件审计，需修复或适配以下 **8 组模块**：

| 优先级 | 模块与具体文件 | 现状问题（macOS / POSIX 假设） | Windows 改造方案 |
| --- | --- | --- | --- |
| **P0** | **CLI 自动探测**<br>`src/config/cli-probe.ts` | 1. `pathEnv.split(":")` 硬编码冒号（L34/L74）<br>2. `extraSearchDirs` 仅含 `/opt/homebrew/bin`、`/Applications/...`<br>3. `extraDirs` 内 `join(dir, raw)` 未拼接 `.exe`/`.cmd` 扩展名，导致 Windows 下 npm 全局 CLI 全部漏检 | 1. 改用 `path.delimiter`<br>2. `win32` 下补充 `%APPDATA%\npm`、`%LOCALAPPDATA%\Programs\Antigravity\resources\app\bin`、`%LOCALAPPDATA%\Volta\bin`、`%APPDATA%\fnm`、`%USERPROFILE%\.bun\bin`<br>3. `win32` 下按 `PATHEXT`（`.exe`, `.cmd`, `.bat`）探测可执行文件 |
| **P0** | **Provider 与 Catalog 启动 `.cmd` CLI**<br>`src/providers/{claude-code,codex,agy,pi}/adapter.ts`<br>`src/{cli,codex,agy,pi}-catalog.ts`<br>`src/plugins/stdio-mcp.ts` | 直接 `Bun.spawn([...command, ...])`：Windows 上 npm 全局安装的 `claude.cmd` / `codex.cmd` 直接进 `CreateProcess` 会报 `ENOENT` 或在空格路径下丢引号；若套 `cmd.exe /c` 或 `powershell.exe` 又会破坏 `stdin: "pipe"` 流式协议并断开进程树 | 抽离公共 `src/spawn-command.ts`（零 daemon 依赖，Runner 共用）：<br>1. 若目标为 `.exe` 直接启动；<br>2. 若目标为 npm 生成的 `.cmd` shim（如 `%APPDATA%\npm\claude.cmd`），自动解析出同目录下的 `node.exe` + 目标 `node_modules\...\cli.js` 转为原生 `[nodeExe, scriptJs, ...args]` 直起（解析不到时才回退 `cmd.exe /d /s /c` 安全转义） |
| **P0** | **子进程中断与整棵进程树清理**<br>`src/providers/claude-code/adapter.ts` (`killTree`, L655)<br>`src/providers/codex/adapter.ts` (`-pid`, L229)<br>`src/providers/agy/adapter.ts`<br>`src/providers/pi/adapter.ts` | 1. `killTree` 调 `ps -A -o pid=,ppid=` 在 Windows 恒失败返回 `[]`，后台子进程全部泄漏占锁<br>2. `codex`/`pi` 使用 `detached: true` + `process.kill(-pid, sig)`，Windows 不支持负 PID 进程组且 `SIGINT` 无效 | 抽离跨平台 `src/process-tree.ts`：<br>- POSIX 保持现有 `ps` 快照 + `-pid` 进程组行为不变；<br>- `win32` 优雅中断尝试 `taskkill /PID <pid> /T`，强制清理执行 `taskkill /PID <pid> /T /F`（并等待进程退出释放文件锁，防止后续 `git worktree remove` 报 `EBUSY`） |
| **P0** | **路径越界校验与盘符大小写归一化**<br>`src/approval-policy.ts` (L30, L36, L39)<br>`src/plugins/loader.ts` (L691)<br>`src/project-identity.ts`<br>`src/assistant-control.ts` (L105)<br>`src/skills/index.ts` (L29) | 1. `approval-policy.ts` `within()` 在 `normalize()` 后写死 `p.startsWith(n + "/")`，Windows 下恒为 `false`（工作区内常规读写全被误拦），且 `SECRET` 正则仅认 `/`（反斜杠路径 `.ssh\id_rsa` 存在漏判风险）<br>2. `plugins/loader.ts` L691 写死 `entryPath.startsWith(realDir + "/")`，Windows 本地插件 100% 报越界拒载<br>3. Git 输出 `c:/...` 与 `realpathSync` `C:\...` 盘符大小写可能不一致 | 1. `approval-policy.ts` 改用 `isWithin`，待扫命令/路径先统一分隔符匹配 `[\\/]`，补充 PowerShell 高危命令规则（如 `iwr ... \| iex`、`schtasks`、`reg`、`Stop-Service`）<br>2. `plugins/loader.ts` 改用 `isStrictlyWithin(realDir, entryPath)`<br>3. 新增轻量 `normalizeDriveLetter()` 在 `win32` 下统一盘符大写（`c:\` → `C:\`），守住 `AGENTS.md` 红线 3 绝不放宽越界语义 |
| **P0** | **前端笔记深链与搜索跳转**<br>`web/src/notes/path.ts` (L6–27)<br>`web/src/notes/model.ts` (L236–250) | `noteRelPath()` 用 `s.startsWith("/")` 识别绝对路径，Windows 盘符路径 `C:\...` 被误当成相对路径，导致笔记搜索、今日页打开笔记、飞行记录跳转全坏 | 识别 POSIX `/` 与 Windows `^[A-Za-z]:[\\/]` 两种绝对路径，在 `relFromAbs` 中先将 `\` 归一为 `/` 再剥离 `vaultRoot` 前缀（纯前端纯函数，补齐 Windows 路径单测） |
| **P1** | **验证命令识别（汇报卡 ✓/✗）**<br>`src/verify-commands.ts` (L105) | 仅剥离 `bash/sh/zsh -lc '...'` 外壳；Codex 在 Windows 下执行命令常包一层 `powershell(.exe) -Command "..."` / `pwsh -Command` / `cmd.exe /d /s /c` | 在 `classify()` 入口增加对 `powershell` / `pwsh` `-Command` 与 `cmd.exe /c` 单层包装的剥离识别，并识别 `bun.exe test` / `verify-windows.ts` |
| **P1** | **文件锁与 Git Worktree 健壮性**<br>`src/dispatch.ts` (`acquireTasksLock`, L125)<br>`src/onboarding.ts` | 1. `acquireTasksLock` 依赖 `linkSync` + `stat.ino` 比对，在部分 Windows 文件系统/杀软扫描下不如 `mkdir` 锁稳健<br>2. Windows 默认 Git `core.longpaths=false` 在深层目录建 worktree 易超 260 字符；删除 worktree 时偶遇杀软句柄延迟 `EBUSY` | 1. `win32` 下任务锁对齐已验证的 `runner/instance-lock.ts`（`mkdirSync` 原子抢锁 + `token` + `os.uptime` bootId）<br>2. `git worktree add` 显式带 `-c core.longpaths=true`；worktree 清理加短退避重试；Onboarding 引导检查 Git for Windows 与拦截 OneDrive 目录 |
| **P2** | **外围桌面联动、CLI 与运行状态面板**<br>`src/local-files.ts` (L582)<br>`src/repo-panel.ts` (L117)<br>`src/dev-routes.ts` (L288)<br>`src/dispatch.ts` (`launchTerminal`, L473)<br>`src/schedules.ts`<br>`bin/own.cmd` + `src/cli.ts` (L320) | 1. `explorer.exe /select,...` 成功打开窗口常返回退出码 `1`，被 `local-files.ts` 判为失败<br>2. `openInEditor` 写死 `/usr/local/bin/code` 与 `open -a`；`obsidian://` 写死 `open`；`launchTerminal` 写死 `osascript`<br>3. `schedules.ts` 调 `plutil`/`launchctl`；`bin/own` 仅 bash 脚本；`own logs -f` 调 `tail -f` | 1. `local-files.ts` 对 `win32` `explorer` 兼容其返回码行为<br>2. `repo-panel.ts` 查找 PATH `code.cmd` / `%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe`；`obsidian://` 走 `cmd /c start ""`；可见终端走 `wt.exe`（Windows Terminal）或 `powershell.exe`<br>3. `schedules.ts` 在 `win32` 返回 Runner + daemon 运行态卡片；新增 `bin/own.cmd`，`own logs -f` 改为纯 TS 文件尾部跟随 |

---

### 3.4 自动更新方案（对齐 `docs/auto-update-design.md`）

1. **元数据与服务端接口**：
   - 新增 `site/windows.json` 与 daemon 路由 `GET /api/app/windows`（与 `site/macos.json` 完全同构）：
     ```json
     {
       "ok": true,
       "versionName": "4.9.0",
       "build": 202612201,
       "arch": "x64",
       "minWindows": "10.0.19041",
       "publishedAt": "2026-12-20T10:00:00Z",
       "notes": "- 新增 Windows 桌面客户端与静默自更新",
       "downloadUrl": "https://github.com/whtis/ownward/releases/download/v4.9.0/Ownward-Windows-x64-Setup.exe",
       "sha256": "<setup-exe-sha256>",
       "updateUrl": "https://github.com/whtis/ownward/releases/download/v4.9.0/Ownward-Windows-x64.zip",
       "updateSha256": "<zip-sha256>",
       "updateSizeBytes": 46137344,
       "releaseUrl": "https://github.com/whtis/ownward/releases/tag/v4.9.0",
       "forceUpdate": false,
       "minRequiredBuild": 0
     }
     ```
   - `web/src/settings/AboutSection.tsx`：纯浏览器访问时按 `daemonState.platform`（或客户端 UA）选择拉取 `/api/app/windows?remote=1` 或 `/api/app/macos?remote=1`。
2. **后台静默预下载与脱离进程原子替换（绕开 Windows `.exe` 文件锁）**：
   - 启动 10s + 每 4h 静默拉取 `https://whtis.github.io/ownward/windows.json`；发现 `remote.build > localBuild` 时后台下载 `Ownward-Windows-x64.zip` 至 `%LOCALAPPDATA%\Ownward\cache\updates\<build>\`，强制校验非空 SHA-256（若启用代码签名则同时调用 `WinVerifyTrust` 校验签名与发布者），解压至 `stage\`，向前端推送 `phase: "ready"` 点亮侧栏底部 `UpdatePill`。
   - 点击「重启并更新」或触发「退出时自动安装」：
     1. 优雅排空并停止本机 `daemon` 与 `Runner`；
     2. 将内置轻量 `ownward-updater-helper.exe` 复制到 `%TEMP%\` 并脱离进程拉起（传入 `--wait-pid <pid> --app-dir <Programs\Ownward> --stage-dir <stage> --relaunch 0|1`），主程序立即退出；
     3. Helper 等待主程序句柄关闭（最多 15s）→ 将 `Programs\Ownward` 重命名为 `Programs\Ownward.old` → 将 `stage` 移入 `Programs\Ownward`（任一步异常立刻将 `Ownward.old` 移回原地回滚）→ 按需重拉新版 `Ownward.exe`；
     4. 新版 `Ownward.exe` 启动后自动将 bundled runtime 升级至 `%LOCALAPPDATA%\Ownward\releases\<newBuild>\`，探活通过后清理 `Ownward.old` 与旧缓存。

---

### 3.5 CI 构建与 `public` 导出发版链路

1. **跨平台自动化验证门禁（`scripts/verify-windows.ts` + `.github/workflows/ci.yml`）**：
   - 新增纯 TypeScript 编写的 `scripts/verify-windows.ts`（等价于 `verify.sh` 的核心 6 步：`bun build` → 根与 `web` `tsc --noEmit` → 跨平台单测集（自动跳过 `launchd/*.test.ts` 等 `darwin`-only 用例）→ 随机空闲端口 `Runner + daemon` 真机冷启动 → 核心 API 与静态路由探活）。
   - 在 `.github/workflows/ci.yml` 增加 `windows-2022` 矩阵任务，防止后续日常 macOS 开发再次引入硬编码 `"/"` 回归。
2. **公开导出与标签发布（`scripts/export-public.sh` / `scripts/public-release.sh`）**：
   - 保持现有单命令发版体验不变：`bash scripts/public-release.sh --target ~/workspace/private/ownward/public` 导出脱敏快照并推送 `vX.Y.Z` tag，**同一个 `vX.Y.Z` tag 同时触发 `macos-release.yml` 与新增的 `.github/workflows/windows-release.yml`**。
   - **并发写 GitHub Release 防冲突**：`macos-release.yml` 与 `windows-release.yml` 的 `publish` 步统一采用「幂等确保 `vX.Y.Z` Release 存在 → `gh release upload --clobber` 上传各自平台资产」，互不覆盖对方安装包。
   - **`.github/workflows/pages.yml` 与 `site/index.html`**：`workflow_run` 新增监听 `"windows-release"`，自动汇总生成 `site/windows.json`，并在公开主页 `site/index.html` 提供 macOS / Windows / Android 下载入口。
   - **代码签名预留**：`windows-release.yml` 预留可选的 `WINDOWS_SIGN_*` Secrets（支持 Azure Trusted Signing 或标准 OV/EV 代码签名证书 `signtool.exe`）；未配置证书前默认出未签名包并在 Release Notes 自动附上 SHA-256 校验值与 SmartScreen 首次放行说明。

---

## 4. 工作量预估与分阶段实施路径

| 阶段 | 里程碑目标 | 关键交付内容 | 预估工作量 |
| --- | --- | --- | --- |
| **Phase 1**<br>后端与前端跨平台清障（MVP 可跑通） | Windows 10/11 真机（及 CI `windows-2022`）源码直跑 `Runner + daemon + Web`，全引擎（Claude / Codex / AGY）派发、审批、笔记、插件全绿 | 1. 修 `cli-probe.ts`、`spawn-command.ts`（`.cmd` → `node.exe + cli.js`）、`process-tree.ts`（`taskkill /T`）<br>2. 修 `approval-policy.ts`、`plugins/loader.ts`、`web/src/notes/path.ts` 路径分隔符与盘符大小写<br>3. 补 `verify-commands.ts` PowerShell/cmd 剥壳、`local-files.ts` / `repo-panel.ts` / `schedules.ts` `win32` 分支、`bin/own.cmd`<br>4. 落地 `scripts/verify-windows.ts` 与 `scripts/install-windows.ps1`，接入 `ci.yml` Windows 回归门 | **约 2–3 天** |
| **Phase 2**<br>原生桌面壳、进程守护与安装包 | 双击 `Ownward-Windows-x64-Setup.exe` 免管理员装完即用；支持本机/远程双模式、系统托盘阿柴状态、原生通知、`ownward://` 深链 | 1. `clients/windows/`（Tauri v2 + WebView2）：实现 `window.__ownwardDesktop` 完整桥接、多窗口、DWM 主题标题栏<br>2. 实现 `LocalServiceSupervisor`（双进程独立守护、`quiesce` 排空升级、失败回滚、注册表登录自启）<br>3. 实现系统托盘阿柴状态图标、Windows Toast 通知、Windows Credential Manager 存远程 Token<br>4. 编写 `bundle-runtime.ps1` 与 Inno Setup 7 安装脚本 | **约 3–4 天** |
| **Phase 3**<br>零打扰自更新与公开自动化发版 | 完整打通 `public-release.sh` → GitHub Release → `site/windows.json` → 客户端后台静默下载与一键/退出原子自更新 | 1. 落地 `ownward-updater-helper` 脱离进程原子目录交换与回滚，对接侧栏 `UpdatePill` 与 `/api/app/windows`<br>2. 新增 `.github/workflows/windows-release.yml`，改造 `macos-release.yml` 并发上传兼容、扩展 `pages.yml` 与 `site/index.html`<br>3. Windows 10/11 干净环境全链路验收（首装 → Onboarding → 三引擎任务派发与中断 → 远程连 Mac 主机 → 静默自更新回滚演练） | **约 2 天** |

---

## 5. 已拍板关键决策记录（2026-12-14 确认按推荐方案落地）

1. **桌面壳技术路线（已选推荐）**
   - **选定**：**Tauri v2（Rust 薄宿主 + 系统内置 Edge WebView2）**（安装包总体积仅 ~45 MB，零黑框闪现，对齐 `clients/macos/` 的「极简原生壳 + 唯一 `web/` 界面」架构）。
2. **产品运行形态与架构范围（已选推荐）**
   - **选定**：**「本机完整一体包 + 远程客户端」双模式合一**（首装内置 `bun.exe` + 后台 runtime 开箱即用；同时支持一键切换连远端 Mac/Linux 主机并自动停掉本机后台）。
3. **阿柴桌宠在 Windows 首版的范围（已选推荐）**
   - **选定**：**首版先落地「阿柴系统托盘动态状态图标 + 托盘快捷菜单 + 全局快捷键唤起主窗口」**，桌面透明悬浮宠物动画窗口放到 Windows v1.1 二期迭代。
4. **分发渠道、AI CLI 打包边界与代码签名策略（已选推荐）**
   - **选定**：**同步进 `whtis/ownward` 公开仓库（`vX.Y.Z` tag 自动出 Windows + macOS 双端 Release）**；公开包仅内置 MIT 许可的 `bun.exe`，**不内置第三方闭源 AI CLI 二进制**（由 V4 Onboarding 向导自动探测或引导安装，构建脚本保留可选 `-InternalAiBundle` 参数供内部离线包使用）；代码签名预留 CI `signtool` / Azure Trusted Signing 钩子，首版以未签名包 + SHA-256 起步。
