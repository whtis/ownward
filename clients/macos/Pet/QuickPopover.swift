import Cocoa

private final class FocusablePopoverPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

// MARK: - 单击阿柴弹出的紧凑交互浮窗（不离开当前工作流）

@MainActor
final class QuickPopoverController: NSObject, NSTextFieldDelegate {
    private let panel: FocusablePopoverPanel
    private let containerView: NSVisualEffectView
    private let headerTitle = NSTextField(labelWithString: "阿柴掌柜")
    private let statusPill = NSTextField(labelWithString: "")
    private let summaryLabel = NSTextField(labelWithString: "")
    private let listStack = NSStackView()
    private let inputField = NSTextField()
    private let sendButton = NSButton(title: "发送", target: nil, action: nil)
    private let feedbackLabel = NSTextField(labelWithString: "")
    private let demoButton = NSButton(title: "演示态：关", target: nil, action: nil)

    private var globalClickMonitor: Any?
    private var localKeyMonitor: Any?

    var onOpenPath: ((String) -> Void)?
    var onSendAssistant: ((String, @escaping @MainActor (Result<String, Error>) -> Void) -> Void)?
    var onCycleDemo: (() -> Void)?

    private var currentItems: [WorkItemSummary] = []

    override init() {
        let size = NSSize(width: 318, height: 342)
        panel = FocusablePopoverPanel(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        panel.hidesOnDeactivate = false

        containerView = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        containerView.material = .popover
        containerView.blendingMode = .behindWindow
        containerView.state = .active
        containerView.wantsLayer = true
        containerView.layer?.cornerRadius = 14
        containerView.layer?.masksToBounds = true
        containerView.layer?.borderWidth = 0.5
        containerView.layer?.borderColor = NSColor.labelColor.withAlphaComponent(0.14).cgColor

        super.init()
        buildUI()
        panel.contentView = containerView
    }

    var isVisible: Bool { panel.isVisible }

    func toggle(anchoredTo petFrame: NSRect, snapshot: OwnwardSnapshot, activeState: PetState, demoState: PetState?) {
        if panel.isVisible {
            close()
        } else {
            update(snapshot: snapshot, activeState: activeState, demoState: demoState)
            show(anchoredTo: petFrame)
        }
    }

    func show(anchoredTo petFrame: NSRect) {
        let size = panel.frame.size
        let screen = NSScreen.screens.first(where: { $0.frame.contains(NSPoint(x: petFrame.midX, y: petFrame.midY)) }) ?? NSScreen.main
        let vis = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)

        var x = petFrame.midX - size.width / 2
        x = max(vis.minX + 10, min(vis.maxX - size.width - 10, x))
        var y = petFrame.maxY + 8
        if y + size.height > vis.maxY - 10 {
            y = petFrame.minY - size.height - 8
        }
        y = max(vis.minY + 10, min(vis.maxY - size.height - 10, y))

        panel.setFrame(NSRect(origin: NSPoint(x: x, y: y), size: size), display: true)
        panel.orderFrontRegardless()
        installMonitors()
    }

    func close() {
        panel.orderOut(nil)
        removeMonitors()
    }

