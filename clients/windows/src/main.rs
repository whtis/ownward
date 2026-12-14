#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use ownward_windows::connection::{
    build_bridge_state_json, build_desktop_init_script, load_connection_config,
    normalize_remote_url, parse_set_cookies_for_origin, same_origin, save_connection_config,
    ConnectionMode, MemoryTokenStore, PersistedConnectionConfig, ServerProfile, TokenStore,
};
#[cfg(windows)]
use ownward_windows::connection::CredentialManagerTokenStore;
use ownward_windows::supervisor::{
    is_autostart_enabled, read_configured_port, register_url_scheme_hkcu, set_autostart_enabled,
    LocalServiceSupervisor, WindowsPaths,
};
use ownward_windows::tray_status::{
    overlay_status_dot_rgba, reduce_achai_tray_state, AchaiTrayState,
};
use ownward_windows::updater::{
    cleanup_obsolete_update_caches, extract_update_zip_safely, has_update,
    is_trusted_download_url, sha256_hex_file, DesktopRelease, UpdaterPreferences, UpdaterSnapshot,
    DEFAULT_WINDOWS_FEED_URL,
};
use ownward_windows::{app_build_number, app_version, parse_app_link_to_workbench_route};

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_notification::NotificationExt;

const MAIN_WINDOW_LABEL: &str = "main";
const TRAY_ID: &str = "achai-tray";
const EMBEDDED_TRAY_PNG: &[u8] = include_bytes!("../icons/32x32.png");

struct AppSharedState {
    exe_path: PathBuf,
    paths: WindowsPaths,
    supervisor: Mutex<LocalServiceSupervisor>,
    connection: Mutex<PersistedConnectionConfig>,
    tokens: Box<dyn TokenStore>,
    updater_prefs: Mutex<UpdaterPreferences>,
    updater_snap: Mutex<UpdaterSnapshot>,
    local_port: Mutex<u16>,
    quitting: Mutex<bool>,
    base_tray_rgba: (Vec<u8>, u32, u32),
}

impl AppSharedState {
    fn new() -> Self {
        let exe_path = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("Ownward.exe"));
        let paths = WindowsPaths::resolve(&exe_path);
        let _ = register_url_scheme_hkcu(&exe_path);
        let connection = load_connection_config(&paths.connection_file);
        let updater_prefs: UpdaterPreferences = fs::read_to_string(&paths.updater_prefs_file)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let can_auto_swap = paths.bundled_runtime_zip().is_file() && is_dir_writable(&paths.program_dir);
        let updater_snap = UpdaterSnapshot::idle(&updater_prefs, can_auto_swap);
        let local_port = read_configured_port(&paths.state_root);

        #[cfg(windows)]
        let tokens: Box<dyn TokenStore> =
            Box::new(CredentialManagerTokenStore::new("ai.ownward.desktop.token"));
        #[cfg(not(windows))]
        let tokens: Box<dyn TokenStore> = Box::new(MemoryTokenStore::default());

        let base_tray_rgba = decode_png_rgba(EMBEDDED_TRAY_PNG)
            .unwrap_or_else(|| (vec![0u8; 32 * 32 * 4], 32, 32));

        Self {
            exe_path,
            supervisor: Mutex::new(LocalServiceSupervisor::new(paths.clone())),
            paths,
            connection: Mutex::new(connection),
            tokens,
            updater_prefs: Mutex::new(updater_prefs),
            updater_snap: Mutex::new(updater_snap),
            local_port: Mutex::new(local_port),
            quitting: Mutex::new(false),
            base_tray_rgba,
        }
    }

    fn install_kind(&self) -> &'static str {
        if self.paths.bundled_runtime_zip().is_file() {
            "bundled"
        } else {
            "source"
        }
    }

    fn current_target_origin(&self) -> String {
        let cfg = self.connection.lock().unwrap();
        if cfg.mode == ConnectionMode::Remote {
            if let Some(id) = cfg.active_profile_id.as_deref() {
                if let Some(p) = cfg.profiles.iter().find(|x| x.id == id) {
                    return p.url.clone();
                }
            }
        }
        let port = *self.local_port.lock().unwrap();
        format!("http://127.0.0.1:{port}")
    }

    fn main_window_title(&self) -> String {
        let cfg = self.connection.lock().unwrap();
        if cfg.mode == ConnectionMode::Remote {
            if let Some(id) = cfg.active_profile_id.as_deref() {
                if let Some(p) = cfg.profiles.iter().find(|x| x.id == id) {
                    return format!("Ownward · 远程 ({})", p.display_label());
                }
            }
        }
        "Ownward".to_string()
    }

    fn bridge_state(&self) -> serde_json::Value {
        let cfg = self.connection.lock().unwrap();
        let snap = self.updater_snap.lock().unwrap();
        let port = *self.local_port.lock().unwrap();
        build_bridge_state_json(
            &cfg,
            self.tokens.as_ref(),
            port,
            app_version(),
            app_build_number(),
            self.install_kind(),
            &snap,
        )
    }

    fn save_updater_prefs(&self) {
        if let Ok(prefs) = self.updater_prefs.lock() {
            if let Some(p) = self.paths.updater_prefs_file.parent() {
                let _ = fs::create_dir_all(p);
            }
            if let Ok(raw) = serde_json::to_string_pretty(&*prefs) {
                let _ = fs::write(&self.paths.updater_prefs_file, raw.as_bytes());
            }
        }
    }
}

fn is_dir_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".ownward-write-test-{}", std::process::id()));
    match File::create(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn decode_png_rgba(bytes: &[u8]) -> Option<(Vec<u8>, u32, u32)> {
    let decoder = png::Decoder::new(bytes);
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).ok()?;
    let data = &buf[..info.buffer_size()];
    let rgba = match info.color_type {
        png::ColorType::Rgba => data.to_vec(),
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for chunk in data.chunks_exact(3) {
                out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
            }
            out
        }
        _ => return None,
    };
    Some((rgba, info.width, info.height))
}

fn push_state_to_windows(app: &AppHandle, state: &AppSharedState) {
    let payload = state.bridge_state();
    if let Ok(json) = serde_json::to_string(&payload) {
        let js = format!(
            "if (typeof window.__ownwardApplyDesktopState === 'function') window.__ownwardApplyDesktopState({json});"
        );
        for win in app.webview_windows().values() {
            let _ = win.eval(&js);
        }
    }
}

