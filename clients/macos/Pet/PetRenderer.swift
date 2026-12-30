import Cocoa
import QuartzCore

struct PetClip {
    let frames: [CGImage]
    let fps: Double

    func animation(looping: Bool) -> CAKeyframeAnimation {
        let animation = CAKeyframeAnimation(keyPath: "contents")
        animation.calculationMode = .discrete
        animation.values = frames
        animation.duration = Double(frames.count) / fps
        if looping { animation.repeatCount = .infinity }
        return animation
    }
}

enum PetRendererFactory {
    static func make() -> PetRenderer {
        for dir in [PetConfig.customPetDir, Bundle.main.resourceURL].compactMap({ $0 }) {
            if let manifest = PetManifest.load(from: dir),
               let renderer = PetRenderer(manifest: manifest, directory: dir) {
                return renderer
            }
        }

        let dir = Bundle.main.resourceURL ?? Bundle.main.bundleURL
        return PetRenderer(manifest: .fallback(), directory: dir) ?? PetRenderer()
    }
}

// 剪影可附带短动作。旧 --pet-dir 的 spritesheet 仍按状态整行循环。
final class PetRenderer {
    let bakedSpriteImage: CGImage?
    let bakedPadRatio: CGFloat
    let loopsByState: Bool
    private(set) var clips: [String: PetClip] = [:]
    private var hitImage: CGImage?
    private var alphaBitmap: NSBitmapImageRep?

    fileprivate init() {
        bakedSpriteImage = nil
        bakedPadRatio = 0
        loopsByState = false
    }

    init?(manifest: PetManifest, directory: URL) {
        func image(_ name: String) -> CGImage? {
            guard let source = CGImageSourceCreateWithURL(directory.appendingPathComponent(name) as CFURL, nil)
            else { return nil }
            return CGImageSourceCreateImageAtIndex(source, 0, nil)
        }

        let still = image(manifest.asset ?? "achai-cutout.png")
        let sheet = manifest.spritesheet
        let atlas = sheet.flatMap { image($0.image) }
        let loop = manifest.mode == "spritesheet" && atlas != nil
        if let sheet, let atlas {
            let w = sheet.frameWidth, h = sheet.frameHeight
            for (name, spec) in sheet.rows {
                let state = PetState(rawValue: name)
                guard (loop ? state != nil : ["blink", "work", "bell", "droop"].contains(name)),
                      w > 0, h > 0, spec.row >= 0, spec.row < atlas.height / h,
                      spec.frames > 0, spec.frames <= min(120, atlas.width / w) else { continue }
                let frames = (0..<spec.frames).compactMap { column -> CGImage? in
                    let rect = CGRect(x: column * w, y: spec.row * h, width: w, height: h)
                    guard let tile = atlas.cropping(to: rect) else { return nil }
                    return loop ? tile : Self.bakeSprite(tile)
                }
                let order = spec.sequence ?? Array(frames.indices)
                guard frames.count == spec.frames, !order.isEmpty, order.count <= 240,
                      order.allSatisfy(frames.indices.contains) else { continue }
                let fps = spec.fps ?? manifest.states?[name]?.fps ?? state?.defaultFPS ?? 12
                clips[name] = PetClip(frames: order.map { frames[$0] }, fps: min(30, max(1, fps)))
            }
        }
        let first = loop ? clips["idle"]?.frames.first ?? clips.values.first?.frames.first : nil
        guard let base = first ?? still else { return nil }
        loopsByState = first != nil
        bakedPadRatio = loopsByState ? 0 : 24.0 / (320.0 - 48.0)
        bakedSpriteImage = first ?? Self.bakeSprite(base)
    }

