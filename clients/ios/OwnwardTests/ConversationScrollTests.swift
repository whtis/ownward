// iOS 会话详情页滚动贴底状态机单元测试（ConversationScrollModel.swift）：
// 验证底部 safeAreaBar / 请求坞 / 键盘 inset 下的距底距离、用户拖动与后台内容增长的隔离、滞回阈值与显式回底。
import CoreGraphics
import Testing
@testable import Ownward

struct ConversationScrollTests {
    @Test func 距底距离按visibleRectMaxY计算_天然扣除底部safeArea与键盘inset() {
        // 内容总高 2400，容器可见底部 visibleRect.maxY = 1900（即使含 360pt 底部请求坞 inset，仍精准算出距底 500pt）
        #expect(scrollDistanceFromBottom(contentHeight: 2400, visibleMaxY: 1900) == 500)
        // 过滑越界不返回负数
        #expect(scrollDistanceFromBottom(contentHeight: 600, visibleMaxY: 720) == 0)
    }

    @Test func 用户上滑脱离底部后_后台内容增长或底部面板高度变化绝不把状态误判回贴底() {
        var s = ConversationScrollState(pinnedToBottom: true)
        #expect(s.shouldAutoFollow == true)

        // 用户按住拖动并开始上滑：拖动中立刻禁止自动跟随，避免与手指对抗
        s.onPhaseChange(isUserScrolling: true)
        s.onGeometryChange(distanceFromBottom: 20)
        #expect(s.shouldAutoFollow == false)

        // 继续上滑到距底 260pt，脱离贴底态并显示回底按钮
        s.onGeometryChange(distanceFromBottom: 260)
        #expect(s.pinnedToBottom == false)
        #expect(s.showJumpButton == true)

        // 松手进入 idle
        s.onPhaseChange(isUserScrolling: false)
        #expect(s.pinnedToBottom == false)
        #expect(s.shouldAutoFollow == false)

        // 模拟底部请求坞/键盘收起或新内容增长导致 idle 下距底距离短暂变为 10pt：非用户滚动绝不重设 pinnedToBottom
        s.onGeometryChange(distanceFromBottom: 10)
        #expect(s.pinnedToBottom == false)
        #expect(s.shouldAutoFollow == false)
    }

    @Test func 滞回阈值_在attach与detach之间保持原状态不抖动() {
        var s = ConversationScrollState(pinnedToBottom: true)
        s.onPhaseChange(isUserScrolling: true)
        // 在 50pt（36 < 50 <= 64）处仍保持贴底
        s.onGeometryChange(distanceFromBottom: 50)
        #expect(s.pinnedToBottom == true)

        // 超过 detach(64pt) 后脱离贴底
        s.onGeometryChange(distanceFromBottom: 80)
        #expect(s.pinnedToBottom == false)

        // 回到 50pt 仍不自动重新贴底，直到滚回 <= attach(36pt)
        s.onGeometryChange(distanceFromBottom: 50)
        #expect(s.pinnedToBottom == false)
        s.onGeometryChange(distanceFromBottom: 30)
        #expect(s.pinnedToBottom == true)
        s.onPhaseChange(isUserScrolling: false)
        #expect(s.shouldAutoFollow == true)
        #expect(s.showJumpButton == false)
    }

    @Test func 定位历史消息取消贴底_点回底或发新消息恢复贴底() {
        var s = ConversationScrollState(pinnedToBottom: true)
        s.onFocusTarget()
        #expect(s.pinnedToBottom == false)
        #expect(s.shouldAutoFollow == false)

        s.onGeometryChange(distanceFromBottom: 300)
        #expect(s.showJumpButton == true)

        s.onJumpToBottom()
        #expect(s.pinnedToBottom == true)
        #expect(s.showJumpButton == false)
        #expect(s.shouldAutoFollow == true)

        s.onFocusTarget()
        s.onExplicitFollow()
        #expect(s.pinnedToBottom == true)
        #expect(s.shouldAutoFollow == true)
    }
}
