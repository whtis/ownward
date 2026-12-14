use serde::{Deserialize, Serialize};

/// 阿柴系统托盘动态状态（对齐 `web/DESIGN.md` 唯一色彩语义：
/// - `NeedsAttention` = 琥珀暖色 `#D97A2B`（唯一需要人拍板/批准/回答）
/// - `Running` = 强调蓝 `#176FC1`（有 Agent 任务在跑）
/// - `Error` = 危险红 `#C73342`（核心服务不可达或最近任务异常未处理）
/// - `Idle` = 翡翠绿 `#1A7F4E`（在线空闲）
/// - `Offline` = 中性灰 `#8C8981`（正在启动或连接断开）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AchaiTrayState {
    Idle,
    Running,
    NeedsAttention,
    Error,
    Offline,
}

impl AchaiTrayState {
    pub fn badge_rgba(&self) -> [u8; 4] {
        match self {
            Self::NeedsAttention => [0xD9, 0x7A, 0x2B, 0xFF],
            Self::Running => [0x17, 0x6F, 0xC1, 0xFF],
            Self::Error => [0xC7, 0x33, 0x42, 0xFF],
            Self::Idle => [0x1A, 0x7F, 0x4E, 0xFF],
            Self::Offline => [0x8C, 0x89, 0x81, 0xFF],
        }
    }

    pub fn tooltip(&self, pending_count: usize, running_count: usize, mode_label: &str) -> String {
        match self {
            Self::NeedsAttention => format!("Ownward ({mode_label}) · {pending_count} 项待你处理"),
            Self::Running => format!("Ownward ({mode_label}) · {running_count} 项进行中"),
            Self::Error => format!("Ownward ({mode_label}) · 有失败项待查看"),
            Self::Idle => format!("Ownward ({mode_label}) · 运行正常"),
            Self::Offline => format!("Ownward ({mode_label}) · 正在连接服务…"),
        }
    }
}

pub fn reduce_achai_tray_state(
    reachable: bool,
    pending_decisions: usize,
    needs_you_items: usize,
    failed_unread_items: usize,
    running_items: usize,
) -> AchaiTrayState {
    if !reachable {
        return AchaiTrayState::Offline;
    }
    if pending_decisions > 0 || needs_you_items > 0 {
        return AchaiTrayState::NeedsAttention;
    }
    if failed_unread_items > 0 {
        return AchaiTrayState::Error;
    }
    if running_items > 0 {
        return AchaiTrayState::Running;
    }
    AchaiTrayState::Idle
}

/// 在 32x32（或任意尺寸）RGBA 阿柴托盘图标右下角绘制带抗锯齿白边的状态圆点
pub fn overlay_status_dot_rgba(base_rgba: &[u8], width: u32, height: u32, state: AchaiTrayState) -> Vec<u8> {
    let mut out = base_rgba.to_vec();
    if width < 12 || height < 12 || out.len() != (width * height * 4) as usize {
        return out;
    }
    let color = state.badge_rgba();
    let r = (width.min(height) as f32 * 0.20).max(3.0);
    let border = (r * 0.35).max(1.2);
    let cx = width as f32 - r - 1.5;
    let cy = height as f32 - r - 1.5;

    for y in 0..height {
        for x in 0..width {
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist <= r + border {
                let idx = ((y * width + x) * 4) as usize;
                let dot_px = if dist <= r {
                    color
                } else {
                    [0xFF, 0xFF, 0xFF, 0xF2]
                };
                out[idx] = dot_px[0];
                out[idx + 1] = dot_px[1];
                out[idx + 2] = dot_px[2];
                out[idx + 3] = dot_px[3];
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reduces_tray_priority_attention_over_error_over_running() {
        assert_eq!(
            reduce_achai_tray_state(false, 3, 2, 1, 1),
            AchaiTrayState::Offline
        );
        assert_eq!(
            reduce_achai_tray_state(true, 1, 0, 2, 3),
            AchaiTrayState::NeedsAttention
        );
        assert_eq!(
            reduce_achai_tray_state(true, 0, 0, 1, 3),
            AchaiTrayState::Error
        );
        assert_eq!(
            reduce_achai_tray_state(true, 0, 0, 0, 2),
            AchaiTrayState::Running
        );
        assert_eq!(
            reduce_achai_tray_state(true, 0, 0, 0, 0),
            AchaiTrayState::Idle
        );
    }

    #[test]
    fn overlays_badge_dot_without_corrupting_buffer_bounds() {
        let base = vec![0u8; 32 * 32 * 4];
        let painted = overlay_status_dot_rgba(&base, 32, 32, AchaiTrayState::NeedsAttention);
        assert_eq!(painted.len(), base.len());
        assert_ne!(painted, base);
    }
}
