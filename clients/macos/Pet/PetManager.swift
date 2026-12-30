import Cocoa
import Carbon

// MARK: - 全局老板键（⌥⌘P，基于 Carbon RegisterEventHotKey，无需辅助功能权限）

final class GlobalHotKey {
    private var hotKeyRef: EventHotKeyRef?
    private var handlerRef: EventHandlerRef?
    private let callback: @MainActor () -> Void

    init(keyCode: UInt32, modifiers: UInt32, callback: @escaping @MainActor () -> Void) {
        self.callback = callback
        register(keyCode: keyCode, modifiers: modifiers)
    }

    private func register(keyCode: UInt32, modifiers: UInt32) {
        var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, userData in
                guard let userData else { return noErr }
                let hk = Unmanaged<GlobalHotKey>.fromOpaque(userData).takeUnretainedValue()
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { hk.callback() }
                }
                return noErr
            },
            1,
            &eventType,
            selfPtr,
            &handlerRef
        )
        let hotKeyID = EventHotKeyID(signature: OSType(0x4F575054), id: 1)
        RegisterEventHotKey(keyCode, modifiers, hotKeyID, GetApplicationEventTarget(), 0, &hotKeyRef)
    }

    deinit {
        if let ref = hotKeyRef { UnregisterEventHotKey(ref) }
        if let h = handlerRef { RemoveEventHandler(h) }
    }
}

// MARK: - 阿柴菜单栏图标绘制器（可辨识的戴帽柴犬轮廓 + 可选状态色点）

