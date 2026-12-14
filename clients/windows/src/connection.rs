use crate::updater::UpdaterSnapshot;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionMode {
    Local,
    Remote,
}

impl ConnectionMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Remote => "remote",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProfile {
    pub id: String,
    pub name: String,
    pub url: String,
    pub last_connected_at: Option<u64>,
}

impl ServerProfile {
    pub fn host_display(&self) -> String {
        let trimmed = self.url.trim().trim_end_matches('/');
        if let Some((_, rest)) = trimmed.split_once("://") {
            rest.split('/').next().unwrap_or(rest).to_string()
        } else {
            trimmed.to_string()
        }
    }

    pub fn display_label(&self) -> String {
        let n = self.name.trim();
        if n.is_empty() {
            self.host_display()
        } else {
            n.to_string()
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedConnectionConfig {
    pub mode: ConnectionMode,
    pub active_profile_id: Option<String>,
    pub profiles: Vec<ServerProfile>,
    pub client_id: String,
    pub local_notifications_enabled: bool,
}

impl Default for PersistedConnectionConfig {
    fn default() -> Self {
        Self {
            mode: ConnectionMode::Local,
            active_profile_id: None,
            profiles: Vec::new(),
            client_id: format!("win-{}", pseudo_uuid()),
            local_notifications_enabled: true,
        }
    }
}

fn pseudo_uuid() -> String {
    use sha2::{Digest, Sha256};
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut h = Sha256::new();
    h.update(format!("{}:{}", std::process::id(), nanos).as_bytes());
    let hex = format!("{:x}", h.finalize());
    hex[..16].to_string()
}

pub fn parse_ipv4_octets(host: &str) -> Option<[u8; 4]> {
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut out = [0u8; 4];
    for (i, p) in parts.iter().enumerate() {
        if p.is_empty() || !p.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        out[i] = p.parse::<u8>().ok()?;
    }
    Some(out)
}

pub fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    matches!(h.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]")
}

pub fn is_private_or_tailscale_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    if h.ends_with(".local") || h.ends_with(".ts.net") {
        return true;
    }
    if let Some([a, b, _, _]) = parse_ipv4_octets(&h) {
        if a == 10 || (a == 192 && b == 168) || (a == 172 && (16..=31).contains(&b)) {
            return true;
        }
        // Tailscale CGNAT 100.64.0.0/10
        if a == 100 && (64..=127).contains(&b) {
            return true;
        }
    }
    false
}

/// 规范化并校验远程 Ownward 主机地址：拒绝本机回环伪装远程，公网地址强制要求 `https://`
pub fn normalize_remote_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("请输入远程 Ownward 主机地址".to_string());
    }
    let (scheme, rest) = trimmed
        .split_once("://")
        .ok_or_else(|| "地址需以 https:// 或 http:// 开头".to_string())?;
    let scheme_lc = scheme.to_ascii_lowercase();
    if scheme_lc != "https" && scheme_lc != "http" {
        return Err("仅支持 https:// 或局域网 http:// 地址".to_string());
    }
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err("主机地址格式不合法".to_string());
    }
    let host = if authority.starts_with('[') {
        authority
            .split(']')
            .next()
            .map(|s| format!("{s}]"))
            .unwrap_or_default()
    } else {
        authority.split(':').next().unwrap_or("").to_string()
    };
    if host.is_empty() {
        return Err("主机名不能为空".to_string());
    }
    if is_loopback_host(&host) {
        return Err("本机回环地址请直接切换到「本机模式」".to_string());
    }
    if scheme_lc == "http" && !is_private_or_tailscale_host(&host) {
        return Err("公网远程主机必须使用 https://（仅局域网 IP、Tailscale 与 .local 允许 http://）".to_string());
    }
    Ok(format!("{scheme_lc}://{authority}"))
}

