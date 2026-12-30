import Cocoa
import QuartzCore

@MainActor
enum PetAnimationTests {
    static func run(directory: URL) throws {
        let manifest = PetManifest.load(from: directory)!
        let renderer = PetRenderer(manifest: manifest, directory: directory)!
        precondition(!renderer.loopsByState && renderer.bakedSpriteImage != nil)
        for (name, count) in ["blink": 11, "work": 17, "bell": 16, "droop": 13] {
            let clip = renderer.clips[name]!
            let animation = clip.animation(looping: false)
            precondition(clip.frames.count == count && clip.frames.first === clip.frames.last)
            precondition(clip.frames[2] !== clip.frames.first)
            precondition(animation.values?.count == count && animation.keyPath == "contents")
            precondition(animation.calculationMode == .discrete && animation.repeatCount == 0)
            precondition(clip.frames.allSatisfy { $0.width == 320 && $0.height == 320 })
        }
        precondition(renderer.clips["bell"]!.animation(looping: false).duration == 1)
        for size in PetSize.allCases {
            let bounds = NSRect(origin: .zero, size: size.windowSize)
            let body = renderer.characterRect(in: bounds)
            let badge = renderer.badgeCenter(in: bounds)
            precondition(renderer.hitTest(point: NSPoint(x: body.midX, y: body.midY), in: bounds, hasBadge: false))
            precondition(!renderer.hitTest(point: NSPoint(x: body.minX + 1, y: body.maxY - 1), in: bounds, hasBadge: false))
            precondition(renderer.hitTest(point: badge, in: bounds, hasBadge: true))
            precondition(!renderer.hitTest(point: badge, in: bounds, hasBadge: false))
        }

        // 旧剪影、旧图集和损坏或越界的可选动作都必须留有可见首帧。
        func load(_ mode: String, _ rows: String) throws -> PetRenderer {
            let json = """
            {"schemaVersion":1,"id":"example","name":"Example","mode":"\(mode)",
             "spritesheet":{"image":"achai-actions.png","frameWidth":272,"frameHeight":272,"rows":{\(rows)}}}
            """
            let custom = try JSONDecoder().decode(PetManifest.self, from: Data(json.utf8))
            return PetRenderer(manifest: custom, directory: directory)!
        }
        let cutout = PetRenderer(manifest: .fallback(), directory: directory)!
        precondition(cutout.clips.isEmpty && cutout.bakedSpriteImage != nil)
        let invalid = try load("cutout", #""work":{"row":1,"frames":4,"sequence":[3,4]},"bell":{"row":200,"frames":2}"#)
        precondition(invalid.clips.isEmpty && invalid.bakedSpriteImage != nil)
        let loop = try load("spritesheet", #""idle":{"row":0,"frames":3,"fps":8}"#)
        precondition(loop.loopsByState && loop.clips["idle"]!.animation(looping: true).repeatCount == .infinity)

        if CommandLine.arguments.contains("--panel") { probePanel(renderer) }
        print("Pet animation tests passed")
    }

    // 单独启动原生悬窗，不依赖生产服务，不改用户的桌宠偏好。
    private static func probePanel(_ renderer: PetRenderer) {
        _ = NSApplication.shared
        let bounds = NSRect(origin: .zero, size: PetSize.medium.windowSize)
        let panel = NSPanel(contentRect: bounds, styleMask: [.nonactivatingPanel, .borderless],
                            backing: .buffered, defer: false)
        let view = PetCanvasView(frame: bounds, renderer: renderer)
        panel.contentView = view
        panel.alphaValue = 0.01
        panel.ignoresMouseEvents = true
        panel.orderFrontRegardless()
        defer { panel.orderOut(nil) }
        func run(_ seconds: Double) {
            CATransaction.flush()
            let end = CACurrentMediaTime() + seconds
            while CACurrentMediaTime() < end {
                RunLoop.main.run(until: Date().addingTimeInterval(0.015))
            }
        }

        view.connected = true
        view.state = .waiting
        view.badgeText = "1"
        view.startAnimating()
        let body = renderer.characterRect(in: bounds)
        let paw = NSPoint(x: body.minX + body.width * 0.85, y: body.minY + body.height * 0.32)
        precondition(view.hitTest(paw) == nil)
        view.playBell()
        let layers = view.layer!.sublayers!
        let sprite = layers.first { $0.contents != nil && !($0 is CATextLayer) }!
        let badge = layers.last!
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            precondition(sprite.animationKeys()?.isEmpty ?? true)
            print("Reduce motion enabled. Checked still frame only.")
            return
        }
        precondition(sprite.animation(forKey: "bell") != nil)
        precondition(!badge.isHidden && badge.sublayers!.first!.animation(forKey: "badge.pulse") != nil)
        run(0.36)
        let displayed = sprite.presentation()!.contents! as AnyObject
        precondition(displayed !== sprite.contents! as AnyObject)
        precondition(view.hitTest(paw) === view)
        precondition(view.hitTest(renderer.badgeCenter(in: bounds)) === view)
        view.badgeText = "2"
        view.state = .running
        precondition(sprite.animation(forKey: "bell") != nil)
        run(0.9)
        precondition(sprite.presentation()!.contents! as AnyObject === sprite.contents! as AnyObject)
        precondition(sprite.animation(forKey: "run.lean") != nil && view.hitTest(paw) == nil)
        run(0.74)
        precondition(sprite.animation(forKey: "action") != nil)
        view.state = .failed
        precondition(sprite.animation(forKey: "action") != nil && sprite.animation(forKey: "shake") != nil)
        view.playBell()
        precondition(sprite.animation(forKey: "action") == nil && sprite.animation(forKey: "bell") != nil)
        precondition(sprite.animation(forKey: "shake") == nil)
        view.previewAction(.failed)
        precondition(sprite.animation(forKey: "shake") != nil && sprite.animation(forKey: "bell") == nil)
        view.state = .idle
        view.previewAction(.idle)
        precondition(sprite.animation(forKey: "action") != nil)
        view.previewAction(nil)
        precondition(sprite.animation(forKey: "action") == nil)
        view.connected = false
        precondition(sprite.animationKeys()?.isEmpty ?? true)
        view.connected = true
        view.stopAnimating()
        view.playBell()
        precondition(sprite.animationKeys()?.isEmpty ?? true)
        print("Native pet panel smoke passed")
    }
}
