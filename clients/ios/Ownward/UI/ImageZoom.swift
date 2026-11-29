// 全屏看图（ImageViewer.swift）的纯几何：缩放夹紧、平移边界、双击目标、下滑关闭阈值。
// 不碰 SwiftUI，能直接跑单测（ImageZoomTests）。
//
// 坐标约定：图片先 aspect-fit 进容器（fitted），再以容器中心为锚点放大 scale 倍，最后平移 offset（屏幕点）。
// 于是图上一点 c（相对中心、未放大）落在屏幕上的 center + c·scale + offset。
import CoreGraphics

enum ImageZoom {
    static let minScale: CGFloat = 1
    static let maxScale: CGFloat = 5
    static let doubleTapScale: CGFloat = 2.5
    /// 比 1× 多出这么一点就算「放大着」：分页让给平移、下滑不关闭
    static let zoomedEpsilon: CGFloat = 0.01

    static func clampScale(_ s: CGFloat) -> CGFloat { min(max(s, minScale), maxScale) }

    static func isZoomed(_ s: CGFloat) -> Bool { s > minScale + zoomedEpsilon }

    /// 图片 aspect-fit 进容器后的尺寸（图片尺寸未知 / 为 0 时当铺满容器）
    static func fittedSize(image: CGSize, in container: CGSize) -> CGSize {
        guard image.width > 0, image.height > 0, container.width > 0, container.height > 0 else { return container }
        let k = min(container.width / image.width, container.height / image.height)
        return CGSize(width: image.width * k, height: image.height * k)
    }

    /// 放大后每个方向最多能平移多少：图比容器宽出多少的一半；没宽出来就是 0（居中、不许拖）
    static func maxOffset(fitted: CGSize, container: CGSize, scale: CGFloat) -> CGSize {
        CGSize(width: max(0, (fitted.width * scale - container.width) / 2),
               height: max(0, (fitted.height * scale - container.height) / 2))
    }

    /// 平移夹在边界里：图的边不会被拖进容器里面
    static func clampOffset(_ o: CGSize, fitted: CGSize, container: CGSize, scale: CGFloat) -> CGSize {
        let m = maxOffset(fitted: fitted, container: container, scale: scale)
        return CGSize(width: min(max(o.width, -m.width), m.width), height: min(max(o.height, -m.height), m.height))
    }

    /// 以 anchor（容器坐标，左上为原点）为不动点从 from 倍缩放到 to 倍：手指下的那一点缩放后还在手指下
    static func anchoredOffset(anchor: CGPoint, container: CGSize, from: CGFloat, to: CGFloat, offset: CGSize) -> CGSize {
        guard from > 0 else { return offset }
        let px = anchor.x - container.width / 2, py = anchor.y - container.height / 2
        let k = to / from
        return CGSize(width: px - (px - offset.width) * k, height: py - (py - offset.height) * k)
    }

    /// 双击：放大着就回 1×（居中），否则以点击处为中心放到 2.5×
    static func doubleTapTarget(current: CGFloat) -> CGFloat { isZoomed(current) ? minScale : doubleTapScale }

    static func doubleTap(at p: CGPoint, scale: CGFloat, offset: CGSize, fitted: CGSize, container: CGSize) -> (scale: CGFloat, offset: CGSize) {
        let to = doubleTapTarget(current: scale)
        guard to > minScale else { return (minScale, .zero) }
        let o = anchoredOffset(anchor: p, container: container, from: scale, to: to, offset: offset)
        return (to, clampOffset(o, fitted: fitted, container: container, scale: to))
    }

    /// 双指缩放的一帧：从手势开始时的 (base, baseOffset) 按 magnification 缩放，绕手势起点，夹紧倍数与边界
    static func pinch(magnification: CGFloat, anchor: CGPoint, base: CGFloat, baseOffset: CGSize,
                      fitted: CGSize, container: CGSize) -> (scale: CGFloat, offset: CGSize) {
        let s = clampScale(base * magnification)
        guard isZoomed(s) else { return (s, .zero) }
        let o = anchoredOffset(anchor: anchor, container: container, from: base, to: s, offset: baseOffset)
        return (s, clampOffset(o, fitted: fitted, container: container, scale: s))
    }

    // MARK: - 1× 时下滑关闭

    /// 下滑跟手：往下 1:1，往上只给 1/3 的阻尼（往上不关闭）
    static func dismissFollow(_ dy: CGFloat) -> CGFloat { dy >= 0 ? dy : dy / 3 }

    /// 下滑进度 0…1（背景、按钮跟着淡出）：滑过容器高度的 40% 就算到头
    static func dismissProgress(dy: CGFloat, height: CGFloat) -> CGFloat {
        guard height > 0, dy > 0 else { return 0 }
        return min(dy / (height * 0.4), 1)
    }

    static let dismissDistance: CGFloat = 120
    static let dismissFlick: CGFloat = 260

    /// 松手时关不关：拖过 120pt，或者往下甩（预测落点再远 260pt 且已经在往下走）
    static func shouldDismiss(dy: CGFloat, predictedDy: CGFloat) -> Bool {
        dy > dismissDistance || (dy > 16 && predictedDy - dy > dismissFlick)
    }

    /// 1× 拖动的方向锁：竖着为主才算下滑关闭，横着为主让给翻页；动得太少还不定
    enum Axis: Equatable { case undecided, vertical, horizontal }
    static func dragAxis(_ t: CGSize, slop: CGFloat = 8) -> Axis {
        guard max(abs(t.width), abs(t.height)) >= slop else { return .undecided }
        return abs(t.height) > abs(t.width) ? .vertical : .horizontal
    }
}

/// 缩略图的 VoiceOver 名字：一张就「查看图片」，多张带上第几张
func imageThumbLabel(index: Int, count: Int) -> String {
    count > 1 ? tr("查看图片，第 \(index + 1) 张，共 \(count) 张", "View image \(index + 1) of \(count)") : tr("查看图片", "View image")
}

/// 查看器顶部计数「2 / 5」
func imageCounterText(index: Int, count: Int) -> String { "\(index + 1) / \(count)" }

/// 计数的读法：「第 2 张，共 5 张」
func imageCounterSpoken(index: Int, count: Int) -> String {
    tr("第 \(index + 1) 张，共 \(count) 张", "Image \(index + 1) of \(count)")
}
