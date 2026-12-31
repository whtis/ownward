#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use ownward_windows::connection::{
    action_allowed, adapt_route_for_current_path, build_bridge_state_json, build_desktop_init_script,
    is_panel_url, load_connection_config, random_key, same_origin, save_connection_config,
    verify_remote_handshake, ConnectionMode, PersistedConnectionConfig, ProfileEdit,
    SessionCookies, TokenStore, Workbench, PANEL_LABEL, WORKBENCH_PATHS_JS,
};
#[cfg(not(windows))]
use ownward_windows::connection::MemoryTokenStore;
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
    cleanup_obsolete_update_caches, extract_update_zip_safely, has_update, is_active_swap_running,
    is_cached_stage_valid, is_pid_alive, is_trusted_download_url, request_swap_relaunch,
    sha256_hex_file, validate_staged_release, write_stage_receipt, write_swap_lock_for_pid,
    DesktopRelease, UpdateApplyReceipt, UpdaterPreferences, UpdaterSnapshot,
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
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_notification::NotificationExt;

const TRAY_ID: &str = "achai-tray";
const EMBEDDED_TRAY_PNG: &[u8] = include_bytes!("../icons/32x32.png");

struct AppSharedState {
    exe_path: PathBuf,
    paths: WindowsPaths,
    supervisor: Mutex<LocalServiceSupervisor>,
    connection: Mutex<PersistedConnectionConfig>,
    connection_ops: Mutex<()>,
    workbench: Mutex<Option<Workbench>>,
    settings_key: String,
    tokens: Box<dyn TokenStore>,
    updater_prefs: Mutex<UpdaterPreferences>,
    updater_snap: Mutex<UpdaterSnapshot>,
    apply_failed_build: Mutex<u64>,
    update_menu_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    local_port: Mutex<u16>,
    swap_in_progress: Mutex<bool>,
    quitting: Mutex<bool>,
    base_tray_rgba: (Vec<u8>, u32, u32),
}

impl AppSharedState {
    fn new(skip_dir_probe: bool) -> Self {
        let exe_path = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("Ownward.exe"));
        let paths = WindowsPaths::resolve(&exe_path);
        let connection = load_connection_config(&paths.connection_file);
        let updater_prefs: UpdaterPreferences = fs::read_to_string(&paths.updater_prefs_file)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let can_auto_swap = if skip_dir_probe {
            false
        } else {
            paths.bundled_runtime_zip().is_file() && is_dir_writable(&paths.program_dir)
        };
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
            connection_ops: Mutex::new(()),
            workbench: Mutex::new(None),
            settings_key: random_key().expect("无法初始化本地连接面板"),
            tokens,
            updater_prefs: Mutex::new(updater_prefs),
            updater_snap: Mutex::new(updater_snap),
            apply_failed_build: Mutex::new(0),
            update_menu_item: Mutex::new(None),
            local_port: Mutex::new(local_port),
            swap_in_progress: Mutex::new(false),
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

    fn active_workbench(&self) -> Option<Workbench> {
        let cfg = self.connection.lock().unwrap();
        let port = *self.local_port.lock().unwrap();
        self.workbench
            .lock()
            .unwrap()
            .clone()
            .filter(|w| w.matches(&cfg, port))
    }

