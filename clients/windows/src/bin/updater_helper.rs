#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use ownward_windows::updater::perform_atomic_swap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn parse_arg(args: &[String], flag: &str) -> Option<String> {
    args.iter()
        .position(|a| a == flag)
        .and_then(|i| args.get(i + 1).cloned())
}

fn append_helper_log(log_file: Option<&Path>, msg: &str) {
    let Some(path) = log_file else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[{ts}] {msg}");
    }
}

fn relaunch_ownward(target_dir: &Path) {
    let exe = target_dir.join("Ownward.exe");
    if exe.is_file() {
        let _ = Command::new(&exe)
            .current_dir(std::env::temp_dir())
            .spawn();
    }
}

fn main() {
    // 关键：切出安装目录工作路径，防止 Windows NTFS 因当前进程 CWD 指向 target_dir 而拒绝原子重命名（os error 32/5）
    let _ = std::env::set_current_dir(std::env::temp_dir());

    let args: Vec<String> = std::env::args().collect();
    let wait_pid = parse_arg(&args, "--wait-pid").and_then(|s| s.parse::<u32>().ok());
    let Some(target_raw) = parse_arg(&args, "--target-dir") else {
        std::process::exit(2);
    };
    let Some(stage_raw) = parse_arg(&args, "--stage-dir") else {
        std::process::exit(3);
    };
    let cleanup_dir = parse_arg(&args, "--cleanup-dir").map(PathBuf::from);
    let log_file = parse_arg(&args, "--log-file").map(PathBuf::from);
    let relaunch = parse_arg(&args, "--relaunch")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);

    let target_dir = PathBuf::from(target_raw);
    let stage_dir = PathBuf::from(stage_raw);

    if let Err(err) = perform_atomic_swap(
        wait_pid,
        &target_dir,
        &stage_dir,
        cleanup_dir.as_deref(),
        Duration::from_secs(20),
    ) {
        append_helper_log(log_file.as_deref(), &format!("atomic swap failed: {err}"));
        eprintln!("ownward-updater-helper failed: {err}");
        // 若用户触发的是「重启并更新」且原目录未损坏（或已自动回滚），保底重新拉起主程序，避免应用消失
        if relaunch {
            relaunch_ownward(&target_dir);
        }
        std::process::exit(4);
    }

    append_helper_log(log_file.as_deref(), "atomic swap succeeded");
    if relaunch {
        relaunch_ownward(&target_dir);
    }
}
