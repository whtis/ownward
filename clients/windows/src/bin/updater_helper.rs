#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use ownward_windows::updater::{
    consume_swap_relaunch_request, perform_atomic_swap, read_build_info_build, SwapLockGuard,
    UpdateApplyReceipt,
};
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

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn append_helper_log(log_file: Option<&Path>, msg: &str) {
    let Some(path) = log_file else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let ts = now_unix_secs();
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[{ts}] {msg}");
    }
}

fn save_receipt(
    receipt_file: Option<&Path>,
    status: &str,
    from_build: u64,
    target_build: u64,
    target_version: &str,
    error: Option<String>,
) {
    let Some(path) = receipt_file else {
        return;
    };
    let receipt = UpdateApplyReceipt {
        status: status.to_string(),
        from_build,
        target_build,
        target_version: target_version.to_string(),
        helper_pid: std::process::id(),
        error,
        updated_at: now_unix_secs(),
    };
    let _ = receipt.save(path);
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
    let receipt_file = parse_arg(&args, "--receipt-file").map(PathBuf::from);
    let lock_file = parse_arg(&args, "--lock-file").map(PathBuf::from);
    let relaunch_marker = parse_arg(&args, "--relaunch-marker").map(PathBuf::from);
    let from_build = parse_arg(&args, "--from-build")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let target_build = parse_arg(&args, "--target-build")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let target_version = parse_arg(&args, "--target-version").unwrap_or_default();
    let relaunch = parse_arg(&args, "--relaunch")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);

    let target_dir = PathBuf::from(target_raw);
    let stage_dir = PathBuf::from(stage_raw);

    let _lock_guard = if let Some(p) = lock_file.as_deref() {
        match SwapLockGuard::acquire(p, target_build) {
            Ok(guard) => Some(guard),
            Err(err) => {
                append_helper_log(log_file.as_deref(), &format!("skipping duplicate helper: {err}"));
                std::process::exit(0);
            }
        }
    } else {
        None
    };
    append_helper_log(
        log_file.as_deref(),
        &format!(
            "starting atomic swap from={from_build} target={target_build} wait_pid={wait_pid:?} dir={}",
            target_dir.display()
        ),
    );

    let swap_result = perform_atomic_swap(
        wait_pid,
        &target_dir,
        &stage_dir,
        cleanup_dir.as_deref(),
        Duration::from_secs(25),
    )
    .and_then(|()| {
        if target_build > 0 {
            if let Some(installed_build) = read_build_info_build(&target_dir) {
                if installed_build != target_build {
                    return Err(format!(
                        "替换后校验失败：安装目录 BUILD-INFO.json 为 {installed_build}，预期 {target_build}"
                    ));
                }
            }
        }
        Ok(())
    });

    match swap_result {
        Err(err) => {
            append_helper_log(log_file.as_deref(), &format!("atomic swap failed: {err}"));
            // 关键顺序：先落盘最终回执 → 再释放互斥锁 → 最后消费重拉标记并决定是否拉起，
            // 确保新启动的 Ownward.exe 必然读到完整回执而不会撞见未完成的 pending 状态
            save_receipt(
                receipt_file.as_deref(),
                "failed",
                from_build,
                target_build,
                &target_version,
                Some(err.clone()),
            );
            drop(_lock_guard);
            let user_requested_relaunch = relaunch_marker
                .as_deref()
                .map(consume_swap_relaunch_request)
                .unwrap_or(false);
            eprintln!("ownward-updater-helper failed: {err}");
            if relaunch || user_requested_relaunch {
                relaunch_ownward(&target_dir);
            }
            std::process::exit(4);
        }
        Ok(()) => {
            append_helper_log(log_file.as_deref(), "atomic swap succeeded");
            save_receipt(
                receipt_file.as_deref(),
                "succeeded",
                from_build,
                target_build,
                &target_version,
                None,
            );
            drop(_lock_guard);
            let user_requested_relaunch = relaunch_marker
                .as_deref()
                .map(consume_swap_relaunch_request)
                .unwrap_or(false);
            if relaunch || user_requested_relaunch {
                relaunch_ownward(&target_dir);
            }
        }
    }
}