    fn save_connection(&self, next: &PersistedConnectionConfig) -> Result<(), String> {
        save_connection_config(&self.paths.connection_file, next)?;
        *self.connection.lock().unwrap() = next.clone();
        Ok(())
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
        let mut json = self.project_connection(&cfg);
        let port = *self.local_port.lock().unwrap();
        json["workbenchReady"] = self
            .workbench
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|w| w.matches(&cfg, port))
            .into();
        json
    }

    fn project_connection(&self, cfg: &PersistedConnectionConfig) -> serde_json::Value {
        let snap = self.updater_snap.lock().unwrap();
        let port = *self.local_port.lock().unwrap();
        build_bridge_state_json(
            cfg,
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

fn sync_tray_update_menu_label(state: &AppSharedState) {
    let label = {
        let snap = state.updater_snap.lock().unwrap();
        if snap.phase == "ready" && snap.auto_swap_ready {
            if let Some(ref rel) = snap.available {
                format!("重启并更新至 v{}…", rel.version_name)
            } else {
                "重启并更新…".to_string()
            }
        } else if snap.phase == "downloading" {
            "正在后台下载更新…".to_string()
        } else {
            "检查更新…".to_string()
        }
    };
    if let Ok(guard) = state.update_menu_item.lock() {
        if let Some(ref item) = *guard {
            let _ = item.set_text(label);
        }
    }
}

fn push_state_to_windows(app: &AppHandle, state: &AppSharedState) {
    sync_tray_update_menu_label(state);
    let payload = state.bridge_state();
    let js = format!(
        "if (window === window.top && typeof window.__ownwardApplyDesktopState === 'function') window.__ownwardApplyDesktopState({payload});"
    );
    if let Some(win) = app.get_webview_window(PANEL_LABEL) {
        let _ = win.eval(&js);
    }
    if let Some(active) = state.active_workbench() {
        if payload["serverOrigin"] == active.origin
            && payload["activeProfileId"] == active.profile_id.as_deref().unwrap_or("")
        {
            if let Some(win) = app.get_webview_window(&active.label) {
                let _ = win.eval(format!(
                    "if (location.origin === {} && {}.includes(location.pathname)) {{ {js} }}",
                    payload["serverOrigin"],
                    WORKBENCH_PATHS_JS
                ));
            }
        }
    }
}

/// 启动时对账上次脱离进程更新回执：
/// - 若当前构建号已达到目标构建：立即清理回执与过期缓存（离线启动同样生效）；
/// - 若上次更新失败或助手异常中断：透出真实失败原因，不再静默回落造成反复重下循环。
fn reconcile_previous_update_receipt(state: &AppSharedState) {
    let local_build = app_build_number();
    cleanup_obsolete_update_caches(&state.paths.updates_cache_dir, local_build);
    let receipt_path = state.paths.update_receipt_file();
    let Some(receipt) = UpdateApplyReceipt::load(&receipt_path) else {
        return;
    };
    if receipt.target_build > 0 && local_build >= receipt.target_build {
        UpdateApplyReceipt::clear(&receipt_path);
        return;
    }

    let ver_label = if receipt.target_version.is_empty() {
        format!("构建 {}", receipt.target_build)
    } else if receipt.target_build > 0 {
        format!("v{}（构建 {}）", receipt.target_version, receipt.target_build)
    } else {
        format!("v{}", receipt.target_version)
    };

    let err_msg = if receipt.status == "failed" {
        let detail = receipt
            .error
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("安装目录被占用或权限不足");
        Some(format!(
            "上次自动更新至 {ver_label} 未能生效：{detail}。请关闭占用安装目录的窗口或终端后重试，或前往发行页下载 Setup 安装程序覆盖升级。"
        ))
    } else if receipt.status == "succeeded"
        && local_build > 0
        && receipt.target_build > 0
        && local_build < receipt.target_build
    {
        Some(format!(
            "上次更新至 {ver_label} 已显示替换完成，但本次启动仍运行旧版本（构建 {local_build}）。请检查是否通过旧目录快捷方式启动，或安全软件拦截恢复了旧文件，建议重新运行 Setup 安装程序。"
        ))
    } else if receipt.status == "pending"
        && (receipt.helper_pid == 0 || !is_pid_alive(receipt.helper_pid))
    {
        Some(format!(
            "上次自动更新至 {ver_label} 过程异常中断，当前仍运行旧版本。请点「检查更新」重试，或下载 Setup 安装程序覆盖升级。"
        ))
    } else {
        None
    };

    if let Some(msg) = err_msg {
        *state.apply_failed_build.lock().unwrap() = receipt.target_build;
        let mut snap = state.updater_snap.lock().unwrap();
        snap.phase = "failed".to_string();
        snap.error = Some(msg);
        UpdateApplyReceipt::clear(&receipt_path);
    }
}

fn open_external_url(url: &str) {
    let Ok(target) = tauri::Url::parse(url) else {
        return;
    };
    if !matches!(target.scheme(), "http" | "https")
        || !target.username().is_empty()
        || target.password().is_some()
    {
        return;
    }
    let url = target.as_str();
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let wide: Vec<u16> = url.encode_utf16().chain([0]).collect();
        // 系统浏览器直接接收规范化 URL，不经过命令解释器。
        unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                std::ptr::null(),
                wide.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            );
        }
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

// 此处和所有切换操作都在非 UI 线程执行。不要等待 WebView2 时持有配置锁。
fn ensure_main_window(
    app: &AppHandle,
    state: &Arc<AppSharedState>,
    initial_route: Option<&str>,
    minimized: bool,
) {
    let (app, shared, route) = (
        app.clone(),
        Arc::clone(state),
        initial_route.map(String::from),
    );
    std::thread::spawn(move || {
        // 在后台排队。启动时守护线程也检查连接，不能因此丢掉首个窗口或深链。
        let _serial = shared.connection_ops.lock().unwrap();
        if let Some(active) = shared.active_workbench() {
            if let Some(win) = app.get_webview_window(&active.label) {
                if let Some(route) = route {
                    let cur_path = win.url().map(|u| u.path().to_string()).unwrap_or_else(|_| "/".to_string());
                    let adapted = adapt_route_for_current_path(&route, &cur_path);
                    let route_lit = serde_json::to_string(&adapted).unwrap_or_else(|_| "\"/\"".to_string());
                    let spa_js = format!(
                        "if (typeof window.__ownwardNavigate === 'function' && window.__ownwardNavigate({route_lit})) {{}} else {{ location.assign({route_lit}); }}"
                    );
                    if win.eval(&spa_js).is_err() {
                        if let Ok(url) = format!("{}{adapted}", active.origin).parse() {
                            let _ = win.navigate(url);
                        }
                    }
                }
                if !minimized {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
                return;
            }
        }
        // 已保存的目标不能替代本次认证。即使本机服务启动失败，内置面板也能独立配对。
        let cfg = shared.connection.lock().unwrap().clone();
        let result = match cfg.mode {
            ConnectionMode::Local => {
                connect_local(&app, &shared, &cfg, route.as_deref(), minimized)
            }
            ConnectionMode::Remote => {
                connect_remote(&app, &shared, &cfg, route.as_deref(), minimized)
            }
        };
        if let Err(err) = result {
            if !minimized {
                open_connection_manager_window(&app, &shared, None, None, Some(&err));
            }
        }
    });
}

// 首次导航前完成验证、隔离、Cookie 注入。所有失败均拒绝为新源开放旧窗口的桥接。
fn install_workbench(
    app: &AppHandle,
    state: &Arc<AppSharedState>,
    cfg: &PersistedConnectionConfig,
    initial_route: Option<&str>,
    minimized: bool,
    cookies: SessionCookies,
    commit: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let port = *state.local_port.lock().unwrap();
    let target = Workbench::new(cfg, port)?;
    let origin = target.origin.clone();
    let url: tauri::Url = format!("{origin}{}", initial_route.unwrap_or("/"))
        .parse()
        .map_err(|_| "工作台地址无效")?;
    let pattern = origin
        .parse::<tauri::utils::acl::RemoteUrlPattern>()
        .map_err(|_| "不支持该工作台地址")?;
    if !pattern.test(&url) || !same_origin(url.as_str(), &origin) {
        return Err("工作台地址与验证目标不符".into());
    }
    app.add_capability(
        tauri::ipc::CapabilityBuilder::new(&target.label)
            .local(false)
            .window(&target.label)
            .remote(origin.clone())
            .permission("allow-desktop-post"),
    )
    .map_err(|_| "无法为当前工作台初始化桥接")?;

    let data = state
        .paths
        .state_root
        .join("webview-data")
        .join(target.data_partition());
    fs::create_dir_all(&data).map_err(|e| e.to_string())?;
    let mut projection = state.project_connection(cfg);
    projection["serverOrigin"] = origin.clone().into();
    let init = build_desktop_init_script(&projection, &target.key, false);
    let win = WebviewWindowBuilder::new(
        app,
        &target.label,
        WebviewUrl::External("about:blank".parse().unwrap()),
    )
    .title("Ownward")
    .inner_size(1380.0, 880.0)
    .min_inner_size(375.0, 520.0)
    .visible(false)
    .focused(false)
    .data_directory(data)
    .initialization_script(&init)
    .on_navigation(move |url| {
        if url.as_str() == "about:blank" || same_origin(url.as_str(), &origin) {
            return true;
        }
        open_external_url(url.as_str());
        false
    })
    .on_new_window(|url, _| {
        open_external_url(url.as_str());
        NewWindowResponse::Deny
    })
    .build()
    .map_err(|_| "无法初始化工作台窗口")?;
    let initialize = || -> Result<(), String> {
        if target.profile_id.is_some() && cookies.is_empty() {
            // 免鉴权的握手不能让上次遗留的 Cookie 绕过凭据清除。
            for c in win
                .cookies_for_url(url.clone())
                .map_err(|_| "无法核对远程主机会话")?
            {
                if matches!(c.name(), "ownward_token" | "ownward_ui_session") {
                    win.delete_cookie(c).map_err(|_| "无法清除历史远程会话")?;
                }
            }
        }
        for cookie in cookies {
            win.set_cookie(cookie).map_err(|_| "无法创建远程主机会话")?;
        }
        // WebView2 接受导航请求之后才持久化新连接。提交前的新窗口没有调用桥的权限。
        win.navigate(url).map_err(|_| "无法打开工作台，请重试")?;
        commit()
    };
    if let Err(err) = initialize() {
        let _ = win.destroy();
        return Err(err);
    }
    let previous = state.workbench.lock().unwrap().replace(target);
    if let Some(old) = previous.and_then(|w| app.get_webview_window(&w.label)) {
        let _ = old.destroy();
    }
    let state_for_close = Arc::clone(state);
    let win_clone = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            if !*state_for_close.quitting.lock().unwrap() {
                api.prevent_close();
                let _ = win_clone.hide();
            }
        }
    });
    let _ = win.set_title(&state.main_window_title());
    if !minimized {
        let _ = win.show();
        let _ = win.set_focus();
    }
    push_state_to_windows(app, state);
    Ok(())
}

