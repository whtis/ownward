import Cocoa
import QuartzCore

// MARK: - 悬浮桌宠画布视图（CoreAnimation GPU 合成动画：零 CPU 定时重绘 + 透明区穿透 + 拖拽/点击区分）

@MainActor
final class PetCanvasView: NSView {
    let renderer: PetRenderer
    var state: PetState = .idle {
        didSet {
            if oldValue != state {
                applyStateVisuals()
                applyAnimationsIfVisible()
                if state == .failed { playFailure() }
            }
        }
    }
    var connected: Bool = false {
        didSet {
            if oldValue != connected {
                applyStateVisuals()
                applyAnimationsIfVisible()
            }
        }
    }
    var badgeText: String? = nil {
        didSet {
            if oldValue != badgeText {
                updateBadgeLayer()
            }
        }
    }
    var hoverText: String = "阿柴看店中"

    var onSingleClick: (() -> Void)?
    var onContextMenu: ((NSEvent) -> Void)?
    var onDragEnded: (() -> Void)?

    // GPU 合成图层
    private let shadowLayer = CAShapeLayer()
    private let haloLayer = CAShapeLayer()
    private let spriteLayer = CALayer()
    private let sleepyLayer = CATextLayer()
    private let badgeContainer = CALayer()
    private let badgePulseLayer = CAShapeLayer()
    private let badgeBgLayer = CAShapeLayer()
    private let badgeTextLayer = CATextLayer()

    // 一次性唤醒只用来随机安排下一段动作。逐帧切换交给 Core Animation。
    private var nextAction: Timer?
    private var animating = false

    private var hovered = false {
        didSet {
            if oldValue != hovered {
                updateHoverVisuals()
                updateHoverTooltip()
            }
        }
    }
    private var trackingArea: NSTrackingArea?

    private var dragStartScreenPoint: NSPoint?
    private var dragStartWindowOrigin: NSPoint?
    private var didDrag = false

    private var tooltipPanel: HoverPillPanel?