enum AchaiMenuIcon {
    /// 绘制 18×18pt 清晰的阿柴戴帽剪影：
    /// - 空闲态：纯 template 图标，自动跟随 macOS 深/浅菜单栏变色
    /// - 活动态（waiting/failed/running/review）：在右下角叠加一枚清晰的状态小圆点
    static func image(for state: PetState, connected: Bool, darkMenuBar: Bool) -> NSImage {
        let size = NSSize(width: 19, height: 18)
        let hasDot = (state != .idle) || !connected
        let img = NSImage(size: size, flipped: false) { rect in
            let fg: NSColor = hasDot
                ? (darkMenuBar ? NSColor.white.withAlphaComponent(0.94) : NSColor.black.withAlphaComponent(0.86))
                : NSColor.black

            // 1. 尖尖柴犬双耳 + 圆润脸颊外轮廓
            let head = NSBezierPath()
            // 左耳
            head.move(to: NSPoint(x: 3.2, y: 11.4))
            head.line(to: NSPoint(x: 2.3, y: 15.8))
            head.curve(to: NSPoint(x: 5.9, y: 13.6), controlPoint1: NSPoint(x: 3.2, y: 16.2), controlPoint2: NSPoint(x: 4.9, y: 15.1))
            // 额头顶（帽子压在上方）
            head.line(to: NSPoint(x: 12.1, y: 13.6))
            // 右耳
            head.curve(to: NSPoint(x: 15.7, y: 15.8), controlPoint1: NSPoint(x: 13.1, y: 15.1), controlPoint2: NSPoint(x: 14.8, y: 16.2))
            head.line(to: NSPoint(x: 14.8, y: 11.4))
            // 右脸颊 → 下巴 → 左脸颊
            head.curve(to: NSPoint(x: 15.6, y: 7.4), controlPoint1: NSPoint(x: 15.6, y: 10.2), controlPoint2: NSPoint(x: 15.9, y: 8.8))
            head.curve(to: NSPoint(x: 9.0, y: 2.6), controlPoint1: NSPoint(x: 15.1, y: 4.4), controlPoint2: NSPoint(x: 12.6, y: 2.6))
            head.curve(to: NSPoint(x: 2.4, y: 7.4), controlPoint1: NSPoint(x: 5.4, y: 2.6), controlPoint2: NSPoint(x: 2.9, y: 4.4))
            head.curve(to: NSPoint(x: 3.2, y: 11.4), controlPoint1: NSPoint(x: 2.1, y: 8.8), controlPoint2: NSPoint(x: 2.4, y: 10.2))
            head.close()

            fg.setStroke()
            head.lineWidth = 1.55
            head.lineJoinStyle = .round
            head.lineCapStyle = .round
            head.stroke()

            // 2. 掌柜贝雷/报童帽（顶部半圆弧 + 帽檐，一眼认出是阿柴掌柜）
            let cap = NSBezierPath()
            cap.move(to: NSPoint(x: 4.6, y: 13.2))
            cap.curve(to: NSPoint(x: 13.4, y: 13.2), controlPoint1: NSPoint(x: 6.2, y: 16.8), controlPoint2: NSPoint(x: 11.8, y: 16.8))
            cap.close()
            fg.setFill()
            cap.fill()

            let brim = NSBezierPath()
            brim.move(to: NSPoint(x: 4.3, y: 12.6))
            brim.curve(to: NSPoint(x: 13.7, y: 12.6), controlPoint1: NSPoint(x: 7.0, y: 13.5), controlPoint2: NSPoint(x: 11.0, y: 13.5))
            brim.lineWidth = 1.45
            brim.lineCapStyle = .round
            fg.setStroke()
            brim.stroke()

            // 3. 豆豆眼 + 小鼻头 + 微笑嘴
            fg.setFill()
            NSBezierPath(ovalIn: NSRect(x: 5.4, y: 8.3, width: 1.85, height: 1.85)).fill()
            NSBezierPath(ovalIn: NSRect(x: 10.75, y: 8.3, width: 1.85, height: 1.85)).fill()
            NSBezierPath(ovalIn: NSRect(x: 7.9, y: 6.1, width: 2.2, height: 1.5)).fill()

            let smile = NSBezierPath()
            smile.move(to: NSPoint(x: 7.0, y: 5.1))
            smile.curve(to: NSPoint(x: 11.0, y: 5.1), controlPoint1: NSPoint(x: 8.0, y: 3.9), controlPoint2: NSPoint(x: 10.0, y: 3.9))
            smile.lineWidth = 1.1
            smile.lineCapStyle = .round
            fg.setStroke()
            smile.stroke()

            // 4. 活动态 / 离线态：右下角清晰状态圆点（带镂空边，高辨识度）
            if hasDot {
                let dotColor = connected ? state.badgeColor : NSColor(calibratedWhite: 0.55, alpha: 1)
                let dotRect = NSRect(x: 12.6, y: 1.2, width: 5.6, height: 5.6)
                NSGraphicsContext.current?.cgContext.saveGState()
                NSGraphicsContext.current?.cgContext.setBlendMode(.clear)
                NSBezierPath(ovalIn: dotRect.insetBy(dx: -1.1, dy: -1.1)).fill()
                NSGraphicsContext.current?.cgContext.restoreGState()

                dotColor.setFill()
                NSBezierPath(ovalIn: dotRect).fill()
            }
            return true
        }
        img.isTemplate = !hasDot
        return img
    }
}

// MARK: - 集成在 Ownward.app 内的阿柴桌宠总控

struct PetBellGate {
    private var nextRing: TimeInterval = 0

    mutating func admit(visible: Bool, demo: Bool, now: TimeInterval) -> Bool {
        guard visible, !demo, now >= nextRing else { return false }
        nextRing = now + 3
        return true
    }
}

@MainActor
final class OwnwardPetManager: NSObject {
    private static let enabledKey = "achaiPetEnabled"

    private var statusItem: NSStatusItem!
    private var petController: PetWindowController!
    private var popoverController: QuickPopoverController!
    private let client = OwnwardClient()
    private var hotKey: GlobalHotKey?

    private var snapshot = OwnwardSnapshot()
    private var bellGate = PetBellGate()
    private var demoState: PetState? = nil
    private var currentSize: PetSize = PetSize.saved

