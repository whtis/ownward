use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW_FLAG: u32 = 0x0800_0000;

/// Windows 三层物理隔离目录模型（复用 `desk` 已验证经验并适配 Ownward V4 多版本回滚）：
/// 1. `program_dir`: `%LOCALAPPDATA%\Programs\Ownward`（`Ownward.exe`、`bin\bun.exe`、`resources\runtime.zip`）
/// 2. `state_root`: `%LOCALAPPDATA%\Ownward`（`config.json`、`prompts\owner.md`、`data\`、`releases\<build>\`、`current.json`）
/// 3. `vault_default`: `%USERPROFILE%\Documents\ownward-vault`（升级/卸载永不触碰）
#[derive(Debug, Clone)]
pub struct WindowsPaths {
    pub program_dir: PathBuf,
    pub state_root: PathBuf,
    pub data_root: PathBuf,
    pub releases_dir: PathBuf,
    pub current_pointer_file: PathBuf,
    pub connection_file: PathBuf,
    pub updater_prefs_file: PathBuf,
    pub updates_cache_dir: PathBuf,
    pub home_dir: PathBuf,
}

impl WindowsPaths {
    pub fn resolve(exe_path: &Path) -> Self {
        let home_dir = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        let local_app_data = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir.join("AppData").join("Local"));
        let program_dir = exe_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| local_app_data.join("Programs").join("Ownward"));
        let state_root = std::env::var_os("OWNWARD_CONFIG_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| local_app_data.join("Ownward"));
        let data_root = std::env::var_os("OWNWARD_DATA_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| state_root.join("data"));
        let releases_dir = state_root.join("releases");
        let current_pointer_file = state_root.join("current.json");
        let connection_file = state_root.join("desktop-connection.json");
        let updater_prefs_file = state_root.join("desktop-updater.json");
        let updates_cache_dir = state_root.join("cache").join("updates");

        Self {
            program_dir,
            state_root,
            data_root,
            releases_dir,
            current_pointer_file,
            connection_file,
            updater_prefs_file,
            updates_cache_dir,
            home_dir,
        }
    }

    pub fn bundled_bun_exe(&self) -> PathBuf {
        let p = self.program_dir.join("bin").join("bun.exe");
        if p.is_file() {
            return p;
        }
        let alt = self.program_dir.join("runtime").join("bun.exe");
        if alt.is_file() {
            return alt;
        }
        PathBuf::from("bun")
    }

    pub fn bundled_runtime_zip(&self) -> PathBuf {
        let direct = self.program_dir.join("resources").join("runtime.zip");
        if direct.is_file() {
            return direct;
        }
        self.program_dir.join("runtime.zip")
    }

    pub fn update_receipt_file(&self) -> PathBuf {
        self.updates_cache_dir.join("last-apply.json")
    }

    pub fn swap_lock_file(&self) -> PathBuf {
        self.updates_cache_dir.join("applying.lock")
    }

    pub fn swap_relaunch_marker_file(&self) -> PathBuf {
        self.updates_cache_dir.join("relaunch-requested")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentReleasePointer {
    pub build: u64,
    pub version: String,
    pub release_dir: String,
    pub previous_build: Option<u64>,
    pub previous_release_dir: Option<String>,
}

impl CurrentReleasePointer {
    pub fn load(path: &Path) -> Option<Self> {
        fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        // UTF-8 无 BOM 落盘，严守 Bun JSON.parse 兼容铁律
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, json.as_bytes()).map_err(|e| e.to_string())?;
        fs::rename(&tmp, path).map_err(|e| e.to_string())
    }
}

pub fn should_upgrade_runtime(bundled_build: u64, current: Option<&CurrentReleasePointer>) -> bool {
    if bundled_build == 0 {
        return current.is_none();
    }
    match current {
        None => true,
        Some(ptr) => bundled_build > ptr.build || !Path::new(&ptr.release_dir).join("src").join("daemon.ts").is_file(),
    }
}

/// 解析 `health.ts --quiesce` 输出的 `activeRuns` 数量（兼容数组 `string[]` 与数值 `u64`），用于安全排空升级
pub fn parse_quiesce_active_runs(stdout: &str) -> Option<u64> {
    let val: serde_json::Value = serde_json::from_str(stdout.trim()).ok()?;
    let runs = val.get("activeRuns")?;
    if let Some(arr) = runs.as_array() {
        return Some(arr.len() as u64);
    }
    runs.as_u64()
}

/// 指数退避与 60s 连续崩溃熔断器（防止配置损坏时无限拉起占满 CPU）
#[derive(Debug)]
pub struct RestartBackoff {
    failures: VecDeque<Instant>,
    window: Duration,
    max_failures: usize,
}

impl RestartBackoff {
    pub fn new(window: Duration, max_failures: usize) -> Self {
        Self {
            failures: VecDeque::new(),
            window,
            max_failures,
        }
    }

    pub fn record_failure(&mut self, now: Instant) -> Result<Duration, String> {
        while let Some(&front) = self.failures.front() {
            if now.duration_since(front) > self.window {
                self.failures.pop_front();
            } else {
                break;
            }
        }
        self.failures.push_back(now);
        if self.failures.len() > self.max_failures {
            return Err(format!(
                "{} 秒内连续异常退出超过 {} 次，已暂停自动拉起，请检查日志",
                self.window.as_secs(),
                self.max_failures
            ));
        }
        let delay = match self.failures.len() {
            1 => Duration::from_secs(1),
            2 => Duration::from_secs(2),
            _ => Duration::from_secs(5),
        };
        Ok(delay)
    }

    pub fn reset(&mut self) {
        self.failures.clear();
    }
}

pub fn extract_runtime_zip(zip_path: &Path, dest_dir: &Path) -> Result<(), String> {
    if dest_dir.exists() {
        fs::remove_dir_all(dest_dir).map_err(|e| format!("清理旧 release 目录失败: {e}"))?;
    }
    fs::create_dir_all(dest_dir).map_err(|e| format!("创建 release 目录失败: {e}"))?;
    let file = File::open(zip_path).map_err(|e| format!("打开 runtime.zip 失败: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("解析 runtime.zip 失败: {e}"))?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().replace('\\', "/");
        let rel = Path::new(&name);
        if rel.is_absolute()
            || rel.components().any(|c| {
                matches!(
                    c,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            return Err(format!("runtime.zip 含非法路径: {name}"));
        }
        let out = dest_dir.join(rel);
        if entry.is_dir() || name.ends_with('/') {
            fs::create_dir_all(&out).map_err(|e| e.to_string())?;
        } else {
            if let Some(p) = out.parent() {
                fs::create_dir_all(p).map_err(|e| e.to_string())?;
            }
            let mut f = File::create(&out).map_err(|e| e.to_string())?;
            io::copy(&mut entry, &mut f).map_err(|e| e.to_string())?;
        }
    }
    if !dest_dir.join("src").join("daemon.ts").is_file() {
        return Err("runtime.zip 缺少 src/daemon.ts".to_string());
    }
    Ok(())
}

pub fn read_configured_port(state_root: &Path) -> u16 {
    let cfg_path = state_root.join("config.json");
    fs::read_to_string(cfg_path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.get("dashboard")?.get("port")?.as_u64())
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p > 0)
        .unwrap_or(4517)
}

fn configure_hidden_command(cmd: &mut Command, paths: &WindowsPaths, release_dir: &Path, build_id: &str) {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW_FLAG);

    let bin_dir = paths.program_dir.join("bin");
    let current_path = std::env::var("PATH").unwrap_or_default();
    let merged_path = if bin_dir.is_dir() {
        format!("{};{}", bin_dir.display(), current_path)
    } else {
        current_path
    };

    cmd.current_dir(release_dir)
        .env("HOME", &paths.home_dir)
        .env("USERPROFILE", &paths.home_dir)
        .env("OWNWARD_SOURCE_ROOT", release_dir)
        .env("OWNWARD_CONFIG_ROOT", &paths.state_root)
        .env("OWNWARD_DATA_ROOT", &paths.data_root)
        .env("OWNWARD_BUILD_IDENTITY", build_id)
        .env("OWNWARD_BUN", paths.bundled_bun_exe())
        .env("PATH", merged_path)
        .stdin(Stdio::null());
}

/// 本机 `Runner` + `daemon` 双进程独立守护器（替代 macOS `launchd`）
pub struct LocalServiceSupervisor {
    pub paths: WindowsPaths,
    runner_child: Option<Child>,
    daemon_child: Option<Child>,
    daemon_backoff: RestartBackoff,
    runner_backoff: RestartBackoff,
    suspended: bool,
    pub last_error: Option<String>,
}

impl LocalServiceSupervisor {
    pub fn new(paths: WindowsPaths) -> Self {
        Self {
            paths,
            runner_child: None,
            daemon_child: None,
            daemon_backoff: RestartBackoff::new(Duration::from_secs(60), 5),
            runner_backoff: RestartBackoff::new(Duration::from_secs(60), 5),
            suspended: false,
            last_error: None,
        }
    }

    pub fn install_kind(&self) -> &'static str {
        if self.paths.bundled_runtime_zip().is_file() {
            "bundled"
        } else {
            "source"
        }
    }

    pub fn ensure_bootstrap_config(&self, release_dir: &Path) -> Result<(), String> {
        fs::create_dir_all(&self.paths.state_root).map_err(|e| e.to_string())?;
        fs::create_dir_all(self.paths.data_root.join("logs")).map_err(|e| e.to_string())?;
        fs::create_dir_all(self.paths.state_root.join("prompts")).map_err(|e| e.to_string())?;

        let cfg_file = self.paths.state_root.join("config.json");
        if !cfg_file.exists() {
            let def = release_dir.join("config.default.json");
            if def.is_file() {
                let raw = fs::read_to_string(&def).map_err(|e| e.to_string())?;
                fs::write(&cfg_file, raw.as_bytes()).map_err(|e| e.to_string())?;
            } else {
                fs::write(&cfg_file, b"{}\n").map_err(|e| e.to_string())?;
            }
        }
        let owner_md = self.paths.state_root.join("prompts").join("owner.md");
        if !owner_md.exists() {
            let prompt_example = release_dir.join("prompts").join("owner.example.md");
            let fallback_example = release_dir.join("examples").join("owner.example.md");
            let example = if prompt_example.is_file() {
                prompt_example
            } else {
                fallback_example
            };
            if example.is_file() {
                if let Ok(raw) = fs::read_to_string(&example) {
                    let _ = fs::write(&owner_md, raw.as_bytes());
                }
            }
        }

        let bootstrap_ts = release_dir.join("scripts").join("config-bootstrap.ts");
        if bootstrap_ts.is_file() {
            let mut cmd = Command::new(self.paths.bundled_bun_exe());
            configure_hidden_command(&mut cmd, &self.paths, release_dir, "bootstrap");
            let status = cmd
                .arg(&bootstrap_ts)
                .arg(&cfg_file)
                .arg(release_dir)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map_err(|e| format!("执行 config-bootstrap 失败: {e}"))?;
            if !status.success() {
                return Err("初始化 config.json 默认配置失败".to_string());
            }
        }
        Ok(())
    }

    fn try_quiesce_runner(&self, release_dir: &Path, wait_timeout: Duration) {
        let health_ts = release_dir.join("src").join("runner").join("health.ts");
        if !health_ts.is_file() {
            return;
        }
        let deadline = Instant::now() + wait_timeout;
        loop {
            let mut cmd = Command::new(self.paths.bundled_bun_exe());
            configure_hidden_command(&mut cmd, &self.paths, release_dir, "quiesce");
            let out = cmd
                .arg(&health_ts)
                .arg("--quiesce")
                .output();
            match out {
                Ok(o) if o.status.success() => {
                    let text = String::from_utf8_lossy(&o.stdout);
                    if parse_quiesce_active_runs(&text).unwrap_or(0) == 0 {
                        break;
                    }
                }
                _ => break,
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
    }

    pub fn ensure_release_unpacked(&mut self, version: &str, build: u64) -> Result<(PathBuf, String), String> {
        if let Ok(src_override) = std::env::var("OWNWARD_SOURCE_ROOT") {
            let p = PathBuf::from(src_override);
            if p.join("src").join("daemon.ts").is_file() {
                self.ensure_bootstrap_config(&p)?;
                return Ok((p, format!("{version}-source")));
            }
        }

        let current = CurrentReleasePointer::load(&self.paths.current_pointer_file);
        let runtime_zip = self.paths.bundled_runtime_zip();
        if runtime_zip.is_file() && should_upgrade_runtime(build, current.as_ref()) {
            if let Some(ref prev) = current {
                self.try_quiesce_runner(Path::new(&prev.release_dir), Duration::from_secs(15));
            }
            self.stop_all(Duration::from_secs(10));

            let tag = if build > 0 {
                build.to_string()
            } else {
                version.to_string()
            };
            let target_release = self.paths.releases_dir.join(&tag);
            extract_runtime_zip(&runtime_zip, &target_release)?;
            self.ensure_bootstrap_config(&target_release)?;

            let next_ptr = CurrentReleasePointer {
                build,
                version: version.to_string(),
                release_dir: target_release.to_string_lossy().to_string(),
                previous_build: current.as_ref().map(|c| c.build),
                previous_release_dir: current.as_ref().map(|c| c.release_dir.clone()),
            };
            next_ptr.save(&self.paths.current_pointer_file)?;
            return Ok((target_release, format!("{version}+{build}")));
        }

        if let Some(ptr) = current {
            let dir = PathBuf::from(&ptr.release_dir);
            if dir.join("src").join("daemon.ts").is_file() {
                self.ensure_bootstrap_config(&dir)?;
                return Ok((dir, format!("{}+{}", ptr.version, ptr.build)));
            }
        }

        Err("未找到可用的 Ownward 运行时（runtime.zip 或 OWNWARD_SOURCE_ROOT）".to_string())
    }

    fn spawn_service_process(
        &self,
        release_dir: &Path,
        build_id: &str,
        entry_rel: &str,
        log_name: &str,
    ) -> Result<Child, String> {
        let log_dir = self.paths.data_root.join("logs");
        fs::create_dir_all(&log_dir).map_err(|e| e.to_string())?;
        let stdout_log = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_dir.join(log_name))
            .map_err(|e| format!("打开日志 {log_name} 失败: {e}"))?;
        let stderr_log = stdout_log
            .try_clone()
            .map_err(|e| format!("复制日志句柄失败: {e}"))?;

        let mut cmd = Command::new(self.paths.bundled_bun_exe());
        configure_hidden_command(&mut cmd, &self.paths, release_dir, build_id);
        cmd.arg(release_dir.join(entry_rel))
            .stdout(Stdio::from(stdout_log))
            .stderr(Stdio::from(stderr_log));
        cmd.spawn()
            .map_err(|e| format!("启动 {entry_rel} 失败: {e}"))
    }

    /// 确认本机 API 来自本次实际启动且仍存活的 daemon。
    pub fn live_daemon_pid(&mut self) -> Option<u32> {
        let child = self.daemon_child.as_mut()?;
        if child.try_wait().ok()?.is_some() {
            return None;
        }
        Some(child.id())
    }

    pub fn ensure_started(&mut self, version: &str, build: u64) -> Result<u16, String> {
        if self.suspended {
            return Err("服务守护器正在退出或更新".to_string());
        }
        let (release_dir, build_id) = self.ensure_release_unpacked(version, build)?;
        let port = read_configured_port(&self.paths.state_root);

        if let Some(ref mut child) = self.runner_child {
            if let Ok(Some(_)) = child.try_wait() {
                self.runner_child = None;
                let delay = self.runner_backoff.record_failure(Instant::now())?;
                std::thread::sleep(delay);
            }
        }
        if self.runner_child.is_none() {
            let child = self.spawn_service_process(
                &release_dir,
                &build_id,
                "src/runner/entry.ts",
                "runner-v4.log",
            )?;
            self.runner_child = Some(child);
        }

        if let Some(ref mut child) = self.daemon_child {
            if let Ok(Some(_)) = child.try_wait() {
                self.daemon_child = None;
                let delay = self.daemon_backoff.record_failure(Instant::now())?;
                std::thread::sleep(delay);
            }
        }
        if self.daemon_child.is_none() {
            let child =
                self.spawn_service_process(&release_dir, &build_id, "src/daemon.ts", "daemon-v4.log")?;
            self.daemon_child = Some(child);
        }

        self.last_error = None;
        Ok(port)
    }

    /// 新版本升级后健康检查失败时，自动回退至 `previous_release_dir`
    pub fn rollback_if_available(&mut self) -> Result<bool, String> {
        let Some(curr) = CurrentReleasePointer::load(&self.paths.current_pointer_file) else {
            return Ok(false);
        };
        let (Some(prev_build), Some(prev_dir)) = (curr.previous_build, curr.previous_release_dir)
        else {
            return Ok(false);
        };
        if !Path::new(&prev_dir).join("src").join("daemon.ts").is_file() {
            return Ok(false);
        }
        self.stop_all(Duration::from_secs(5));
        let rolled = CurrentReleasePointer {
            build: prev_build,
            version: curr.version,
            release_dir: prev_dir,
            previous_build: None,
            previous_release_dir: None,
        };
        rolled.save(&self.paths.current_pointer_file)?;
        self.daemon_backoff.reset();
        self.runner_backoff.reset();
        Ok(true)
    }

    pub fn suspend_for_swap(&mut self, drain_timeout: Duration) {
        self.suspended = true;
        self.stop_all(drain_timeout);
    }

    pub fn resume_after_swap(&mut self) {
        self.suspended = false;
    }

    pub fn is_suspended(&self) -> bool {
        self.suspended
    }

    pub fn shutdown_permanently(&mut self, drain_timeout: Duration) {
        self.suspended = true;
        self.stop_all(drain_timeout);
    }

    pub fn stop_all(&mut self, drain_timeout: Duration) {
        if let Some(ptr) = CurrentReleasePointer::load(&self.paths.current_pointer_file) {
            let dir = PathBuf::from(ptr.release_dir);
            if dir.is_dir() {
                self.try_quiesce_runner(&dir, drain_timeout);
            }
        }
        if let Some(mut daemon) = self.daemon_child.take() {
            terminate_child_tree(&mut daemon);
        }
        if let Some(mut runner) = self.runner_child.take() {
            terminate_child_tree(&mut runner);
        }
        // 清理安装目录内残留的未追踪 bun.exe，防止旧实例句柄锁死安装目录或抢占 4517 端口
        crate::updater::terminate_processes_in_dir(&self.paths.program_dir, &["bun.exe"]);
    }
}

fn terminate_child_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let pid = child.id();
        let mut cmd = Command::new("taskkill.exe");
        cmd.creation_flags(CREATE_NO_WINDOW_FLAG)
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = cmd.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Windows 登录自启（`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`，免管理员、零黑框）
pub fn is_autostart_enabled() -> bool {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok(run_key) = hkcu.open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run") {
            let val: Result<String, _> = run_key.get_value("Ownward");
            return val.map(|s| !s.trim().is_empty()).unwrap_or(false);
        }
        false
    }
    #[cfg(not(windows))]
    {
        false
    }
}