    func update(snapshot: OwnwardSnapshot, activeState: PetState, demoState: PetState?) {
        let isDemo = demoState != nil
        headerTitle.stringValue = snapshot.assistantName.isEmpty ? "阿柴掌柜" : "\(snapshot.assistantName) · 阿柴"

        let cm = ConnectionManager.shared
        if let demo = demoState {
            statusPill.stringValue = "演示 · \(demo.title)"
            statusPill.textColor = demo.badgeColor
            demoButton.title = "演示态：\(demo.title) ↻"
        } else if snapshot.authFailed {
            statusPill.stringValue = "令牌已失效"
            statusPill.textColor = .systemOrange
            demoButton.title = "演示态：关 ↻"
        } else if snapshot.rateLimited {
            statusPill.stringValue = "验证受限"
            statusPill.textColor = .systemRed
            demoButton.title = "演示态：关 ↻"
        } else if snapshot.connected {
            statusPill.stringValue = cm.isRemote ? "远程 · \(activeState.title)" : "实时 · \(activeState.title)"
            statusPill.textColor = activeState.badgeColor
            demoButton.title = "演示态：关 ↻"
        } else {
            statusPill.stringValue = cm.isRemote ? "远程离线" : "离线重连中"
            statusPill.textColor = .secondaryLabelColor
            demoButton.title = "演示态：关 ↻"
        }

        let itemsToShow: [WorkItemSummary]
        if let demo = demoState {
            itemsToShow = OwnwardSnapshot.demoItems(for: demo)
            let w = itemsToShow.filter { $0.petBucket == .waiting }.count
            let r = itemsToShow.filter { $0.petBucket == .running }.count
            let v = itemsToShow.filter { $0.petBucket == .review }.count
            let f = itemsToShow.filter { $0.petBucket == .failed }.count
            summaryLabel.stringValue = "等你 \(w) · 在跑 \(r) · 待看 \(v)" + (f > 0 ? " · 出错 \(f)" : "")
        } else {
            itemsToShow = Array(snapshot.items.filter { $0.petBucket != .idle }.prefix(5))
            if snapshot.connected {
                let prefix = cm.isRemote ? "\(cm.serverLabel) · " : ""
                summaryLabel.stringValue = "\(prefix)等你 \(snapshot.waitingCount) · 在跑 \(snapshot.runningCount) · 待看 \(snapshot.reviewCount)" + (snapshot.failedCount > 0 ? " · 出错 \(snapshot.failedCount)" : "")
            } else {
                summaryLabel.stringValue = snapshot.errorMessage ?? "无法连接 \(PetConfig.baseURL.absoluteString)"
            }
        }
        currentItems = itemsToShow
        rebuildItemRows(items: itemsToShow, isDemo: isDemo)
    }

    // MARK: - 界面搭建

