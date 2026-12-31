use crate::updater::UpdaterSnapshot;
use cookie::{Cookie, SameSite};
use std::time::Duration;
use std::io::Read;
use url::Url;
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

// 只接受主机根地址，使用与 WebView 导航相同的 URL 解析器规范化端口、IDN 和 IP。
pub fn normalize_remote_url(raw: &str) -> Result<String, String> {
    let raw = raw.trim().trim_end_matches('/');
    let invalid = "请输入完整的远程主机根地址，不含用户信息、路径或参数";
    let authority = raw.split_once("://").ok_or(invalid)?.1;
    if authority.contains(['/', '\\', '@', '?', '#', '%'])
        || authority.ends_with(':')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(invalid.into());
    }
    let url = Url::parse(raw).map_err(|_| invalid)?;
    let host = url.host_str().ok_or(invalid)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.port() == Some(0)
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ".-_:[]".contains(c))
    {
        return Err(invalid.into());
    }
    let loopback = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_unspecified(),
        Some(url::Host::Ipv6(ip)) => {
            ip.is_loopback()
                || ip.is_unspecified()
                || ip
                    .to_ipv4()
                    .is_some_and(|v| v.is_loopback() || v.is_unspecified())
        }
        _ => {
            let host = host.trim_end_matches('.');
            host == "localhost" || host.ends_with(".localhost")
        }
    };
    if loopback {
        return Err("本机回环地址请直接切换到「本机模式」".into());
    }
    if url.scheme() == "http" && !is_private_or_tailscale_host(host) {
        return Err(
            "公网远程主机必须使用 https://（仅局域网 IP、Tailscale 与 .local 允许 http://）".into(),
        );
    }
    Ok(url.origin().ascii_serialization())
}

pub fn same_origin(url_a: &str, url_b: &str) -> bool {
    let (Ok(a), Ok(b)) = (Url::parse(url_a), Url::parse(url_b)) else {
        return false;
    };
    [&a, &b].iter().all(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
    }) && a.origin() == b.origin()
}

pub fn random_key() -> Result<String, String> {
    let mut bytes = [0u8; 24];
    getrandom::getrandom(&mut bytes).map_err(|_| "无法初始化安全会话")?;
    Ok(bytes.iter().map(|v| format!("{v:02x}")).collect())
}

// 保存新凭据时换用新的档案 ID。配置写入失败仍保留旧档案及旧凭据。
// 跨源编辑必须在发送验证请求之前显式提供新令牌，不能隐式去读原 ID。
pub struct ProfileEdit {
    pub profile: ServerProfile,
    pub token: Option<String>,
    prior_id: Option<String>,
}

impl ProfileEdit {
    pub fn prepare(
        cfg: &PersistedConnectionConfig,
        tokens: &dyn TokenStore,
        edit_id: Option<String>,
        raw_url: &str,
        name: String,
        token: &str,
        connect: bool,
    ) -> Result<Self, String> {
        let url = normalize_remote_url(raw_url)?;
        let prior = edit_id
            .as_ref()
            .map(|id| {
                cfg.profiles
                    .iter()
                    .find(|p| &p.id == id)
                    .ok_or("未找到该远程设备配置")
            })
            .transpose()?;
        let changed = prior.is_some_and(|p| !same_origin(&p.url, &url));
        let token = token.trim();
        if changed && token.is_empty() {
            return Err("主机地址已改变，请输入新主机的令牌。免鉴权主机请另建档案。".into());
        }
        let rotate = changed || !token.is_empty();
        if rotate
            && !connect
            && prior.is_some()
            && cfg.mode == ConnectionMode::Remote
            && cfg.active_profile_id == edit_id
        {
            return Err("更改当前连接的主机或令牌后，请选择「验证并连接」".into());
        }
        let (id, effective, last_connected_at) = match prior {
            Some(p) if !rotate => (p.id.clone(), tokens.load_token(&p.id), p.last_connected_at),
            _ => (
                format!("srv-{}", random_key()?),
                (!token.is_empty()).then(|| token.to_string()),
                None,
            ),
        };
        Ok(Self {
            profile: ServerProfile {
                id,
                name,
                url,
                last_connected_at,
            },
            token: effective,
            prior_id: edit_id,
        })
    }

