// 「减弱动态效果」（设置 → 辅助功能 → 动态效果）：开着时列表增删、高亮、抽屉、浮层、sheet 一律不做动画，直接到终态。
// 所有动画都走这里的三个入口，别直接写 withAnimation / .animation——漏一处就是一处在晃。
import SwiftUI
import UIKit

/// withAnimation 的减弱动态版：系统开了「减弱动态效果」就不动画（状态照改）
@MainActor @discardableResult
func withOWAnimation<Result>(_ animation: Animation? = .default, _ body: () throws -> Result) rethrows -> Result {
    try withAnimation(UIAccessibility.isReduceMotionEnabled ? nil : animation, body)
}

/// 弹 sheet / 关 sheet：减弱动态效果时连呈现动画一起关掉（transaction.disablesAnimations）
@MainActor
func presentOW(_ body: () -> Void) {
    var t = Transaction()
    t.disablesAnimations = UIAccessibility.isReduceMotionEnabled
    withTransaction(t, body)
}

private struct OWAnimation<V: Equatable>: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduce
    let animation: Animation?
    let value: V
    func body(content: Content) -> some View { content.animation(reduce ? nil : animation, value: value) }
}

extension View {
    /// .animation(_:value:) 的减弱动态版
    func owAnimation<V: Equatable>(_ animation: Animation?, value: V) -> some View {
        modifier(OWAnimation(animation: animation, value: value))
    }
}