fn open_external_url(url: &str) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("cmd.exe")
            .creation_flags(0x0800_0000)
            .args(["/c", "start", "", url])
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

fn build_inline_status_data_url(title: &str, detail: &str, show_progress: bool) -> String {
    let esc = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let progress_html = if show_progress {
        "<p><progress aria-label='正在启动'></progress></p>"
    } else {
        ""
    };
    let html = format!(
        r#"<!doctype html><meta charset="utf-8"><title>Ownward</title>
<style>
:root {{ color-scheme: light dark; --bg: #f5f3ee; --fg: #1b1a17; --dim: #75716a; --bd: #d6d1c7; --sf: #ffffff; }}
@media (prefers-color-scheme: dark) {{ :root {{ --bg: #0f1012; --fg: #e6e4df; --dim: #8c8981; --bd: #30343a; --sf: #1a1c20; }} }}
html, body {{ height: 100%; margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.6 system-ui, "Microsoft YaHei UI", sans-serif; }}
main {{ height: 100%; display: grid; place-content: center; text-align: center; gap: 10px; padding: 0 28px; max-width: 460px; margin: 0 auto; }}
h1 {{ font-size: 17px; font-weight: 600; margin: 0; }}
p {{ margin: 0; color: var(--dim); }}
</style>
<main><h1>{}</h1><p>{}</p>{}</main>"#,
        esc(title),
        esc(detail),
        progress_html
    );
    format!(
        "data:text/html;charset=utf-8,{}",
        ownward_windows::percent_encode_component(&html)
    )
}

fn ensure_main_window(
    app: &AppHandle,
    state: &Arc<AppSharedState>,
    initial_route: Option<&str>,
    minimized: bool,
) -> Option<WebviewWindow> {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if let Some(route) = initial_route {
            let origin = state.current_target_origin();
            if let Ok(parsed) = format!("{origin}{route}").parse() {
                let _ = win.navigate(parsed);
            }
        }
        if !minimized {
            let _ = win.show();
            let _ = win.unminimize();
            let _ = win.set_focus();
        }
        return Some(win);
    }

    let origin = state.current_target_origin();
    let full_url = match initial_route {
        Some(r) => format!("{origin}{r}"),
        None => origin.clone(),
    };
    let parsed_url: tauri::Url = full_url
        .parse()
        .or_else(|_| {
            build_inline_status_data_url("正在启动 Ownward", "正在准备本机工作台服务…", true)
                .parse()
        })
        .ok()?;

    let profile_key = {
        let cfg = state.connection.lock().unwrap();
        if cfg.mode == ConnectionMode::Remote {
            format!(
                "remote-{}",
                cfg.active_profile_id.as_deref().unwrap_or("default")
            )
        } else {
            "local".to_string()
        }
    };
    let data_dir = state.paths.state_root.join("webview-data").join(profile_key);
    let _ = fs::create_dir_all(&data_dir);

    let init_script = build_desktop_init_script(&state.bridge_state());
    let state_for_nav = Arc::clone(state);
    let state_for_load = Arc::clone(state);
    let app_for_load = app.clone();

    let mut builder =
        WebviewWindowBuilder::new(app, MAIN_WINDOW_LABEL, WebviewUrl::External(parsed_url))
            .title(state.main_window_title())
            .inner_size(1380.0, 880.0)
            .min_inner_size(375.0, 520.0)
            .visible(!minimized)
            .data_directory(data_dir)
            .initialization_script(&init_script)
            .on_page_load(move |webview, payload| {
                if payload.event() == PageLoadEvent::Finished {
                    let latest = state_for_load.bridge_state();
                    if let Ok(json) = serde_json::to_string(&latest) {
                        let js = format!(
                            "if (typeof window.__ownwardApplyDesktopState === 'function') window.__ownwardApplyDesktopState({json});"
                        );
                        let _ = webview.eval(&js);
                    }
                    let _ = app_for_load
                        .get_webview_window(MAIN_WINDOW_LABEL)
                        .map(|w| w.set_title(&state_for_load.main_window_title()));
                }
            })
            .on_navigation(move |nav_url| {
                let s = nav_url.as_str();
                if s.starts_with("data:text/html") || s.starts_with("about:") || s.starts_with("http://tauri.localhost") || s.starts_with("https://tauri.localhost") || s.starts_with("tauri://") {
                    return true;
                }
                if let Some(route) = parse_app_link_to_workbench_route(s) {
                    return false && !route.is_empty();
                }
                let live_origin = state_for_nav.current_target_origin();
                if same_origin(s, &live_origin) {
                    return true;
                }
                if s.starts_with("http://") || s.starts_with("https://") {
                    open_external_url(s);
                    return false;
                }
                false
            });

    if minimized {
        builder = builder.focused(false);
    }

    let win = builder.build().ok()?;
    let state_for_close = Arc::clone(state);
    let win_clone = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            let quitting = *state_for_close.quitting.lock().unwrap();
            if !quitting {
                // 关闭主窗口时最小化隐藏至系统托盘，保持后台 Runner + daemon 会话不中断
                api.prevent_close();
                let _ = win_clone.hide();
            }
        }
    });

    Some(win)
}

fn spawn_update_check(
    app: AppHandle,
    state: Arc<AppSharedState>,
    user_initiated: bool,
    force_download: bool,
    restart_on_ready: bool,
) {
    std::thread::spawn(move || {
        {
            let mut snap = state.updater_snap.lock().unwrap();
            if matches!(snap.phase.as_str(), "checking" | "downloading" | "installing") {
                return;
            }
            if !user_initiated && snap.phase == "ready" {
                return;
            }
            snap.phase = "checking".to_string();
            snap.error = None;
        }
        push_state_to_windows(&app, &state);

        let custom_feed = std::env::var("OWNWARD_UPDATE_FEED_URL")
            .ok()
            .filter(|s| !s.trim().is_empty());
        let feed_url = custom_feed
            .clone()
            .unwrap_or_else(|| DEFAULT_WINDOWS_FEED_URL.to_string());

        let resp = ureq::get(&feed_url)
            .set("User-Agent", &format!("OwnwardDesktop/{} (Windows)", app_version()))
            .timeout(Duration::from_secs(15))
            .call();

        let body = match resp {
            Ok(r) => match r.into_string() {
                Ok(s) => s,
                Err(e) => {
                    let mut snap = state.updater_snap.lock().unwrap();
                    snap.phase = if user_initiated { "failed" } else { "idle" }.to_string();
                    snap.error = if user_initiated {
                        Some(format!("读取更新源失败: {e}"))
                    } else {
                        None
                    };
                    drop(snap);
                    push_state_to_windows(&app, &state);
                    return;
                }
            },
            Err(ureq::Error::Status(404, _)) if custom_feed.is_none() => {
                // 公开 Pages 尚未推送首版 windows.json 时，回退查询当前连接 daemon 的 /api/app/windows
                let fallback = format!("{}/api/app/windows", state.current_target_origin());
                match ureq::get(&fallback).timeout(Duration::from_secs(5)).call().and_then(|r| r.into_string().map_err(ureq::Error::from)) {
                    Ok(s) => s,
                    Err(_) => {
                        let mut snap = state.updater_snap.lock().unwrap();
                        snap.phase = "upToDate".to_string();
                        snap.available = None;
                        snap.error = None;
                        drop(snap);
                        push_state_to_windows(&app, &state);
                        return;
                    }
                }
            }
            Err(e) => {
                let mut snap = state.updater_snap.lock().unwrap();
                snap.phase = if user_initiated { "failed" } else { "idle" }.to_string();
                snap.error = if user_initiated {
                    Some(format!("拉取更新源失败: {e}"))
                } else {
                    None
                };
                drop(snap);
                push_state_to_windows(&app, &state);
                return;
            }
        };

        let Some(release) = DesktopRelease::parse_json(&body) else {
            let mut snap = state.updater_snap.lock().unwrap();
            snap.phase = if user_initiated { "failed" } else { "idle" }.to_string();
            snap.error = if user_initiated {
                Some("更新元数据格式无效".to_string())
            } else {
                None
            };
            drop(snap);
            push_state_to_windows(&app, &state);
            return;
        };

        if !is_trusted_download_url(&release.download_url, &feed_url) {
            let mut snap = state.updater_snap.lock().unwrap();
            snap.phase = if user_initiated { "failed" } else { "idle" }.to_string();
            snap.error = if user_initiated {
                Some("更新源中的下载地址未通过安全校验".to_string())
            } else {
                None
            };
            drop(snap);
            push_state_to_windows(&app, &state);
            return;
        }

        let now_sec = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let auto_download = {
            let mut prefs = state.updater_prefs.lock().unwrap();
            prefs.last_check_at = now_sec;
            prefs.auto_download
        };
        state.save_updater_prefs();

        let local_build = app_build_number();
        if !has_update(local_build, app_version(), &release) {
            {
                let mut prefs = state.updater_prefs.lock().unwrap();
                if prefs.dismissed_build != 0 {
                    prefs.dismissed_build = 0;
                }
            }
            state.save_updater_prefs();
            cleanup_obsolete_update_caches(&state.paths.updates_cache_dir, local_build);
            let mut snap = state.updater_snap.lock().unwrap();
            snap.phase = "upToDate".to_string();
            snap.available = None;
            snap.dismissed_build = 0;
            snap.mandatory = false;
            drop(snap);
            push_state_to_windows(&app, &state);
            return;
        }

        let mandatory = release.is_mandatory(local_build);
        let can_silent = state.updater_snap.lock().unwrap().can_auto_swap
            && release.supports_silent_zip_update(&feed_url);

        // 若上次会话已下载并通过 SHA-256 解压就绪，直接复用缓存，免重复下载
        if can_silent && release.build > 0 {
            let existing_stage = state
                .paths
                .updates_cache_dir
                .join(release.build.to_string())
                .join("stage");
            if existing_stage.join("Ownward.exe").is_file() {
                {
                    let mut snap = state.updater_snap.lock().unwrap();
                    snap.phase = "ready".to_string();
                    snap.progress = Some(1.0);
                    snap.mandatory = mandatory;
                    snap.auto_swap_ready = true;
                    snap.available = Some(release);
                    snap.staged_dir = Some(existing_stage);
                }
                push_state_to_windows(&app, &state);
                if restart_on_ready {
                    let _ = launch_detached_swap_and_exit(&app, &state, true);
                }
                return;
            }
        }

        {
            let mut snap = state.updater_snap.lock().unwrap();
            snap.phase = "available".to_string();
            snap.mandatory = mandatory;
            snap.available = Some(release.clone());
        }
        push_state_to_windows(&app, &state);

        if can_silent && (auto_download || mandatory || force_download) {
            if download_and_stage_release(&app, &state, &release) && restart_on_ready {
                let _ = launch_detached_swap_and_exit(&app, &state, true);
            }
        }
    });
}

fn download_and_stage_release(
    app: &AppHandle,
    state: &Arc<AppSharedState>,
    release: &DesktopRelease,
) -> bool {
    {
        let mut snap = state.updater_snap.lock().unwrap();
        snap.phase = "downloading".to_string();
        snap.progress = Some(0.0);
        snap.error = None;
    }
    push_state_to_windows(app, state);

    let build_dir = state
        .paths
        .updates_cache_dir
        .join(release.build.to_string());
    if let Err(e) = fs::create_dir_all(&build_dir) {
        fail_updater(app, state, format!("创建更新缓存目录失败: {e}"));
        return false;
    }
    let zip_path = build_dir.join("Ownward-Windows-x64.zip");
    let stage_dir = build_dir.join("stage");

    let resp = match ureq::get(&release.update_url)
        .set("User-Agent", &format!("OwnwardDesktop/{} (Windows)", app_version()))
        .timeout(Duration::from_secs(300))
        .call()
    {
        Ok(r) => r,
        Err(e) => {
            fail_updater(app, state, format!("下载更新包失败: {e}"));
            return false;
        }
    };

    let total = resp
        .header("Content-Length")
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(release.update_size_bytes);

    let mut reader = resp.into_reader();
    let mut out = match File::create(&zip_path) {
        Ok(f) => f,
        Err(e) => {
            fail_updater(app, state, format!("写入更新包失败: {e}"));
            return false;
        }
    };

    let mut downloaded: u64 = 0;
    let mut buf = vec![0u8; 128 * 1024];
    let mut last_emit = 0u64;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if let Err(e) = out.write_all(&buf[..n]) {
                    fail_updater(app, state, format!("落盘更新包失败: {e}"));
                    return false;
                }
                downloaded += n as u64;
                if total > 0 && downloaded.saturating_sub(last_emit) >= 512 * 1024 {
                    last_emit = downloaded;
                    let pct = (downloaded as f64 / total as f64).clamp(0.0, 0.99);
                    state.updater_snap.lock().unwrap().progress = Some(pct);
                    push_state_to_windows(app, state);
                }
            }
            Err(e) => {
                fail_updater(app, state, format!("读取更新流中断: {e}"));
                return false;
            }
        }
    }
    drop(out);

    let actual_sha = match sha256_hex_file(&zip_path) {
        Ok(h) => h,
        Err(e) => {
            fail_updater(app, state, format!("计算更新包 SHA-256 失败: {e}"));
            return false;
        }
    };
    if !actual_sha.eq_ignore_ascii_case(&release.update_sha256) {
        let _ = fs::remove_file(&zip_path);
        fail_updater(
            app,
            state,
            "更新包 SHA-256 校验未通过，已拒绝加载".to_string(),
        );
        return false;
    }

    if let Err(err) = extract_update_zip_safely(&zip_path, &stage_dir) {
        let _ = fs::remove_dir_all(&stage_dir);
        fail_updater(app, state, err);
        return false;
    }

    {
        let mut snap = state.updater_snap.lock().unwrap();
        snap.phase = "ready".to_string();
        snap.progress = Some(1.0);
        snap.auto_swap_ready = true;
        snap.staged_dir = Some(stage_dir);
    }
    push_state_to_windows(app, state);
    true
}