    pub fn next_config(
        &self,
        cfg: &PersistedConnectionConfig,
        connected_at: Option<u64>,
    ) -> Result<PersistedConnectionConfig, String> {
        let mut next = cfg.clone();
        let mut profile = self.profile.clone();
        let id = profile.id.clone();
        if let Some(now) = connected_at {
            profile.last_connected_at = Some(now);
            next.mode = ConnectionMode::Remote;
            next.active_profile_id = Some(id.clone());
        }
        if let Some(old) = self.prior_id.as_deref() {
            *next
                .profiles
                .iter_mut()
                .find(|p| p.id == old)
                .ok_or("未找到该远程设备配置")? = profile;
            if next.active_profile_id.as_deref() == Some(old) {
                next.active_profile_id = Some(id.clone());
            }
        } else {
            next.profiles.push(profile);
        }
        Ok(next)
    }

    pub fn commit(
        self,
        cfg: &mut PersistedConnectionConfig,
        tokens: &dyn TokenStore,
        file: &PathBuf,
        connected_at: Option<u64>,
    ) -> Result<(), String> {
        let next = self.next_config(cfg, connected_at)?;
        let id = self.profile.id;
        let rotated = self.prior_id.as_ref() != Some(&id);
        if rotated {
            if let Some(token) = self.token {
                tokens.save_token(&id, &token)?;
            }
        }
        if let Err(err) = save_connection_config(file, &next) {
            if rotated {
                tokens.delete_token(&id);
            }
            return Err(err);
        }
        *cfg = next;
        if let Some(old) = self.prior_id.filter(|old| old != &id) {
            tokens.delete_token(&old);
        }
        Ok(())
    }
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

pub type SessionCookies = Vec<Cookie<'static>>;

// 不跟随重定向，包括同站重定向。只接受当前服务端明确确认的会话。
pub fn verify_remote_handshake(
    origin: &str,
    token: Option<&str>,
) -> Result<SessionCookies, String> {
    let origin = normalize_remote_url(origin)?;
    request_session(&origin, token)
}

fn request_session(origin: &str, token: Option<&str>) -> Result<SessionCookies, String> {
    let mut req = ureq::AgentBuilder::new()
        .redirects(0)
        .build()
        .post(&format!("{origin}/api/auth/session"))
        .set("Content-Type", "application/json")
        .set(
            "User-Agent",
            &format!("OwnwardDesktop/{} (Windows)", crate::app_version()),
        )
        .timeout(Duration::from_secs(10));
    if let Some(tok) = token.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.set("Authorization", &format!("Bearer {tok}"));
    }
    let resp = match req.send_string("{}") {
        Ok(r) if r.status() == 200 && r.content_type().eq_ignore_ascii_case("application/json") => {
            r
        }
        Ok(_) => return Err("握手响应无效，不接受重定向或非 JSON 响应".into()),
        Err(ureq::Error::Status(401, _)) => {
            return Err("访问令牌无效或未授权，请核对远程主机令牌".into())
        }
        Err(ureq::Error::Status(429, _)) => return Err("远程主机已触发限流保护，请稍后再试".into()),
        Err(ureq::Error::Status(404, _)) => {
            return Err("远端 Ownward 缺少会话接口，请先升级主机".into())
        }
        Err(ureq::Error::Status(code, _)) => {
            return Err(format!("远程服务器返回异常状态码（HTTP {code}）"))
        }
        Err(_) => return Err("无法连接远程服务器，请检查网络、地址及证书".into()),
    };
    let headers: Vec<String> = resp
        .all("Set-Cookie")
        .into_iter()
        .map(String::from)
        .collect();
    let mut body = Vec::new();
    resp.into_reader()
        .take(65536)
        .read_to_end(&mut body)
        .map_err(|_| "无法读取握手响应")?;
    if body.len() >= 65536 {
        return Err("握手响应过长".into());
    }
    let reply: serde_json::Value = serde_json::from_slice(&body).map_err(|_| "握手响应无效")?;
    if reply["ok"] != true || reply["authenticated"] != true {
        return Err("远程主机未确认认证成功，请核对访问令牌".into());
    }
    let required = reply["authRequired"]
        .as_bool()
        .ok_or("远程主机未声明鉴权状态")?;
    if !required {
        return Ok(Vec::new());
    }
    let token = token
        .filter(|t| !t.is_empty())
        .ok_or("远程主机需要访问令牌")?;
    session_cookies(&headers, origin, token)
}

