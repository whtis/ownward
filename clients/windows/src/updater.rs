use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
#[cfg(not(windows))]
use std::process::Command;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const DEFAULT_WINDOWS_FEED_URL: &str = "https://whtis.github.io/ownward/windows.json";
pub const DEFAULT_RELEASES_PAGE: &str = "https://github.com/whtis/ownward/releases";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRelease {
    pub version_name: String,
    pub build: u64,
    #[serde(default)]
    pub notes: String,
    pub download_url: String,
    #[serde(default = "default_release_url")]
    pub release_url: String,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub update_url: String,
    #[serde(default)]
    pub update_sha256: String,
    #[serde(default)]
    pub update_size_bytes: u64,
    #[serde(default)]
    pub published_at: String,
    #[serde(default = "default_arch")]
    pub arch: String,
    #[serde(default = "default_min_windows")]
    pub min_windows: String,
    #[serde(default)]
    pub force_update: bool,
    #[serde(default)]
    pub min_required_build: u64,
}

fn default_release_url() -> String {
    DEFAULT_RELEASES_PAGE.to_string()
}

fn default_arch() -> String {
    "x64".to_string()
}

fn default_min_windows() -> String {
    "10.0.19041".to_string()
}

impl DesktopRelease {
    pub fn parse_json(raw: &str) -> Option<Self> {
        let val: serde_json::Value = serde_json::from_str(raw).ok()?;
        let obj = val.as_object()?;
        if let Some(false) = obj.get("ok").and_then(|v| v.as_bool()) {
            return None;
        }
        let version_name = obj
            .get("versionName")
            .and_then(|v| v.as_str())?
            .trim()
            .to_string();
        let download_url = obj
            .get("downloadUrl")
            .and_then(|v| v.as_str())?
            .trim()
            .to_string();
        if version_name.is_empty() || download_url.is_empty() {
            return None;
        }
        let int_field = |keys: &[&str]| -> u64 {
            for k in keys {
                if let Some(v) = obj.get(*k) {
                    if let Some(n) = v.as_u64() {
                        return n;
                    }
                    if let Some(s) = v.as_str() {
                        if let Ok(n) = s.trim().parse::<u64>() {
                            return n;
                        }
                    }
                }
            }
            0
        };
        let str_field = |key: &str, fallback: &str| -> String {
            obj.get(key)
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| fallback.to_string())
        };
        let force_update = obj
            .get("forceUpdate")
            .or_else(|| obj.get("force_update"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        Some(Self {
            version_name,
            build: int_field(&["build", "versionCode"]),
            notes: str_field("notes", ""),
            download_url,
            release_url: str_field("releaseUrl", DEFAULT_RELEASES_PAGE),
            sha256: str_field("sha256", "").to_ascii_lowercase(),
            update_url: str_field("updateUrl", ""),
            update_sha256: str_field("updateSha256", "").to_ascii_lowercase(),
            update_size_bytes: int_field(&["updateSizeBytes", "sizeBytes"]),
            published_at: str_field("publishedAt", ""),
            arch: str_field("arch", "x64"),
            min_windows: str_field("minWindows", "10.0.19041"),
            force_update,
            min_required_build: int_field(&["minRequiredBuild", "min_required_build"]),
        })
    }

    pub fn is_mandatory(&self, local_build: u64) -> bool {
        if self.force_update {
            return true;
        }
        self.min_required_build > 0 && local_build > 0 && local_build < self.min_required_build
    }

    pub fn supports_silent_zip_update(&self, feed_url: &str) -> bool {
        !self.update_url.is_empty()
            && self.update_sha256.len() == 64
            && is_trusted_download_url(&self.update_url, feed_url)
    }
}

pub fn compare_semver(lhs: &str, rhs: &str) -> i32 {
    fn core_parts(s: &str) -> Vec<u64> {
        let core = s.split('-').next().unwrap_or(s);
        core.split('.')
            .map(|p| p.trim().parse::<u64>().unwrap_or(0))
            .collect()
    }
    let a = core_parts(lhs);
    let b = core_parts(rhs);
    let len = a.len().max(b.len());
    for i in 0..len {
        let av = a.get(i).copied().unwrap_or(0);
        let bv = b.get(i).copied().unwrap_or(0);
        if av != bv {
            return if av < bv { -1 } else { 1 };
        }
    }
    let a_pre = lhs.contains('-');
    let b_pre = rhs.contains('-');
    if a_pre != b_pre {
        return if a_pre { -1 } else { 1 };
    }
    0
}

pub fn has_update(local_build: u64, local_version: &str, remote: &DesktopRelease) -> bool {
    if local_build > 0 && remote.build > 0 {
        return remote.build > local_build;
    }
    if !local_version.is_empty() && local_version != "dev" && local_version != "unknown" {
        return compare_semver(&remote.version_name, local_version) > 0;
    }
    false
}

fn split_origin_and_path(url: &str) -> Option<(String, String, String)> {
    let trimmed = url.trim();
    let (scheme, rest) = trimmed.split_once("://")?;
    let scheme_lc = scheme.to_ascii_lowercase();
    if scheme_lc != "https" && scheme_lc != "http" {
        return None;
    }
    let (authority, path_rest) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    Some((scheme_lc, authority.to_ascii_lowercase(), path_rest.to_string()))
}

pub fn is_trusted_download_url(download_url: &str, feed_url: &str) -> bool {
    let Some((scheme, authority, path)) = split_origin_and_path(download_url) else {
        return false;
    };
    if scheme == "https"
        && authority == "github.com"
        && path.starts_with("/whtis/ownward/releases/download/")
    {
        return true;
    }
    if feed_url.trim() != DEFAULT_WINDOWS_FEED_URL {
        if let Some((f_scheme, f_auth, _)) = split_origin_and_path(feed_url) {
            return scheme == f_scheme && authority == f_auth;
        }
    }
    false
}

pub fn sha256_hex_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// 安全解压更新 ZIP：严格拦截 `..` / 盘符根等 Zip-Slip 越界条目，并校验包内必须含 `Ownward.exe`
pub fn extract_update_zip_safely(zip_file: &Path, stage_dir: &Path) -> Result<(), String> {
    if stage_dir.exists() {
        fs::remove_dir_all(stage_dir).map_err(|e| format!("清理旧 stage 失败: {e}"))?;
    }
    fs::create_dir_all(stage_dir).map_err(|e| format!("创建 stage 目录失败: {e}"))?;

    let reader = File::open(zip_file).map_err(|e| format!("打开更新压缩包失败: {e}"))?;
    let mut archive = zip::ZipArchive::new(reader).map_err(|e| format!("ZIP 格式损坏: {e}"))?;

    for idx in 0..archive.len() {
        let mut entry = archive
            .by_index(idx)
            .map_err(|e| format!("读取 ZIP 条目失败: {e}"))?;
        let raw_name = entry.name().replace('\\', "/");
        let rel = Path::new(&raw_name);
        if rel.is_absolute()
            || rel.components().any(|c| {
                matches!(
                    c,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            return Err(format!("拒绝越界 ZIP 条目: {raw_name}"));
        }
        let out_path = stage_dir.join(rel);
        if entry.is_dir() || raw_name.ends_with('/') {
            fs::create_dir_all(&out_path).map_err(|e| format!("创建解压目录失败: {e}"))?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("创建父目录失败: {e}"))?;
            }
            let mut out_file =
                File::create(&out_path).map_err(|e| format!("写入解压文件失败: {e}"))?;
            io::copy(&mut entry, &mut out_file).map_err(|e| format!("解压写入失败: {e}"))?;
        }
    }

    // 兼容顶层包一层单目录或平铺两种 ZIP 结构
    if !stage_dir.join("Ownward.exe").is_file() {
        let mut subdirs: Vec<PathBuf> = fs::read_dir(stage_dir)
            .map_err(|e| e.to_string())?
            .filter_map(|e| e.ok().map(|x| x.path()))
            .filter(|p| p.is_dir())
            .collect();
        if subdirs.len() == 1 && subdirs[0].join("Ownward.exe").is_file() {
            let nested = subdirs.remove(0);
            let flattened = stage_dir.with_extension("flat");
            if flattened.exists() {
                let _ = fs::remove_dir_all(&flattened);
            }
            fs::rename(&nested, &flattened).map_err(|e| format!("展平更新目录失败: {e}"))?;
            fs::remove_dir_all(stage_dir).map_err(|e| format!("清理嵌套临时目录失败: {e}"))?;
            fs::rename(&flattened, stage_dir).map_err(|e| format!("归位更新目录失败: {e}"))?;
        }
    }

    if !stage_dir.join("Ownward.exe").is_file() {
        return Err("更新包校验失败：缺少主程序 Ownward.exe".to_string());
    }
    Ok(())
}

/// 读取更新目录中的 `BUILD-INFO.json` 构建号（用于自检包版本与预期一致，防止错包导致循环提示升级）
pub fn read_build_info_build(dir: &Path) -> Option<u64> {
    let raw = fs::read_to_string(dir.join("BUILD-INFO.json")).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let b = val.get("build")?;
    if let Some(n) = b.as_u64() {
        return (n > 0).then_some(n);
    }
    if let Some(s) = b.as_str() {
        if let Ok(n) = s.trim().parse::<u64>() {
            return (n > 0).then_some(n);
        }
    }
    None
}

/// 校验解压后的更新目录完整性与构建号单调性（对齐 macOS `validateStagedApp`）
pub fn validate_staged_release(
    stage_dir: &Path,
    expected_build: u64,
    local_build: u64,
    require_full_bundle: bool,
) -> Result<(), String> {
    if !stage_dir.join("Ownward.exe").is_file() {
        return Err("更新包校验失败：缺少主程序 Ownward.exe".to_string());
    }
    if require_full_bundle {
        for rel in [
            "ownward-updater-helper.exe",
            "bin/bun.exe",
            "resources/runtime.zip",
        ] {
            if !stage_dir.join(rel).is_file() {
                return Err(format!("更新包校验失败：缺少必需文件 {rel}"));
            }
        }
    }
    if stage_dir.join("BUILD-INFO.json").is_file() {
        let Some(staged_build) = read_build_info_build(stage_dir) else {
            return Err("更新包校验失败：BUILD-INFO.json 格式无效".to_string());
        };
        if expected_build > 0 && staged_build != expected_build {
            return Err(format!(
                "更新包构建号不匹配（预期 {expected_build}，实际 {staged_build}）"
            ));
        }
        if local_build > 0 && staged_build <= local_build {
            return Err(format!(
                "更新包构建号（{staged_build}）不高于当前版本（{local_build}）"
            ));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageReceipt {
    pub build: u64,
    pub version: String,
    pub update_sha256: String,
}

fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let json = serde_json::to_string_pretty(value).map_err(|e| format!("序列化失败: {e}"))?;
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    fs::write(&tmp, json.as_bytes()).map_err(|e| format!("写入临时文件失败: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("原子落盘失败: {e}")
    })
}

pub fn write_stage_receipt(build_dir: &Path, release: &DesktopRelease) -> Result<(), String> {
    let receipt = StageReceipt {
        build: release.build,
        version: release.version_name.clone(),
        update_sha256: release.update_sha256.to_ascii_lowercase(),
    };
    atomic_write_json(&build_dir.join("stage-meta.json"), &receipt)
}

pub fn is_cached_stage_valid(
    build_dir: &Path,
    release: &DesktopRelease,
    local_build: u64,
    require_full_bundle: bool,
) -> bool {
    let Ok(raw) = fs::read_to_string(build_dir.join("stage-meta.json")) else {
        return false;
    };
    let Ok(receipt) = serde_json::from_str::<StageReceipt>(&raw) else {
        return false;
    };
    if receipt.build != release.build
        || receipt.version != release.version_name
        || !receipt
            .update_sha256
            .eq_ignore_ascii_case(&release.update_sha256)
    {
        return false;
    }
    validate_staged_release(
        &build_dir.join("stage"),
        release.build,
        local_build,
        require_full_bundle,
    )
    .is_ok()
}

/// 跨进程更新回执：由 `Ownward.exe` 发起替换前写 `pending`，`ownward-updater-helper.exe` 结束后更新为 `succeeded` / `failed`。
/// 下次启动时据此向界面透出真实失败原因，彻底杜绝静默回滚造成的无限重复提示升级。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateApplyReceipt {
    pub status: String,
    pub from_build: u64,
    pub target_build: u64,
    #[serde(default)]
    pub target_version: String,
    #[serde(default)]
    pub helper_pid: u32,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub updated_at: u64,
}

impl UpdateApplyReceipt {
    pub fn load(path: &Path) -> Option<Self> {
        fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        atomic_write_json(path, self)
    }

    pub fn clear(path: &Path) {
        let _ = fs::remove_file(path);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwapLock {
    pub helper_pid: u32,
    pub target_build: u64,
    pub started_at: u64,
}

pub fn write_swap_lock_for_pid(path: &Path, helper_pid: u32, target_build: u64) -> Result<(), String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let lock = SwapLock {
        helper_pid,
        target_build,
        started_at: now,
    };
    atomic_write_json(path, &lock)
}

pub struct SwapLockGuard {
    path: PathBuf,
}

impl SwapLockGuard {
    /// 获取更新互斥锁：若已有其他存活助手进程持有锁则返回 `Err`，若为父进程预写给当前 PID 的锁则接管刷新。
    pub fn acquire(path: &Path, target_build: u64) -> Result<Self, String> {
        if let Some(other_pid) = is_active_swap_running(path) {
            return Err(format!("已有更新助手进程 (PID {other_pid}) 正在执行替换"));
        }
        write_swap_lock_for_pid(path, std::process::id(), target_build)?;
        Ok(Self {
            path: path.to_path_buf(),
        })
    }
}

impl Drop for SwapLockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// 若脱离进程更新助手当前正在运行，返回其存活 PID；否则清理陈旧锁文件并返回 `None`。
pub fn is_active_swap_running(lock_file: &Path) -> Option<u32> {
    let raw = fs::read_to_string(lock_file).ok()?;
    let lock: SwapLock = serde_json::from_str(&raw).ok()?;
    if lock.helper_pid != 0 && lock.helper_pid != std::process::id() && is_pid_alive(lock.helper_pid)
    {
        return Some(lock.helper_pid);
    }
    let _ = fs::remove_file(lock_file);
    None
}

pub fn request_swap_relaunch(marker_file: &Path) {
    if let Some(parent) = marker_file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(marker_file, b"relaunch\n");
}

pub fn consume_swap_relaunch_request(marker_file: &Path) -> bool {
    if marker_file.is_file() {
        let _ = fs::remove_file(marker_file);
        return true;
    }
    false
}

/// 严格判断可执行文件全路径是否落在目标安装目录内（规避 `Ownward` 误匹配 `Ownward2`，兼容 `\\?\` 与大小写）。
pub fn is_exe_path_within_dir(exe_path: &str, dir: &Path) -> bool {
    fn normalize_win_path(raw: &str) -> String {
        let trimmed = raw.trim();
        let stripped = trimmed
            .strip_prefix(r"\\?\UNC\")
            .map(|rest| format!(r"\\{rest}"))
            .or_else(|| trimmed.strip_prefix(r"\\?\").map(|s| s.to_string()))
            .unwrap_or_else(|| trimmed.to_string());
        stripped
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase()
    }
    let exe_norm = normalize_win_path(exe_path);
    let dir_norm = normalize_win_path(&dir.to_string_lossy());
    if exe_norm.is_empty() || dir_norm.is_empty() {
        return false;
    }
    let prefix = format!("{dir_norm}\\");
    exe_norm.starts_with(&prefix)
}

/// 仅终止可执行映像严格位于 `target_dir` 内的指定进程（纯 Win32 API，零 PowerShell 依赖，不误伤其他目录的 Bun/进程）。
#[cfg(windows)]
pub fn terminate_processes_in_dir(target_dir: &Path, allowed_exe_names: &[&str]) -> usize {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
        PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        PROCESS_TERMINATE,
    };

    let current_pid = std::process::id();
    let canon_dir = fs::canonicalize(target_dir).ok();
    let mut terminated = 0usize;

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
            return 0;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut buf = vec![0u16; 32768];

        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                let pid = entry.th32ProcessID;
                if pid != 0 && pid != current_pid {
                    let exe_len = entry
                        .szExeFile
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.szExeFile.len());
                    let exe_name = String::from_utf16_lossy(&entry.szExeFile[..exe_len])
                        .to_ascii_lowercase();
                    let name_ok = allowed_exe_names.is_empty()
                        || allowed_exe_names
                            .iter()
                            .any(|n| exe_name == n.to_ascii_lowercase());
                    if name_ok {
                        let handle = OpenProcess(
                            PROCESS_QUERY_LIMITED_INFORMATION
                                | PROCESS_TERMINATE
                                | PROCESS_SYNCHRONIZE,
                            0,
                            pid,
                        );
                        if !handle.is_null() {
                            let mut len = buf.len() as u32;
                            if QueryFullProcessImageNameW(
                                handle,
                                PROCESS_NAME_WIN32,
                                buf.as_mut_ptr(),
                                &mut len,
                            ) != 0
                            {
                                let used = (len as usize).min(buf.len());
                                let full_path = String::from_utf16_lossy(&buf[..used]);
                                let matches_dir = is_exe_path_within_dir(&full_path, target_dir)
                                    || canon_dir
                                        .as_deref()
                                        .map(|c| is_exe_path_within_dir(&full_path, c))
                                        .unwrap_or(false);
                                if matches_dir && TerminateProcess(handle, 1) != 0 {
                                    let _ = WaitForSingleObject(handle, 3000);
                                    terminated += 1;
                                }
                            }
                            CloseHandle(handle);
                        }
                    }
                }
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
    }

    terminated
}

#[cfg(not(windows))]
pub fn terminate_processes_in_dir(target_dir: &Path, allowed_exe_names: &[&str]) -> usize {
    let _ = (target_dir, allowed_exe_names);
    0
}

pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let mut code: u32 = 0;
            let ok = GetExitCodeProcess(handle, &mut code);
            CloseHandle(handle);
            ok != 0 && code == (STILL_ACTIVE as u32)
        }
    }
    #[cfg(not(windows))]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建目录失败 ({}): {e}", dst.display()))?;
    let entries = fs::read_dir(src).map_err(|e| format!("读取目录失败 ({}): {e}", src.display()))?;
    for item in entries {
        let entry = item.map_err(|e| format!("遍历目录条目失败: {e}"))?;
        let ty = entry
            .file_type()
            .map_err(|e| format!("读取文件类型失败: {e}"))?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if ty.is_file() {
            fs::copy(&from, &to).map_err(|e| {
                format!(
                    "复制文件失败 ({} -> {}): {e}",
                    from.display(),
                    to.display()
                )
            })?;
        }
    }
    Ok(())
}