fn fail_updater(app: &AppHandle, state: &Arc<AppSharedState>, msg: String) {
    let mut snap = state.updater_snap.lock().unwrap();
    snap.phase = "failed".to_string();
    snap.progress = None;
    snap.error = Some(msg);
    drop(snap);
    push_state_to_windows(app, state);
}

fn launch_detached_swap_and_exit(app: &AppHandle, state: &Arc<AppSharedState>, relaunch: bool) -> bool {
    let staged_dir = {
        let mut snap = state.updater_snap.lock().unwrap();
        if snap.phase != "ready" || !snap.auto_swap_ready {
            return false;
        }
        let Some(dir) = snap.staged_dir.clone() else {
            return false;
        };
        snap.phase = "installing".to_string();
        dir
    };
    push_state_to_windows(app, state);

    let helper_src = state.paths.program_dir.join("ownward-updater-helper.exe");
    if !helper_src.is_file() {
        return false;
    }
    let helper_tmp = std::env::temp_dir().join(format!(
        "ownward-updater-helper-{}.exe",
        std::process::id()
    ));
    if fs::copy(&helper_src, &helper_tmp).is_err() {
        return false;
    }

    *state.quitting.lock().unwrap() = true;
    state
        .supervisor
        .lock()
        .unwrap()
        .stop_all(Duration::from_secs(12));

    let cleanup_parent = staged_dir.parent().map(Path::to_path_buf);
    let helper_log = state.paths.data_root.join("logs").join("updater-helper.log");
    let mut cmd = Command::new(&helper_tmp);
    cmd.current_dir(std::env::temp_dir());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.args([
        "--wait-pid",
        &std::process::id().to_string(),
        "--target-dir",
        &state.paths.program_dir.to_string_lossy(),
        "--stage-dir",
        &staged_dir.to_string_lossy(),
        "--log-file",
        &helper_log.to_string_lossy(),
        "--relaunch",
        if relaunch { "1" } else { "0" },
    ]);
    if let Some(clean) = cleanup_parent {
        cmd.args(["--cleanup-dir", &clean.to_string_lossy()]);
    }
    if cmd.spawn().is_ok() {
        app.exit(0);
        return true;
    }
    false
}

