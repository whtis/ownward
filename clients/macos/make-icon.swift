// 生成 Ownward.app 的图标：读取三端共用的 1024×1024 主视觉图（看店柴犬掌柜阿柴），
// 裁入 macOS 标准图标网格（1024 画布、四周留 100、圆角 185 的底板 + 微弱内描边），
// 输出 .iconset 目录，build.sh 再用 iconutil 打成 icns。
// 用法：swift make-icon.swift <输出目录/Ownward.iconset>
import Cocoa

let out = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "Ownward.iconset")
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

let here = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let masterURL = here.appendingPathComponent("../ios/Ownward/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png").standardizedFileURL
guard let masterImage = NSImage(contentsOf: masterURL) else {
    fputs("make-icon.swift: failed to load master icon at \(masterURL.path)\n", stderr)
    exit(1)
}

func render(_ px: Int) -> Data {
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
    )!
    NSGraphicsContext.saveGraphicsState()
    let ctx = NSGraphicsContext(bitmapImageRep: rep)!
    ctx.imageInterpolation = .high
    NSGraphicsContext.current = ctx
    let s = CGFloat(px) / 1024
    ctx.cgContext.scaleBy(x: s, y: s)

    let plate = NSRect(x: 100, y: 100, width: 824, height: 824)
    let shape = NSBezierPath(roundedRect: plate, xRadius: 185, yRadius: 185)

    NSGraphicsContext.saveGraphicsState()
    shape.addClip()
    masterImage.draw(in: plate, from: .zero, operation: .sourceOver, fraction: 1.0)
    NSGraphicsContext.restoreGraphicsState()

    NSColor(calibratedWhite: 1.0, alpha: 0.08).setStroke()
    shape.lineWidth = 4
    shape.stroke()

    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

for base in [16, 32, 128, 256, 512] {
    try render(base).write(to: out.appendingPathComponent("icon_\(base)x\(base).png"))
    try render(base * 2).write(to: out.appendingPathComponent("icon_\(base)x\(base)@2x.png"))
}
print("wrote \(out.path)")
