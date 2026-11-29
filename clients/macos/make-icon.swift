// 生成 Ownward.app 的图标：把 web/public/icon.svg 那枚标（16 格画布上的「∧」+ 一个点）画到 macOS 图标网格里
// （1024 画布、四周留 100、圆角 185 的底板），输出 .iconset 目录，build.sh 再用 iconutil 打成 icns。
// 用法：swift make-icon.swift <输出目录/Ownward.iconset>
import Cocoa

let out = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "Ownward.iconset")
try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

func hex(_ v: UInt32) -> NSColor {
    NSColor(srgbRed: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: 1)
}

func render(_ px: Int) -> Data {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    let ctx = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.current = ctx
    let s = CGFloat(px) / 1024
    let cg = ctx.cgContext
    cg.scaleBy(x: s, y: s)
    // 画布按 SVG 的方向画：原点左上、y 向下
    cg.translateBy(x: 0, y: 1024); cg.scaleBy(x: 1, y: -1)

    let plate = NSRect(x: 100, y: 100, width: 824, height: 824)
    let shape = NSBezierPath(roundedRect: plate, xRadius: 185, yRadius: 185)
    // 底板：石墨轨的底色，上亮下暗一点点
    NSGradient(starting: hex(0x1b2533), ending: hex(0x0c1118))!.draw(in: shape, angle: 90)
    hex(0xffffff).withAlphaComponent(0.06).setStroke()
    shape.lineWidth = 4; shape.stroke()

    // 标：SVG 16 格 → 底板里居中的 560 见方（留出呼吸）
    let unit: CGFloat = 560 / 16, ox = plate.midX - 280, oy = plate.midY - 280 - 8
    func p(_ x: CGFloat, _ y: CGFloat) -> NSPoint { NSPoint(x: ox + x * unit, y: oy + y * unit) }
    let mark = NSBezierPath()
    mark.move(to: p(4, 11)); mark.line(to: p(8, 4)); mark.line(to: p(12, 11))
    mark.lineWidth = 1.6 * unit; mark.lineCapStyle = .round; mark.lineJoinStyle = .round
    hex(0x63a8ff).setStroke(); mark.stroke()
    let r = 1.2 * unit, c = p(8, 9)
    hex(0x47c7f4).setFill()
    NSBezierPath(ovalIn: NSRect(x: c.x - r, y: c.y - r, width: 2 * r, height: 2 * r)).fill()

    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

for base in [16, 32, 128, 256, 512] {
    try render(base).write(to: out.appendingPathComponent("icon_\(base)x\(base).png"))
    try render(base * 2).write(to: out.appendingPathComponent("icon_\(base)x\(base)@2x.png"))
}
print("wrote \(out.path)")
