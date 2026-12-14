use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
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

/// 脱离进程原子目录替换 + 跨盘暂存兼容 + Inno 卸载器保留 + 失败自动回滚（由 `ownward-updater-helper.exe` 调用）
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

    let parent = target_dir
        .parent()
        .ok_or_else(|| "目标安装目录无父目录".to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let pid = std::process::id();

    // 先把 stage 归位到 target_dir 同父目录（同卷原子改名；若用户自定义安装到 D: 而缓存位于 C: 则在不动旧目录的前提下先完成跨盘复制校验）
    let same_vol_stage = parent.join(format!(".Ownward.stage.{pid}.{stamp}"));
    if same_vol_stage.exists() {
        let _ = fs::remove_dir_all(&same_vol_stage);
    }
    if fs::rename(stage_dir, &same_vol_stage).is_err() {
        copy_dir_recursive(stage_dir, &same_vol_stage)?;
        if !same_vol_stage.join("Ownward.exe").is_file() {
            let _ = fs::remove_dir_all(&same_vol_stage);
            return Err("跨分区准备更新目录失败：缺少 Ownward.exe".to_string());
        }
        let _ = fs::remove_dir_all(stage_dir);
    }

    let backup_dir = parent.join(format!(".Ownward.old.{pid}.{stamp}"));
    if backup_dir.exists() {
        let _ = fs::remove_dir_all(&backup_dir);
    }

    // Windows 下 WebView2 子进程退出或 Defender 扫描可能短时占用句柄，做最多 20 次退避重试
    let mut moved_old = false;
    let mut last_err = String::new();
    for attempt in 0..20 {
        match fs::rename(target_dir, &backup_dir) {
            Ok(()) => {
                moved_old = true;
                break;
            }
            Err(e) => {
                last_err = e.to_string();
                thread::sleep(Duration::from_millis(150 + attempt * 100));
            }
        }
    }
    if !moved_old {
        let _ = fs::remove_dir_all(&same_vol_stage);
        return Err(format!("无法将旧安装目录移至备份位: {last_err}"));
    }

    if let Err(swap_err) = fs::rename(&same_vol_stage, target_dir) {
        // 立刻将备份移回原地，保证零砖机回滚
        let _ = fs::rename(&backup_dir, target_dir);
        let _ = fs::remove_dir_all(&same_vol_stage);
        return Err(format!("切换新版本目录失败，已自动回滚旧版本: {swap_err}"));
    }

    preserve_inno_uninstaller_files(&backup_dir, target_dir);
    let _ = fs::remove_dir_all(&backup_dir);
    if let Some(clean) = cleanup_dir {
        if clean.exists() {
            let _ = fs::remove_dir_all(clean);
        }
    }
    Ok(())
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
}
