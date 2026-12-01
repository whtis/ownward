import Cocoa

// MARK: - 渲染协议（预留 Codex Pets Sprite Sheet 扩展位）

protocol PetRenderer {
    var manifest: PetManifest { get }
    /// 是否使用 GPU CALayer 合成动画（true = 零 CPU 定时器唤醒）
    var usesGPUAnimations: Bool { get }
    /// 预烘焙的静态主图（供 GPU CALayer 直接挂载）
    var bakedSpriteImage: CGImage? { get }
    /// 预烘焙图相对主体的四周留白比例
    var bakedPadRatio: CGFloat { get }

    func preferredFPS(for state: PetState) -> Double
    func spriteFrame(for state: PetState, elapsed: TimeInterval) -> CGImage?
    func hitTest(point: NSPoint, in rect: NSRect, hasBadge: Bool) -> Bool
    func characterRect(in bounds: NSRect) -> NSRect
    func badgeCenter(in bounds: NSRect) -> NSPoint
}

enum PetRendererFactory {
    static func make() -> PetRenderer {
        let dirs: [URL] = [
            PetConfig.customPetDir,
            Bundle.main.resourceURL
        ].compactMap { $0 }

        for dir in dirs {
            if let manifest = PetManifest.load(from: dir) {
                if manifest.mode == "spritesheet",
                   let sheet = manifest.spritesheet,
                   let img = NSImage(contentsOf: dir.appendingPathComponent(sheet.image)) {
                    return SpriteSheetPetRenderer(manifest: manifest, sheetImage: img, sheet: sheet)
                }
                let assetName = manifest.asset ?? "achai-cutout.png"
                if let img = NSImage(contentsOf: dir.appendingPathComponent(assetName)) {
                    return CutoutPetRenderer(manifest: manifest, image: img)
                }
            }
        }

        if let res = Bundle.main.resourceURL,
           let img = NSImage(contentsOf: res.appendingPathComponent("achai-cutout.png")) {
            return CutoutPetRenderer(manifest: .fallback(), image: img)
        }
        return CutoutPetRenderer(manifest: .fallback(), image: NSImage(size: NSSize(width: 256, height: 256)))
    }
}

// MARK: - 主渲染器：预烘焙透明剪影阿柴（供 CALayer GPU 合成，零定时重绘）

final class CutoutPetRenderer: PetRenderer {
    let manifest: PetManifest
    let usesGPUAnimations = true
    let bakedSpriteImage: CGImage?
    let bakedPadRatio: CGFloat = 24.0 / (320.0 - 48.0)

    private let alphaBitmap: NSBitmapImageRep?

    init(manifest: PetManifest, image: NSImage) {
        self.manifest = manifest
        var rect = NSRect(origin: .zero, size: image.size)
        let srcCG = image.cgImage(forProposedRect: &rect, context: nil, hints: nil)
        if let cg = srcCG {
            self.alphaBitmap = NSBitmapImageRep(cgImage: cg)
            self.bakedSpriteImage = Self.bakeSprite(cg)
        } else {
            self.alphaBitmap = nil
            self.bakedSpriteImage = nil
        }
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

    func preferredFPS(for state: PetState) -> Double {
        manifest.states?[state.rawValue]?.fps ?? state.defaultFPS
    }

    func spriteFrame(for state: PetState, elapsed: TimeInterval) -> CGImage? {
        bakedSpriteImage
    }

    func characterRect(in bounds: NSRect) -> NSRect {
        let side = min(bounds.width * 0.80, bounds.height * 0.76)
        let x = (bounds.width - side) * 0.46
        let y = bounds.height * 0.10
        return NSRect(x: x, y: y, width: side, height: side)
    }

    func badgeCenter(in bounds: NSRect) -> NSPoint {
        let c = characterRect(in: bounds)
        return NSPoint(x: c.maxX - c.width * 0.06, y: c.maxY - c.height * 0.14)
    }

    func hitTest(point: NSPoint, in rect: NSRect, hasBadge: Bool) -> Bool {
        if hasBadge {
            let bc = badgeCenter(in: rect)
            let dx = point.x - bc.x, dy = point.y - bc.y
            if dx * dx + dy * dy <= 18 * 18 { return true }
        }
        let c = characterRect(in: rect)
        guard c.contains(point) else { return false }

        guard let bmp = alphaBitmap, bmp.pixelsWide > 0, bmp.pixelsHigh > 0 else {
            return true
        }
        let nx = (point.x - c.minX) / c.width
        let ny = 1.0 - (point.y - c.minY) / c.height
        let px = max(0, min(bmp.pixelsWide - 1, Int(nx * CGFloat(bmp.pixelsWide))))
        let py = max(0, min(bmp.pixelsHigh - 1, Int(ny * CGFloat(bmp.pixelsHigh))))
        if let color = bmp.colorAt(x: px, y: py), color.alphaComponent > 0.15 {
            return true
        }
        return false
    }
}

// MARK: - 预留扩展渲染器：Codex Pets 风格逐帧 Sprite Sheet

final class SpriteSheetPetRenderer: PetRenderer {
    let manifest: PetManifest
    let usesGPUAnimations = false
    let bakedSpriteImage: CGImage? = nil
    let bakedPadRatio: CGFloat = 0

    private let sheetCG: CGImage?
    private let sheet: PetManifest.SpriteSheet

    init(manifest: PetManifest, sheetImage: NSImage, sheet: PetManifest.SpriteSheet) {
        self.manifest = manifest
        self.sheet = sheet
        var rect = NSRect(origin: .zero, size: sheetImage.size)
        self.sheetCG = sheetImage.cgImage(forProposedRect: &rect, context: nil, hints: nil)
    }

    func preferredFPS(for state: PetState) -> Double {
        sheet.rows[state.rawValue]?.fps ?? manifest.states?[state.rawValue]?.fps ?? state.defaultFPS
    }

    func characterRect(in bounds: NSRect) -> NSRect {
        let side = min(bounds.width * 0.84, bounds.height * 0.84)
        return NSRect(x: (bounds.width - side) / 2, y: (bounds.height - side) / 2, width: side, height: side)
    }

    func badgeCenter(in bounds: NSRect) -> NSPoint {
        let c = characterRect(in: bounds)
        return NSPoint(x: c.maxX - 8, y: c.maxY - 12)
    }

    func hitTest(point: NSPoint, in rect: NSRect, hasBadge: Bool) -> Bool {
        rect.insetBy(dx: rect.width * 0.12, dy: rect.height * 0.10).contains(point)
    }

    func spriteFrame(for state: PetState, elapsed: TimeInterval) -> CGImage? {
        guard let cg = sheetCG else { return nil }
        let rowSpec = sheet.rows[state.rawValue] ?? sheet.rows["idle"] ?? PetManifest.SpriteRow(row: 0, frames: 1, fps: 8)
        let fps = max(1, rowSpec.fps ?? preferredFPS(for: state))
        let frameIndex = Int(elapsed * fps) % max(1, rowSpec.frames)
        let srcRect = CGRect(
            x: frameIndex * sheet.frameWidth,
            y: rowSpec.row * sheet.frameHeight,
            width: sheet.frameWidth,
            height: sheet.frameHeight
        )
        return cg.cropping(to: srcRect)
    }
}