pub fn set_autostart_enabled(exe_path: &Path, enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (run_key, _) = hkcu
            .create_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run")
            .map_err(|e| format!("打开注册表自启项失败: {e}"))?;
        if enabled {
            let cmd = format!("\"{}\" --minimized", exe_path.display());
            run_key
                .set_value("Ownward", &cmd)
                .map_err(|e| format!("写入开机自启失败: {e}"))?;
        } else {
            let _ = run_key.delete_value("Ownward");
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (exe_path, enabled);
        Ok(())
    }
}

/// 免管理员注册用户态 `ownward://` URL Scheme（`HKCU\Software\Classes\ownward`）
pub fn register_url_scheme_hkcu(exe_path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (proto_key, _) = hkcu
            .create_subkey("Software\\Classes\\ownward")
            .map_err(|e| e.to_string())?;
        proto_key
            .set_value("", &"URL:Ownward Protocol")
            .map_err(|e| e.to_string())?;
        proto_key
            .set_value("URL Protocol", &"")
            .map_err(|e| e.to_string())?;
        let (icon_key, _) = proto_key.create_subkey("DefaultIcon").map_err(|e| e.to_string())?;
        icon_key
            .set_value("", &format!("\"{}\",0", exe_path.display()))
            .map_err(|e| e.to_string())?;
        let (cmd_key, _) = proto_key
            .create_subkey("shell\\open\\command")
            .map_err(|e| e.to_string())?;
        cmd_key
            .set_value("", &format!("\"{}\" \"%1\"", exe_path.display()))
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = exe_path;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_trips_circuit_breaker_after_five_crashes_in_window() {
        let mut backoff = RestartBackoff::new(Duration::from_secs(60), 5);
        let t0 = Instant::now();
        assert_eq!(backoff.record_failure(t0).unwrap(), Duration::from_secs(1));
        assert_eq!(
            backoff.record_failure(t0 + Duration::from_secs(2)).unwrap(),
            Duration::from_secs(2)
        );
        assert_eq!(
            backoff.record_failure(t0 + Duration::from_secs(5)).unwrap(),
            Duration::from_secs(5)
        );
        assert!(backoff.record_failure(t0 + Duration::from_secs(10)).is_ok());
        assert!(backoff.record_failure(t0 + Duration::from_secs(15)).is_ok());
        assert!(backoff.record_failure(t0 + Duration::from_secs(20)).is_err());
    }

    #[test]
    fn parses_quiesce_active_runs_and_upgrade_condition() {
        assert_eq!(
            parse_quiesce_active_runs(r#"{"ok":true,"draining":true,"activeRuns":["run-1","run-2"]}"#),
            Some(2)
        );
        assert_eq!(
            parse_quiesce_active_runs(r#"{"ok":true,"draining":true,"activeRuns":[]}"#),
            Some(0)
        );
        assert_eq!(
            parse_quiesce_active_runs(r#"{"ok":true,"quiescing":true,"activeRuns":2}"#),
            Some(2)
        );
        assert_eq!(
            parse_quiesce_active_runs(r#"{"ok":true,"quiescing":true,"activeRuns":0}"#),
            Some(0)
        );
        assert!(should_upgrade_runtime(202612201, None));
    }

    #[test]
    fn suspend_and_resume_guard_blocks_and_recovers_supervisor() {
        let tmp = std::env::temp_dir().join(format!("ownward-win-sup-stop-{}", std::process::id()));
        let paths = WindowsPaths {
            program_dir: tmp.join("Programs").join("Ownward"),
            state_root: tmp.join("State"),
            data_root: tmp.join("State").join("data"),
            releases_dir: tmp.join("State").join("releases"),
            current_pointer_file: tmp.join("State").join("current.json"),
            connection_file: tmp.join("State").join("desktop-connection.json"),
            updater_prefs_file: tmp.join("State").join("desktop-updater.json"),
            updates_cache_dir: tmp.join("State").join("cache").join("updates"),
            home_dir: tmp.clone(),
        };
        let mut sup = LocalServiceSupervisor::new(paths);
        assert!(!sup.is_suspended());
        sup.suspend_for_swap(Duration::from_millis(50));
        assert!(sup.is_suspended());
        let err = sup.ensure_started("4.12.0", 202612261).unwrap_err();
        assert!(err.contains("退出或更新"));
        sup.resume_after_swap();
        assert!(!sup.is_suspended());
    }
}
