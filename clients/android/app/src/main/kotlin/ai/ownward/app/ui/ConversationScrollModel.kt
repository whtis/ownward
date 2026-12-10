package ai.ownward.app.ui

/**
 * reverseLayout = true 对话流的贴底状态机（TaskDetailScreen / ObserveScreen 共用，纯 Kotlin 可单测）：
 * 1. 仅在用户主动拖动或惯性滑动期间更新 pinnedToBottom，后台消息到达、流式增长或请求坞/软键盘高度变化绝不误改贴底态；
 * 2. 只有底部可见尾项 key 真正变化（新可见消息/live-tail/乐观发送插入 index 0）时才触发 scrollToItem(0)，
 *    绝不对隐藏工具调用或流式 partial 字符增长调用 scrollToItem(0)；
 * 3. live-tail 结束落盘成正式消息时，若用户原本未贴底且正在上翻阅读长流式输出内部，保留原偏移而不弹回底部。
 */
data class ReverseScrollState(
    val pinnedToBottom: Boolean = true,
    val showJumpButton: Boolean = false,
)

fun updateReverseScrollState(
    current: ReverseScrollState,
    firstVisibleItemIndex: Int,
    firstVisibleItemScrollOffsetPx: Int,
    isUserScrolling: Boolean,
    attachPx: Int,
    detachPx: Int,
    jumpButtonPx: Int,
): ReverseScrollState {
    val pinned = if (!isUserScrolling) {
        current.pinnedToBottom
    } else {
        when {
            firstVisibleItemIndex == 0 && firstVisibleItemScrollOffsetPx <= attachPx -> true
            firstVisibleItemIndex > 0 || firstVisibleItemScrollOffsetPx > detachPx -> false
            else -> current.pinnedToBottom
        }
    }
    val farEnough = firstVisibleItemIndex > 0 || firstVisibleItemScrollOffsetPx > jumpButtonPx
    return ReverseScrollState(
        pinnedToBottom = pinned,
        showJumpButton = !pinned && farEnough,
    )
}

fun shouldAutoScrollReverseBottom(
    focusDone: Boolean,
    pinnedToBottom: Boolean,
    isUserScrolling: Boolean,
    prevBottomTailKey: String?,
    nextBottomTailKey: String?,
): Boolean {
    if (!focusDone || !pinnedToBottom || isUserScrolling) return false
    if (nextBottomTailKey.isNullOrEmpty() || prevBottomTailKey == null) return false
    return prevBottomTailKey != nextBottomTailKey
}

fun shouldPreserveOffsetOnLiveFinish(
    wasRunning: Boolean,
    isRunning: Boolean,
    pinnedToBottom: Boolean,
    firstVisibleItemIndex: Int,
    firstVisibleItemScrollOffsetPx: Int,
    hadNewMessageAtBottom: Boolean,
): Boolean =
    wasRunning && !isRunning && !pinnedToBottom &&
        firstVisibleItemIndex == 0 && firstVisibleItemScrollOffsetPx > 0 && hadNewMessageAtBottom