fn graceful_quit_application(app: &AppHandle, state: &Arc<AppSharedState>) {
    *state.quitting.lock().unwrap() = true;
    let should_swap_on_quit = {
        let snap = state.updater_snap.lock().unwrap();
        snap.phase == "ready" && snap.auto_swap_ready && snap.install_on_quit
    };
    if should_swap_on_quit && launch_detached_swap_and_exit(app, state, false) {
        return;
    }
    state
        .supervisor
        .lock()
        .unwrap()
        .stop_all(Duration::from_secs(10));
    app.exit(0);
}

/// 向远程 Ownward 主机发起 `POST /api/auth/session` 鉴权握手（对齐 `clients/macos/ConnectionManager.swift`）：
/// - 校验证书/连通性、令牌有效性（401 / 429 / 404 / `authenticated == false`）；
/// - 提取服务端签发的 `Set-Cookie`（`ownward_token` + `ownward_ui_session`），绝不将令牌拼入 URL。
fn verify_remote_handshake(origin_url: &str, token: Option<&str>) -> Result<Vec<String>, String> {
    let endpoint = format!("{}/api/auth/session", origin_url.trim_end_matches('/'));
    let mut req = ureq::post(&endpoint)
        .set("Content-Type", "application/json")
        .set(
            "User-Agent",
            &format!("OwnwardDesktop/{} (Windows)", app_version()),
        )
        .timeout(Duration::from_secs(10));
    if let Some(tok) = token.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.set("Authorization", &format!("Bearer {tok}"));
    }

    let resp = match req.send_string("{}") {
        Ok(r) => r,
        Err(ureq::Error::Status(401, _)) => {
            return Err("访问令牌无效或未授权，请核对远程主机 data/secrets/api-token.txt".to_string());
        }
        Err(ureq::Error::Status(429, _)) => {
            return Err("令牌验证失败次数过多，远程主机已触发限流保护，请 10 分钟后再试".to_string());
        }
        Err(ureq::Error::Status(404, _)) => {
            return Err("远端 Ownward 服务端版本较旧（缺少 /api/auth/session），请先升级主机服务端".to_string());
        }
        Err(ureq::Error::Status(code, _)) => {
            return Err(format!("远程服务器返回异常状态码（HTTP {code}）"));
        }
        Err(e) => {
            return Err(format!("无法连接远程服务器：{e}"));
        }
    };

    let set_cookies: Vec<String> = resp
        .all("Set-Cookie")
        .into_iter()
        .map(|s| s.to_string())
        .collect();

    if let Ok(body_json) = resp.into_json::<serde_json::Value>() {
        let auth_required = body_json
            .get("authRequired")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let authenticated = body_json
            .get("authenticated")
            .and_then(|v| v.as_bool())
            .unwrap_or(!auth_required);
        if auth_required && !authenticated {
            return Err("远程主机已开启访问鉴权，请填写有效的访问令牌（API Token）".to_string());
        }
    }

    Ok(set_cookies)
}

