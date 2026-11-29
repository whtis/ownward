// 窄屏 / 辅助功能字号的两件小工具：横排放不下就竖排（AdaptiveStack），触控目标补到 44pt（tapTarget）。
// 只在 AX1–AX5 换竖排：普通字号下一行放得下的东西不该因为 SE 屏窄一点就散成一列（那种用 ViewThatFits）。
import SwiftUI

struct AdaptiveStack<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    var spacing: CGFloat = 6
    @ViewBuilder let content: () -> Content

    var body: some View {
        if typeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: spacing) { content() }
        } else {
            HStack(spacing: spacing) { content() }
        }
    }
}

extension View {
    /// 触控目标 ≥ 44×44pt（HIG）：视觉不变，点得到的范围补足
    func tapTarget() -> some View { frame(minWidth: 44, minHeight: 44).contentShape(Rectangle()) }
}