// 只把 Ownward 两枚 Cookie 注入当前源专用 WebView2 容器，不接受跨域、脚本可见或降级的 Cookie。
fn session_cookies(
    headers: &[String],
    origin: &str,
    token: &str,
) -> Result<SessionCookies, String> {
    let url = Url::parse(origin).map_err(|_| "主机地址无效")?;
    let host = url.host().ok_or("缺少主机名")?.to_string();
    let host = host.trim_matches(['[', ']']);
    let secure = url.scheme() == "https";
    let mut out: SessionCookies = Vec::new();
    for header in headers {
        let Ok(mut c) = Cookie::parse(header.clone()) else {
            continue;
        };
        if !matches!(c.name(), "ownward_token" | "ownward_ui_session") {
            continue;
        }
        if c.domain().is_some()
            || c.path() != Some("/")
            || c.http_only() != Some(true)
            || c.same_site() != Some(SameSite::Strict)
            || c.value().is_empty()
            || (c.secure() == Some(true) && !secure)
            || (c.name() == "ownward_token" && c.value() != token)
            || out.iter().any(|prior| prior.name() == c.name())
        {
            return Err("远程主机会话 Cookie 无效".into());
        }
        c.set_domain(host.to_string());
        c.set_secure(secure);
        out.push(c);
    }
    if out.len() != 2 {
        return Err("远程主机未完整签发会话".into());
    }
    Ok(out)
}

pub const PANEL_LABEL: &str = "connection-settings";
#[cfg(windows)]
const PANEL_ORIGIN: &str = "http://tauri.localhost";
#[cfg(not(windows))]
const PANEL_ORIGIN: &str = "tauri://localhost";

pub fn is_panel_url(url: &Url) -> bool {
    url.as_str().split(['?', '#']).next() == Some(&format!("{PANEL_ORIGIN}/connection.html"))
}

/// 窗口、分区、授权一起切换。标签可被页面读取，不用作密钥。
#[derive(Clone)]
pub struct Workbench {
    pub label: String,
    pub key: String,
    pub origin: String,
    pub profile_id: Option<String>,
}

impl Workbench {
    pub fn new(cfg: &PersistedConnectionConfig, port: u16) -> Result<Self, String> {
        let (origin, profile_id) = match cfg.mode {
            ConnectionMode::Local => (format!("http://127.0.0.1:{port}"), None),
            ConnectionMode::Remote => {
                let profile = cfg
                    .profiles
                    .iter()
                    .find(|p| Some(&p.id) == cfg.active_profile_id.as_ref())
                    .ok_or("未找到当前远程设备配置")?;
                (
                    normalize_remote_url(&profile.url)?,
                    Some(profile.id.clone()),
                )
            }
        };
        Ok(Self {
            label: format!("main-{}", random_key()?),
            key: random_key()?,
            origin,
            profile_id,
        })
    }

    pub fn data_partition(&self) -> String {
        use sha2::{Digest, Sha256};
        // Cookie 不区分端口，必须在首次导航前隔离整个 WebView2 数据目录。
        let id = self.profile_id.as_deref().unwrap_or("");
        format!("{:x}", Sha256::digest(format!("{}\0{id}", self.origin)))
    }

    pub fn matches(&self, cfg: &PersistedConnectionConfig, port: u16) -> bool {
        match &self.profile_id {
            Some(id) => {
                cfg.mode == ConnectionMode::Remote
                    && cfg.active_profile_id.as_ref() == Some(id)
                    && cfg
                        .profiles
                        .iter()
                        .any(|p| &p.id == id && same_origin(&p.url, &self.origin))
            }
            None => {
                cfg.mode == ConnectionMode::Local
                    && self.origin == format!("http://127.0.0.1:{port}")
            }
        }
    }

    pub fn allows(&self, label: &str, key: &str, url: &Url) -> bool {
        self.label == label
            && self.key == key
            && is_workbench_path(url.path())
            && same_origin(url.as_str(), &self.origin)
    }
}

pub const WORKBENCH_PATHS_JS: &str = "['/', '/index.html', '/library', '/library/', '/notes', '/notes/', '/next', '/next/', '/next/library', '/next/library/', '/next/notes', '/next/notes/']";

