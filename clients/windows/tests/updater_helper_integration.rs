use ownward_windows::updater::{
    cleanup_obsolete_update_caches, extract_update_zip_safely, has_update, is_cached_stage_valid,
    read_build_info_build, sha256_hex_file, validate_staged_release, write_stage_receipt,
    DesktopRelease, UpdateApplyReceipt, DEFAULT_RELEASES_PAGE,
};
use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::process::Command;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

fn unique_temp_dir(label: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "ownward-win-{label}-{}-{nanos}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn create_windows_update_zip(zip_path: &PathBuf, version: &str, build: u64) -> String {
    let file = File::create(zip_path).unwrap();
    let mut writer = ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    let build_info = format!(
        r#"{{"version":"{version}","build":{build},"arch":"x64","builtAt":"2026-12-27T00:00:00Z"}}"#
    );
    let entries: &[(&str, &[u8])] = &[
        ("Ownward.exe", b"ownward-new-exe-payload"),
        ("ownward-updater-helper.exe", b"ownward-new-helper-payload"),
        ("bin/bun.exe", b"ownward-new-bun-payload"),
        ("bin/own.cmd", b"@echo off\r\n"),
        ("resources/runtime.zip", b"ownward-new-runtime-zip"),
        ("BUILD-INFO.json", build_info.as_bytes()),
    ];
    for (name, bytes) in entries {
        writer.start_file(*name, opts).unwrap();
        writer.write_all(bytes).unwrap();
    }
    writer.finish().unwrap();
    sha256_hex_file(zip_path).unwrap()
}