pub fn same_origin(url_a: &str, url_b: &str) -> bool {
    fn parse(u: &str) -> Option<(String, String, u16)> {
        let (scheme, rest) = u.trim().split_once("://")?;
        let s = scheme.to_ascii_lowercase();
        let auth = rest.split('/').next()?;
        let (host, port) = if let Some( stripped ) = auth.strip_prefix('[') {
            let (h, after) = stripped.split_once(']')?;
            let p = after
                .strip_prefix(':')
                .and_then(|x| x.parse::<u16>().ok())
                .unwrap_or(if s == "https" { 443 } else { 80 });
            (format!("[{}]", h.to_ascii_lowercase()), p)
        } else if let Some((h, p_str)) = auth.rsplit_once(':') {
            (
                h.to_ascii_lowercase(),
                p_str
                    .parse::<u16>()
                    .unwrap_or(if s == "https" { 443 } else { 80 }),
            )
        } else {
            (
                auth.to_ascii_lowercase(),
                if s == "https" { 443 } else { 80 },
            )
        };
        Some((s, host, port))
    }
    let (Some((sa, ha, pa)), Some((sb, hb, pb))) = (parse(url_a), parse(url_b)) else {
        return false;
    };
    sa == sb && pa == pb && (ha == hb || (is_loopback_host(&ha) && is_loopback_host(&hb)))
}

pub trait TokenStore: Send + Sync {
    fn load_token(&self, profile_id: &str) -> Option<String>;
    fn save_token(&self, profile_id: &str, token: &str) -> Result<(), String>;
    fn delete_token(&self, profile_id: &str);
}

#[derive(Default)]
pub struct MemoryTokenStore {
    inner: Mutex<HashMap<String, String>>,
}

impl TokenStore for MemoryTokenStore {
    fn load_token(&self, profile_id: &str) -> Option<String> {
        self.inner.lock().ok()?.get(profile_id).cloned()
    }
    fn save_token(&self, profile_id: &str, token: &str) -> Result<(), String> {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            self.delete_token(profile_id);
            return Ok(());
        }
        self.inner
            .lock()
            .map_err(|_| "token lock poisoned".to_string())?
            .insert(profile_id.to_string(), trimmed.to_string());
        Ok(())
    }
    fn delete_token(&self, profile_id: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.remove(profile_id);
        }
    }
}

/// Windows Credential Manager 原生令牌存储（`CredWriteW` / `CredReadW` / `CredDeleteW`，绝不明文落盘）
#[cfg(windows)]
pub struct CredentialManagerTokenStore {
    prefix: String,
}

#[cfg(windows)]
impl CredentialManagerTokenStore {
    pub fn new(prefix: &str) -> Self {
        Self {
            prefix: prefix.to_string(),
        }
    }

    fn target_wide(&self, profile_id: &str) -> Vec<u16> {
        let mut v: Vec<u16> = format!("{}:{profile_id}", self.prefix).encode_utf16().collect();
        v.push(0);
        v
    }
}

#[cfg(windows)]
impl TokenStore for CredentialManagerTokenStore {
    fn load_token(&self, profile_id: &str) -> Option<String> {
        use windows_sys::Win32::Security::Credentials::{
            CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC,
        };
        let target = self.target_wide(profile_id);
        unsafe {
            let mut pcred: *mut CREDENTIALW = std::ptr::null_mut();
            if CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut pcred) == 0 || pcred.is_null()
            {
                return None;
            }
            let cred = &*pcred;
            let bytes = std::slice::from_raw_parts(
                cred.CredentialBlob,
                cred.CredentialBlobSize as usize,
            );
            let value = String::from_utf8(bytes.to_vec())
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            CredFree(pcred as *const _);
            value
        }
    }

    fn save_token(&self, profile_id: &str, token: &str) -> Result<(), String> {
        use windows_sys::Win32::Security::Credentials::{
            CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
        };
        let trimmed = token.trim();
        if trimmed.is_empty() {
            self.delete_token(profile_id);
            return Ok(());
        }
        let target = self.target_wide(profile_id);
        let mut user: Vec<u16> = profile_id.encode_utf16().collect();
        user.push(0);
        let mut blob = trimmed.as_bytes().to_vec();
        let cred = CREDENTIALW {
            Flags: 0,
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_ptr() as *mut u16,
            Comment: std::ptr::null_mut(),
            LastWritten: unsafe { std::mem::zeroed() },
            CredentialBlobSize: blob.len() as u32,
            CredentialBlob: blob.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: std::ptr::null_mut(),
            TargetAlias: std::ptr::null_mut(),
            UserName: user.as_mut_ptr(),
        };
        let ok = unsafe { CredWriteW(&cred, 0) };
        if ok == 0 {
            return Err("写入 Windows 凭据管理器失败".to_string());
        }
        Ok(())
    }

    fn delete_token(&self, profile_id: &str) {
        use windows_sys::Win32::Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC};
        let target = self.target_wide(profile_id);
        unsafe {
            let _ = CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0);
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeProfilePayload {
    pub id: String,
    pub name: String,
    pub display_label: String,
    pub url: String,
    pub host_display: String,
    pub last_connected_at: Option<u64>,
    pub has_token: bool,
    pub active: bool,
}