fn navigate_main_window_to_target(
    app: &AppHandle,
    state: &Arc<AppSharedState>,
    target_origin: &str,
    set_cookies: &[String],
) {
    let win = match app.get_webview_window(MAIN_WINDOW_LABEL) {
        Some(existing) => existing,
        None => {
            let Some(created) = ensure_main_window(app, state, None, false) else {
                return;
            };
            created
        }
    };

    for cookie in parse_set_cookies_for_origin(set_cookies, target_origin) {
        let _ = win.set_cookie(cookie);
    }

    let _ = win.set_title(&state.main_window_title());
    if let Ok(parsed) = target_origin.parse::<tauri::Url>() {
        let _ = win.navigate(parsed);
    }
    let _ = win.show();
    let _ = win.unminimize();
    let _ = win.set_focus();
    push_state_to_windows(app, state);
}

fn switch_to_local_internal(app: &AppHandle, shared: &Arc<AppSharedState>) {
    {
        let mut cfg = shared.connection.lock().unwrap();
        cfg.mode = ConnectionMode::Local;
        let _ = save_connection_config(&shared.paths.connection_file, &cfg);
    }
    if let Ok(port) = shared
        .supervisor
        .lock()
        .unwrap()
        .ensure_started(app_version(), app_build_number())
    {
        *shared.local_port.lock().unwrap() = port;
    }
    let local_origin = shared.current_target_origin();
    navigate_main_window_to_target(app, shared, &local_origin, &[]);
}