    init(frame: NSRect, renderer: PetRenderer) {
        self.renderer = renderer
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(motionPreferenceChanged(_:)),
            name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil
        )
        setupLayers()
        layoutLayers()
        applyStateVisuals()
    }

    required init?(coder: NSCoder) { fatalError("unused") }

    override var isOpaque: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private func setupLayers() {
        guard let root = layer else { return }

        shadowLayer.fillColor = NSColor(calibratedWhite: 0, alpha: 0.25).cgColor
        root.addSublayer(shadowLayer)

        haloLayer.fillColor = NSColor.clear.cgColor
        haloLayer.lineWidth = 2.0
        haloLayer.opacity = 0
        root.addSublayer(haloLayer)

        // 以底部中心为锚点，缩放/摇摆/跳跃自然贴合底座
        spriteLayer.anchorPoint = CGPoint(x: 0.5, y: 0.0)
        spriteLayer.contentsGravity = .resizeAspect
        spriteLayer.contentsScale = NSScreen.main?.backingScaleFactor ?? 2.0
        spriteLayer.contents = renderer.bakedSpriteImage
        root.addSublayer(spriteLayer)

        sleepyLayer.string = "z"
        sleepyLayer.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        sleepyLayer.fontSize = 11
        sleepyLayer.foregroundColor = NSColor(calibratedWhite: 0.96, alpha: 0.85).cgColor
        sleepyLayer.contentsScale = NSScreen.main?.backingScaleFactor ?? 2.0
        sleepyLayer.shadowColor = NSColor.black.cgColor
        sleepyLayer.shadowOpacity = 0.45
        sleepyLayer.shadowRadius = 2.5
        sleepyLayer.shadowOffset = CGSize(width: 0, height: -1)
        sleepyLayer.opacity = 0
        root.addSublayer(sleepyLayer)

        badgePulseLayer.fillColor = NSColor.clear.cgColor
        badgePulseLayer.lineWidth = 1.8
        badgePulseLayer.opacity = 0
        badgeContainer.addSublayer(badgePulseLayer)

        badgeBgLayer.strokeColor = NSColor(calibratedWhite: 1, alpha: 0.88).cgColor
        badgeBgLayer.lineWidth = 1.3
        badgeBgLayer.shadowColor = NSColor.black.cgColor
        badgeBgLayer.shadowOpacity = 0.32
        badgeBgLayer.shadowRadius = 3.5
        badgeBgLayer.shadowOffset = CGSize(width: 0, height: -1.2)
        badgeContainer.addSublayer(badgeBgLayer)

        badgeTextLayer.alignmentMode = .center
        badgeTextLayer.foregroundColor = NSColor.white.cgColor
        badgeTextLayer.contentsScale = NSScreen.main?.backingScaleFactor ?? 2.0
        badgeContainer.addSublayer(badgeTextLayer)

        badgeContainer.isHidden = true
        root.addSublayer(badgeContainer)
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        layoutLayers()
        if animating { applyAnimationsIfVisible() }
    }

    private func layoutLayers() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)

        let base = renderer.characterRect(in: bounds)
        let shadowW = base.width * 0.66
        let shadowH = max(6, base.height * 0.11)
        let shadowRect = CGRect(x: base.midX - shadowW / 2, y: base.minY - shadowH * 0.32, width: shadowW, height: shadowH)
        shadowLayer.frame = shadowRect
        shadowLayer.path = CGPath(ellipseIn: CGRect(origin: .zero, size: shadowRect.size), transform: nil)

        let haloRect = CGRect(x: base.midX - base.width * 0.40, y: base.minY - shadowH * 0.45, width: base.width * 0.80, height: shadowH * 1.45)
        haloLayer.frame = haloRect
        haloLayer.path = CGPath(ellipseIn: CGRect(origin: .zero, size: haloRect.size), transform: nil)

        let pad = base.width * renderer.bakedPadRatio
        let spriteW = base.width + pad * 2
        let spriteH = base.height + pad * 2
        spriteLayer.bounds = CGRect(x: 0, y: 0, width: spriteW, height: spriteH)
        spriteLayer.position = CGPoint(x: base.midX, y: base.minY - pad)

        sleepyLayer.fontSize = max(9.5, base.width * 0.11)
        sleepyLayer.frame = CGRect(x: base.maxX - base.width * 0.17, y: base.maxY - base.height * 0.18, width: 16, height: 16)

        updateBadgeLayer()
        CATransaction.commit()
    }

    private func updateBadgeLayer() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)

        let text: String?
        let color: NSColor
        if let b = badgeText, !b.isEmpty {
            text = b
            color = state.badgeColor
        } else if !connected {
            text = "离线"
            color = NSColor(calibratedWhite: 0.38, alpha: 0.92)
        } else {
            text = nil
            color = state.badgeColor
        }

        guard let display = text else {
            badgeContainer.isHidden = true
            badgePulseLayer.removeAllAnimations()
            CATransaction.commit()
            return
        }

        badgeContainer.isHidden = false
        let fontSize: CGFloat = display.count > 2 ? 9.5 : 11
        let font = NSFont.systemFont(ofSize: fontSize, weight: .bold)
        let textSize = (display as NSString).size(withAttributes: [.font: font])
        let h: CGFloat = 20
        let w: CGFloat = max(h, ceil(textSize.width) + 11)
        let center = renderer.badgeCenter(in: bounds)

        badgeContainer.bounds = CGRect(x: 0, y: 0, width: w, height: h)
        badgeContainer.position = center

        let pillPath = CGPath(roundedRect: CGRect(x: 0, y: 0, width: w, height: h), cornerWidth: h / 2, cornerHeight: h / 2, transform: nil)
        badgeBgLayer.frame = CGRect(x: 0, y: 0, width: w, height: h)
        badgeBgLayer.path = pillPath
        badgeBgLayer.fillColor = color.cgColor

        badgePulseLayer.frame = CGRect(x: 0, y: 0, width: w, height: h)
        badgePulseLayer.path = pillPath
        badgePulseLayer.strokeColor = color.cgColor

        badgeTextLayer.font = font
        badgeTextLayer.fontSize = fontSize
        badgeTextLayer.string = display
        let textH = ceil(textSize.height)
        badgeTextLayer.frame = CGRect(x: 0, y: (h - textH) / 2 - 0.5, width: w, height: textH)

        CATransaction.commit()
        updateBadgePulseAnimation()
    }

    private func applyStateVisuals() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        spriteLayer.opacity = connected ? 1.0 : 0.62
        shadowLayer.fillColor = NSColor(calibratedWhite: 0, alpha: connected ? 0.25 : 0.15).cgColor
        haloLayer.strokeColor = state.badgeColor.cgColor
        haloLayer.lineWidth = state == .waiting ? 2.4 : 1.8
        haloLayer.opacity = (state == .idle && !hovered) ? 0 : (state == .waiting ? 0.55 : 0.32)
        updateBadgeLayer()
        CATransaction.commit()
    }

    private func updateHoverVisuals() {
        CATransaction.begin()
        CATransaction.setAnimationDuration(0.14)
        let scale: CGFloat = hovered ? 1.038 : 1.0
        layer?.sublayerTransform = hovered
            ? CATransform3DConcat(
                CATransform3DMakeTranslation(-bounds.midX, -bounds.midY, 0),
                CATransform3DConcat(CATransform3DMakeScale(scale, scale, 1), CATransform3DMakeTranslation(bounds.midX, bounds.midY, 0))
            )
            : CATransform3DIdentity
        if state == .idle {
            haloLayer.strokeColor = NSColor(srgbRed: 0.96, green: 0.72, blue: 0.36, alpha: 1).cgColor
            haloLayer.opacity = hovered ? 0.30 : 0
        }
        CATransaction.commit()
    }

    // MARK: - GPU 合成动画控制

    func startAnimating() {
        animating = true
        applyAnimationsIfVisible()
    }

    func stopAnimating() {
        animating = false
        applyAnimationsIfVisible()
        hideHoverTooltip()
    }

    private var allowsAnimation: Bool {
        animating && !isHidden && window?.isVisible == true && connected &&
            !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    }

    func playBell() {
        guard allowsAnimation, let clip = renderer.clips["bell"] else { return }
        spriteLayer.removeAnimation(forKey: "action")
        spriteLayer.removeAnimation(forKey: "shake")
        spriteLayer.add(clip.animation(looping: false), forKey: "bell")
    }

    // 手动预览不等下一次随机动作。切回实时模式时也要撤掉残留的演示。
    func previewAction(_ demo: PetState?) {
        spriteLayer.removeAnimation(forKey: "bell")
        spriteLayer.removeAnimation(forKey: "action")
        spriteLayer.removeAnimation(forKey: "shake")
        guard allowsAnimation, let demo else { return }
        switch demo {
        case .waiting, .review:
            playBell()
        case .failed:
            playFailure()
        case .idle, .running:
            guard let clip = renderer.clips[demo == .running ? "work" : "blink"] else { return }
            spriteLayer.add(clip.animation(looping: false), forKey: "action")
            nextAction?.invalidate()
            scheduleAction(first: false)
        }
    }

    private func scheduleAction(first: Bool) {
        let working = state == .running
        guard let clip = renderer.clips[working ? "work" : "blink"] else { return }
        let delay = working ? (first ? 1.2 : Double.random(in: 3...5)) : Double.random(in: 5...12)
        let timer = Timer(timeInterval: delay, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.allowsAnimation else { return }
                if self.spriteLayer.animation(forKey: "bell") == nil {
                    self.spriteLayer.add(clip.animation(looping: false), forKey: "action")
                }
                self.scheduleAction(first: false)
            }
        }
        timer.tolerance = 0.15
        nextAction = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    @objc private func motionPreferenceChanged(_ notification: Notification) {
        applyAnimationsIfVisible()
    }

    private func applyAnimationsIfVisible() {
        nextAction?.invalidate()
        nextAction = nil
        let active = allowsAnimation
        // 按铃是一次独立事件。期间状态、角标和尺寸照常更新，结束时自然落回最新状态。
        for key in spriteLayer.animationKeys() ?? [] where !active || key != "bell" {
            spriteLayer.removeAnimation(forKey: key)
        }
        shadowLayer.removeAllAnimations()
        haloLayer.removeAllAnimations()
        sleepyLayer.removeAllAnimations()
        badgePulseLayer.removeAllAnimations()
        sleepyLayer.opacity = 0
        guard active else { return }

        updateBadgePulseAnimation()
        if renderer.loopsByState {
            if let clip = renderer.clips[state.rawValue] ?? renderer.clips["idle"] {
                spriteLayer.add(clip.animation(looping: true), forKey: "loop")
            }
            return
        }
        scheduleAction(first: true)

        // 轻微的整体动作保持原来的底部锚点，和短帧动画分开。
        let ease = CAMediaTimingFunction(name: .easeInEaseOut)

        switch state {
        case .idle:
            let sy = CABasicAnimation(keyPath: "transform.scale.y")
            sy.fromValue = 1.0; sy.toValue = 1.024
            sy.duration = 2.1; sy.autoreverses = true; sy.repeatCount = .infinity; sy.timingFunction = ease

            let sx = CABasicAnimation(keyPath: "transform.scale.x")
            sx.fromValue = 1.0; sx.toValue = 0.990
            sx.duration = 2.1; sx.autoreverses = true; sx.repeatCount = .infinity; sx.timingFunction = ease

            spriteLayer.add(sy, forKey: "idle.sy")
            spriteLayer.add(sx, forKey: "idle.sx")

            if connected {
                let drift = CABasicAnimation(keyPath: "position.y")
                drift.fromValue = sleepyLayer.position.y
                drift.toValue = sleepyLayer.position.y + 9.0
                drift.duration = 4.6; drift.repeatCount = .infinity

                let fade = CAKeyframeAnimation(keyPath: "opacity")
                fade.values = [0.0, 0.55, 0.0]
                fade.keyTimes = [0.0, 0.45, 1.0]
                fade.duration = 4.6; fade.repeatCount = .infinity

                sleepyLayer.add(drift, forKey: "idle.z.pos")
                sleepyLayer.add(fade, forKey: "idle.z.fade")
            }

        case .running:
            let lean = CAKeyframeAnimation(keyPath: "transform.rotation.z")
            lean.values = [0, -0.032, -0.032, 0, 0]
            lean.keyTimes = [0, 0.16, 0.38, 0.54, 1]
            lean.duration = 4.0
            lean.repeatCount = .infinity
            spriteLayer.add(lean, forKey: "run.lean")

            let haloPulse = CABasicAnimation(keyPath: "opacity")
            haloPulse.fromValue = 0.20; haloPulse.toValue = 0.44
            haloPulse.duration = 0.85; haloPulse.autoreverses = true; haloPulse.repeatCount = .infinity
            haloLayer.add(haloPulse, forKey: "run.halo")

        case .waiting, .review:
            // 提醒只敲一次，之后安静等候，待处理数量仍由独立角标表达。
            if state == .waiting {
                let tilt = CABasicAnimation(keyPath: "transform.rotation.z")
                tilt.fromValue = 0; tilt.toValue = 0.048
                tilt.duration = 2.1; tilt.autoreverses = true; tilt.repeatCount = .infinity; tilt.timingFunction = ease
                spriteLayer.add(tilt, forKey: "wait.tilt")
            }

        case .failed:
            break
        }
    }

    private func playFailure() {
        guard allowsAnimation, !renderer.loopsByState, spriteLayer.animation(forKey: "bell") == nil else { return }
        if let clip = renderer.clips["droop"] {
            spriteLayer.add(clip.animation(looping: false), forKey: "action")
        }
        let shake = CAKeyframeAnimation(keyPath: "transform.rotation.z")
        shake.values = [0, -0.042, 0.04, -0.025, 0.015, 0]
        shake.duration = 0.48
        spriteLayer.add(shake, forKey: "shake")
    }

    private func updateBadgePulseAnimation() {
        badgePulseLayer.removeAllAnimations()
        guard allowsAnimation, state == .waiting, !badgeContainer.isHidden else {
            badgePulseLayer.opacity = 0
            return
        }
        let scale = CABasicAnimation(keyPath: "transform.scale")
        scale.fromValue = 1.0; scale.toValue = 1.42
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.65; fade.toValue = 0.0

        let group = CAAnimationGroup()
        group.animations = [scale, fade]
        group.duration = 1.5
        group.repeatCount = .infinity
        group.timingFunction = CAMediaTimingFunction(name: .easeOut)
        badgePulseLayer.add(group, forKey: "badge.pulse")
    }

    // MARK: - 悬停与点击穿透

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let ta = trackingArea { removeTrackingArea(ta) }
        let ta = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(ta)
        trackingArea = ta
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        guard bounds.contains(local) else { return nil }
        let sprite = spriteLayer.presentation() ?? spriteLayer
        return renderer.hitTest(point: local, in: bounds, hasBadge: !badgeContainer.isHidden, sprite: sprite) ? self : nil
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }

    func refreshHoverTooltipIfVisible() {
        if hovered { updateHoverTooltip() }
    }

    private func updateHoverTooltip() {
        guard hovered, !didDrag, let win = window, win.isVisible else {
            hideHoverTooltip()
            return
        }
        if tooltipPanel == nil { tooltipPanel = HoverPillPanel() }
        tooltipPanel?.show(text: hoverText, accent: state.badgeColor, anchoredTo: win.frame)
    }

    func hideHoverTooltip() {
        tooltipPanel?.orderOut(nil)
    }

    // MARK: - 拖拽与单击区分

    override func mouseDown(with event: NSEvent) {
        dragStartScreenPoint = NSEvent.mouseLocation
        dragStartWindowOrigin = window?.frame.origin
        didDrag = false
    }

    override func mouseDragged(with event: NSEvent) {
        guard let startMouse = dragStartScreenPoint,
              let startOrigin = dragStartWindowOrigin,
              let win = window else { return }
        let cur = NSEvent.mouseLocation
        let dx = cur.x - startMouse.x
        let dy = cur.y - startMouse.y
        if !didDrag && hypot(dx, dy) > 4 {
            didDrag = true
            hideHoverTooltip()
        }
        if didDrag {
            win.setFrameOrigin(NSPoint(x: startOrigin.x + dx, y: startOrigin.y + dy))
        }
    }

    override func mouseUp(with event: NSEvent) {
        defer {
            dragStartScreenPoint = nil
            dragStartWindowOrigin = nil
            didDrag = false
        }
        if didDrag {
            onDragEnded?()
        } else {
            hideHoverTooltip()
            onSingleClick?()
        }
    }

    override func rightMouseDown(with event: NSEvent) {
        hideHoverTooltip()
        onContextMenu?(event)
    }
}