    /// 跳转落地到 Ownward 主窗口（由 AppDelegate 注入）
    var onOpenRoute: ((String) -> Void)?
    /// 透传 SSE feed 原始帧给原生通知管理器（由 AppDelegate 注入）
    var onFeedData: ((Data) -> Void)?
    /// 开关变化通知（同步更新 Ownward 顶栏菜单勾选状态）
    var onEnabledChanged: ((Bool) -> Void)?
    /// 点击菜单栏更新提示时的回调（由 AppDelegate 注入）
    var onCheckUpdate: (() -> Void)?
    /// 打开「连接与服务器」配置面板（由 AppDelegate 注入）
    var onOpenConnectionSettings: (() -> Void)?
    private var availableUpdateLabel: String?

    private(set) var isPetEnabled: Bool {
        get {
            if UserDefaults.standard.object(forKey: Self.enabledKey) == nil { return true }
            return UserDefaults.standard.bool(forKey: Self.enabledKey)
        }
        set {
            UserDefaults.standard.set(newValue, forKey: Self.enabledKey)
        }
    }

    private var activeState: PetState {
        demoState ?? snapshot.derivedState
    }

    func start() {
        let renderer = PetRendererFactory.make()
        petController = PetWindowController(renderer: renderer, size: currentSize)
        popoverController = QuickPopoverController()

        petController.petView.onSingleClick = { [weak self] in
            self?.togglePopover()
        }
        petController.petView.onContextMenu = { [weak self] event in
            self?.showContextMenu(with: event)
        }

        popoverController.onOpenPath = { [weak self] path in
            self?.onOpenRoute?(path)
        }
        popoverController.onSendAssistant = { [weak self] text, done in
            self?.client.sendToAssistant(text, completion: done)
        }
        popoverController.onCycleDemo = { [weak self] in
            self?.cycleDemoState()
        }

        setupStatusItem()
        // 全局老板键：⌥⌘P
        hotKey = GlobalHotKey(keyCode: UInt32(kVK_ANSI_P), modifiers: UInt32(optionKey | cmdKey)) { [weak self] in
            self?.togglePetEnabled()
        }

        client.onSnapshot = { [weak self] snap, ring in
            guard let self else { return }
            self.snapshot = snap
            self.syncUI()
            if ring && self.bellGate.admit(visible: self.petController.isPetVisible, demo: self.demoState != nil,
                                           now: ProcessInfo.processInfo.systemUptime) {
                self.petController.petView.playBell()
            }
        }
        client.onFeedData = { [weak self] data in
            self?.onFeedData?(data)
        }
        client.onAuthFailure = { code in
            MainActor.assumeIsolated {
                ConnectionManager.shared.reportAuthFailure(statusCode: code)
            }
        }
        client.start()

        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(handleWillSleep),
            name: NSWorkspace.willSleepNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleNetworkRecovered),
            name: ConnectionManager.networkRecovered,
            object: nil
        )

        if isPetEnabled {
            petController.showPet()
        }
        syncUI()
    }

    func setNativeNotifyReady(_ ready: Bool) {
        client.setNativeNotifyReady(ready)
    }

    func reconnectForConnectionChange() {
        bellGate = PetBellGate()
        client.reconnectForConnectionChange()
        syncUI()
    }

    func refreshConnectionMenu() {
        statusItem?.menu = buildMenu()
    }

    @objc private func handleWillSleep() {
        client.pauseForSleep()
    }

    @objc private func handleNetworkRecovered() {
        client.resumeAfterRecovery()
    }

    func stop() {
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        NotificationCenter.default.removeObserver(self)
        client.stop()
        petController?.hidePet()
    }

    @objc func togglePetEnabled() {
        setPetEnabled(!isPetEnabled)
    }

    func setPetEnabled(_ enabled: Bool) {
        isPetEnabled = enabled
        if enabled {
            petController.showPet()
        } else {
            popoverController.close()
            petController.hidePet()
        }
        onEnabledChanged?(enabled)
        syncUI()
    }

    // MARK: - 独立菜单栏按钮

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        updateStatusBarButton()
        statusItem.menu = buildMenu()
    }

    private func isDarkMenuBar() -> Bool {
        let appearance = statusItem?.button?.effectiveAppearance ?? NSApp.effectiveAppearance
        return appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    }

    private func updateStatusBarButton() {
        guard let btn = statusItem?.button else { return }
        let s = activeState
        let isDemo = demoState != nil
        let effectiveConnected = isDemo ? true : snapshot.connected
        btn.image = AchaiMenuIcon.image(for: s, connected: effectiveConnected, darkMenuBar: isDarkMenuBar())
        btn.imagePosition = .imageLeading

        // 仅在等你拍板 / 出错 / 在跑时附带精简数字，保持菜单栏克制干净
        let badge = snapshot.badgeText(for: s, demo: isDemo)
        btn.title = (s == .waiting || s == .failed || s == .running) ? (badge.map { " \($0)" } ?? "") : ""
        btn.toolTip = "Ownward 阿柴 · \(snapshot.hoverSummary(for: s, demo: isDemo))"
    }

    func setAvailableUpdateLabel(_ label: String?) {
        guard availableUpdateLabel != label else { return }
        availableUpdateLabel = label
        statusItem?.menu = buildMenu()
    }

    private func buildMenu() -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false

        let statusLine = NSMenuItem(title: snapshot.hoverSummary(for: activeState, demo: demoState != nil), action: nil, keyEquivalent: "")
        statusLine.isEnabled = false
        menu.addItem(statusLine)

        let cm = ConnectionManager.shared
        let savedCount = cm.profiles.count
        let connTitle: String
        if cm.isRemote {
            connTitle = savedCount > 1 ? "远程主机：\(cm.serverLabel)（已保存 \(savedCount) 台）" : "远程主机：\(cm.serverLabel)"
        } else {
            connTitle = savedCount > 0 ? "连接模式：本机（已保存 \(savedCount) 台远程）" : "连接模式：本机"
        }
        let connLine = NSMenuItem(title: connTitle, action: nil, keyEquivalent: "")
        connLine.isEnabled = false
        menu.addItem(connLine)

        if snapshot.authFailed || snapshot.rateLimited {
            let reauthItem = NSMenuItem(title: "重新验证远程令牌…", action: #selector(openConnectionSettings), keyEquivalent: "")
            reauthItem.target = self
            menu.addItem(reauthItem)
        }
        if let label = availableUpdateLabel {
            let upItem = NSMenuItem(title: "\(label)…", action: #selector(triggerUpdate), keyEquivalent: "")
            upItem.target = self
            menu.addItem(upItem)
        }
        menu.addItem(.separator())

        let toggleItem = NSMenuItem(
            title: isPetEnabled ? "隐藏桌面阿柴（⌥⌘P）" : "显示桌面阿柴（⌥⌘P）",
            action: #selector(togglePetEnabled),
            keyEquivalent: ""
        )
        toggleItem.target = self
        menu.addItem(toggleItem)

        let popoverItem = NSMenuItem(title: "打开阿柴快捷面板", action: #selector(togglePopover), keyEquivalent: "")
        popoverItem.target = self
        menu.addItem(popoverItem)

        let openHome = NSMenuItem(title: "打开 Ownward 工作台", action: #selector(openWorkbench), keyEquivalent: "")
        openHome.target = self
        menu.addItem(openHome)

        let openAssistant = NSMenuItem(title: "打开主助手对话", action: #selector(openAssistantRoute), keyEquivalent: "")
        openAssistant.target = self
        menu.addItem(openAssistant)

        let canRemote = cm.canConnectRemote
        let connSettings = NSMenuItem(
            title: canRemote ? "连接与服务器…" : "连接与服务器（需先完成本机安装）",
            action: canRemote ? #selector(openConnectionSettings) : nil,
            keyEquivalent: ""
        )
        connSettings.target = self
        connSettings.isEnabled = canRemote
        menu.addItem(connSettings)

        let localNotifyItem = NSMenuItem(title: "在此 Mac 接收系统通知", action: #selector(toggleLocalNotifications), keyEquivalent: "")
        localNotifyItem.target = self
        localNotifyItem.state = cm.localNotificationsEnabled ? .on : .off
        menu.addItem(localNotifyItem)

        menu.addItem(.separator())

        let sizeMenu = NSMenu()
        for sz in PetSize.allCases {
            let item = NSMenuItem(title: sz.label, action: #selector(selectSize(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = sz.rawValue
            item.state = (sz == currentSize) ? .on : .off
            sizeMenu.addItem(item)
        }
        let sizeRoot = NSMenuItem(title: "阿柴尺寸", action: nil, keyEquivalent: "")
        sizeRoot.submenu = sizeMenu
        menu.addItem(sizeRoot)

        let demoMenu = NSMenu()
        let liveItem = NSMenuItem(title: "实时联动 Ownward（默认）", action: #selector(selectLiveMode), keyEquivalent: "")
        liveItem.target = self
        liveItem.state = (demoState == nil) ? .on : .off
        demoMenu.addItem(liveItem)
        demoMenu.addItem(.separator())

        let demoLabels: [(PetState, String)] = [
            (.idle, "演示：空闲（idle · 呼吸眨眼）"),
            (.running, "演示：在跑（running · 低头扫视）"),
            (.waiting, "演示：等你拍板（waiting · 按铃等你）"),
            (.review, "演示：有结果未读（review · 按铃提醒）"),
            (.failed, "演示：出错（failed · 垂耳轻摇）")
        ]
        for (st, title) in demoLabels {
            let item = NSMenuItem(title: title, action: #selector(selectDemoState(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = st.rawValue
            item.state = (demoState == st) ? .on : .off
            demoMenu.addItem(item)
        }
        let demoRoot = NSMenuItem(title: demoState == nil ? "状态模拟（当前：实时）" : "状态模拟（演示：\(demoState!.title)）", action: nil, keyEquivalent: "")
        demoRoot.submenu = demoMenu
        menu.addItem(demoRoot)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "退出 Ownward", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
        menu.addItem(quitItem)

        return menu
    }

    private func showContextMenu(with event: NSEvent) {
        popoverController.close()
        NSMenu.popUpContextMenu(buildMenu(), with: event, for: petController.petView)
    }

    // MARK: - 同步与动作

    private func syncUI() {
        let s = activeState
        let isDemo = demoState != nil
        petController.petView.state = s
        petController.petView.connected = isDemo ? true : snapshot.connected
        petController.petView.badgeText = snapshot.badgeText(for: s, demo: isDemo)
        petController.petView.hoverText = snapshot.hoverSummary(for: s, demo: isDemo)
        petController.petView.refreshHoverTooltipIfVisible()

        updateStatusBarButton()
        statusItem.menu = buildMenu()

        if popoverController.isVisible {
            popoverController.update(snapshot: snapshot, activeState: s, demoState: demoState)
        }
    }

    @objc private func togglePopover() {
        if !isPetEnabled { setPetEnabled(true) }
        guard let frame = petController.window?.frame else { return }
        popoverController.toggle(anchoredTo: frame, snapshot: snapshot, activeState: activeState, demoState: demoState)
    }

    @objc private func selectSize(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String, let sz = PetSize(rawValue: raw) else { return }
        currentSize = sz
        petController.setPetSize(sz)
        statusItem.menu = buildMenu()
    }

    @objc private func selectLiveMode() {
        showDemo(nil)
    }

    @objc private func selectDemoState(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String, let st = PetState(rawValue: raw) else { return }
        showDemo(st)
    }

    private func cycleDemoState() {
        let order: [PetState?] = [nil, .idle, .running, .waiting, .review, .failed]
        let idx = order.firstIndex(where: { $0 == demoState }) ?? 0
        showDemo(order[(idx + 1) % order.count])
    }

    private func showDemo(_ state: PetState?) {
        demoState = state
        syncUI()
        petController.petView.previewAction(state)
    }

    @objc private func openWorkbench() {
        onOpenRoute?("/?tab=work")
    }

    @objc private func openAssistantRoute() {
        onOpenRoute?("/?tab=work&item=assistant")
    }

    @objc private func triggerUpdate() {
        onCheckUpdate?()
    }

    @objc private func openConnectionSettings() {
        onOpenConnectionSettings?()
    }

    @objc private func toggleLocalNotifications() {
        let cm = ConnectionManager.shared
        cm.localNotificationsEnabled = !cm.localNotificationsEnabled
    }
}
