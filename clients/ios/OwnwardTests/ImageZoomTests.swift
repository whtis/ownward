// 全屏看图的纯几何（ImageZoom.swift）：缩放夹紧、平移边界、双击目标、下滑关闭阈值。
import CoreGraphics
import Foundation
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct ImageZoomTests {
    // 竖屏手机 400×800，横图 1600×900 → fit 成 400×225
    let box = CGSize(width: 400, height: 800)
    let wide = CGSize(width: 1600, height: 900)
    var fitted: CGSize { ImageZoom.fittedSize(image: wide, in: box) }

    @Test func 缩放夹在1到5倍() {
        #expect(ImageZoom.clampScale(0.3) == 1)
        #expect(ImageZoom.clampScale(3) == 3)
        #expect(ImageZoom.clampScale(9) == 5)
        #expect(!ImageZoom.isZoomed(1.005))
        #expect(ImageZoom.isZoomed(1.2))
    }

    @Test func aspectFit尺寸() {
        #expect(fitted == CGSize(width: 400, height: 225))
        #expect(ImageZoom.fittedSize(image: CGSize(width: 100, height: 400), in: box) == CGSize(width: 200, height: 800))
        #expect(ImageZoom.fittedSize(image: .zero, in: box) == box)   // 图还没到：当铺满
    }

    @Test func 平移边界_放大后图比容器宽出多少就能拖多少的一半() {
        // 2× 时 800×450：横向多出 400 → ±200；纵向 450 < 800 → 0（不许上下拖）
        #expect(ImageZoom.maxOffset(fitted: fitted, container: box, scale: 2) == CGSize(width: 200, height: 0))
        #expect(ImageZoom.maxOffset(fitted: fitted, container: box, scale: 1) == .zero)
        let o = ImageZoom.clampOffset(CGSize(width: 500, height: -90), fitted: fitted, container: box, scale: 2)
        #expect(o == CGSize(width: 200, height: 0))
        let inside = ImageZoom.clampOffset(CGSize(width: -120, height: 0), fitted: fitted, container: box, scale: 2)
        #expect(inside == CGSize(width: -120, height: 0))
        // 4× 时 1600×900：纵向也超出 100 → ±50
        #expect(ImageZoom.maxOffset(fitted: fitted, container: box, scale: 4) == CGSize(width: 600, height: 50))
    }

    @Test func 以锚点缩放_手指下那一点不动() {
        let p = CGPoint(x: 300, y: 400)   // 中心右边 100
        let o = ImageZoom.anchoredOffset(anchor: p, container: box, from: 1, to: 2, offset: .zero)
        #expect(o == CGSize(width: -100, height: 0))   // 图上那点原在 +100，放大后在 +200，平移 -100 拉回手指下
        // 屏幕坐标反算：center + c·s + o == p
        let c = (p.x - box.width / 2 - 0) / 1
        #expect(box.width / 2 + c * 2 + o.width == p.x)
        // 从 2× 缩回 1×，同一锚点回到 0
        #expect(ImageZoom.anchoredOffset(anchor: p, container: box, from: 2, to: 1, offset: o) == .zero)
    }

    @Test func 双击_1倍时放到2点5倍且以点击处为中心_放大着就回1倍() {
        #expect(ImageZoom.doubleTapTarget(current: 1) == 2.5)
        #expect(ImageZoom.doubleTapTarget(current: 3) == 1)
        let r = ImageZoom.doubleTap(at: CGPoint(x: 260, y: 400), scale: 1, offset: .zero, fitted: fitted, container: box)
        #expect(r.scale == 2.5)
        #expect(r.offset == CGSize(width: -90, height: 0))   // 锚点偏中心 60 → -60·1.5；纵向没超出容器，夹成 0
        // 点在很靠边：锚点算出的平移超界，夹到边界（2.5× 宽 1000 → ±300）
        let edge = ImageZoom.doubleTap(at: CGPoint(x: 0, y: 400), scale: 1, offset: .zero, fitted: fitted, container: box)
        #expect(edge.offset.width == 300)
        let back = ImageZoom.doubleTap(at: CGPoint(x: 10, y: 10), scale: 2.5, offset: CGSize(width: 80, height: 0), fitted: fitted, container: box)
        #expect(back.scale == 1 && back.offset == .zero)
    }

    @Test func 双指缩放一帧_夹倍数且缩回1倍时归位() {
        let mid = CGPoint(x: 200, y: 400)
        let big = ImageZoom.pinch(magnification: 10, anchor: mid, base: 1, baseOffset: .zero, fitted: fitted, container: box)
        #expect(big.scale == 5)
        let small = ImageZoom.pinch(magnification: 0.2, anchor: CGPoint(x: 50, y: 50), base: 2, baseOffset: CGSize(width: 150, height: 0), fitted: fitted, container: box)
        #expect(small.scale == 1 && small.offset == .zero)
        let r = ImageZoom.pinch(magnification: 1.5, anchor: CGPoint(x: 300, y: 400), base: 2, baseOffset: .zero, fitted: fitted, container: box)
        #expect(r.scale == 3)
        #expect(r.offset == CGSize(width: -50, height: 0))
    }

    @Test func 下滑关闭_跟手阻尼与阈值() {
        #expect(ImageZoom.dismissFollow(90) == 90)
        #expect(ImageZoom.dismissFollow(-90) == -30)        // 往上只给阻尼
        #expect(ImageZoom.dismissProgress(dy: 160, height: 800) == 0.5)
        #expect(ImageZoom.dismissProgress(dy: 900, height: 800) == 1)
        #expect(ImageZoom.dismissProgress(dy: -40, height: 800) == 0)
        #expect(ImageZoom.shouldDismiss(dy: 130, predictedDy: 130))       // 拖得够远
        #expect(!ImageZoom.shouldDismiss(dy: 80, predictedDy: 120))       // 不够远也没甩
        #expect(ImageZoom.shouldDismiss(dy: 40, predictedDy: 400))        // 往下甩
        #expect(!ImageZoom.shouldDismiss(dy: 10, predictedDy: 400))       // 刚动一下不算甩
        #expect(!ImageZoom.shouldDismiss(dy: -150, predictedDy: -600))    // 往上不关
    }

    @Test func 拖动方向锁() {
        #expect(ImageZoom.dragAxis(CGSize(width: 3, height: 4)) == .undecided)
        #expect(ImageZoom.dragAxis(CGSize(width: 4, height: 30)) == .vertical)
        #expect(ImageZoom.dragAxis(CGSize(width: -30, height: 12)) == .horizontal)
    }

    @Test func 无障碍文案() {
        #expect(imageThumbLabel(index: 0, count: 1) == "查看图片")
        #expect(imageThumbLabel(index: 1, count: 5) == "查看图片，第 2 张，共 5 张")
        #expect(imageCounterText(index: 1, count: 5) == "2 / 5")
        #expect(imageCounterSpoken(index: 4, count: 5) == "第 5 张，共 5 张")
    }

    @Test(.lang(.en)) func 无障碍文案_英文() {
        #expect(imageThumbLabel(index: 1, count: 5) == "View image 2 of 5")
        #expect(imageCounterSpoken(index: 0, count: 2) == "Image 1 of 2")
    }

    @Test func 分享按原始字节认_JPEG() {
        #expect(isJPEG(Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00])))
        #expect(!isJPEG(Data([0x89, 0x50, 0x4E, 0x47])))   // PNG
        #expect(!isJPEG(Data([0xFF, 0xD8])))
    }
}