// MARK: - 轻量悬停胶囊提示窗（不抢焦点）

@MainActor
private final class HoverPillPanel: NSPanel {
    private let dotView = NSView()
    private let label = NSTextField(labelWithString: "")

    init() {
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: 160, height: 26),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        level = .floating
        ignoresMouseEvents = true
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]

        let blur = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: 160, height: 26))
        blur.material = .hudWindow
        blur.blendingMode = .behindWindow
        blur.state = .active
        blur.wantsLayer = true
        blur.layer?.cornerRadius = 13
        blur.layer?.masksToBounds = true
        blur.layer?.borderWidth = 0.5
        blur.layer?.borderColor = NSColor.labelColor.withAlphaComponent(0.14).cgColor

        dotView.wantsLayer = true
        dotView.layer?.cornerRadius = 3.5

        label.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        label.textColor = .labelColor
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1

        blur.addSubview(dotView)
        blur.addSubview(label)
        contentView = blur
    }

    func show(text: String, accent: NSColor, anchoredTo petFrame: NSRect) {
        label.stringValue = text
        dotView.layer?.backgroundColor = accent.cgColor

        let textSize = label.intrinsicContentSize
        let width = min(260, max(96, ceil(textSize.width) + 30))
        let height: CGFloat = 26

        guard let blur = contentView else { return }
        blur.frame = NSRect(x: 0, y: 0, width: width, height: height)
        dotView.frame = NSRect(x: 10, y: (height - 7) / 2, width: 7, height: 7)
        label.frame = NSRect(x: 22, y: (height - ceil(textSize.height)) / 2, width: width - 32, height: ceil(textSize.height))

        let screen = NSScreen.screens.first(where: { $0.frame.contains(NSPoint(x: petFrame.midX, y: petFrame.midY)) }) ?? NSScreen.main
        let vis = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)

        var x = petFrame.midX - width / 2
        x = max(vis.minX + 8, min(vis.maxX - width - 8, x))
        var y = petFrame.maxY + 4
        if y + height > vis.maxY - 6 {
            y = petFrame.minY - height - 4
        }
        setFrame(NSRect(x: x, y: y, width: width, height: height), display: true)
        orderFrontRegardless()
    }
}