pub fn build_bridge_state_json(
    cfg: &PersistedConnectionConfig,
    tokens: &dyn TokenStore,
    local_port: u16,
    version: &str,
    build: u64,
    install_kind: &str,
    updater: &UpdaterSnapshot,
) -> serde_json::Value {
    let is_remote = cfg.mode == ConnectionMode::Remote;
    let active_profile = if is_remote {
        cfg.active_profile_id
            .as_deref()
            .and_then(|id| cfg.profiles.iter().find(|p| p.id == id))
    } else {
        None
    };
    let server_origin = active_profile
        .map(|p| p.url.clone())
        .unwrap_or_else(|| format!("http://127.0.0.1:{local_port}"));
    let server_label = active_profile
        .map(|p| p.display_label())
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let active_id = active_profile.map(|p| p.id.clone()).unwrap_or_default();

    let profiles: Vec<BridgeProfilePayload> = cfg
        .profiles
        .iter()
        .map(|p| BridgeProfilePayload {
            id: p.id.clone(),
            name: p.name.clone(),
            display_label: p.display_label(),
            url: p.url.clone(),
            host_display: p.host_display(),
            last_connected_at: p.last_connected_at,
            has_token: tokens.load_token(&p.id).is_some(),
            active: is_remote && p.id == active_id,
        })
        .collect();

    serde_json::json!({
        "isDesktop": true,
        "platform": "windows",
        "mode": cfg.mode.as_str(),
        "isRemote": is_remote,
        "serverOrigin": server_origin,
        "serverLabel": server_label,
        "activeProfileId": active_id,
        "canConnectRemote": true,
        "profiles": profiles,
        "clientId": cfg.client_id,
        "localNotificationsEnabled": cfg.local_notifications_enabled,
        "version": version,
        "build": build,
        "installKind": install_kind,
        "phase": updater.phase,
        "progress": updater.progress,
        "error": updater.error,
        "autoSwapReady": updater.auto_swap_ready,
        "canAutoSwap": updater.can_auto_swap,
        "autoDownload": updater.auto_download,
        "installOnQuit": updater.install_on_quit,
        "dismissedBuild": updater.dismissed_build,
        "mandatory": updater.mandatory,
        "available": updater.available,
    })
}

/// 提取 URL 中的纯主机名（剥离协议、端口与 IPv6 方括号，供 WebView2 Cookie Domain 使用）
pub fn extract_url_host(raw_url: &str) -> Option<String> {
    let (_, rest) = raw_url.trim().split_once("://")?;
    let authority = rest.split('/').next()?.trim();
    if authority.is_empty() {
        return None;
    }
    if let Some(stripped) = authority.strip_prefix('[') {
        let (ipv6, _) = stripped.split_once(']')?;
        if ipv6.is_empty() {
            None
        } else {
            Some(ipv6.to_ascii_lowercase())
        }
    } else {
        let host = authority.split(':').next().unwrap_or("").trim();
        if host.is_empty() {
            None
        } else {
            Some(host.to_ascii_lowercase())
        }
    }
}