/// 保留 Inno Setup 生成的卸载程序（`unins000.exe` / `unins000.dat` / `unins000.msg`），
/// 确保经多次静默 `.zip` 自更新后，Windows「设置 → 已安装的应用 → 卸载」依然可用。
fn preserve_inno_uninstaller_files(backup_dir: &Path, target_dir: &Path) {
    let Ok(entries) = fs::read_dir(backup_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name_os = entry.file_name();
        let name_lc = name_os.to_string_lossy().to_ascii_lowercase();
        if !name_lc.starts_with("unins") {
            continue;
        }
        let dest = target_dir.join(&name_os);
        if dest.exists() {
            continue;
        }
        if fs::rename(&path, &dest).is_err() {
            let _ = fs::copy(&path, &dest);
        }
    }
}

/// 清理不高于当前已安装构建号的历史更新缓存，避免 `%LOCALAPPDATA%\Ownward\cache\updates` 累积旧包
pub fn cleanup_obsolete_update_caches(cache_root: &Path, current_build: u64) {
    if current_build == 0 || !cache_root.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(cache_root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if let Ok(b) = entry.file_name().to_string_lossy().trim().parse::<u64>() {
            if b > 0 && b <= current_build {
                let _ = fs::remove_dir_all(&path);
            }
        }
    }
}

