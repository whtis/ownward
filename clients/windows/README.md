# Ownward Windows 桌面端（`clients/windows/`）

Ownward 的原生 Windows 桌面客户端（Tauri v2 + 系统 Edge WebView2 薄原生壳），与 `clients/macos/` 共用唯一的前端真源 `web/`、`window.__ownwardDesktop` 桥接协议与后台静默原子更新契约（`docs/app-guidelines.md` / `docs/auto-update-design.md`）。

## 特性与架构

- **双模式合一一体包（~45 MB）**：
  - **本机模式（默认）**：内置 MIT 许可的 `bun.exe` 与干净的 `runtime.zip`，无需管理员权限开箱即跑本机 `Runner + daemon`（`http://127.0.0.1:4517`）；
  - **远程客户端模式**：可配置并一键切换到远端 Mac / Linux Ownward 主机（切远程时自动停掉本机双进程零空转；API Token 安全存入 Windows 凭据管理器 `CredWriteW`）。
- **三层目录物理隔离**：
  1. 程序目录：`%LOCALAPPDATA%\Programs\Ownward\`（`Ownward.exe`、`ownward-updater-helper.exe`、`bin\bun.exe`、`bin\own.cmd`、`resources\runtime.zip`，升级整体替换）；
  2. 配置与运行态目录：`%LOCALAPPDATA%\Ownward\`（`config.json`、`prompts\owner.md`、`data\`、`releases\<build>\`、`current.json`，升级保留且支持异常自动回滚）；
  3. 知识库目录：`%USERPROFILE%\Documents\ownward-vault\`（重装或卸载永不触碰）。
- **阿柴系统托盘与原生能力**：
  - 关闭窗口隐藏至系统托盘继续守护后台任务；托盘图标实时叠加阿柴状态点（待你处理 / 进行中 / 异常 / 空闲 / 离线）；
  - 用户态免管理员注册 `ownward://` 深链协议与开机自动启动（`HKCU\Software\Microsoft\Windows\CurrentVersion\Run` `--minimized`）；
  - 后台静默拉取 `https://whtis.github.io/ownward/windows.json`，预下载并校验 `Ownward-Windows-x64.zip` SHA-256，点亮侧栏 `UpdatePill`，通过脱离进程的 `%TEMP%\ownward-updater-helper.exe` 完成原子目录替换与失败回滚。

## 本地开发与构建

### 1. 纯逻辑单测（macOS / Linux / Windows 均可直接运行）

```bash
cargo test --manifest-path clients/windows/Cargo.toml --no-default-features
```

### 2. Windows 完整安装包构建（Windows 10/11 x64，需 Rust + Bun + Inno Setup 7）

```powershell
pwsh -File clients/windows/build.ps1 -Version 4.9.0 -BuildNumber 202612141
```

产出位于 `dist/`：
- `Ownward-Windows-x64-Setup.exe`（免管理员首装安装包）+ `.sha256`
- `Ownward-Windows-x64.zip`（客户端后台静默原子自更新包）+ `.sha256`

### 3. 代码签名（可选环境变量）

`build.ps1` 与 `.github/workflows/windows-release.yml` 已预留两类签名钩子：
- Azure Trusted Signing：`WINDOWS_AZURE_SIGN_DLIB` + `WINDOWS_AZURE_SIGN_METADATA`
- 标准 OV / EV PFX 证书：`WINDOWS_SIGN_CERT_PFX_BASE64` + `WINDOWS_SIGN_CERT_PASSWORD`（可选 `WINDOWS_SIGN_TIMESTAMP_URL`）