/// 将远程 `POST /api/auth/session` 返回的 `Set-Cookie` 响应头解析为带显式 `Domain` 与 `Path` 的 WebView2 Cookie
/// （WebView2 `ICoreWebView2CookieManager::CreateCookie` 要求 `domain` 非空，否则抛 `E_INVALIDARG`）
#[cfg(feature = "desktop-shell")]
pub fn parse_set_cookies_for_origin(
    set_cookie_headers: &[String],
    origin_url: &str,
) -> Vec<tauri::webview::Cookie<'static>> {
    let Some(host) = extract_url_host(origin_url) else {
        return Vec::new();
    };
    let is_https = origin_url.trim().to_ascii_lowercase().starts_with("https://");
    let mut out = Vec::new();
    for raw in set_cookie_headers {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(parsed) = tauri::webview::Cookie::parse(trimmed.to_string()) {
            let mut owned = parsed.into_owned();
            if owned.domain().map(|d| d.trim().is_empty()).unwrap_or(true) {
                owned.set_domain(host.clone());
            }
            if owned.path().map(|p| p.trim().is_empty()).unwrap_or(true) {
                owned.set_path("/".to_string());
            }
            if !is_https && owned.secure() == Some(true) {
                owned.set_secure(false);
            }
            out.push(owned);
        }
    }
    out
}

/// 生成注入到 WebView2 `documentStart` 的 `window.__ownwardDesktop` 脚本（对齐 `clients/macos/Ownward.swift` + `web/src/desktop-bridge.ts`）
pub fn build_desktop_init_script(initial_state: &serde_json::Value) -> String {
    let state_json = serde_json::to_string(initial_state).unwrap_or_else(|_| "{}".to_string());
    format!(
        r#"(() => {{
  const state = {state_json};
  const invokeAsync = (action, payload) => {{
    const msg = (payload && typeof payload === "object") ? payload : {{}};
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== "function") {{
      return Promise.reject(new Error("Ownward desktop IPC unavailable"));
    }}
    return internals.invoke("desktop_post", {{ action: String(action || ""), payload: msg }});
  }};
  const invokeNative = (action, payload) => {{
    invokeAsync(action, payload).catch((err) => {{
      if (typeof console !== "undefined" && typeof console.warn === "function") {{
        console.warn("[OwnwardDesktop] bridge action failed:", action, err);
      }}
    }});
  }};
  window.__ownwardDesktop = Object.assign({{}}, state, {{
    isDesktop: true,
    platform: "windows",
    post: invokeNative,
    invoke: invokeAsync,
  }});
  window.__ownwardApplyDesktopState = (next) => {{
    if (!next || typeof next !== "object") return;
    Object.assign(window.__ownwardDesktop, next, {{
      isDesktop: true,
      platform: "windows",
      post: invokeNative,
      invoke: invokeAsync,
    }});
    window.dispatchEvent(new CustomEvent("ownward:desktop-update", {{ detail: next }}));
  }};
  const syncLiveState = () => {{ invokeNative("getState"); }};
  if (document.readyState === "loading") {{
    document.addEventListener("DOMContentLoaded", syncLiveState, {{ once: true }});
  }} else {{
    setTimeout(syncLiveState, 0);
  }}
}})();"#
    )
}

