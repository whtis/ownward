// 对话滚动容器：内容不满一屏时顶部对齐，首次打开满屏时从底部开始；
// 上翻阅读时内容在底部继续增长或底部请求坞/键盘高度变化绝不把视口拽走；
// 只有用户停在底部且未按住拖动时才自动跟随新内容，离开底部显示「滚到底部」玻璃圆钮。
import SwiftUI

struct ScrollRestoreAnchor: Equatable {
    let id: AnyHashable
    let token: Int
}

struct ConversationScroll<FollowKey: Equatable, Content: View>: View {
    /// 变化即触发一次「若贴底且未拖动则滚到底」（由调用方基于可见流变化构造）
    let followKey: FollowKey
    /// 线程卡进来时要定位的那一项（ForEach 的 id）；设上一次就滚过去一次，nil 不动
    var focusId: AnyHashable? = nil
    /// 主动滚到底触发器（例如用户刚点发送时强制滚底，即使此前曾上翻）
    var scrollToBottomTrigger: Int = 0
    /// 顶部加载更早历史后用于锚定原先顶部第一条，防止内容整体下移跳屏
    var restoreAnchor: ScrollRestoreAnchor? = nil
    @ViewBuilder let content: () -> Content
    @State private var scrollState: ConversationScrollState

    init(
        followKey: FollowKey,
        focusId: AnyHashable? = nil,
        scrollToBottomTrigger: Int = 0,
        restoreAnchor: ScrollRestoreAnchor? = nil,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.followKey = followKey
        self.focusId = focusId
        self.scrollToBottomTrigger = scrollToBottomTrigger
        self.restoreAnchor = restoreAnchor
        self.content = content
        _scrollState = State(initialValue: ConversationScrollState(pinnedToBottom: focusId == nil))
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    content()
                    Color.clear.frame(height: 1).id("bottom")
                }
            }
            // 按职责拆开默认锚点：首次打开落到底部，短内容顶对齐，上翻阅读时底部增长保持顶部锚定不顶跑当前视口
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.top, for: .alignment)
            // 键盘、底部输入栏和懒加载行改变可见高度时，保持原有的阅读方向。
            .defaultScrollAnchor(scrollState.shouldAutoFollow ? .bottom : .top, for: .sizeChanges)
            .task {
                // 首次 LazyVStack 仍在估算行高。布局后对齐一次，线程定位或已开始上翻时不抢焦点。
                await Task.yield()
                if !Task.isCancelled, scrollState.shouldAutoFollow, focusId == nil {
                    proxy.scrollTo("bottom", anchor: .bottom)
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .onScrollPhaseChange { _, newPhase in
                let active = newPhase == .interacting || newPhase == .decelerating
                scrollState.onPhaseChange(isUserScrolling: active)
            }
            .onScrollGeometryChange(for: CGFloat.self) { g in
                scrollDistanceFromBottom(contentHeight: g.contentSize.height, visibleMaxY: g.visibleRect.maxY)
            } action: { _, dist in
                scrollState.onGeometryChange(distanceFromBottom: dist)
            }
            .onChange(of: followKey) {
                if scrollState.shouldAutoFollow {
                    proxy.scrollTo("bottom", anchor: .bottom)
                }
            }
            .onChange(of: focusId) { _, id in
                if let id {
                    scrollState.onFocusTarget()
                    proxy.scrollTo(id, anchor: .top)
                }
            }
            .onChange(of: restoreAnchor) { _, anchor in
                if let anchor {
                    scrollState.onFocusTarget()
                    proxy.scrollTo(anchor.id, anchor: .top)
                }
            }
            .onChange(of: scrollToBottomTrigger) { _, v in
                if v > 0 {
                    scrollState.onExplicitFollow()
                    withOWAnimation(.snappy) { proxy.scrollTo("bottom", anchor: .bottom) }
                }
            }
            .overlay(alignment: .bottomTrailing) {
                ZStack {
                    if scrollState.showJumpButton {
                        ScrollToBottomButton {
                            scrollState.onJumpToBottom()
                            withOWAnimation(.snappy) { proxy.scrollTo("bottom", anchor: .bottom) }
                        }
                        .padding(.trailing, 16).padding(.bottom, 8)
                        .transition(.scale(scale: 0.8).combined(with: .opacity))
                    }
                }
                .owAnimation(.snappy(duration: 0.25), value: scrollState.showJumpButton)
            }
        }
    }
}