// MARK: - 无边框透明悬浮桌宠窗口（支持多屏位置记忆）

@MainActor
final class PetWindowController: NSWindowController {
    let petView: PetCanvasView
    private var currentSize: PetSize

    init(renderer: PetRenderer, size: PetSize) {
        self.currentSize = size
        let winSize = size.windowSize
        let panel = NSPanel(
            contentRect: NSRect(origin: .zero, size: winSize),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isMovable = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]

        self.petView = PetCanvasView(frame: NSRect(origin: .zero, size: winSize), renderer: renderer)
        panel.contentView = petView

        super.init(window: panel)

        petView.onDragEnded = { [weak self] in
            self?.clampAndSavePosition()
        }

        restorePosition()

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(screensChanged),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )
    }

    required init?(coder: NSCoder) { fatalError("unused") }

    func showPet() {
        window?.orderFrontRegardless()
        petView.startAnimating()
    }

    func hidePet() {
        petView.stopAnimating()
        window?.orderOut(nil)
    }

    var isPetVisible: Bool { window?.isVisible == true }

    func setPetSize(_ newSize: PetSize) {
        guard let win = window else { return }
        let oldCenter = NSPoint(x: win.frame.midX, y: win.frame.minY)
        currentSize = newSize
        PetSize.saved = newSize
        let sz = newSize.windowSize
        let newOrigin = NSPoint(x: oldCenter.x - sz.width / 2, y: oldCenter.y)
        win.setFrame(NSRect(origin: newOrigin, size: sz), display: true)
        petView.frame = NSRect(origin: .zero, size: sz)
        clampAndSavePosition()
    }

    @objc private func screensChanged() {
        restorePosition()
    }

    private func displayID(for screen: NSScreen) -> UInt32 {
        (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
    }

    private func screenForWindow(_ win: NSWindow) -> NSScreen {
        let center = NSPoint(x: win.frame.midX, y: win.frame.midY)
        return NSScreen.screens.first(where: { $0.frame.contains(center) }) ?? NSScreen.main ?? NSScreen.screens[0]
    }

    func clampAndSavePosition() {
        guard let win = window else { return }
        let screen = screenForWindow(win)
        let vis = screen.visibleFrame
        let w = win.frame.width, h = win.frame.height
        let clampedX = max(vis.minX, min(vis.maxX - w, win.frame.minX))
        let clampedY = max(vis.minY, min(vis.maxY - h, win.frame.minY))
        if clampedX != win.frame.minX || clampedY != win.frame.minY {
            win.setFrameOrigin(NSPoint(x: clampedX, y: clampedY))
        }
        let denomX = max(1, vis.width - w)
        let denomY = max(1, vis.height - h)
        let nx = (clampedX - vis.minX) / denomX
        let ny = (clampedY - vis.minY) / denomY
        let ud = UserDefaults.standard
        ud.set(Int(displayID(for: screen)), forKey: "petScreenID")
        ud.set(Double(nx), forKey: "petNormX")
        ud.set(Double(ny), forKey: "petNormY")
    }

    private func restorePosition() {
        guard let win = window else { return }
        let ud = UserDefaults.standard
        let savedScreenID = UInt32(max(0, ud.integer(forKey: "petScreenID")))
        let targetScreen = NSScreen.screens.first(where: { displayID(for: $0) == savedScreenID })
            ?? NSScreen.main
            ?? NSScreen.screens.first
        guard let screen = targetScreen else { return }
        let vis = screen.visibleFrame
        let w = win.frame.width, h = win.frame.height

        if ud.object(forKey: "petNormX") != nil && ud.object(forKey: "petNormY") != nil {
            let nx = max(0, min(1, CGFloat(ud.double(forKey: "petNormX"))))
            let ny = max(0, min(1, CGFloat(ud.double(forKey: "petNormY"))))
            let x = vis.minX + nx * max(0, vis.width - w)
            let y = vis.minY + ny * max(0, vis.height - h)
            win.setFrameOrigin(NSPoint(x: x, y: y))
        } else {
            let x = vis.maxX - w - 26
            let y = vis.minY + 26
            win.setFrameOrigin(NSPoint(x: x, y: y))
        }
    }
}
