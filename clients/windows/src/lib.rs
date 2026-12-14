pub mod connection;
pub mod supervisor;
pub mod tray_status;
pub mod updater;

/// App 版本与构建号（构建时由 `OWNWARD_APP_VERSION` / `OWNWARD_BUILD_NUMBER` 注入，默认回退 Cargo.toml 版本与 0）
pub fn app_version() -> &'static str {
    option_env!("OWNWARD_APP_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

pub fn app_build_number() -> u64 {
    option_env!("OWNWARD_BUILD_NUMBER")
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0)
}

/// 严格按 RFC 3986 解码 `%XX`（注意 `+` 保持字面量 `+`，绝不当空格，对齐 SELF.md 规则 12 共享深链表）
pub fn percent_decode_strict(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for b in input.bytes() {
        let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

/// 解析 `ownward://` 深链并映射为 Web 工作台站内路由（格式真相：`src/app-links.ts` + SELF.md 规则 12）：
/// - `ownward://today` -> `/?tab=today`
/// - `ownward://today?draft=<enc>` -> `/?tab=today&draft=<enc>`
/// - `ownward://item/<id>?view=chat|process|conclusion` -> `/?tab=work&item=<enc>&view=<view>`
/// - `ownward://decision/<taskId>%3A<reqId>` -> `/?tab=work&item=<encTaskId>&decision=<encDecisionId>`
pub fn parse_app_link_to_workbench_route(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("ownward://")
        .or_else(|| trimmed.strip_prefix("OWNWARD://"))?;
    let (path_part, query_part) = match rest.split_once('?') {
        Some((p, q)) => (p, Some(q.split('#').next().unwrap_or(""))),
        None => (rest.split('#').next().unwrap_or(""), None),
    };
    let clean_path = path_part.trim_end_matches('/');
    if clean_path.is_empty() {
        return None;
    }
    let (kind, raw_id) = match clean_path.split_once('/') {
        Some((k, id)) => (k.to_ascii_lowercase(), Some(id)),
        None => (clean_path.to_ascii_lowercase(), None),
    };

    match kind.as_str() {
        "today" => {
            if raw_id.is_some() {
                return None;
            }
            if let Some(q) = query_part {
                for pair in q.split('&') {
                    if let Some((k, v)) = pair.split_once('=') {
                        if k == "draft" && !v.is_empty() {
                            let decoded = percent_decode_strict(v)?;
                            if !decoded.trim().is_empty() {
                                return Some(format!(
                                    "/?tab=today&draft={}",
                                    percent_encode_component(&decoded)
                                ));
                            }
                        }
                    }
                }
            }
            Some("/?tab=today".to_string())
        }
        "item" => {
            let enc_id = raw_id?.trim();
            if enc_id.is_empty() || enc_id.contains('/') {
                return None;
            }
            let decoded_id = percent_decode_strict(enc_id)?;
            if decoded_id.is_empty() {
                return None;
            }
            let mut view = "chat";
            if let Some(q) = query_part {
                for pair in q.split('&') {
                    if let Some((k, v)) = pair.split_once('=') {
                        if k == "view" {
                            view = match v {
                                "chat" | "process" | "conclusion" => v,
                                _ => "chat",
                            };
                        }
                    }
                }
            }
            Some(format!(
                "/?tab=work&item={}&view={}",
                percent_encode_component(&decoded_id),
                view
            ))
        }
        "decision" => {
            let enc_id = raw_id?.trim();
            if enc_id.is_empty() || enc_id.contains('/') {
                return None;
            }
            let decoded_id = percent_decode_strict(enc_id)?;
            let (task_id, req_id) = decoded_id.split_once(':')?;
            if task_id.is_empty() || req_id.is_empty() {
                return None;
            }
            Some(format!(
                "/?tab=work&item={}&decision={}",
                percent_encode_component(task_id),
                percent_encode_component(&decoded_id)
            ))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_shared_ownward_deep_links() {
        assert_eq!(
            parse_app_link_to_workbench_route("ownward://today"),
            Some("/?tab=today".to_string())
        );
        assert_eq!(
            parse_app_link_to_workbench_route("ownward://today?draft=daily%3A2026-12-14"),
            Some("/?tab=today&draft=daily%3A2026-12-14".to_string())
        );
        assert_eq!(
            parse_app_link_to_workbench_route("ownward://item/20261214-a+b?view=unknown"),
            Some("/?tab=work&item=20261214-a%2Bb&view=chat".to_string())
        );
        assert_eq!(
            parse_app_link_to_workbench_route("ownward://item/as%3Athread-1?view=process"),
            Some("/?tab=work&item=as%3Athread-1&view=process".to_string())
        );
        assert_eq!(
            parse_app_link_to_workbench_route("ownward://decision/task-1%3Areq%3A2"),
            Some("/?tab=work&item=task-1&decision=task-1%3Areq%3A2".to_string())
        );
        assert_eq!(parse_app_link_to_workbench_route("ownward://item/"), None);
        assert_eq!(parse_app_link_to_workbench_route("ownward://decision/no-colon"), None);
        assert_eq!(parse_app_link_to_workbench_route("ownward://unknown/123"), None);
    }
}