/// 注意：必须保持 `async` 以在 Tauri 异步线程池（非 Windows WebView2 UI 线程）执行，
/// 彻底规避 Windows 下同步 command 内调用 `WebviewWindowBuilder::build()` / `set_cookie()` 引发的 WebView2 COM 死锁（wry#583）。
#[tauri::command]
async fn desktop_post(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppSharedState>>,
    action: String,
    payload: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let shared = Arc::clone(&state);
    let map = payload.and_then(|v| v.as_object().cloned()).unwrap_or_default();

    match action.as_str() {
        "getState" => {
            push_state_to_windows(&app, &shared);
        }
        "checkUpdate" => {
            spawn_update_check(app.clone(), Arc::clone(&shared), true, false, false);
        }
        "downloadUpdate" => {
            let feed_url = std::env::var("OWNWARD_UPDATE_FEED_URL")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| DEFAULT_WINDOWS_FEED_URL.to_string());
            let known = {
                let snap = shared.updater_snap.lock().unwrap();
                if snap.phase == "available" && snap.can_auto_swap {
                    snap.available
                        .clone()
                        .filter(|r| r.supports_silent_zip_update(&feed_url))
                } else {
                    None
                }
            };
            if let Some(rel) = known {
                let app_c = app.clone();
                let st_c = Arc::clone(&shared);
                std::thread::spawn(move || {
                    let _ = download_and_stage_release(&app_c, &st_c, &rel);
                });
            } else {
                spawn_update_check(app.clone(), Arc::clone(&shared), true, true, false);
            }
        }
        "restartAndInstall" => {
            if !launch_detached_swap_and_exit(&app, &shared, true) {
                let feed_url = std::env::var("OWNWARD_UPDATE_FEED_URL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| DEFAULT_WINDOWS_FEED_URL.to_string());
                let known = {
                    let snap = shared.updater_snap.lock().unwrap();
                    if snap.phase == "available" && snap.can_auto_swap {
                        snap.available
                            .clone()
                            .filter(|r| r.supports_silent_zip_update(&feed_url))
                    } else {
                        None
                    }
                };
                if let Some(rel) = known {
                    let app_c = app.clone();
                    let st_c = Arc::clone(&shared);
                    std::thread::spawn(move || {
                        if download_and_stage_release(&app_c, &st_c, &rel) {
                            let _ = launch_detached_swap_and_exit(&app_c, &st_c, true);
                        }
                    });
                } else if let Some(rel) = shared.updater_snap.lock().unwrap().available.clone() {
                    if is_trusted_download_url(&rel.download_url, &feed_url) {
                        open_external_url(&rel.download_url);
                    }
                }
            }
        }
        "installUpdate" => {
            if !launch_detached_swap_and_exit(&app, &shared, true) {
                let feed_url = std::env::var("OWNWARD_UPDATE_FEED_URL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| DEFAULT_WINDOWS_FEED_URL.to_string());
                let known_silent = {
                    let snap = shared.updater_snap.lock().unwrap();
                    if snap.phase == "available" && snap.can_auto_swap {
                        snap.available
                            .clone()
                            .filter(|r| r.supports_silent_zip_update(&feed_url))
                    } else {
                        None
                    }
                };
                if let Some(rel) = known_silent {
                    let app_c = app.clone();
                    let st_c = Arc::clone(&shared);
                    std::thread::spawn(move || {
                        if download_and_stage_release(&app_c, &st_c, &rel) {
                            let _ = launch_detached_swap_and_exit(&app_c, &st_c, true);
                        }
                    });
                } else {
                    let url = shared
                        .updater_snap
                        .lock()
                        .unwrap()
                        .available
                        .as_ref()
                        .map(|r| {
                            if is_trusted_download_url(&r.download_url, &feed_url) {
                                r.download_url.clone()
                            } else {
                                r.release_url.clone()
                            }
                        })
                        .unwrap_or_else(|| "https://github.com/whtis/ownward/releases".to_string());
                    open_external_url(&url);
                }
            }
        }
        "dismissUpdate" => {
            let build = map
                .get("build")
                .and_then(|v| v.as_u64())
                .or_else(|| {
                    shared
                        .updater_snap
                        .lock()
                        .unwrap()
                        .available
                        .as_ref()
                        .map(|r| r.build)
                })
                .unwrap_or(0);
            shared.updater_prefs.lock().unwrap().dismissed_build = build;
            shared.updater_snap.lock().unwrap().dismissed_build = build;
            shared.save_updater_prefs();
            push_state_to_windows(&app, &shared);
        }
        "setPreferences" => {
            let mut trigger_dl: Option<DesktopRelease> = None;
            let feed_url = std::env::var("OWNWARD_UPDATE_FEED_URL")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| DEFAULT_WINDOWS_FEED_URL.to_string());
            {
                let mut prefs = shared.updater_prefs.lock().unwrap();
                let mut snap = shared.updater_snap.lock().unwrap();
                if let Some(ad) = map.get("autoDownload").and_then(|v| v.as_bool()) {
                    prefs.auto_download = ad;
                    snap.auto_download = ad;
                    if ad && snap.phase == "available" && snap.can_auto_swap {
                        trigger_dl = snap
                            .available
                            .clone()
                            .filter(|r| r.supports_silent_zip_update(&feed_url));
                    }
                }
                if let Some(iq) = map.get("installOnQuit").and_then(|v| v.as_bool()) {
                    prefs.install_on_quit = iq;
                    snap.install_on_quit = iq;
                }
            }
            shared.save_updater_prefs();
            push_state_to_windows(&app, &shared);
            if let Some(rel) = trigger_dl {
                let app_c = app.clone();
                let st_c = Arc::clone(&shared);
                std::thread::spawn(move || {
                    let _ = download_and_stage_release(&app_c, &st_c, &rel);
                });
            }
        }
        "setLocalNotifications" => {
            if let Some(en) = map.get("enabled").and_then(|v| v.as_bool()) {
                let mut cfg = shared.connection.lock().unwrap();
                cfg.local_notifications_enabled = en;
                let _ = save_connection_config(&shared.paths.connection_file, &cfg);
            }
            push_state_to_windows(&app, &shared);
        }
        "switchToLocal" => {
            switch_to_local_internal(&app, &shared);
        }
        "switchToProfile" => {
            let pid = map
                .get("profileId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let from_panel = map
                .get("fromPanel")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if pid.is_empty() {
                return Err("缺少目标设备 ID".to_string());
            }
            let target_url = {
                let cfg = shared.connection.lock().unwrap();
                cfg.profiles
                    .iter()
                    .find(|p| p.id == pid)
                    .map(|p| p.url.clone())
            }
            .ok_or_else(|| "未找到该远程设备配置".to_string())?;

            let token = shared.tokens.load_token(&pid);
            let cookies = match verify_remote_handshake(&target_url, token.as_deref()) {
                Ok(c) => c,
                Err(err) => {
                    push_state_to_windows(&app, &shared);
                    if !from_panel {
                        open_connection_manager_window(
                            &app,
                            &shared,
                            Some("edit"),
                            Some(&pid),
                            Some(&err),
                        );
                    }
                    return Err(err);
                }
            };

            let now_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .ok();
            {
                let mut cfg = shared.connection.lock().unwrap();
                if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == pid) {
                    p.last_connected_at = now_ms;
                }
                cfg.mode = ConnectionMode::Remote;
                cfg.active_profile_id = Some(pid);
                let _ = save_connection_config(&shared.paths.connection_file, &cfg);
            }
            // 切到远程客户端模式时自动停掉本机双进程零空转
            shared
                .supervisor
                .lock()
                .unwrap()
                .stop_all(Duration::from_secs(8));
            navigate_main_window_to_target(&app, &shared, &target_url, &cookies);
        }
        "openConnectionSettings" => {
            let mode = map.get("mode").and_then(|v| v.as_str());
            let profile_id = map.get("profileId").and_then(|v| v.as_str());
            let err = map.get("error").and_then(|v| v.as_str());
            open_connection_manager_window(&app, &shared, mode, profile_id, err);
        }
        "closeConnectionSettings" => {
            if let Some(conn_win) = app.get_webview_window("connection-settings") {
                let _ = conn_win.destroy();
            }
        }
        "saveRemoteProfile" => {
            let raw_url = map.get("url").and_then(|v| v.as_str()).unwrap_or("");
            let name = map
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let token = map
                .get("token")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let connect_now = map
                .get("connect")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let edit_id = map
                .get("profileId")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

            let clean_url = normalize_remote_url(raw_url)?;
            let effective_token = if !token.is_empty() {
                Some(token.clone())
            } else {
                edit_id
                    .as_deref()
                    .and_then(|id| shared.tokens.load_token(id))
            };

            let cookies = if connect_now {
                verify_remote_handshake(&clean_url, effective_token.as_deref())?
            } else {
                Vec::new()
            };

            let profile_id = edit_id.unwrap_or_else(|| {
                format!(
                    "srv-{}",
                    SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_millis())
                        .unwrap_or(0)
                )
            });
            if !token.is_empty() {
                shared.tokens.save_token(&profile_id, &token)?;
            }
            let now_ms = if connect_now {
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .ok()
            } else {
                None
            };
            {
                let mut cfg = shared.connection.lock().unwrap();
                if let Some(existing) = cfg.profiles.iter_mut().find(|p| p.id == profile_id) {
                    existing.name = name;
                    existing.url = clean_url.clone();
                    if now_ms.is_some() {
                        existing.last_connected_at = now_ms;
                    }
                } else {
                    cfg.profiles.push(ServerProfile {
                        id: profile_id.clone(),
                        name,
                        url: clean_url.clone(),
                        last_connected_at: now_ms,
                    });
                }
                if connect_now {
                    cfg.mode = ConnectionMode::Remote;
                    cfg.active_profile_id = Some(profile_id);
                }
                save_connection_config(&shared.paths.connection_file, &cfg)?;
            }

            if connect_now {
                shared
                    .supervisor
                    .lock()
                    .unwrap()
                    .stop_all(Duration::from_secs(8));
                if let Some(conn_win) = app.get_webview_window("connection-settings") {
                    let _ = conn_win.destroy();
                }
                navigate_main_window_to_target(&app, &shared, &clean_url, &cookies);
            } else {
                push_state_to_windows(&app, &shared);
            }
        }
        "deleteRemoteProfile" => {
            let pid = map
                .get("profileId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if !pid.is_empty() {
                shared.tokens.delete_token(&pid);
                let was_active_remote = {
                    let mut cfg = shared.connection.lock().unwrap();
                    cfg.profiles.retain(|p| p.id != pid);
                    let was_active = cfg.mode == ConnectionMode::Remote
                        && cfg.active_profile_id.as_deref() == Some(pid.as_str());
                    if cfg.active_profile_id.as_deref() == Some(pid.as_str()) {
                        cfg.active_profile_id = None;
                    }
                    if was_active {
                        cfg.mode = ConnectionMode::Local;
                    }
                    let _ = save_connection_config(&shared.paths.connection_file, &cfg);
                    was_active
                };
                if was_active_remote {
                    switch_to_local_internal(&app, &shared);
                } else {
                    push_state_to_windows(&app, &shared);
                }
            }
        }
        "clearProfileToken" => {
            if let Some(pid) = map.get("profileId").and_then(|v| v.as_str()) {
                shared.tokens.delete_token(pid);
                push_state_to_windows(&app, &shared);
            }
        }
        "authExpired" => {
            let active_id = shared.connection.lock().unwrap().active_profile_id.clone();
            open_connection_manager_window(
                &app,
                &shared,
                Some("edit"),
                active_id.as_deref(),
                Some("远程访问令牌已失效或未授权，请重新验证访问令牌"),
            );
        }
        _ => {}
    }

    Ok(serde_json::json!({
        "ok": true,
        "state": shared.bridge_state(),
    }))
}