fn spawn_update_check(
    app: AppHandle,
    state: Arc<AppSharedState>,
    user_initiated: bool,
    force_download: bool,
    restart_on_ready: bool,
) {
    std::thread::spawn(move || {
        let preserved_apply_failure: Option<(u64, Option<String>)> = {
            let mut snap = state.updater_snap.lock().unwrap();
            if matches!(snap.phase.as_str(), "checking" | "downloading" | "installing") {
                return;
            }
            if !user_initiated && snap.phase == "ready" {
                return;
            }
            if user_initiated {
                *state.apply_failed_build.lock().unwrap() = 0;
                snap.phase = "checking".to_string();
                snap.error = None;
                None
            } else {
                let failed_build = *state.apply_failed_build.lock().unwrap();
                if failed_build > 0 && snap.phase == "failed" {
                    Some((failed_build, snap.error.clone()))
                } else {
                    snap.phase = "checking".to_string();
                    snap.error = None;
                    None
                }
            }
        };
        if user_initiated {
            UpdateApplyReceipt::clear(&state.paths.update_receipt_file());
        }
        if preserved_apply_failure.is_none() {
            push_state_to_windows(&app, &state);
        }

        let custom_feed = std::env::var("OWNWARD_UPDATE_FEED_URL")
            .ok()
            .filter(|s| !s.trim().is_empty());
        let feed_url = custom_feed
            .clone()
            .unwrap_or_else(|| DEFAULT_WINDOWS_FEED_URL.to_string());

        let resp = ureq::get(&feed_url)
            .set("User-Agent", &format!("OwnwardDesktop/{} (Windows)", app_version()))
            .set("Cache-Control", "no-cache")
            .timeout(Duration::from_secs(15))
            .call();

        let local = state.active_workbench().filter(|w| w.profile_id.is_none());
        let body = match resp {
            Ok(r) => match r.into_string() {
                Ok(s) => s,
                Err(e) => {
                    if preserved_apply_failure.is_some() {
                        return;
                    }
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
            Err(ureq::Error::Status(404, _)) if custom_feed.is_none() && local.is_some() => {
                // 只允许已验证本机 daemon 作回退，远程工作台不能提供桌面壳升级元数据。
                let fallback = format!("{}/api/app/windows", local.unwrap().origin);
                match ureq::AgentBuilder::new().redirects(0).build().get(&fallback).timeout(Duration::from_secs(5)).call()
                    .ok().filter(|r|r.status()==200).and_then(|r|r.into_string().ok()) {
                    Some(s) => s,
                    None => {
                        if preserved_apply_failure.is_some() {
                            return;
                        }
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
                if preserved_apply_failure.is_some() {
                    return;
                }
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
            if preserved_apply_failure.is_some() {
                return;
            }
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
            if preserved_apply_failure.is_some() {
                return;
            }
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

        // 若当前展示的是同一构建号的上次替换失败回执，静默轮询保留失败提示（补充 available 供查看发行说明）而不静默覆盖；
        // 一旦有更高构建号发布，则自动清除旧失败标记并进入正常更新流程。
        if let Some((failed_build, failed_err)) = preserved_apply_failure {
            if release.build == failed_build {
                let mut snap = state.updater_snap.lock().unwrap();
                snap.phase = "failed".to_string();
                snap.error = failed_err;
                snap.available = Some(release);
                drop(snap);
                push_state_to_windows(&app, &state);
                return;
            }
            *state.apply_failed_build.lock().unwrap() = 0;
        }

        let mandatory = release.is_mandatory(local_build);
        let can_silent = state.updater_snap.lock().unwrap().can_auto_swap
            && release.supports_silent_zip_update(&feed_url);

        // 若上次会话已下载并通过 SHA-256 与完整性回执校验就绪，直接复用缓存，免重复下载
        if can_silent && release.build > 0 {
            let build_dir = state
                .paths
                .updates_cache_dir
                .join(release.build.to_string());
            let existing_stage = build_dir.join("stage");
            if is_cached_stage_valid(&build_dir, &release, local_build, true) {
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
                    let _ = launch_detached_swap_and_exit(&app, &state, true, false);
                }
                return;
            } else if existing_stage.exists() {
                let _ = fs::remove_dir_all(&existing_stage);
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
                let _ = launch_detached_swap_and_exit(&app, &state, true, false);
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
        if matches!(snap.phase.as_str(), "downloading" | "installing") {
            return false;
        }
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

    if let Err(err) = extract_update_zip_safely(&zip_path, &stage_dir)
        .and_then(|()| validate_staged_release(&stage_dir, release.build, app_build_number(), true))
        .and_then(|()| write_stage_receipt(&build_dir, release))
    {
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

fn launch_detached_swap_and_exit(
    app: &AppHandle,
    state: &Arc<AppSharedState>,
    relaunch: bool,
    from_quit: bool,
) -> bool {
    // 原子抢占 installing 态，彻底杜绝并发双击或 Web+托盘同时触发时互相删毁 helper_tmp
    let (staged_dir, target_build, target_version) = {
        let mut snap = state.updater_snap.lock().unwrap();
        if snap.phase != "ready" || !snap.auto_swap_ready {
            return false;
        }
        let Some(dir) = snap.staged_dir.clone() else {
            return false;
        };
        let target_build = snap.available.as_ref().map(|r| r.build).unwrap_or(0);
        let target_version = snap
            .available
            .as_ref()
            .map(|r| r.version_name.clone())
            .unwrap_or_default();
        snap.phase = "installing".to_string();
        snap.error = None;
        (dir, target_build, target_version)
    };
    push_state_to_windows(app, state);

    let receipt_file = state.paths.update_receipt_file();
    let lock_file = state.paths.swap_lock_file();
    let relaunch_marker = state.paths.swap_relaunch_marker_file();
    let from_build = app_build_number();
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let record_failed = |err_msg: String| {
        let failed = UpdateApplyReceipt {
            status: "failed".to_string(),
            from_build,
            target_build,
            target_version: target_version.clone(),
            helper_pid: 0,
            error: Some(err_msg.clone()),
            updated_at: now_secs,
        };
        let _ = failed.save(&receipt_file);
        *state.apply_failed_build.lock().unwrap() = target_build;
        fail_updater(app, state, err_msg);
    };

    // 优先使用已通过 SHA-256 校验的新版更新助手，使未来的更新器修复在当次升级即可生效
    let staged_helper = staged_dir.join("ownward-updater-helper.exe");
    let installed_helper = state.paths.program_dir.join("ownward-updater-helper.exe");
    let helper_src = if staged_helper.is_file() {
        staged_helper
    } else if installed_helper.is_file() {
        installed_helper
    } else {
        record_failed(
            "缺少更新助手 ownward-updater-helper.exe，请下载 Setup 安装程序覆盖升级".to_string(),
        );
        return false;
    };
    let stamp_nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let helper_tmp = std::env::temp_dir().join(format!(
        "ownward-updater-helper-{}-{stamp_nanos}.exe",
        std::process::id()
    ));
    if let Err(e) = fs::copy(&helper_src, &helper_tmp) {
        record_failed(format!("准备更新助手失败: {e}"));
        return false;
    }

    // 仅挂起守护器而非直接置 quitting=true：若后续 cmd.spawn() 失败，可完整恢复本机服务而不导致后台 guardian 永久退出
    *state.swap_in_progress.lock().unwrap() = true;
    state
        .supervisor
        .lock()
        .unwrap()
        .suspend_for_swap(Duration::from_secs(12));

    let cleanup_parent = staged_dir.parent().map(Path::to_path_buf);
    let helper_log = state.paths.data_root.join("logs").join("updater-helper.log");
    let mut receipt = UpdateApplyReceipt {
        status: "pending".to_string(),
        from_build,
        target_build,
        target_version: target_version.clone(),
        helper_pid: 0,
        error: None,
        updated_at: now_secs,
    };
    let _ = receipt.save(&receipt_file);

    let mut cmd = Command::new(&helper_tmp);
    cmd.current_dir(std::env::temp_dir())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
        cmd.creation_flags(0x0800_0000 | 0x0000_0200);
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
        "--receipt-file",
        &receipt_file.to_string_lossy(),
        "--lock-file",
        &lock_file.to_string_lossy(),
        "--relaunch-marker",
        &relaunch_marker.to_string_lossy(),
        "--from-build",
        &from_build.to_string(),
        "--target-build",
        &target_build.to_string(),
        "--target-version",
        &target_version,
        "--relaunch",
        if relaunch { "1" } else { "0" },
    ]);
    if let Some(clean) = cleanup_parent {
        cmd.args(["--cleanup-dir", &clean.to_string_lossy()]);
    }
    match cmd.spawn() {
        Ok(child) => {
            // 立即以子进程 PID 预写 applying.lock 与 pending 回执，彻底消除助手冷启动/Defender 扫描空窗期
            let helper_pid = child.id();
            let _ = write_swap_lock_for_pid(&lock_file, helper_pid, target_build);
            receipt.helper_pid = helper_pid;
            let _ = receipt.save(&receipt_file);
            *state.quitting.lock().unwrap() = true;
            app.exit(0);
            // 兜底防 WebView2 卸载卡顿导致 wait_pid 超时
            std::thread::spawn(|| {
                std::thread::sleep(Duration::from_secs(4));
                std::process::exit(0);
            });
            true
        }
        Err(e) => {
            let _ = fs::remove_file(&helper_tmp);
            *state.swap_in_progress.lock().unwrap() = false;
            if !from_quit {
                let is_local = state.connection.lock().unwrap().mode == ConnectionMode::Local;
                let mut sup = state.supervisor.lock().unwrap();
                sup.resume_after_swap();
                if is_local {
                    if let Ok(port) = sup.ensure_started(app_version(), app_build_number()) {
                        *state.local_port.lock().unwrap() = port;
                    }
                }
            }
            record_failed(format!("启动更新助手失败: {e}"));
            false
        }
    }
}

fn graceful_quit_application(
    app: &AppHandle,
    state: &Arc<AppSharedState>,
    allow_install_on_quit: bool,
) {
    if allow_install_on_quit {
        let should_swap_on_quit = {
            let snap = state.updater_snap.lock().unwrap();
            snap.phase == "ready" && snap.auto_swap_ready && snap.install_on_quit
        };
        if should_swap_on_quit && launch_detached_swap_and_exit(app, state, false, true) {
            return;
        }
    }
    {
        let mut q = state.quitting.lock().unwrap();
        if *q {
            return;
        }
        *q = true;
    }
    state
        .supervisor
        .lock()
        .unwrap()
        .shutdown_permanently(Duration::from_secs(10));
    app.exit(0);
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(4));
        std::process::exit(0);
    });
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn connect_local(
    app: &AppHandle,
    state: &Arc<AppSharedState>,
    cfg: &PersistedConnectionConfig,
    route: Option<&str>,
    minimized: bool,
) -> Result<(), String> {
    let port = state
        .supervisor
        .lock()
        .unwrap()
        .ensure_started(app_version(), app_build_number())?;
    let api = format!("http://127.0.0.1:{port}/api/state");
    let client = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_millis(500))
        .build();
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let pid = state
            .supervisor
            .lock()
            .unwrap()
            .live_daemon_pid()
            .ok_or("本机服务启动失败")?;
        if let Ok(resp) = client.get(&api).call() {
            if resp.status() == 200
                && resp
                    .into_json::<serde_json::Value>()
                    .ok()
                    .and_then(|v| v["pid"].as_u64())
                    == Some(pid.into())
                && state.supervisor.lock().unwrap().live_daemon_pid() == Some(pid)
            {
                break;
            }
        }
        if std::time::Instant::now() >= deadline {
            return Err("尚未连接到本机服务，请重试或连接远程主机".into());
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    *state.local_port.lock().unwrap() = port;
    install_workbench(app, state, cfg, route, minimized, Vec::new(), || {
        state.save_connection(cfg)
    })
}

fn connect_remote(
    app: &AppHandle,
    state: &Arc<AppSharedState>,
    cfg: &PersistedConnectionConfig,
    route: Option<&str>,
    minimized: bool,
) -> Result<(), String> {
    let target = Workbench::new(cfg, 0)?;
    let id = target.profile_id.as_deref().ok_or("未找到该远程设备配置")?;
    let token = state.tokens.load_token(id);
    let cookies = verify_remote_handshake(&target.origin, token.as_deref())?;
    install_workbench(app, state, cfg, route, minimized, cookies, || {
        state.save_connection(cfg)
    })
}

fn switch_to_local_internal(app: &AppHandle, shared: &Arc<AppSharedState>) -> Result<(), String> {
    let mut cfg = shared.connection.lock().unwrap().clone();
    let was_remote = cfg.mode == ConnectionMode::Remote;
    cfg.mode = ConnectionMode::Local;
    let result = connect_local(app, shared, &cfg, None, false);
    if result.is_err() && was_remote {
        shared
            .supervisor
            .lock()
            .unwrap()
            .stop_all(Duration::from_secs(8));
    }
    result
}

/// 注意：必须保持 `async` 以在 Tauri 异步线程池（非 Windows WebView2 UI 线程）执行，
/// 彻底规避 Windows 下同步 command 内调用 `WebviewWindowBuilder::build()` / `set_cookie()` 引发的 WebView2 COM 死锁（wry#583）。
#[tauri::command]
async fn desktop_post(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppSharedState>>,
    window: WebviewWindow,
    bridge_key: String,
    action: String,
    payload: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let shared = Arc::clone(&state);
    let panel = window.label() == PANEL_LABEL;
    if !action_allowed(panel, &action) {
        return Err("此窗口无权发起该请求".into());
    }
    let _serial = match action.as_str() {
        "switchToLocal"
        | "switchToProfile"
        | "saveRemoteProfile"
        | "deleteRemoteProfile"
        | "clearProfileToken"
        | "setLocalNotifications" => Some(
            shared
                .connection_ops
                .try_lock()
                .map_err(|_| "正在切换连接，请稍后重试")?,
        ),
        _ => None,
    };
    let url = window.url().map_err(|_| "无法确认调用窗口")?;
    let allowed = if panel {
        shared.settings_key == bridge_key && is_panel_url(&url)
    } else {
        shared
            .active_workbench()
            .is_some_and(|w| w.allows(window.label(), &bridge_key, &url))
    };
    if !allowed {
        return Err("工作台连接已更改或页面未授权".into());
    }
    let map = payload
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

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
            if !launch_detached_swap_and_exit(&app, &shared, true, false) {
                let phase_now = shared.updater_snap.lock().unwrap().phase.clone();
                if matches!(phase_now.as_str(), "installing" | "failed") {
                    return Ok(serde_json::json!({
                        "ok": true,
                        "state": shared.bridge_state(),
                    }));
                }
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
                            let _ = launch_detached_swap_and_exit(&app_c, &st_c, true, false);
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
            if !launch_detached_swap_and_exit(&app, &shared, true, false) {
                let phase_now = shared.updater_snap.lock().unwrap().phase.clone();
                if matches!(phase_now.as_str(), "installing" | "failed") {
                    return Ok(serde_json::json!({
                        "ok": true,
                        "state": shared.bridge_state(),
                    }));
                }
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
                            let _ = launch_detached_swap_and_exit(&app_c, &st_c, true, false);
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
            if let Err(err) = switch_to_local_internal(&app, &shared) {
                if !panel {
                    open_connection_manager_window(&app, &shared, None, None, Some(&err));
                }
                return Err(err);
            }
        }
        "switchToProfile" => {
            let pid = map
                .get("profileId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let mut next = shared.connection.lock().unwrap().clone();
            let profile = next
                .profiles
                .iter_mut()
                .find(|p| p.id == pid)
                .ok_or("未找到该远程设备配置")?;
            profile.last_connected_at = Some(now_ms());
            next.mode = ConnectionMode::Remote;
            next.active_profile_id = Some(pid.clone());
            if let Err(err) = connect_remote(&app, &shared, &next, None, false) {
                if !panel {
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
            shared
                .supervisor
                .lock()
                .unwrap()
                .stop_all(Duration::from_secs(8));
        }
        "openConnectionSettings" => {
            let mode = map.get("mode").and_then(|v| v.as_str());
            let profile_id = map.get("profileId").and_then(|v| v.as_str());
            open_connection_manager_window(&app, &shared, mode, profile_id, None);
        }
        "closeConnectionSettings" => {
            if let Some(conn_win) = app.get_webview_window(PANEL_LABEL) {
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
            let connect_now = map.get("connect").and_then(|v| v.as_bool()).unwrap_or(true);
            let edit_id = map
                .get("profileId")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

            let cfg = shared.connection.lock().unwrap().clone();
            let edit = ProfileEdit::prepare(
                &cfg,
                shared.tokens.as_ref(),
                edit_id,
                raw_url,
                name,
                &token,
                connect_now,
            )?;
            let cookies = if connect_now {
                verify_remote_handshake(&edit.profile.url, edit.token.as_deref())?
            } else {
                Vec::new()
            };
            let connected_at = connect_now.then(now_ms);
            let next = edit.next_config(&cfg, connected_at)?;
            let commit = || {
                edit.commit(
                    &mut shared.connection.lock().unwrap(),
                    shared.tokens.as_ref(),
                    &shared.paths.connection_file,
                    connected_at,
                )
            };
            if connect_now {
                install_workbench(&app, &shared, &next, None, false, cookies, commit)?;
                shared
                    .supervisor
                    .lock()
                    .unwrap()
                    .stop_all(Duration::from_secs(8));
                if let Some(conn_win) = app.get_webview_window(PANEL_LABEL) {
                    let _ = conn_win.destroy();
                }
            } else {
                commit()?;
                push_state_to_windows(&app, &shared);
            }
        }
        "deleteRemoteProfile" | "clearProfileToken" => {
            let pid = map
                .get("profileId")
                .and_then(|v| v.as_str())
                .ok_or("缺少目标设备 ID")?;
            let mut next = shared.connection.lock().unwrap().clone();
            if !next.profiles.iter().any(|p| p.id == pid) {
                return Err("未找到该远程设备配置".into());
            }
            let selected = next.active_profile_id.as_deref() == Some(pid);
            let active = selected && next.mode == ConnectionMode::Remote;
            if action == "deleteRemoteProfile" {
                next.profiles.retain(|p| p.id != pid);
                if selected {
                    next.active_profile_id = None;
                }
                if active {
                    next.mode = ConnectionMode::Local;
                }
                shared.save_connection(&next)?;
            }
            shared.tokens.delete_token(pid);
            if active {
                let old = shared.workbench.lock().unwrap().take();
                if let Some(win) = old.and_then(|w| app.get_webview_window(&w.label)) {
                    let _ = win.destroy();
                }
            }
            push_state_to_windows(&app, &shared);
            if active && action == "deleteRemoteProfile" {
                switch_to_local_internal(&app, &shared)?;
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

    if let Some(win) = app.get_webview_window(PANEL_LABEL) {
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

    let init = build_desktop_init_script(&state.bridge_state(),&state.settings_key,true);
    let _ = WebviewWindowBuilder::new(
        app,
        PANEL_LABEL,
        WebviewUrl::App(PathBuf::from(page)),
    )
    .title("连接与服务器")
    .inner_size(520.0, 440.0)
    .min_inner_size(440.0, 380.0)
    .resizable(true)
    .center()
    .initialization_script(&init)
    .on_navigation(is_panel_url)
    .on_new_window(|_,_| NewWindowResponse::Deny)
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
            if *state.swap_in_progress.lock().unwrap() {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }

            // 原子捕获已验证的源和凭据，切换开始后不再投递旧主机的请求或通知。
            let Ok(serial) = state.connection_ops.try_lock() else {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            };
            let is_local = state.connection.lock().unwrap().mode == ConnectionMode::Local;
            if is_local {
                if let Ok(port) = state
                    .supervisor
                    .lock()
                    .unwrap()
                    .ensure_started(app_version(), app_build_number())
                {
                    *state.local_port.lock().unwrap() = port;
                }
            }
            let current = state.active_workbench();
            let auth_token = current
                .as_ref()
                .and_then(|w| w.profile_id.as_deref())
                .and_then(|id| state.tokens.load_token(id));
            let origin = current
                .as_ref()
                .map(|w| w.origin.clone())
                .unwrap_or_else(|| {
                    format!("http://127.0.0.1:{}", state.local_port.lock().unwrap())
                });
            drop(serial);

            let client = ureq::AgentBuilder::new()
                .redirects(0)
                .timeout(Duration::from_secs(2))
                .build();
            let is_current = || {
                let live = state.active_workbench();
                live.as_ref().map(|w| &w.label) == current.as_ref().map(|w| &w.label)
                    && (current.is_some()
                        || (is_local
                            && state.connection.lock().unwrap().mode == ConnectionMode::Local))
            };
            let fetch_json = |path: &str| -> Option<serde_json::Value> {
                if !is_current() {
                    return None;
                }
                let mut req = client.get(&format!("{origin}{path}"));
                if let Some(ref tok) = auth_token {
                    req = req.set("Authorization", &format!("Bearer {tok}"));
                }
                let resp = req.call().ok()?;
                if resp.status() != 200 || !is_current() {
                    return None;
                }
                let value = resp.into_json().ok()?;
                is_current().then_some(value)
            };

            let reachable = fetch_json("/api/state").is_some();
            // 网络 I/O 期间允许切换，提交健康检查结果时必须仍然是原来的连接。
            let guard = state.connection_ops.lock().unwrap();
            if !is_current() {
                consecutive_unhealthy = 0;
                drop(guard);
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
            if is_local && !reachable {
                consecutive_unhealthy += 1;
                // 若刚升级的新版 runtime 连续 10 次（约 30s）无法响应 /api/state，自动回滚上一版
                if consecutive_unhealthy == 10 {
                    let _ = state.supervisor.lock().unwrap().rollback_if_available();
                }
            } else {
                consecutive_unhealthy = 0;
            }

            drop(guard);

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
                        let _guard = state.connection_ops.lock().unwrap();
                        if !is_current() || !state.connection.lock().unwrap().local_notifications_enabled {
                            continue;
                        }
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

            let guard = state.connection_ops.lock().unwrap();
            if !is_current() {
                continue;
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

            drop(guard);
            std::thread::sleep(Duration::from_secs(3));
        }
    });
}

fn main() {
    // 尽早将进程工作目录切至 %TEMP%，防止 Ownward.exe 或 WebView2 子进程占用安装目录句柄阻塞后续静默更新
    let _ = std::env::set_current_dir(std::env::temp_dir());

    let args: Vec<String> = std::env::args().collect();
    let quit_only = args.iter().any(|a| a == "--quit" || a == "--quit-no-update");
    let start_minimized = args.iter().any(|a| a == "--minimized");
    let initial_deep_link = args
        .iter()
        .find_map(|a| parse_app_link_to_workbench_route(a));

    let boot_exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("Ownward.exe"));
    let boot_paths = WindowsPaths::resolve(&boot_exe);
    // 若脱离进程更新助手正在替换安装目录（检查 applying.lock 与 pending 回执双重兜底，消除冷启动空窗），
    // 用户此时重开旧版 Ownward.exe 会锁死目录导致替换失败：立即写下重拉标记并退出，由助手替换完毕后自动拉起新版。
    let active_helper = is_active_swap_running(&boot_paths.swap_lock_file()).or_else(|| {
        UpdateApplyReceipt::load(&boot_paths.update_receipt_file())
            .filter(|r| {
                r.status == "pending"
                    && r.helper_pid > 0
                    && r.helper_pid != std::process::id()
                    && is_pid_alive(r.helper_pid)
            })
            .map(|r| r.helper_pid)
    });
    if !quit_only && active_helper.is_some() {
        request_swap_relaunch(&boot_paths.swap_relaunch_marker_file());
        std::process::exit(0);
    }

    let shared = Arc::new(AppSharedState::new(quit_only));

    let shared_for_single = Arc::clone(&shared);
    let shared_for_setup = Arc::clone(&shared);

    tauri::Builder::default()
        .manage(Arc::clone(&shared))
        .plugin(tauri_plugin_single_instance::init(move |app, argv, _cwd| {
            if argv.iter().any(|a| a == "--quit" || a == "--quit-no-update") {
                // 在后台线程执行停服与退出，避免阻塞 Windows WM_COPYDATA 线程触发 SendMessageTimeoutW 10s 超时
                let app_c = app.clone();
                let state_c = Arc::clone(&shared_for_single);
                std::thread::spawn(move || {
                    graceful_quit_application(&app_c, &state_c, false);
                });
                return;
            }
            let route = argv
                .iter()
                .find_map(|a| parse_app_link_to_workbench_route(a));
            ensure_main_window(app, &shared_for_single, route.as_deref(), false);
        }))
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![desktop_post])
        .setup(move |app| {
            // 若无已有运行实例但传入 --quit / --quit-no-update，立即干净退出，绝不拉起窗口卡死安装器
            if quit_only {
                app.handle().exit(0);
                return Ok(());
            }

            let _ = register_url_scheme_hkcu(&shared_for_setup.exe_path);
            reconcile_previous_update_receipt(&shared_for_setup);

            // 必须在 tauri_plugin_single_instance 之后才启动本机 Runner + daemon，
            // 防止二次双击图标、深链唤起或 --quit 产生未追踪的孤儿 bun.exe 锁死安装目录
            if shared_for_setup.connection.lock().unwrap().mode == ConnectionMode::Local {
                if let Ok(port) = shared_for_setup
                    .supervisor
                    .lock()
                    .unwrap()
                    .ensure_started(app_version(), app_build_number())
                {
                    *shared_for_setup.local_port.lock().unwrap() = port;
                }
            }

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
            *shared_for_setup.update_menu_item.lock().unwrap() = Some(update_item.clone());
            sync_tray_update_menu_label(&shared_for_setup);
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
                        ensure_main_window(app_handle, &state_menu, None, false);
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
                        let can_restart_now = {
                            let snap = state_menu.updater_snap.lock().unwrap();
                            snap.phase == "ready" && snap.auto_swap_ready
                        };
                        if can_restart_now {
                            let app_cloned = app_handle.clone();
                            let state_cloned = Arc::clone(&state_menu);
                            std::thread::spawn(move || {
                                let _ = launch_detached_swap_and_exit(
                                    &app_cloned,
                                    &state_cloned,
                                    true,
                                    false,
                                );
                            });
                        } else {
                            ensure_main_window(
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
                    }
                    "autostart" => {
                        let next = !is_autostart_enabled();
                        if set_autostart_enabled(&state_menu.exe_path, next).is_ok() {
                            let _ = autostart_ref.set_checked(next);
                        }
                    }
                    "quit" => {
                        let app_cloned = app_handle.clone();
                        let state_cloned = Arc::clone(&state_menu);
                        std::thread::spawn(move || {
                            graceful_quit_application(&app_cloned, &state_cloned, true);
                        });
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
                        ensure_main_window(tray.app_handle(), &state_click, None, false);
                    }
                })
                .build(&handle)?;

            ensure_main_window(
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