pub fn is_workbench_path(path: &str) -> bool {
    matches!(
        path,
        "" | "/"
            | "/index.html"
            | "/library"
            | "/library/"
            | "/notes"
            | "/notes/"
            | "/next"
            | "/next/"
            | "/next/library"
            | "/next/library/"
            | "/next/notes"
            | "/next/notes/"
    )
}

pub fn adapt_route_for_current_path(route: &str, current_path: &str) -> String {
    if current_path == "/next" || current_path.starts_with("/next/") {
        if let Some(rest) = route.strip_prefix("/?") {
            return format!("/next?{rest}");
        }
        if route == "/library" || route.starts_with("/library?") {
            return format!("/next{route}");
        }
        if route == "/notes" {
            return "/next/library".to_string();
        }
        if let Some(rest) = route.strip_prefix("/notes?") {
            return format!("/next/library?{rest}");
        }
    }
    route.to_string()
}

pub fn action_allowed(panel: bool, action: &str) -> bool {
    match action {
        "getState" | "switchToLocal" | "switchToProfile" | "setLocalNotifications" => true,
        "saveRemoteProfile"
        | "deleteRemoteProfile"
        | "clearProfileToken"
        | "closeConnectionSettings" => panel,
        "authExpired"
        | "openConnectionSettings"
        | "checkUpdate"
        | "downloadUpdate"
        | "installUpdate"
        | "restartAndInstall"
        | "dismissUpdate"
        | "setPreferences" => !panel,
        _ => false,
    }
}