    private static func bakeSprite(_ src: CGImage) -> CGImage? {
        let canvas = 320
        let pad: CGFloat = 24
        let drawSide = CGFloat(canvas) - pad * 2
        let drawRect = CGRect(x: pad, y: pad, width: drawSide, height: drawSide)

        guard let ctx = CGContext(
            data: nil,
            width: canvas,
            height: canvas,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return src }

        ctx.saveGState()
        ctx.setShadow(
            offset: CGSize(width: 0, height: -5),
            blur: 14.0,
            color: NSColor(calibratedWhite: 0, alpha: 0.34).cgColor
        )
        ctx.beginTransparencyLayer(auxiliaryInfo: nil)
        let clipPath = CGMutablePath()
        let bottomCurveRadius = drawSide * 0.24
        clipPath.addRoundedRect(
            in: CGRect(x: drawRect.minX - 6, y: drawRect.minY, width: drawRect.width + 12, height: drawRect.height + 12),
            cornerWidth: bottomCurveRadius,
            cornerHeight: bottomCurveRadius
        )
        ctx.addPath(clipPath)
        ctx.clip()
        ctx.interpolationQuality = .high
        ctx.draw(src, in: drawRect)
        ctx.endTransparencyLayer()
        ctx.restoreGState()

        return ctx.makeImage()
    }

    func characterRect(in bounds: NSRect) -> NSRect {
        if loopsByState {
            let side = min(bounds.width, bounds.height) * 0.84
            return NSRect(x: bounds.midX - side / 2, y: bounds.midY - side / 2, width: side, height: side)
        }
        let side = min(bounds.width * 0.80, bounds.height * 0.76)
        let x = (bounds.width - side) * 0.46
        let y = bounds.height * 0.10
        return NSRect(x: x, y: y, width: side, height: side)
    }

    func badgeCenter(in bounds: NSRect) -> NSPoint {
        let c = characterRect(in: bounds)
        if loopsByState { return NSPoint(x: c.maxX - 8, y: c.maxY - 12) }
        return NSPoint(x: c.maxX - c.width * 0.06, y: c.maxY - c.height * 0.14)
    }

    func hitTest(point: NSPoint, in rect: NSRect, hasBadge: Bool, sprite: CALayer? = nil) -> Bool {
        if hasBadge {
            let bc = badgeCenter(in: rect)
            let dx = point.x - bc.x, dy = point.y - bc.y
            if dx * dx + dy * dy <= 18 * 18 { return true }
        }
        // 抬起的爪子会越出静态轮廓。只在命中检测时读当前帧，复用最近一次的位图。
        var image = bakedSpriteImage
        if let contents = sprite?.contents, CFGetTypeID(contents as CFTypeRef) == CGImage.typeID {
            image = (contents as! CGImage)
        }
        guard let image else { return false }
        let base = characterRect(in: rect)
        let pad = base.width * bakedPadRatio
        let bounds = sprite?.bounds ?? base.insetBy(dx: -pad, dy: -pad)
        let local = sprite.map { $0.convert(point, from: $0.superlayer) } ?? point
        let scale = min(bounds.width / CGFloat(image.width), bounds.height / CGFloat(image.height))
        guard scale > 0 else { return false }
        let nx = (local.x - bounds.midX) / (CGFloat(image.width) * scale) + 0.5
        let ny = 0.5 - (local.y - bounds.midY) / (CGFloat(image.height) * scale)
        guard (0..<1).contains(nx), (0..<1).contains(ny) else { return false }
        if image !== hitImage {
            hitImage = image
            alphaBitmap = NSBitmapImageRep(cgImage: image)
        }
        guard let bmp = alphaBitmap else { return false }
        let px = max(0, min(bmp.pixelsWide - 1, Int(nx * CGFloat(bmp.pixelsWide))))
        let py = max(0, min(bmp.pixelsHigh - 1, Int(ny * CGFloat(bmp.pixelsHigh))))
        // 剪影烘焙带有 34% 的投影，投影不吞点击。
        return (bmp.colorAt(x: px, y: py)?.alphaComponent ?? 0) > (loopsByState ? 0.15 : 0.36)
    }
}
