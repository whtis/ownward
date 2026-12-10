// 对话详情页滚动贴底状态机（纯逻辑，供 ConversationScroll 与单元测试共用）：
// 1. 距底距离按 visibleRect.maxY 算，天然扣除 safeAreaBar / 请求坞 / 键盘的底部 inset；
// 2. 只有用户真实拖动/惯性滚动期间才更新 pinnedToBottom，后台内容增长或底部面板/键盘高度变化绝不误改贴底状态；
// 3. 拖动中绝不触发程序自动滚底（避免与手指上滑对抗）。
import CoreGraphics

enum ConversationScrollThresholds {
    /// 用户滚回距底 <= 36pt 时重新进入贴底跟随态
    static let attach: CGFloat = 36
    /// 用户上滑离开底部 > 64pt 时退出贴底跟随态
    static let detach: CGFloat = 64
    /// 离开底部超过 140pt 时显示「滚到底部」悬浮按钮
    static let jumpButton: CGFloat = 140
}

/// 正确的距底距离：ScrollGeometry.visibleRect 已在内容坐标系内扣掉上下 contentInsets（含 safeAreaBar 与键盘）
func scrollDistanceFromBottom(contentHeight: CGFloat, visibleMaxY: CGFloat) -> CGFloat {
    max(0, contentHeight - visibleMaxY)
}

struct ConversationScrollState: Equatable, Sendable {
    var pinnedToBottom: Bool
    var showJumpButton: Bool = false
    var userScrolling: Bool = false
    var distanceFromBottom: CGFloat = 0

    init(pinnedToBottom: Bool = true) {
        self.pinnedToBottom = pinnedToBottom
    }

    var shouldAutoFollow: Bool {
        pinnedToBottom && !userScrolling
    }

    mutating func onPhaseChange(isUserScrolling: Bool) {
        let wasUserScrolling = userScrolling
        userScrolling = isUserScrolling
        if wasUserScrolling && !isUserScrolling {
            if distanceFromBottom <= ConversationScrollThresholds.attach {
                pinnedToBottom = true
            } else if distanceFromBottom > ConversationScrollThresholds.detach {
                pinnedToBottom = false
            }
            refreshJumpButton()
        }
    }

    mutating func onGeometryChange(distanceFromBottom rawDistance: CGFloat) {
        let d = max(0, rawDistance)
        distanceFromBottom = d
        if userScrolling {
            if d > ConversationScrollThresholds.detach {
                pinnedToBottom = false
            } else if d <= ConversationScrollThresholds.attach {
                pinnedToBottom = true
            }
        }
        refreshJumpButton()
    }

    mutating func onJumpToBottom() {
        pinnedToBottom = true
        showJumpButton = false
    }

    mutating func onExplicitFollow() {
        pinnedToBottom = true
        showJumpButton = false
    }

    mutating func onFocusTarget() {
        pinnedToBottom = false
        refreshJumpButton()
    }

    private mutating func refreshJumpButton() {
        showJumpButton = !pinnedToBottom && distanceFromBottom > ConversationScrollThresholds.jumpButton
    }
}