/// WebView2 也会在子框架执行初始化代码。仅为顶层入口创建私有调用闭包，
/// Rust 处理命令时另行验证调用密钥、窗口、实时 URL、当前连接与操作。
pub fn build_desktop_init_script(
    initial_state: &serde_json::Value,
    key: &str,
    panel: bool,
) -> String {
    let state_json = serde_json::to_string(initial_state).unwrap_or_else(|_| "{}".to_string());
    let guard = if panel {
        format!("location.protocol + '//' + location.host + location.pathname === '{PANEL_ORIGIN}/connection.html'")
    } else {
        format!(
            "location.origin === {} && {}.includes(location.pathname)",
            initial_state["serverOrigin"],
            WORKBENCH_PATHS_JS
        )
    };
    let key = serde_json::json!(key);
    format!(
        r#"(() => {{
  if (window !== window.top || !({guard})) return;
  const bridgeKey = {key};
  const state = {state_json};
  const invokeAsync = (action, payload) => {{
    const msg = (payload && typeof payload === "object") ? payload : {{}};
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== "function") {{
      return Promise.reject(new Error("Ownward desktop IPC unavailable"));
    }}
    return internals.invoke("desktop_post", {{ action: String(action || ""), payload: msg, bridgeKey }});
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
        assert!(!same_origin("http://127.0.0.1:4517/a", "http://localhost:4517/b"));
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
        let script = build_desktop_init_script(&state, "test-key", false);
        assert!(script.contains("window.__ownwardDesktop"));
        assert!(script.contains("\"desktop_post\""));
        assert!(script.contains("invoke: invokeAsync"));
        assert!(!script.contains("secret-tok"));
    }
    fn profile_config() -> PersistedConnectionConfig {
        PersistedConnectionConfig {
            mode: ConnectionMode::Remote,
            active_profile_id: Some("old".into()),
            profiles: vec![ServerProfile {
                id: "old".into(),
                name: "A".into(),
                url: "https://device.example".into(),
                last_connected_at: Some(18),
            }],
            ..Default::default()
        }
    }

    #[test]
    fn rejects_ambiguous_remote_addresses() {
        for bad in [
            "https://x:y@device.example",
            "https://device.example/a",
            "https://device.example?x",
            "https://device.example#admin",
            "https://device.example:0",
            "https://*.example",
            "https://tauri.localhost",
            "http://localhost.",
            "https://127.1",
            "https://[::ffff:127.0.0.1]",
            "https://0.0.0.0",
            "https://device.example\\@elsewhere",
        ] {
            assert!(normalize_remote_url(bad).is_err(), "{bad}");
        }
        assert_eq!(
            normalize_remote_url("HTTPS://Device.Example:443/").unwrap(),
            "https://device.example"
        );
        assert!(same_origin(
            "https://device.example:443/z",
            "https://DEVICE.example"
        ));
        assert!(!same_origin(
            "https://device.example:444/z",
            "https://device.example"
        ));
    }

    #[test]
    fn editing_origin_never_reuses_saved_token_or_active_partition() {
        let cfg = profile_config();
        let tokens = MemoryTokenStore::default();
        tokens.save_token("old", "token-a").unwrap();
        let edit = |url: &str, token: &str, connect| {
            ProfileEdit::prepare(
                &cfg,
                &tokens,
                Some("old".into()),
                url,
                "name".into(),
                token,
                connect,
            )
        };
        let same = edit("https://DEVICE.example:443/", "", true).unwrap();
        assert_eq!(same.token.as_deref(), Some("token-a"));
        assert_eq!(same.profile.id, "old");
        for new in ["https://other.example", "https://device.example:8443"] {
            for connect in [true, false] {
                assert!(edit(new, "", connect).is_err());
            }
            assert!(edit(new, "token-b", false).is_err());
            let draft = edit(new, "token-b", true).unwrap();
            assert_ne!(draft.profile.id, "old");
            assert_eq!(draft.token.as_deref(), Some("token-b"));
            assert_eq!(tokens.load_token("old").as_deref(), Some("token-a"));
            assert_eq!(tokens.load_token(&draft.profile.id), None);
        }
        assert!(ProfileEdit::prepare(
            &cfg,
            &tokens,
            Some("unknown".into()),
            "https://device.example",
            "".into(),
            "",
            true
        )
        .is_err());
    }

    #[test]
    fn credential_rotation_commits_only_after_config_write() {
        let root =
            std::env::temp_dir().join(format!("ownward-connection-{}", random_key().unwrap()));
        let mut cfg = profile_config();
        let tokens = MemoryTokenStore::default();
        tokens.save_token("old", "token-a").unwrap();
        let edit = |cfg: &PersistedConnectionConfig| {
            ProfileEdit::prepare(
                cfg,
                &tokens,
                Some("old".into()),
                "https://device.example:9443",
                "B".into(),
                "token-b",
                true,
            )
            .unwrap()
        };
        let file = root.join("config.json");
        save_connection_config(&file, &cfg).unwrap();
        let failed = edit(&cfg);
        let aborted_id = failed.profile.id.clone();
        assert!(failed
            .commit(&mut cfg, &tokens, &file.join("no-parent.json"), Some(20))
            .is_err());
        assert_eq!(tokens.load_token(&aborted_id), None);
        assert_eq!(tokens.load_token("old").as_deref(), Some("token-a"));
        assert_eq!(load_connection_config(&file).profiles, cfg.profiles);
        assert_eq!(cfg.active_profile_id.as_deref(), Some("old"));
        let next = edit(&cfg);
        let id = next.profile.id.clone();
        next.commit(&mut cfg, &tokens, &file, Some(20)).unwrap();
        assert_eq!(tokens.load_token("old"), None);
        assert_eq!(tokens.load_token(&id).as_deref(), Some("token-b"));
        assert_eq!(cfg.active_profile_id, Some(id));
        assert_eq!(cfg.profiles[0].url, "https://device.example:9443");
        assert!(!std::fs::read_to_string(&file).unwrap().contains("token-b"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn save_only_and_first_pairing_do_not_create_verified_workbench() {
        let mut cfg = PersistedConnectionConfig::default();
        let tokens = MemoryTokenStore::default();
        let new = ProfileEdit::prepare(
            &cfg,
            &tokens,
            None,
            "https://pair.example",
            "".into(),
            "new",
            false,
        )
        .unwrap();
        let root = std::env::temp_dir().join(format!("ownward-pair-{}", random_key().unwrap()));
        let file = root.join("config.json");
        new.commit(&mut cfg, &tokens, &file, None).unwrap();
        assert_eq!(cfg.mode, ConnectionMode::Local);
        assert_eq!(cfg.active_profile_id, None);
        let id = cfg.profiles[0].id.clone();
        assert_eq!(tokens.load_token(&id).as_deref(), Some("new"));
        assert_eq!(cfg.profiles[0].last_connected_at, None);
        let edit = ProfileEdit::prepare(
            &cfg,
            &tokens,
            Some(id.clone()),
            "https://pair.example:8443",
            "".into(),
            "next",
            false,
        )
        .unwrap();
        edit.commit(&mut cfg, &tokens, &file, None).unwrap();
        assert_eq!(tokens.load_token(&id), None);
        assert_eq!(
            tokens.load_token(&cfg.profiles[0].id).as_deref(),
            Some("next")
        );
        assert_eq!(cfg.mode, ConnectionMode::Local);
        std::fs::remove_dir_all(root).unwrap();
    }

    const AUTHS: &str = r#"{"ok":true,"authenticated":true,"authRequired":true}"#;
    const SESSION: &str = "ownward_ui_session=session; Path=/; HttpOnly; SameSite=Strict";
    const TOKEN: &str = "ownward_token=test-token; Path=/; HttpOnly; SameSite=Strict";

    fn fake_session(status: u16, headers: &str, body: &str) -> Result<SessionCookies, String> {
        use std::io::Write;
        use std::net::TcpListener;
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", server.local_addr().unwrap());
        let reply=format!("HTTP/1.1 {status} Response\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\n{headers}Content-Length: {}\r\n\r\n{body}",body.len());
        let worker = std::thread::spawn(move || {
            let (mut conn, _) = server.accept().unwrap();
            conn.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut data = Vec::new();
            while !data.ends_with(b"\r\n\r\n{}") {
                let mut buf = [0; 1024];
                let n = conn.read(&mut buf).unwrap();
                assert!(n > 0);
                data.extend_from_slice(&buf[..n]);
            }
            let data = String::from_utf8(data).unwrap();
            assert!(data.starts_with("POST /api/auth/session HTTP/1.1\r\n"));
            assert!(data.contains("Authorization: Bearer test-token\r\n"));
            conn.write_all(reply.as_bytes()).unwrap();
        });
        let res = request_session(&origin, Some("test-token"));
        worker.join().unwrap();
        res
    }

    #[test]
    fn session_requires_explicit_success_and_both_cookies_for_authenticated_hosts() {
        let headers = format!("Set-Cookie: {SESSION}\r\nSet-Cookie: {TOKEN}\r\n");
        for body in [
            "<html>ok</html>",
            "{}",
            r#"{"authenticated":true}"#,
            r#"{"ok":true,"authenticated":true}"#,
            r#"{"ok":true,"authRequired":false,"authenticated":false}"#,
            r#"{"ok":false,"authRequired":false,"authenticated":true}"#,
        ] {
            assert!(fake_session(200, &headers, body).is_err());
        }
        assert!(fake_session(401, &headers, AUTHS).is_err());
        assert!(fake_session(200, "", AUTHS).is_err());
        assert_eq!(fake_session(200, &headers, AUTHS).unwrap().len(), 2);
        let open = r#"{"ok":true,"authenticated":true,"authRequired":false}"#;
        assert!(fake_session(200, &headers, open).unwrap().is_empty());
    }

    #[test]
    fn redirects_do_not_send_credentials_to_another_port() {
        let sink = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        sink.set_nonblocking(true).unwrap();
        let header = format!(
            "Location: http://{}/redirect\r\n",
            sink.local_addr().unwrap()
        );
        for status in [302, 303, 307, 308] {
            let err = fake_session(status, &header, AUTHS).unwrap_err();
            assert!(err.contains("重定向"));
            assert_eq!(
                sink.accept().unwrap_err().kind(),
                std::io::ErrorKind::WouldBlock
            );
        }
    }

    #[test]
    fn webview_cookies_are_host_bound_http_only_and_scheme_appropriate() {
        let hdr = vec![TOKEN.into(), SESSION.into()];
        let first = session_cookies(&hdr, "https://Mac.tailnet.ts.net:8443", "test-token").unwrap();
        assert_eq!(first[0].name(), "ownward_token");
        assert_eq!(first[0].domain(), Some("mac.tailnet.ts.net"));
        assert_eq!(first[0].secure(), Some(true));
        assert_eq!(first[0].http_only(), Some(true));
        assert_eq!(first[0].same_site(), Some(SameSite::Strict));
        assert_eq!(first[0].path(), Some("/"));
        let lan = "http://192.168.1.9:4517";
        assert_eq!(
            session_cookies(&hdr, lan, "test-token").unwrap()[0].secure(),
            Some(false)
        );
        for bad in [
            format!("{TOKEN}; Domain=other.example"),
            format!("{TOKEN}; Secure"),
            TOKEN.replace("test-token", "other"),
            TOKEN.replace("HttpOnly; ", ""),
            TOKEN.replace("Strict", "Lax"),
            TOKEN.replace("Path=/", "Path=/x"),
        ] {
            assert!(session_cookies(&[bad, SESSION.into()], lan, "test-token").is_err());
        }
        assert!(session_cookies(
            &[TOKEN.into(), TOKEN.into(), SESSION.into()],
            lan,
            "test-token"
        )
        .is_err());
    }

    #[test]
    fn grants_are_scoped_by_profile_origin_window_key_and_route() {
        let mut cfg = profile_config();
        let current = Workbench::new(&cfg, 4517).unwrap();
        let here = Url::parse("https://device.example/?tab=settings").unwrap();
        assert!(current.allows(&current.label, &current.key, &here));
        for allowed in [
            "https://device.example/library?tab=shares",
            "https://device.example/next?tab=work",
            "https://device.example/next/library?tab=files",
        ] {
            assert!(current.allows(&current.label, &current.key, &Url::parse(allowed).unwrap()));
        }
        assert_eq!(
            adapt_route_for_current_path("/?tab=settings", "/next"),
            "/next?tab=settings"
        );
        assert_eq!(
            adapt_route_for_current_path("/library?tab=shares", "/next/library"),
            "/next/library?tab=shares"
        );
        assert!(!current.allows("other-window", &current.key, &here));
        assert!(!current.allows(&current.label, "", &here));
        for url in [
            "https://device.example/api/providers/draft-model-page",
            "https://device.example/share/link/test",
            "https://device.example/next/other",
            "https://other.example/",
            "https://device.example:8443/",
            "http://tauri.localhost/connection.html",
        ] {
            assert!(!current.allows(&current.label, &current.key, &Url::parse(url).unwrap()));
        }
        cfg.profiles[0].url = "https://device.example:8443".into();
        assert!(!current.matches(&cfg, 4517));
        let other = Workbench::new(&cfg, 4517).unwrap();
        assert_ne!(current.data_partition(), other.data_partition());
        let local = PersistedConnectionConfig::default();
        assert!(!current.matches(&local, 4517));
        let ret = Workbench::new(&local, 4517).unwrap();
        assert!(ret.matches(&local, 4517));
        assert!(!ret.matches(&local, 4519));
        assert_ne!(ret.data_partition(), current.data_partition());
        cfg.active_profile_id = Some("missing".into());
        assert!(Workbench::new(&cfg, 4517).is_err());
    }

    #[test]
    fn static_permissions_are_panel_only_and_actions_are_separate() {
        let manifest: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert!(manifest.get("remote").is_none());
        assert_eq!(manifest["windows"], serde_json::json!([PANEL_LABEL]));
        assert_eq!(
            manifest["permissions"],
            serde_json::json!(["allow-desktop-post"])
        );
        assert!(is_panel_url(
            &Url::parse(&format!("{PANEL_ORIGIN}/connection.html?mode=add")).unwrap()
        ));
        assert!(!is_panel_url(
            &Url::parse("https://other.example/connection.html").unwrap()
        ));
        for action in [
            "clearProfileToken",
            "saveRemoteProfile",
            "deleteRemoteProfile",
        ] {
            assert!(action_allowed(true, action));
            assert!(!action_allowed(false, action));
        }
        assert!(!action_allowed(true, "restartAndInstall"));
        assert!(!action_allowed(false, "execute"));
        let script = build_desktop_init_script(
            &serde_json::json!({"serverOrigin":"https://device.example"}),
            "fake-key",
            false,
        );
        assert!(
            script.find("window !== window.top").unwrap() < script.find("const bridgeKey").unwrap()
        );
        assert!(script.contains("location.origin === \"https://device.example\""));
        assert!(script.contains("payload: msg, bridgeKey"));
    }

    #[cfg(feature = "desktop-shell")]
    #[test]
    fn runtime_permission_matches_only_registered_origin_and_port() {
        for host in [
            "https://device.example",
            "https://device.example:8443",
            "http://127.0.0.1:4517",
        ] {
            let pattern = host.parse::<tauri::utils::acl::RemoteUrlPattern>().unwrap();
            assert!(pattern.test(&Url::parse(&format!("{host}/?tab=work")).unwrap()));
            assert!(!pattern.test(&Url::parse("https://other.example/").unwrap()));
            assert!(!pattern.test(&Url::parse("https://device.example:9443/").unwrap()));
        }
    }
}