fn open_connection_manager_window(
    app: &AppHandle,
    state: &Arc<AppSharedState>,
    mode: Option<&str>,
    profile_id: Option<&str>,
    initial_error: Option<&str>,
) {
    let resolved_mode = match mode {
        Some("add") => "add",
        Some("edit") if profile_id.map(|s| !s.is_empty()).unwrap_or(false) => "edit",
        _ => "list",
    };

    if let Some(win) = app.get_webview_window("connection-settings") {
        let payload = serde_json::json!({
            "mode": resolved_mode,
            "profileId": profile_id.unwrap_or(""),
            "error": initial_error.unwrap_or(""),
            "state": state.bridge_state(),
        });
        if let Ok(json) = serde_json::to_string(&payload) {
            let js = format!(
                "if (typeof window.__ownwardOpenConnectionMode === 'function') window.__ownwardOpenConnectionMode({json});"
            );
            let _ = win.eval(&js);
        }
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        return;
    }

    let mut page = format!("connection.html?mode={resolved_mode}");
    if let Some(pid) = profile_id.filter(|s| !s.is_empty()) {
        page.push_str(&format!(
            "&profileId={}",
            ownward_windows::percent_encode_component(pid)
        ));
    }
    if let Some(err) = initial_error.filter(|s| !s.is_empty()) {
        page.push_str(&format!(
            "&error={}",
            ownward_windows::percent_encode_component(err)
        ));
    }

    let init = build_desktop_init_script(&state.bridge_state());
    let _ = WebviewWindowBuilder::new(
        app,
        "connection-settings",
        WebviewUrl::App(PathBuf::from(page)),
    )
    .title("连接与服务器")
    .inner_size(520.0, 440.0)
    .min_inner_size(440.0, 380.0)
    .resizable(true)
    .center()
    .initialization_script(&init)
    .build();
}

