package ai.ownward.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Android 会话详情页 reverseLayout 滚动状态机回归测试（ConversationScrollModel.kt） */
class ConversationScrollTest {
    private val attachPx = 72    // ~24dp @3x
    private val detachPx = 168   // ~56dp @3x
    private val jumpPx = 360     // ~120dp @3x

    @Test fun `用户上翻离开底部后，非手势布局变化绝不把贴底态误判回 true`() {
        var s = ReverseScrollState(pinnedToBottom = true)
        // 用户滑动到第 2 条消息
        s = updateReverseScrollState(s, firstVisibleItemIndex = 2, firstVisibleItemScrollOffsetPx = 40, isUserScrolling = true, attachPx = attachPx, detachPx = detachPx, jumpButtonPx = jumpPx)
        assertFalse(s.pinnedToBottom)
        assertTrue(s.showJumpButton)

        // 软键盘或请求坞收起期间 isUserScrolling=false，即便 index/offset 暂时回到 0，也不误改 pinnedToBottom
        val afterLayout = updateReverseScrollState(s, firstVisibleItemIndex = 0, firstVisibleItemScrollOffsetPx = 0, isUserScrolling = false, attachPx = attachPx, detachPx = detachPx, jumpButtonPx = jumpPx)
        assertFalse(afterLayout.pinnedToBottom)
    }

    @Test fun `滞回阈值：attach 与 detach 之间保持原贴底态不抖动`() {
        var s = ReverseScrollState(pinnedToBottom = true)
        // offset=120 介于 attach(72) 与 detach(168) 之间 → 维持贴底
        s = updateReverseScrollState(s, 0, 120, isUserScrolling = true, attachPx, detachPx, jumpPx)
        assertTrue(s.pinnedToBottom)
        assertFalse(s.showJumpButton)

        // 超过 detach(168) → 脱离贴底
        s = updateReverseScrollState(s, 0, 200, isUserScrolling = true, attachPx, detachPx, jumpPx)
        assertFalse(s.pinnedToBottom)
        assertFalse(s.showJumpButton) // 未超过 jumpPx(360) 不闪按钮

        // 回到 120 仍不重新贴底，直到 <= attach(72)
        s = updateReverseScrollState(s, 0, 120, isUserScrolling = true, attachPx, detachPx, jumpPx)
        assertFalse(s.pinnedToBottom)
        s = updateReverseScrollState(s, 0, 40, isUserScrolling = true, attachPx, detachPx, jumpPx)
        assertTrue(s.pinnedToBottom)
        assertFalse(s.showJumpButton)
    }

    @Test fun `隐藏工具调用或流式 partial 增长时尾项 key 未变，不调用 scrollToItem(0)`() {
        // 同一 live-tail 流式增长：prev == next == "live-tail" → 不触发 scrollToItem
        assertFalse(shouldAutoScrollReverseBottom(focusDone = true, pinnedToBottom = true, isUserScrolling = false, prevBottomTailKey = "live-tail", nextBottomTailKey = "live-tail"))
        // 首次挂载 prev == null → 不多余滚动（reverseLayout 已在底部）
        assertFalse(shouldAutoScrollReverseBottom(focusDone = true, pinnedToBottom = true, isUserScrolling = false, prevBottomTailKey = null, nextBottomTailKey = "m-10"))
        // 贴底且非拖动时来了新可见消息 m-11 → 跟随到底
        assertTrue(shouldAutoScrollReverseBottom(focusDone = true, pinnedToBottom = true, isUserScrolling = false, prevBottomTailKey = "m-10", nextBottomTailKey = "m-11"))
        // 用户正在拖动或未贴底 → 绝不抢滚
        assertFalse(shouldAutoScrollReverseBottom(focusDone = true, pinnedToBottom = true, isUserScrolling = true, prevBottomTailKey = "m-10", nextBottomTailKey = "m-11"))
        assertFalse(shouldAutoScrollReverseBottom(focusDone = true, pinnedToBottom = false, isUserScrolling = false, prevBottomTailKey = "m-10", nextBottomTailKey = "m-11"))
        // 尚未完成线程卡定位 focusDone=false → 不覆盖定位
        assertFalse(shouldAutoScrollReverseBottom(focusDone = false, pinnedToBottom = true, isUserScrolling = false, prevBottomTailKey = "m-10", nextBottomTailKey = "m-11"))
    }

    @Test fun `live-tail 结束落盘时，上翻阅读长流式文本内部的用户保留原偏移`() {
        assertTrue(
            shouldPreserveOffsetOnLiveFinish(
                wasRunning = true,
                isRunning = false,
                pinnedToBottom = false,
                firstVisibleItemIndex = 0,
                firstVisibleItemScrollOffsetPx = 420,
                hadNewMessageAtBottom = true,
            )
        )
        assertFalse(
            shouldPreserveOffsetOnLiveFinish(
                wasRunning = true,
                isRunning = false,
                pinnedToBottom = true,
                firstVisibleItemIndex = 0,
                firstVisibleItemScrollOffsetPx = 420,
                hadNewMessageAtBottom = true,
            )
        )
        assertFalse(
            shouldPreserveOffsetOnLiveFinish(
                wasRunning = true,
                isRunning = false,
                pinnedToBottom = false,
                firstVisibleItemIndex = 2,
                firstVisibleItemScrollOffsetPx = 100,
                hadNewMessageAtBottom = true,
            )
        )
    }
}