#[test]
fn end_to_end_zip_stage_helper_swap_receipt_and_no_repeat_prompt() {
    let root = unique_temp_dir("e2e-upgrade");
    let target_dir = root.join("Programs").join("Ownward");
    let updates_cache = root.join("LocalState").join("cache").join("updates");
    let build_dir = updates_cache.join("202612261");
    let stage_dir = build_dir.join("stage");
    let zip_path = build_dir.join("Ownward-Windows-x64.zip");
    let receipt_file = updates_cache.join("last-apply.json");
    let lock_file = updates_cache.join("applying.lock");
    let relaunch_marker = updates_cache.join("relaunch-requested");
    let log_file = root.join("LocalState").join("data").join("logs").join("updater-helper.log");

    // 1. 构造旧版本安装目录（4.11.0 / build 202612222），含 Inno Setup 卸载器
    fs::create_dir_all(target_dir.join("bin")).unwrap();
    fs::create_dir_all(target_dir.join("resources")).unwrap();
    fs::create_dir_all(&build_dir).unwrap();
    fs::write(target_dir.join("Ownward.exe"), b"old-4.11.0-exe").unwrap();
    fs::write(target_dir.join("ownward-updater-helper.exe"), b"old-helper").unwrap();
    fs::write(target_dir.join("bin/bun.exe"), b"old-bun").unwrap();
    fs::write(target_dir.join("resources/runtime.zip"), b"old-runtime").unwrap();
    fs::write(
        target_dir.join("BUILD-INFO.json"),
        r#"{"version":"4.11.0","build":202612222}"#,
    )
    .unwrap();
    fs::write(target_dir.join("unins000.exe"), b"inno-unins-exe").unwrap();
    fs::write(target_dir.join("unins000.dat"), b"inno-unins-dat").unwrap();

    // 2. 构造目标发布包（4.12.0 / build 202612261）并验证解包、校验、缓存回执
    let zip_sha = create_windows_update_zip(&zip_path, "4.12.0", 202612261);
    let remote = DesktopRelease {
        version_name: "4.12.0".to_string(),
        build: 202612261,
        notes: "Windows upgrade e2e".to_string(),
        download_url: "https://github.com/whtis/ownward/releases/download/v4.12.0/Ownward-Windows-x64-Setup.exe".to_string(),
        release_url: DEFAULT_RELEASES_PAGE.to_string(),
        sha256: "a".repeat(64),
        update_url: "https://github.com/whtis/ownward/releases/download/v4.12.0/Ownward-Windows-x64.zip".to_string(),
        update_sha256: zip_sha,
        update_size_bytes: fs::metadata(&zip_path).unwrap().len(),
        published_at: "2026-12-26T06:47:30Z".to_string(),
        arch: "x64".to_string(),
        min_windows: "10.0.19041".to_string(),
        force_update: false,
        min_required_build: 0,
    };

    assert!(has_update(202612222, "4.11.0", &remote));
    extract_update_zip_safely(&zip_path, &stage_dir).unwrap();
    validate_staged_release(&stage_dir, remote.build, 202612222, true).unwrap();
    write_stage_receipt(&build_dir, &remote).unwrap();
    assert!(is_cached_stage_valid(&build_dir, &remote, 202612222, true));

    // 模拟用户在退出更新中途重新点击 Ownward 图标写下重拉标记（验证助手替换完毕后会消费该标记）
    fs::write(&relaunch_marker, b"relaunch\n").unwrap();

    // 3. 启动真实的 ownward-updater-helper 二进制完成脱离进程替换
    let helper_bin = env!("CARGO_BIN_EXE_ownward-updater-helper");
    let status = Command::new(helper_bin)
        .args([
            "--target-dir",
            &target_dir.to_string_lossy(),
            "--stage-dir",
            &stage_dir.to_string_lossy(),
            "--cleanup-dir",
            &build_dir.to_string_lossy(),
            "--log-file",
            &log_file.to_string_lossy(),
            "--receipt-file",
            &receipt_file.to_string_lossy(),
            "--lock-file",
            &lock_file.to_string_lossy(),
            "--relaunch-marker",
            &relaunch_marker.to_string_lossy(),
            "--from-build",
            "202612222",
            "--target-build",
            "202612261",
            "--target-version",
            "4.12.0",
            "--relaunch",
            "0",
        ])
        .status()
        .expect("spawn ownward-updater-helper");
    assert!(status.success(), "updater helper exited with {status}");

    // 4. 验证替换生效、卸载器保留、锁释放、重拉标记已消费、回执成功、缓存清理、再次检查不再提示升级
    assert_eq!(fs::read(target_dir.join("Ownward.exe")).unwrap(), b"ownward-new-exe-payload");
    assert_eq!(fs::read(target_dir.join("bin/bun.exe")).unwrap(), b"ownward-new-bun-payload");
    assert_eq!(fs::read(target_dir.join("resources/runtime.zip")).unwrap(), b"ownward-new-runtime-zip");
    assert_eq!(fs::read(target_dir.join("unins000.exe")).unwrap(), b"inno-unins-exe");
    assert_eq!(fs::read(target_dir.join("unins000.dat")).unwrap(), b"inno-unins-dat");
    assert_eq!(read_build_info_build(&target_dir), Some(202612261));
    assert!(!lock_file.exists());
    assert!(!relaunch_marker.exists());
    assert!(!build_dir.exists());

    let receipt = UpdateApplyReceipt::load(&receipt_file).expect("receipt written");
    assert_eq!(receipt.status, "succeeded");
    assert_eq!(receipt.from_build, 202612222);
    assert_eq!(receipt.target_build, 202612261);
    assert_eq!(receipt.error, None);

    // 模拟新版（202612261 / 4.12.0）重新启动后再次检查同一远端版本 -> 绝不重复提示
    cleanup_obsolete_update_caches(&updates_cache, 202612261);
    assert!(!has_update(202612261, "4.12.0", &remote));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn helper_records_failed_receipt_and_preserves_stage_on_error() {
    let root = unique_temp_dir("e2e-fail");
    let missing_target = root.join("Programs").join("DoesNotExist");
    let stage_dir = root.join("cache").join("202612261").join("stage");
    let receipt_file = root.join("cache").join("last-apply.json");
    let lock_file = root.join("cache").join("applying.lock");

    fs::create_dir_all(&stage_dir).unwrap();
    fs::write(stage_dir.join("Ownward.exe"), b"new-exe").unwrap();

    let helper_bin = env!("CARGO_BIN_EXE_ownward-updater-helper");
    let status = Command::new(helper_bin)
        .args([
            "--target-dir",
            &missing_target.to_string_lossy(),
            "--stage-dir",
            &stage_dir.to_string_lossy(),
            "--receipt-file",
            &receipt_file.to_string_lossy(),
            "--lock-file",
            &lock_file.to_string_lossy(),
            "--from-build",
            "202612222",
            "--target-build",
            "202612261",
            "--target-version",
            "4.12.0",
            "--relaunch",
            "0",
        ])
        .status()
        .expect("spawn ownward-updater-helper");
    assert!(!status.success());
    assert!(!lock_file.exists());
    assert!(stage_dir.join("Ownward.exe").is_file());

    let receipt = UpdateApplyReceipt::load(&receipt_file).expect("failed receipt written");
    assert_eq!(receipt.status, "failed");
    assert_eq!(receipt.target_build, 202612261);
    assert!(receipt.error.as_deref().unwrap_or("").contains("不存在"));

    let _ = fs::remove_dir_all(&root);
}