pub fn load_connection_config(file: &PathBuf) -> PersistedConnectionConfig {
    fs::read_to_string(file)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_connection_config(file: &PathBuf, cfg: &PersistedConnectionConfig) -> Result<(), String> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    let tmp = file.with_extension("json.tmp");
    fs::write(&tmp, json.as_bytes()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, file).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::updater::UpdaterPreferences;

    #[test]
    fn validates_remote_urls_and_same_origin() {
        assert!(normalize_remote_url("http://127.0.0.1:4517").is_err());
        assert!(normalize_remote_url("http://203.0.113.10:4517").is_err());
        assert_eq!(
            normalize_remote_url("http://192.168.1.20:4517/").unwrap(),
            "http://192.168.1.20:4517"
        );
        assert_eq!(
            normalize_remote_url("https://mac-studio.tailnet.ts.net/").unwrap(),
            "https://mac-studio.tailnet.ts.net"
        );
        assert!(same_origin("http://127.0.0.1:4517/a", "http://localhost:4517/b"));
        assert!(!same_origin("http://127.0.0.1:4517", "http://127.0.0.1:4519"));
    }

    #[test]
    fn generates_valid_desktop_bridge_init_script() {
        let store = MemoryTokenStore::default();
        store.save_token("p1", "secret-tok").unwrap();
        let cfg = PersistedConnectionConfig {
            mode: ConnectionMode::Remote,
            active_profile_id: Some("p1".to_string()),
            profiles: vec![ServerProfile {
                id: "p1".to_string(),
                name: "Mac Studio".to_string(),
                url: "https://mac.example.com".to_string(),
                last_connected_at: Some(1700000000),
            }],
            client_id: "win-test".to_string(),
            local_notifications_enabled: true,
        };
        let snap = UpdaterSnapshot::idle(&UpdaterPreferences::default(), true);
        let state = build_bridge_state_json(&cfg, &store, 4517, "4.9.0", 202612141, "bundled", &snap);
        assert_eq!(state["platform"], "windows");
        assert_eq!(state["isRemote"], true);
        assert_eq!(state["profiles"][0]["hasToken"], true);
        let script = build_desktop_init_script(&state);
        assert!(script.contains("window.__ownwardDesktop"));
        assert!(script.contains("\"desktop_post\""));
        assert!(script.contains("invoke: invokeAsync"));
        assert!(!script.contains("secret-tok"));
    }

    #[test]
    fn extracts_host_and_parses_webview2_cookies() {
        assert_eq!(
            extract_url_host("http://127.0.0.1:4517/"),
            Some("127.0.0.1".to_string())
        );
        assert_eq!(
            extract_url_host("https://Mac.Tailnet.TS.net:8443/work"),
            Some("mac.tailnet.ts.net".to_string())
        );
        assert_eq!(
            extract_url_host("http://[::1]:4517"),
            Some("::1".to_string())
        );

        #[cfg(feature = "desktop-shell")]
        {
            let headers = vec![
                "ownward_token=abc123XYZ; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=31536000".to_string(),
                "ownward_ui_session=sess999; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=43200".to_string(),
            ];
            let cookies = parse_set_cookies_for_origin(&headers, "https://mac.tailnet.ts.net");
            assert_eq!(cookies.len(), 2);
            assert_eq!(cookies[0].name(), "ownward_token");
            assert_eq!(cookies[0].value(), "abc123XYZ");
            assert_eq!(cookies[0].domain(), Some("mac.tailnet.ts.net"));
            assert_eq!(cookies[0].path(), Some("/"));
            assert_eq!(cookies[0].http_only(), Some(true));
            assert_eq!(cookies[0].secure(), Some(true));

            // 局域网纯 HTTP 下自动剥离误带的 Secure 标记以确保 Cookie 可发送
            let lan_cookies = parse_set_cookies_for_origin(&headers, "http://192.168.1.20:4517");
            assert_eq!(lan_cookies[0].domain(), Some("192.168.1.20"));
            assert_eq!(lan_cookies[0].secure(), Some(false));
        }
    }

    #[cfg(feature = "desktop-shell")]
    #[test]
    fn capability_remote_urls_match_explicit_ports_and_paths() {
        let raw = include_str!("../capabilities/default.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).expect("valid default.json");
        let urls = parsed["remote"]["urls"]
            .as_array()
            .expect("remote.urls array");
        let contexts: Vec<tauri::utils::acl::ExecutionContext> = urls
            .iter()
            .map(|u| tauri::utils::acl::ExecutionContext::Remote {
                url: u.as_str().unwrap().parse().expect("valid UrlPattern"),
            })
            .collect();

        let should_allow = [
            "http://127.0.0.1:4517/",
            "http://127.0.0.1:4517/?tab=settings&item=about",
            "http://localhost:4519/work",
            "http://192.168.1.20:4517/api/state",
            "https://mac.tailnet.ts.net/",
            "https://mac.tailnet.ts.net/?tab=work&item=assistant",
            "https://ownward.example.com:8443/library?tab=files",
        ];
        for candidate in should_allow {
            let candidate_url: tauri::Url = candidate.parse().unwrap();
            assert!(
                contexts.iter().any(|ctx| match ctx {
                    tauri::utils::acl::ExecutionContext::Remote { url } => url.test(&candidate_url),
                    _ => false,
                }),
                "capability remote.urls MUST allow {candidate}"
            );
        }
    }
}