    private func buildUI() {
        let w = containerView.bounds.width
        let pad: CGFloat = 14

        // 顶部栏
        let topBar = NSView(frame: NSRect(x: pad, y: 296, width: w - pad * 2, height: 34))
        headerTitle.font = NSFont.systemFont(ofSize: 13.5, weight: .semibold)
        headerTitle.textColor = .labelColor
        headerTitle.frame = NSRect(x: 0, y: 14, width: 175, height: 18)

        statusPill.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        statusPill.alignment = .right
        statusPill.frame = NSRect(x: topBar.bounds.width - 115, y: 15, width: 115, height: 16)

        summaryLabel.font = NSFont.systemFont(ofSize: 11, weight: .regular)
        summaryLabel.textColor = .secondaryLabelColor
        summaryLabel.lineBreakMode = .byTruncatingTail
        summaryLabel.frame = NSRect(x: 0, y: -1, width: topBar.bounds.width, height: 15)

        topBar.addSubview(headerTitle)
        topBar.addSubview(statusPill)
        topBar.addSubview(summaryLabel)
        containerView.addSubview(topBar)

        // 分割线 1
        let div1 = NSBox(frame: NSRect(x: pad, y: 288, width: w - pad * 2, height: 1))
        div1.boxType = .separator
        containerView.addSubview(div1)

        // 事项摘要列表区
        let scroll = NSScrollView(frame: NSRect(x: pad, y: 108, width: w - pad * 2, height: 174))
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder

        listStack.orientation = .vertical
        listStack.alignment = .leading
        listStack.spacing = 5
        listStack.translatesAutoresizingMaskIntoConstraints = false

        let docView = FlippedView(frame: NSRect(x: 0, y: 0, width: w - pad * 2, height: 174))
        docView.addSubview(listStack)
        NSLayoutConstraint.activate([
            listStack.topAnchor.constraint(equalTo: docView.topAnchor, constant: 2),
            listStack.leadingAnchor.constraint(equalTo: docView.leadingAnchor),
            listStack.trailingAnchor.constraint(equalTo: docView.trailingAnchor),
            listStack.widthAnchor.constraint(equalToConstant: w - pad * 2)
        ])
        scroll.documentView = docView
        containerView.addSubview(scroll)

        // 分割线 2
        let div2 = NSBox(frame: NSRect(x: pad, y: 100, width: w - pad * 2, height: 1))
        div2.boxType = .separator
        containerView.addSubview(div2)

        // 快捷发给主助手输入框
        inputField.placeholderString = "给主助手发一句，回车新开事卡…"
        inputField.font = NSFont.systemFont(ofSize: 12)
        inputField.bezelStyle = .roundedBezel
        inputField.focusRingType = .exterior
        inputField.delegate = self
        inputField.frame = NSRect(x: pad, y: 66, width: w - pad * 2 - 58, height: 24)
        containerView.addSubview(inputField)

        sendButton.bezelStyle = .rounded
        sendButton.controlSize = .small
        sendButton.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        sendButton.target = self
        sendButton.action = #selector(submitInput)
        sendButton.frame = NSRect(x: w - pad - 52, y: 66, width: 52, height: 24)
        containerView.addSubview(sendButton)

        feedbackLabel.font = NSFont.systemFont(ofSize: 10.5)
        feedbackLabel.textColor = .secondaryLabelColor
        feedbackLabel.stringValue = ""
        feedbackLabel.frame = NSRect(x: pad, y: 46, width: w - pad * 2, height: 15)
        containerView.addSubview(feedbackLabel)

        // 底部快捷操作条
        let openHomeBtn = NSButton(title: "打开工作台", target: self, action: #selector(openWorkbench))
        openHomeBtn.bezelStyle = .inline
        openHomeBtn.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        openHomeBtn.frame = NSRect(x: pad, y: 14, width: 78, height: 22)

        let openAssistantBtn = NSButton(title: "主助手", target: self, action: #selector(openAssistant))
        openAssistantBtn.bezelStyle = .inline
        openAssistantBtn.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        openAssistantBtn.frame = NSRect(x: pad + 84, y: 14, width: 58, height: 22)

        demoButton.bezelStyle = .inline
        demoButton.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        demoButton.target = self
        demoButton.action = #selector(cycleDemo)
        demoButton.frame = NSRect(x: w - pad - 122, y: 14, width: 122, height: 22)

        containerView.addSubview(openHomeBtn)
        containerView.addSubview(openAssistantBtn)
        containerView.addSubview(demoButton)
    }

    private func rebuildItemRows(items: [WorkItemSummary], isDemo: Bool) {
        for v in listStack.arrangedSubviews {
            listStack.removeArrangedSubview(v)
            v.removeFromSuperview()
        }

        let rowWidth = containerView.bounds.width - 28
        if items.isEmpty {
            let empty = NSTextField(labelWithString: "眼下太平，阿柴帮你看店中。")
            empty.font = NSFont.systemFont(ofSize: 12)
            empty.textColor = .secondaryLabelColor
            empty.alignment = .center
            empty.translatesAutoresizingMaskIntoConstraints = false
            empty.widthAnchor.constraint(equalToConstant: rowWidth).isActive = true
            empty.heightAnchor.constraint(equalToConstant: 44).isActive = true
            listStack.addArrangedSubview(empty)
            return
        }

        for (idx, item) in items.enumerated() {
            let row = PopoverItemRow(item: item, width: rowWidth, isDemo: isDemo)
            row.onClick = { [weak self] in
                guard let self else { return }
                self.close()
                if isDemo {
                    self.onOpenPath?("/?tab=work")
                } else {
                    let encoded = NotificationRouteResolver.encodeQueryValue(item.id)
                    self.onOpenPath?("/?tab=work&item=\(encoded)")
                }
            }
            row.tag = idx
            listStack.addArrangedSubview(row)
        }
    }

    // MARK: - 交互动作

    @objc private func openWorkbench() {
        close()
        onOpenPath?("/?tab=work")
    }

    @objc private func openAssistant() {
        close()
        onOpenPath?("/?tab=work&item=assistant")
    }

    @objc private func cycleDemo() {
        onCycleDemo?()
    }

    @objc private func submitInput() {
        let text = inputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        sendButton.isEnabled = false
        feedbackLabel.textColor = .secondaryLabelColor
        feedbackLabel.stringValue = "正在交给主助手…"

        onSendAssistant?(text) { [weak self] result in
            guard let self else { return }
            self.sendButton.isEnabled = true
            switch result {
            case .success(let msg):
                self.inputField.stringValue = ""
                self.feedbackLabel.textColor = NSColor(srgbRed: 0.16, green: 0.72, blue: 0.56, alpha: 1)
                self.feedbackLabel.stringValue = "\(msg) ✓（可点下方「主助手」查看）"
            case .failure(let err):
                self.feedbackLabel.textColor = NSColor(srgbRed: 0.93, green: 0.30, blue: 0.30, alpha: 1)
                self.feedbackLabel.stringValue = err.localizedDescription
            }
        }
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            submitInput()
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            close()
            return true
        }
        return false
    }

    // MARK: - 点击外部自动收起

    private func installMonitors() {
        removeMonitors()
        globalClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.panel.isVisible else { return }
                let loc = NSEvent.mouseLocation
                if !self.panel.frame.contains(loc) {
                    self.close()
                }
            }
        }
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] ev in
            if ev.keyCode == 53 { // Esc
                MainActor.assumeIsolated { self?.close() }
                return nil
            }
            return ev
        }
    }

    private func removeMonitors() {
        if let m = globalClickMonitor { NSEvent.removeMonitor(m); globalClickMonitor = nil }
        if let m = localKeyMonitor { NSEvent.removeMonitor(m); localKeyMonitor = nil }
    }
}