fn collect_relative_files(root: &Path, current: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = fs::read_dir(current)
        .map_err(|e| format!("读取更新目录失败 ({}): {e}", current.display()))?;
    for item in entries {
        let entry = item.map_err(|e| format!("遍历更新目录失败: {e}"))?;
        let ty = entry
            .file_type()
            .map_err(|e| format!("读取文件类型失败: {e}"))?;
        let path = entry.path();
        if ty.is_dir() {
            collect_relative_files(root, &path, out)?;
        } else if ty.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| format!("计算相对路径失败: {e}"))?;
            out.push(rel.to_path_buf());
        }
    }
    Ok(())
}

fn cleanup_stale_swap_artifacts(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(".ownward-swap-backup.") {
            let _ = fs::remove_dir_all(&path);
        } else if name.starts_with(".ownward-new-") && name.ends_with(".tmp") {
            let _ = fs::remove_file(&path);
        } else if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            cleanup_stale_swap_artifacts(&path);
        }
    }
}

/// 事务式原位逐文件替换（回退路径）：
/// 当 Windows 资源管理器/终端工作目录/杀软句柄锁定 `target_dir` 本身导致整目录 `rename` 报 `os error 5/32`，
/// 或父目录不可写时，在 `target_dir` 内按文件备份并原子替换（绝不触碰 `unins*`），任一文件失败全量回滚且不破坏 `source_stage`。
pub fn perform_inplace_transactional_swap(
    target_dir: &Path,
    source_stage: &Path,
) -> Result<(), String> {
    let mut rel_files = Vec::new();
    collect_relative_files(source_stage, source_stage, &mut rel_files)?;
    // 优先替换最易被占用的主程序与内置 Bun，若仍被硬锁可快速失败回滚
    rel_files.sort_by(|a, b| {
        let priority = |p: &Path| -> u8 {
            let norm = p.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
            match norm.as_str() {
                "ownward.exe" => 0,
                "bin/bun.exe" => 1,
                "ownward-updater-helper.exe" => 2,
                _ => 3,
            }
        };
        priority(a).cmp(&priority(b)).then_with(|| a.cmp(b))
    });

    let pid = std::process::id();
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let backup_dir = target_dir.join(format!(".ownward-swap-backup.{pid}.{stamp}"));
    if backup_dir.exists() {
        let _ = fs::remove_dir_all(&backup_dir);
    }
    fs::create_dir_all(&backup_dir)
        .map_err(|e| format!("创建原位替换备份目录失败 ({}): {e}", backup_dir.display()))?;

    let mut applied: Vec<(PathBuf, bool)> = Vec::new();
    let rollback = |applied: &[(PathBuf, bool)], target_dir: &Path, backup_dir: &Path| {
        let mut all_restored = true;
        for (rel, existed) in applied.iter().rev() {
            let dst = target_dir.join(rel);
            let bak = backup_dir.join(rel);
            let _ = fs::remove_file(&dst);
            if *existed {
                let mut restored = false;
                for attempt in 0..5u64 {
                    if fs::rename(&bak, &dst).is_ok() {
                        restored = true;
                        break;
                    }
                    thread::sleep(Duration::from_millis(80 + attempt * 80));
                }
                if !restored {
                    all_restored = false;
                }
            }
        }
        if all_restored {
            let _ = fs::remove_dir_all(backup_dir);
        }
    };

    for (idx, rel) in rel_files.iter().enumerate() {
        let is_unins = rel
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase().starts_with("unins"))
            .unwrap_or(false);
        if is_unins {
            continue;
        }
        let src = source_stage.join(rel);
        let dst = target_dir.join(rel);
        let bak = backup_dir.join(rel);

        let dst_parent = dst
            .parent()
            .ok_or_else(|| format!("目标文件无父目录: {}", dst.display()))?;
        if let Err(e) = fs::create_dir_all(dst_parent) {
            rollback(&applied, target_dir, &backup_dir);
            return Err(format!("创建目标子目录失败 ({}): {e}", dst_parent.display()));
        }

        let tmp_dst = dst_parent.join(format!(".ownward-new-{pid}-{idx}.tmp"));
        if let Err(e) = fs::copy(&src, &tmp_dst) {
            let _ = fs::remove_file(&tmp_dst);
            rollback(&applied, target_dir, &backup_dir);
            return Err(format!("暂存新文件失败 ({}): {e}", rel.display()));
        }

        let existed = dst.exists();
        if existed {
            if let Some(bp) = bak.parent() {
                if let Err(e) = fs::create_dir_all(bp) {
                    let _ = fs::remove_file(&tmp_dst);
                    rollback(&applied, target_dir, &backup_dir);
                    return Err(format!("创建备份子目录失败 ({}): {e}", bp.display()));
                }
            }
            let mut moved_existing = false;
            let mut last_err = String::new();
            for attempt in 0..10u64 {
                match fs::rename(&dst, &bak) {
                    Ok(()) => {
                        moved_existing = true;
                        break;
                    }
                    Err(e) => {
                        last_err = e.to_string();
                        if attempt == 2 || attempt == 5 {
                            terminate_processes_in_dir(target_dir, &["ownward.exe", "bun.exe"]);
                        }
                        thread::sleep(Duration::from_millis(100 + attempt * 100));
                    }
                }
            }
            if !moved_existing {
                let _ = fs::remove_file(&tmp_dst);
                rollback(&applied, target_dir, &backup_dir);
                return Err(format!("替换旧文件 {} 失败（文件被占用）: {last_err}", rel.display()));
            }
        }

        let mut moved_new = false;
        let mut new_err = String::new();
        for attempt in 0..5u64 {
            match fs::rename(&tmp_dst, &dst) {
                Ok(()) => {
                    moved_new = true;
                    break;
                }
                Err(e) => {
                    new_err = e.to_string();
                    thread::sleep(Duration::from_millis(80 + attempt * 80));
                }
            }
        }
        if !moved_new {
            let _ = fs::remove_file(&tmp_dst);
            if existed {
                let _ = fs::rename(&bak, &dst);
            }
            rollback(&applied, target_dir, &backup_dir);
            return Err(format!("写入新文件 {} 失败: {new_err}", rel.display()));
        }

        applied.push((rel.clone(), existed));
    }

    if !target_dir.join("Ownward.exe").is_file() {
        rollback(&applied, target_dir, &backup_dir);
        return Err("原位替换后缺少 Ownward.exe，已自动回滚".to_string());
    }

    let _ = fs::remove_dir_all(&backup_dir);
    Ok(())
}