fn start_background_guardian(app: AppHandle, state: Arc<AppSharedState>) {
    // 1. 后台静默更新检查（启动 10s + 每 4h，严守 docs/app-guidelines.md §2 非打扰原则）
    let app_for_upd = app.clone();
    let state_for_upd = Arc::clone(&state);
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(10));
        loop {
            if *state_for_upd.quitting.lock().unwrap() {
                break;
            }
            if state_for_upd.install_kind() == "bundled" {
                spawn_update_check(
                    app_for_upd.clone(),
                    Arc::clone(&state_for_upd),
                    false,
                    false,
                    false,
                );
            }
            std::thread::sleep(Duration::from_secs(4 * 3600));
        }
    });

    // 2. 本机服务守护 + 阿柴系统托盘状态同步 + 原生通知转发
    std::thread::spawn(move || {
        let mut last_tray_state = AchaiTrayState::Offline;
        let mut last_notified_feed_ts: u64 = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mut consecutive_unhealthy: u32 = 0;

        loop {
            if *state.quitting.lock().unwrap() {
                break;
            }

            let is_local = state.connection.lock().unwrap().mode == ConnectionMode::Local;
            if is_local {
                let start_res = state
                    .supervisor
                    .lock()
                    .unwrap()
                    .ensure_started(app_version(), app_build_number());
                if let Ok(port) = start_res {
                    *state.local_port.lock().unwrap() = port;
                }
            }

            let origin = state.current_target_origin();
            let auth_token = {
                let cfg = state.connection.lock().unwrap();
                if cfg.mode == ConnectionMode::Remote {
                    cfg.active_profile_id
                        .as_deref()
                        .and_then(|id| state.tokens.load_token(id))
                } else {
                    None
                }
            };

            let fetch_json = |path: &str| -> Option<serde_json::Value> {
                let mut req = ureq::get(&format!("{origin}{path}")).timeout(Duration::from_secs(2));
                if let Some(ref tok) = auth_token {
                    req = req.set("Authorization", &format!("Bearer {tok}"));
                }
                req.call().ok()?.into_json().ok()
            };

            let reachable = fetch_json("/api/state").is_some();
            if is_local && !reachable {
                consecutive_unhealthy += 1;
                // 若刚升级的新版 runtime 连续 10 次（约 30s）无法响应 /api/state，自动回滚上一版
                if consecutive_unhealthy == 10 {
                    let _ = state.supervisor.lock().unwrap().rollback_if_available();
                }
            } else {
                consecutive_unhealthy = 0;
            }

            let mut pending_decisions = 0usize;
            let mut needs_you = 0usize;
            let mut failed_unread = 0usize;
            let mut running = 0usize;

            if reachable {
                if let Some(dec) = fetch_json("/api/decisions?state=pending") {
                    pending_decisions = dec
                        .get("decisions")
                        .or_else(|| dec.get("items"))
                        .and_then(|v| v.as_array())
                        .map(|a| a.len())
                        .unwrap_or(0);
                }
                if let Some(work) = fetch_json("/api/work/items") {
                    if let Some(items) = work.get("items").and_then(|v| v.as_array()) {
                        for item in items {
                            let col = item.get("column").and_then(|v| v.as_str()).unwrap_or("");
                            let unread = item
                                .get("unread")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            match col {
                                "needs_you" | "attention" => needs_you += 1,
                                "running" => running += 1,
                                "failed" if unread => failed_unread += 1,
                                _ => {}
                            }
                        }
                    }
                }

                // 原生系统通知（仅转发需处理的最新告警，不干扰免打扰）
                let notify_on = state.connection.lock().unwrap().local_notifications_enabled;
                if notify_on {
                    if let Some(feed) = fetch_json("/api/feed?limit=5") {
                        if let Some(rows) = feed.get("items").and_then(|v| v.as_array()) {
                            for row in rows.iter().rev() {
                                let ts = row.get("ts").and_then(|v| v.as_u64()).unwrap_or(0);
                                let level =
                                    row.get("level").and_then(|v| v.as_str()).unwrap_or("fyi");
                                if ts > last_notified_feed_ts && level != "fyi" {
                                    last_notified_feed_ts = ts;
                                    let text = row
                                        .get("text")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("有一项任务需要你关注");
                                    let first_line = text.lines().next().unwrap_or("Ownward");
                                    let _ = app
                                        .notification()
                                        .builder()
                                        .title("Ownward")
                                        .body(first_line)
                                        .show();
                                }
                            }
                        }
                    }
                }
            }

            let next_tray = reduce_achai_tray_state(
                reachable,
                pending_decisions,
                needs_you,
                failed_unread,
                running,
            );
            if let Some(tray) = app.tray_by_id(TRAY_ID) {
                let mode_label = if is_local { "本机" } else { "远程" };
                let _ = tray.set_tooltip(Some(next_tray.tooltip(
                    pending_decisions.max(needs_you),
                    running,
                    mode_label,
                )));
                if next_tray != last_tray_state {
                    last_tray_state = next_tray;
                    let (ref rgba, w, h) = state.base_tray_rgba;
                    let badged = overlay_status_dot_rgba(rgba, w, h, next_tray);
                    let _ = tray.set_icon(Some(Image::new_owned(badged, w, h)));
                }
            }

            std::thread::sleep(Duration::from_secs(3));
        }
    });
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let start_minimized = args.iter().any(|a| a == "--minimized");
    let initial_deep_link = args
        .iter()
        .find_map(|a| parse_app_link_to_workbench_route(a));

    let shared = Arc::new(AppSharedState::new());
    // 尽早将进程工作目录切至 %TEMP%，防止 Ownward.exe 或 WebView2 子进程占用安装目录句柄阻塞后续静默更新
    let _ = std::env::set_current_dir(std::env::temp_dir());
    if shared.connection.lock().unwrap().mode == ConnectionMode::Local {
        if let Ok(port) = shared
            .supervisor
            .lock()
            .unwrap()
            .ensure_started(app_version(), app_build_number())
        {
            *shared.local_port.lock().unwrap() = port;
        }
    }

    let shared_for_single = Arc::clone(&shared);
    let shared_for_setup = Arc::clone(&shared);

    tauri::Builder::default()
        .manage(Arc::clone(&shared))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_single_instance::init(move |app, argv, _cwd| {
            if argv.iter().any(|a| a == "--quit") {
                graceful_quit_application(app, &shared_for_single);
                return;
            }
            let route = argv
                .iter()
                .find_map(|a| parse_app_link_to_workbench_route(a));
            let _ = ensure_main_window(app, &shared_for_single, route.as_deref(), false);
        }))
        .invoke_handler(tauri::generate_handler![desktop_post])
        .setup(move |app| {
            let handle = app.handle().clone();
            let open_item = MenuItem::with_id(&handle, "open", "打开工作台", true, None::<&str>)?;
            let conn_item = MenuItem::with_id(
                &handle,
                "connect",
                "连接与服务器…",
                true,
                None::<&str>,
            )?;
            let update_item =
                MenuItem::with_id(&handle, "update", "检查更新…", true, None::<&str>)?;
            let autostart_item = CheckMenuItem::with_id(
                &handle,
                "autostart",
                "开机自动启动",
                true,
                is_autostart_enabled(),
                None::<&str>,
            )?;
            let sep1 = PredefinedMenuItem::separator(&handle)?;
            let sep2 = PredefinedMenuItem::separator(&handle)?;
            let quit_item = MenuItem::with_id(&handle, "quit", "退出 Ownward", true, None::<&str>)?;
            let menu = Menu::with_items(
                &handle,
                &[
                    &open_item,
                    &sep1,
                    &conn_item,
                    &update_item,
                    &autostart_item,
                    &sep2,
                    &quit_item,
                ],
            )?;

            let (ref rgba, w, h) = shared_for_setup.base_tray_rgba;
            let initial_icon = Image::new_owned(
                overlay_status_dot_rgba(rgba, w, h, AchaiTrayState::Offline),
                w,
                h,
            );

            let state_menu = Arc::clone(&shared_for_setup);
            let autostart_ref = autostart_item.clone();
            let state_click = Arc::clone(&shared_for_setup);

            TrayIconBuilder::with_id(TRAY_ID)
                .icon(initial_icon)
                .tooltip("Ownward · 正在启动…")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app_handle, ev| match ev.id().as_ref() {
                    "open" => {
                        let _ = ensure_main_window(app_handle, &state_menu, None, false);
                    }
                    "connect" => {
                        let app_cloned = app_handle.clone();
                        let state_cloned = Arc::clone(&state_menu);
                        std::thread::spawn(move || {
                            open_connection_manager_window(
                                &app_cloned,
                                &state_cloned,
                                Some("list"),
                                None,
                                None,
                            );
                        });
                    }
                    "update" => {
                        let _ = ensure_main_window(
                            app_handle,
                            &state_menu,
                            Some("/?tab=settings&section=about"),
                            false,
                        );
                        spawn_update_check(
                            app_handle.clone(),
                            Arc::clone(&state_menu),
                            true,
                            false,
                            false,
                        );
                    }
                    "autostart" => {
                        let next = !is_autostart_enabled();
                        if set_autostart_enabled(&state_menu.exe_path, next).is_ok() {
                            let _ = autostart_ref.set_checked(next);
                        }
                    }
                    "quit" => {
                        graceful_quit_application(app_handle, &state_menu);
                    }
                    _ => {}
                })
                .on_tray_icon_event(move |tray, ev| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = ev
                    {
                        let _ = ensure_main_window(tray.app_handle(), &state_click, None, false);
                    }
                })
                .build(&handle)?;

            let _ = ensure_main_window(
                &handle,
                &shared_for_setup,
                initial_deep_link.as_deref(),
                start_minimized,
            );
            start_background_guardian(handle, Arc::clone(&shared_for_setup));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Ownward Windows desktop application");
}