// MARK: - 浮窗事项行

private final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

private final class PopoverItemRow: NSView {
    var onClick: (() -> Void)?
    private var hovered = false { didSet { needsDisplay = true } }
    private var tracking: NSTrackingArea?
    override var tag: Int {
        get { storedTag }
        set { storedTag = newValue }
    }
    private var storedTag = 0

    init(item: WorkItemSummary, width: CGFloat, isDemo: Bool) {
        super.init(frame: NSRect(x: 0, y: 0, width: width, height: 38))
        translatesAutoresizingMaskIntoConstraints = false
        widthAnchor.constraint(equalToConstant: width).isActive = true
        heightAnchor.constraint(equalToConstant: 38).isActive = true
        wantsLayer = true
        layer?.cornerRadius = 8

        let dot = NSView(frame: NSRect(x: 8, y: 15, width: 8, height: 8))
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 4
        dot.layer?.backgroundColor = item.petBucket.badgeColor.cgColor

        let title = NSTextField(labelWithString: item.headline)
        title.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        title.textColor = .labelColor
        title.lineBreakMode = .byTruncatingTail
        title.frame = NSRect(x: 22, y: 19, width: width - 30, height: 15)

        let sub = NSTextField(labelWithString: (isDemo ? "[演示] " : "") + item.displaySubtitle)
        sub.font = NSFont.systemFont(ofSize: 10.5)
        sub.textColor = .secondaryLabelColor
        sub.lineBreakMode = .byTruncatingTail
        sub.frame = NSRect(x: 22, y: 4, width: width - 30, height: 13)

        addSubview(dot)
        addSubview(title)
        addSubview(sub)
    }

    required init?(coder: NSCoder) { fatalError("unused") }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let t = tracking { removeTrackingArea(t) }
        let t = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil)
        addTrackingArea(t)
        tracking = t
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }

    override func draw(_ dirtyRect: NSRect) {
        if hovered {
            NSColor.labelColor.withAlphaComponent(0.08).setFill()
            NSBezierPath(roundedRect: bounds, xRadius: 8, yRadius: 8).fill()
        }
    }

    override func mouseUp(with event: NSEvent) {
        onClick?()
    }
}