/// 脱离进程原子目录替换 + 残留进程按路径精准清理 + 事务式原位逐文件回退 + Inno 卸载器保留 + 失败保留缓存与自动回滚
pub fn perform_atomic_swap(
    wait_pid: Option<u32>,
    target_dir: &Path,
    stage_dir: &Path,
    cleanup_dir: Option<&Path>,
    max_wait: Duration,
) -> Result<(), String> {
    if let Some(pid) = wait_pid {
        let deadline = std::time::Instant::now() + max_wait;
        while is_pid_alive(pid) {
            if std::time::Instant::now() >= deadline {
                return Err(format!("等待主进程 (PID {pid}) 退出超时"));
            }
            thread::sleep(Duration::from_millis(120));
        }
        // 给 Windows 文件系统与 WebView2 子进程句柄释放留出排空裕量
        thread::sleep(Duration::from_millis(250));
    }

    if !target_dir.is_dir() {
        return Err(format!("目标安装目录不存在: {}", target_dir.display()));
    }
    if !stage_dir.is_dir() || !stage_dir.join("Ownward.exe").is_file() {
        return Err(format!("待替换 stage 目录不完整: {}", stage_dir.display()));
    }

    // 清理安装目录下任何残留的孤儿 Ownward.exe / bun.exe（不碰其他目录的进程）
    if terminate_processes_in_dir(target_dir, &["ownward.exe", "bun.exe"]) > 0 {
        thread::sleep(Duration::from_millis(250));
    }
    cleanup_stale_swap_artifacts(target_dir);

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let pid = std::process::id();

    let mut whole_dir_err: Option<String> = None;
    if let Some(parent) = target_dir.parent() {
        let same_vol_stage = parent.join(format!(".Ownward.stage.{pid}.{stamp}"));
        if same_vol_stage.exists() {
            let _ = fs::remove_dir_all(&same_vol_stage);
        }

        let (prepared_stage, moved_from_cache) = match fs::rename(stage_dir, &same_vol_stage) {
            Ok(()) => (true, true),
            Err(_) => match copy_dir_recursive(stage_dir, &same_vol_stage) {
                Ok(()) if same_vol_stage.join("Ownward.exe").is_file() => (true, false),
                Ok(()) => {
                    let _ = fs::remove_dir_all(&same_vol_stage);
                    whole_dir_err = Some("跨分区准备更新目录失败：缺少 Ownward.exe".to_string());
                    (false, false)
                }
                Err(e) => {
                    let _ = fs::remove_dir_all(&same_vol_stage);
                    whole_dir_err = Some(e);
                    (false, false)
                }
            },
        };

        if prepared_stage {
            let restore_stage = |same_vol_stage: &Path, stage_dir: &Path, moved_from_cache: bool| {
                if moved_from_cache {
                    if fs::rename(same_vol_stage, stage_dir).is_err() {
                        if copy_dir_recursive(same_vol_stage, stage_dir).is_ok() {
                            let _ = fs::remove_dir_all(same_vol_stage);
                        }
                    }
                } else {
                    let _ = fs::remove_dir_all(same_vol_stage);
                }
            };

            let backup_dir = parent.join(format!(".Ownward.old.{pid}.{stamp}"));
            if backup_dir.exists() {
                let _ = fs::remove_dir_all(&backup_dir);
            }

            // Windows 下 WebView2/Defender 可能短时占用句柄，退避重试并在中途补杀同目录残留进程
            let mut moved_old = false;
            let mut last_err = String::new();
            for attempt in 0..12u64 {
                match fs::rename(target_dir, &backup_dir) {
                    Ok(()) => {
                        moved_old = true;
                        break;
                    }
                    Err(e) => {
                        last_err = e.to_string();
                        if attempt == 2 || attempt == 6 {
                            terminate_processes_in_dir(target_dir, &["ownward.exe", "bun.exe"]);
                        }
                        thread::sleep(Duration::from_millis(150 + attempt * 100));
                    }
                }
            }

            if moved_old {
                let mut moved_new = false;
                let mut swap_err = String::new();
                for attempt in 0..8u64 {
                    match fs::rename(&same_vol_stage, target_dir) {
                        Ok(()) => {
                            moved_new = true;
                            break;
                        }
                        Err(e) => {
                            swap_err = e.to_string();
                            thread::sleep(Duration::from_millis(120 + attempt * 100));
                        }
                    }
                }
                if moved_new {
                    preserve_inno_uninstaller_files(&backup_dir, target_dir);
                    let _ = fs::remove_dir_all(&backup_dir);
                    if let Some(clean) = cleanup_dir {
                        if clean.exists() {
                            let _ = fs::remove_dir_all(clean);
                        }
                    }
                    return Ok(());
                }

                let mut rolled_back = false;
                let mut rollback_err = String::new();
                for attempt in 0..8u64 {
                    match fs::rename(&backup_dir, target_dir) {
                        Ok(()) => {
                            rolled_back = true;
                            break;
                        }
                        Err(e) => {
                            rollback_err = e.to_string();
                            thread::sleep(Duration::from_millis(120 + attempt * 100));
                        }
                    }
                }
                restore_stage(&same_vol_stage, stage_dir, moved_from_cache);
                if rolled_back {
                    return Err(format!("切换新版本目录失败，已自动回滚旧版本: {swap_err}"));
                }
                return Err(format!(
                    "切换新版本目录失败（{swap_err}），且自动回滚旧目录亦失败（{rollback_err}），旧版本备份保留于 {}",
                    backup_dir.display()
                ));
            }

            // 整目录改名受外部目录句柄阻挡（例如资源管理器或终端停在安装目录），平滑回退到事务式逐文件原位替换
            match perform_inplace_transactional_swap(target_dir, &same_vol_stage) {
                Ok(()) => {
                    let _ = fs::remove_dir_all(&same_vol_stage);
                    if let Some(clean) = cleanup_dir {
                        if clean.exists() {
                            let _ = fs::remove_dir_all(clean);
                        }
                    }
                    return Ok(());
                }
                Err(inplace_err) => {
                    // 关键：恢复 stage_dir 缓存，绝不销毁用户已下载好的 90MB 更新包
                    restore_stage(&same_vol_stage, stage_dir, moved_from_cache);
                    return Err(format!(
                        "无法将旧安装目录移至备份位 ({last_err})，原位逐文件替换也失败 ({inplace_err})"
                    ));
                }
            }
        }
    }

    // 父目录不可写或无父目录时，直接尝试在目标目录内做事务式逐文件替换
    match perform_inplace_transactional_swap(target_dir, stage_dir) {
        Ok(()) => {
            if let Some(clean) = cleanup_dir {
                if clean.exists() {
                    let _ = fs::remove_dir_all(clean);
                }
            }
            Ok(())
        }
        Err(inplace_err) => {
            if let Some(dir_err) = whole_dir_err {
                Err(format!(
                    "准备整目录替换失败 ({dir_err})，原位逐文件替换也失败 ({inplace_err})"
                ))
            } else {
                Err(inplace_err)
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterPreferences {
    pub auto_download: bool,
    pub install_on_quit: bool,
    pub dismissed_build: u64,
    pub last_check_at: u64,
}

impl Default for UpdaterPreferences {
    fn default() -> Self {
        Self {
            auto_download: true,
            install_on_quit: true,
            dismissed_build: 0,
            last_check_at: 0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterSnapshot {
    pub phase: String,
    pub progress: Option<f64>,
    pub error: Option<String>,
    pub auto_swap_ready: bool,
    pub can_auto_swap: bool,
    pub auto_download: bool,
    pub install_on_quit: bool,
    pub dismissed_build: u64,
    pub mandatory: bool,
    pub available: Option<DesktopRelease>,
    pub staged_dir: Option<PathBuf>,
}

impl UpdaterSnapshot {
    pub fn idle(prefs: &UpdaterPreferences, can_auto_swap: bool) -> Self {
        Self {
            phase: "idle".to_string(),
            progress: None,
            error: None,
            auto_swap_ready: false,
            can_auto_swap,
            auto_download: prefs.auto_download,
            install_on_quit: prefs.install_on_quit,
            dismissed_build: prefs.dismissed_build,
            mandatory: false,
            available: None,
            staged_dir: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn parses_windows_release_feed_and_validates_urls() {
        let json = r#"{
          "ok": true,
          "versionName": "4.10.0",
          "build": 202612201,
          "arch": "x64",
          "minWindows": "10.0.19041",
          "notes": "- Windows 桌面端静默更新",
          "downloadUrl": "https://github.com/whtis/ownward/releases/download/v4.10.0/Ownward-Windows-x64-Setup.exe",
          "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "updateUrl": "https://github.com/whtis/ownward/releases/download/v4.10.0/Ownward-Windows-x64.zip",
          "updateSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "updateSizeBytes": 47185920
        }"#;
        let rel = DesktopRelease::parse_json(json).expect("valid windows.json");
        assert_eq!(rel.version_name, "4.10.0");
        assert_eq!(rel.build, 202612201);
        assert!(rel.supports_silent_zip_update(DEFAULT_WINDOWS_FEED_URL));
        assert!(has_update(202612141, "4.9.0", &rel));
        assert!(!has_update(202612201, "4.10.0", &rel));
        assert!(!is_trusted_download_url(
            "https://evil.example.com/Ownward.zip",
            DEFAULT_WINDOWS_FEED_URL
        ));
    }

    #[test]
    fn atomic_swap_replaces_target_preserves_uninstaller_and_cleans_cache() {
        let tmp = std::env::temp_dir().join(format!("ownward-win-swap-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let target = tmp.join("Ownward");
        let stage = tmp.join("stage");
        let cache = tmp.join("cache");
        fs::create_dir_all(&target).unwrap();
        fs::create_dir_all(&stage).unwrap();
        fs::create_dir_all(cache.join("202612141")).unwrap();
        fs::create_dir_all(cache.join("202612151")).unwrap();
        fs::create_dir_all(cache.join("202612161")).unwrap();

        File::create(target.join("Ownward.exe"))
            .unwrap()
            .write_all(b"old-bin")
            .unwrap();
        File::create(target.join("unins000.exe"))
            .unwrap()
            .write_all(b"inno-unins-exe")
            .unwrap();
        File::create(target.join("unins000.dat"))
            .unwrap()
            .write_all(b"inno-unins-dat")
            .unwrap();
        File::create(stage.join("Ownward.exe"))
            .unwrap()
            .write_all(b"new-bin")
            .unwrap();

        perform_atomic_swap(None, &target, &stage, None, Duration::from_secs(1)).unwrap();
        assert_eq!(fs::read(target.join("Ownward.exe")).unwrap(), b"new-bin");
        assert_eq!(
            fs::read(target.join("unins000.exe")).unwrap(),
            b"inno-unins-exe"
        );
        assert_eq!(
            fs::read(target.join("unins000.dat")).unwrap(),
            b"inno-unins-dat"
        );
        assert!(!stage.exists());

        cleanup_obsolete_update_caches(&cache, 202612151);
        assert!(!cache.join("202612141").exists());
        assert!(!cache.join("202612151").exists());
        assert!(cache.join("202612161").exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn validates_staged_bundle_build_info_and_stage_receipt() {
        let tmp = std::env::temp_dir().join(format!(
            "ownward-win-stage-validate-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        let build_dir = tmp.join("202612261");
        let stage = build_dir.join("stage");
        fs::create_dir_all(stage.join("bin")).unwrap();
        fs::create_dir_all(stage.join("resources")).unwrap();

        let rel = DesktopRelease {
            version_name: "4.12.0".to_string(),
            build: 202612261,
            notes: String::new(),
            download_url: "https://github.com/whtis/ownward/releases/download/v4.12.0/Ownward-Windows-x64-Setup.exe".to_string(),
            release_url: DEFAULT_RELEASES_PAGE.to_string(),
            sha256: "a".repeat(64),
            update_url: "https://github.com/whtis/ownward/releases/download/v4.12.0/Ownward-Windows-x64.zip".to_string(),
            update_sha256: "b".repeat(64),
            update_size_bytes: 1024,
            published_at: String::new(),
            arch: "x64".to_string(),
            min_windows: "10.0.19041".to_string(),
            force_update: false,
            min_required_build: 0,
        };

        // 缺少必需文件时拒绝
        File::create(stage.join("Ownward.exe")).unwrap().write_all(b"exe").unwrap();
        assert!(validate_staged_release(&stage, 202612261, 202612222, true).is_err());

        // 补齐全部文件但 BUILD-INFO.json 版本不匹配时拒绝（防止错包导致死循环提示升级）
        File::create(stage.join("ownward-updater-helper.exe")).unwrap().write_all(b"hlp").unwrap();
        File::create(stage.join("bin/bun.exe")).unwrap().write_all(b"bun").unwrap();
        File::create(stage.join("resources/runtime.zip")).unwrap().write_all(b"rt").unwrap();
        fs::write(stage.join("BUILD-INFO.json"), r#"{"version":"4.11.0","build":202612222}"#).unwrap();
        assert!(validate_staged_release(&stage, 202612261, 202612222, true).is_err());

        // 正确构建号通过校验并可写入/复用 stage-meta.json 回执
        fs::write(stage.join("BUILD-INFO.json"), r#"{"version":"4.12.0","build":202612261}"#).unwrap();
        validate_staged_release(&stage, 202612261, 202612222, true).unwrap();
        assert_eq!(read_build_info_build(&stage), Some(202612261));
        assert!(!is_cached_stage_valid(&build_dir, &rel, 202612222, true));

        write_stage_receipt(&build_dir, &rel).unwrap();
        assert!(is_cached_stage_valid(&build_dir, &rel, 202612222, true));

        // 远端发布包哈希变更时，旧缓存自动失效
        let mut changed = rel.clone();
        changed.update_sha256 = "c".repeat(64);
        assert!(!is_cached_stage_valid(&build_dir, &changed, 202612222, true));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn inplace_transactional_swap_updates_files_preserves_uninstaller_and_keeps_stage() {
        let tmp = std::env::temp_dir().join(format!("ownward-win-inplace-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let target = tmp.join("Ownward");
        let stage = tmp.join("stage");
        fs::create_dir_all(target.join("bin")).unwrap();
        fs::create_dir_all(target.join("resources")).unwrap();
        fs::create_dir_all(stage.join("bin")).unwrap();
        fs::create_dir_all(stage.join("resources")).unwrap();

        fs::write(target.join("Ownward.exe"), b"old-exe").unwrap();
        fs::write(target.join("bin/bun.exe"), b"old-bun").unwrap();
        fs::write(target.join("resources/runtime.zip"), b"old-rt").unwrap();
        fs::write(target.join("unins000.exe"), b"keep-unins").unwrap();
        fs::write(target.join("unins000.dat"), b"keep-dat").unwrap();

        fs::write(stage.join("Ownward.exe"), b"new-exe").unwrap();
        fs::write(stage.join("bin/bun.exe"), b"new-bun").unwrap();
        fs::write(stage.join("resources/runtime.zip"), b"new-rt").unwrap();
        fs::write(stage.join("BUILD-INFO.json"), r#"{"version":"4.12.0","build":202612261}"#).unwrap();

        perform_inplace_transactional_swap(&target, &stage).unwrap();
        assert_eq!(fs::read(target.join("Ownward.exe")).unwrap(), b"new-exe");
        assert_eq!(fs::read(target.join("bin/bun.exe")).unwrap(), b"new-bun");
        assert_eq!(fs::read(target.join("resources/runtime.zip")).unwrap(), b"new-rt");
        assert_eq!(read_build_info_build(&target), Some(202612261));
        assert_eq!(fs::read(target.join("unins000.exe")).unwrap(), b"keep-unins");
        assert_eq!(fs::read(target.join("unins000.dat")).unwrap(), b"keep-dat");
        // 原位替换不破坏 source stage（便于上层决定清理或重试）
        assert!(stage.join("Ownward.exe").is_file());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn matches_windows_exe_paths_strictly_within_install_dir() {
        let dir = Path::new(r"C:\Users\Tis\AppData\Local\Programs\Ownward");
        assert!(is_exe_path_within_dir(
            r"C:\Users\Tis\AppData\Local\Programs\Ownward\Ownward.exe",
            dir
        ));
        assert!(is_exe_path_within_dir(
            r"\\?\c:\users\tis\appdata\local\programs\ownward\bin\bun.exe",
            dir
        ));
        assert!(!is_exe_path_within_dir(
            r"C:\Users\Tis\AppData\Local\Programs\Ownward2\bin\bun.exe",
            dir
        ));
        assert!(!is_exe_path_within_dir(
            r"C:\Users\Tis\.bun\bin\bun.exe",
            dir
        ));
    }

    #[test]
    fn persists_apply_receipt_and_swap_lock_relaunch_handoff() {
        let tmp = std::env::temp_dir().join(format!("ownward-win-receipt-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let receipt_file = tmp.join("last-apply.json");
        let lock_file = tmp.join("applying.lock");
        let relaunch_marker = tmp.join("relaunch-requested");

        let receipt = UpdateApplyReceipt {
            status: "failed".to_string(),
            from_build: 202612222,
            target_build: 202612261,
            target_version: "4.12.0".to_string(),
            helper_pid: 42,
            error: Some("Access denied".to_string()),
            updated_at: 1700000000,
        };
        receipt.save(&receipt_file).unwrap();
        assert_eq!(UpdateApplyReceipt::load(&receipt_file), Some(receipt));
        UpdateApplyReceipt::clear(&receipt_file);
        assert!(UpdateApplyReceipt::load(&receipt_file).is_none());

        // 写入一个已退出 PID 的陈旧锁，检测时应自动清理并返回 None
        let stale = SwapLock {
            helper_pid: u32::MAX - 1,
            target_build: 202612261,
            started_at: 1700000000,
        };
        atomic_write_json(&lock_file, &stale).unwrap();
        assert_eq!(is_active_swap_running(&lock_file), None);
        assert!(!lock_file.exists());

        // 重拉标记被消费后即移除
        assert!(!consume_swap_relaunch_request(&relaunch_marker));
        request_swap_relaunch(&relaunch_marker);
        assert!(consume_swap_relaunch_request(&relaunch_marker));
        assert!(!consume_swap_relaunch_request(&relaunch_marker));

        // 预写当前 PID 的锁可被当前进程接管，Drop 后自动清理
        write_swap_lock_for_pid(&lock_file, std::process::id(), 202612261).unwrap();
        {
            let _guard = SwapLockGuard::acquire(&lock_file, 202612261).expect("own pid can acquire");
            assert!(lock_file.is_file());
        }
        assert!(!lock_file.exists());

        // 若由另一存活 PID（父进程）持锁，acquire 必须拒绝以防并发损坏安装目录
        #[cfg(unix)]
        {
            let mut sleeper = Command::new("sleep").arg("5").spawn().unwrap();
            write_swap_lock_for_pid(&lock_file, sleeper.id(), 202612261).unwrap();
            assert_eq!(is_active_swap_running(&lock_file), Some(sleeper.id()));
            assert!(SwapLockGuard::acquire(&lock_file, 202612261).is_err());
            let _ = sleeper.kill();
            let _ = sleeper.wait();
        }

        let _ = fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn inplace_transactional_swap_rolls_back_all_files_on_midway_failure() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = std::env::temp_dir().join(format!("ownward-win-rollback-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let target = tmp.join("Ownward");
        let stage = tmp.join("stage");
        fs::create_dir_all(target.join("bin")).unwrap();
        fs::create_dir_all(target.join("resources")).unwrap();
        fs::create_dir_all(stage.join("bin")).unwrap();
        fs::create_dir_all(stage.join("resources")).unwrap();

        fs::write(target.join("Ownward.exe"), b"old-exe").unwrap();
        fs::write(target.join("bin/bun.exe"), b"old-bun").unwrap();
        fs::write(target.join("resources/runtime.zip"), b"old-rt").unwrap();
        fs::write(stage.join("Ownward.exe"), b"new-exe").unwrap();
        fs::write(stage.join("bin/bun.exe"), b"new-bun").unwrap();
        fs::write(stage.join("resources/runtime.zip"), b"new-rt").unwrap();

        // 令 resources 子目录只读：Ownward.exe 与 bin/bun.exe 会先被替换，随后 resources/runtime.zip 写入失败，必须全量回滚
        fs::set_permissions(target.join("resources"), fs::Permissions::from_mode(0o555)).unwrap();
        let err = perform_inplace_transactional_swap(&target, &stage);
        fs::set_permissions(target.join("resources"), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(err.is_err());
        assert_eq!(fs::read(target.join("Ownward.exe")).unwrap(), b"old-exe");
        assert_eq!(fs::read(target.join("bin/bun.exe")).unwrap(), b"old-bun");
        assert_eq!(fs::read(target.join("resources/runtime.zip")).unwrap(), b"old-rt");
        assert_eq!(fs::read(stage.join("Ownward.exe")).unwrap(), b"new-exe");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn atomic_swap_falls_back_to_inplace_when_parent_is_readonly_and_preserves_stage_on_failure() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = std::env::temp_dir().join(format!(
            "ownward-win-readonly-parent-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        let parent = tmp.join("Programs");
        let target = parent.join("Ownward");
        let stage = tmp.join("cache").join("202612261").join("stage");
        fs::create_dir_all(target.join("bin")).unwrap();
        fs::create_dir_all(stage.join("bin")).unwrap();
        fs::write(target.join("Ownward.exe"), b"old-exe").unwrap();
        fs::write(target.join("bin/bun.exe"), b"old-bun").unwrap();
        fs::write(stage.join("Ownward.exe"), b"new-exe").unwrap();
        fs::write(stage.join("bin/bun.exe"), b"new-bun").unwrap();

        // 令父目录只读（模拟整目录 rename 被拒绝），验证自动回退原位逐文件替换并成功升级
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o555)).unwrap();
        let res = perform_atomic_swap(None, &target, &stage, None, Duration::from_secs(1));
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o755)).unwrap();
        res.expect("should succeed via in-place transactional swap");
        assert_eq!(fs::read(target.join("Ownward.exe")).unwrap(), b"new-exe");
        assert_eq!(fs::read(target.join("bin/bun.exe")).unwrap(), b"new-bun");

        // 令 target 也不可写，验证失败时 stage 缓存不被销毁（避免重新下载 90MB）
        fs::write(stage.join("Ownward.exe"), b"newer-exe").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o555)).unwrap();
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o555)).unwrap();
        let err = perform_atomic_swap(None, &target, &stage, None, Duration::from_secs(1));
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(err.is_err());
        assert_eq!(fs::read(target.join("Ownward.exe")).unwrap(), b"new-exe");
        assert_eq!(fs::read(stage.join("Ownward.exe")).unwrap(), b"newer-exe");

        let _ = fs::remove_dir_all(&tmp);
    }
}
