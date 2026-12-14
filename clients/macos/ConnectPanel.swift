import Cocoa

// MARK: - 原生多设备连接与切换面板（纯 AppKit，零外部依赖）

private final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

private final class TaggedButton: NSButton {
    var profileId: String = ""
}

@MainActor
final class ConnectPanelController: NSWindowController, NSWindowDelegate, NSTextFieldDelegate {
    static let shared = ConnectPanelController()

    private enum ViewMode: Equatable {
        case list
        case add
        case edit(String)
    }

    private var viewMode: ViewMode = .list
    private var isBusy = false
    private var switchingProfileId: String?

    private let panelSize = NSSize(width: 520, height: 472)
    private let rootView = NSView()

    // 列表视图
    private let listContainer = NSView()
    private let listTitleLabel = NSTextField(labelWithString: "连接与服务器")
    private let currentStatusLabel = NSTextField(labelWithString: "")
    private let addButton = NSButton(title: "+ 添加设备", target: nil, action: nil)
    private let listScrollView = NSScrollView()
    private let listDocView = FlippedView()
    private let listErrorLabel = NSTextField(wrappingLabelWithString: "")
    private let notifyCheckbox = NSButton(checkboxWithTitle: "在此 Mac 上接收系统通知", target: nil, action: nil)
    private let listSpinner = NSProgressIndicator()
    private let closeButton = NSButton(title: "关闭", target: nil, action: nil)

    // 新增 / 编辑视图
    private let editorContainer = NSView()
    private let backButton = NSButton(title: "‹ 返回列表", target: nil, action: nil)
    private let editorTitleLabel = NSTextField(labelWithString: "添加远程设备")
    private let urlField = NSTextField()
    private let tokenField = NSSecureTextField()
    private let tokenHintLabel = NSTextField(labelWithString: "")
    private let labelField = NSTextField()
    private let editorErrorLabel = NSTextField(wrappingLabelWithString: "")
    private let editorSpinner = NSProgressIndicator()
    private let clearCredsButton = NSButton(title: "清除令牌", target: nil, action: nil)
    private let editorCancelButton = NSButton(title: "取消", target: nil, action: nil)
    private let editorSecondaryButton = NSButton(title: "仅保存", target: nil, action: nil)
    private let editorPrimaryButton = NSButton(title: "验证并连接", target: nil, action: nil)

    init() {
        let frame = NSRect(origin: .zero, size: panelSize)
        let win = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        win.title = "连接与服务器"
        win.isReleasedWhenClosed = false
        win.center()
        super.init(window: win)
        win.delegate = self

        rootView.frame = frame
        win.contentView = rootView
        buildListUI()
        buildEditorUI()
        showListView(clearError: true)
    }

    required init?(coder: NSCoder) { fatalError("不用 storyboard") }

    // MARK: - 外部入口

    func presentSettings(
        initialError: String? = nil,
        forceRemoteTab: Bool = false,
        openAddForm: Bool = false,
        editingProfileId: String? = nil
    ) {
        let cm = ConnectionManager.shared
        if let editId = editingProfileId, cm.profile(id: editId) != nil {
            openEditor(mode: .edit(editId), initialError: initialError)
        } else if openAddForm && cm.canConnectRemote {
            openEditor(mode: .add, initialError: initialError)
        } else if forceRemoteTab && cm.canConnectRemote {
            if let active = cm.activeProfile, cm.authState != .ok {
                openEditor(mode: .edit(active.id), initialError: initialError)
            } else if cm.profiles.isEmpty {
                openEditor(mode: .add, initialError: initialError)
            } else {
                showListView(clearError: false)
                showListError(initialError ?? authErrorText())
            }
        } else {
            showListView(clearError: false)
            showListError(initialError ?? authErrorText())
        }

        window?.title = "连接与服务器"
        window?.center()
        showWindow(nil)
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    func refreshLocalInstallGate() {
        guard window?.isVisible == true else { return }
        refreshFromManager()
    }

    func refreshFromManager() {
        guard window?.isVisible == true else { return }
        if viewMode == .list {
            reloadListContent()
        } else {
            updateEditorState()
        }
    }

    private func authErrorText() -> String? {
        switch ConnectionManager.shared.authState {
        case .ok: return nil
        case .expired(let msg), .rateLimited(let msg): return msg
        }
    }

    // MARK: - 构建列表视图

    private func buildListUI() {
        let w = panelSize.width
        let h = panelSize.height
        let pad: CGFloat = 22
        listContainer.frame = NSRect(origin: .zero, size: panelSize)

        listTitleLabel.font = NSFont.systemFont(ofSize: 17, weight: .semibold)
        listTitleLabel.frame = NSRect(x: pad, y: h - 40, width: 240, height: 22)
        listContainer.addSubview(listTitleLabel)

        addButton.bezelStyle = .rounded
        addButton.controlSize = .regular
        addButton.target = self
        addButton.action = #selector(addDeviceTapped)
        addButton.frame = NSRect(x: w - pad - 102, y: h - 42, width: 102, height: 26)
        listContainer.addSubview(addButton)

        currentStatusLabel.font = NSFont.systemFont(ofSize: 11.5)
        currentStatusLabel.textColor = .secondaryLabelColor
        currentStatusLabel.lineBreakMode = .byTruncatingTail
        currentStatusLabel.frame = NSRect(x: pad, y: h - 62, width: w - pad * 2, height: 16)
        listContainer.addSubview(currentStatusLabel)

        listScrollView.frame = NSRect(x: pad, y: 108, width: w - pad * 2, height: h - 180)
        listScrollView.hasVerticalScroller = true
        listScrollView.autohidesScrollers = true
        listScrollView.drawsBackground = false
        listScrollView.borderType = .noBorder
        listDocView.frame = NSRect(x: 0, y: 0, width: w - pad * 2, height: h - 180)
        listScrollView.documentView = listDocView
        listContainer.addSubview(listScrollView)

        listErrorLabel.font = NSFont.systemFont(ofSize: 11.5)
        listErrorLabel.textColor = .systemRed
        listErrorLabel.isSelectable = true
        listErrorLabel.frame = NSRect(x: pad, y: 74, width: w - pad * 2, height: 30)
        listErrorLabel.isHidden = true
        listContainer.addSubview(listErrorLabel)

        notifyCheckbox.font = NSFont.systemFont(ofSize: 12)
        notifyCheckbox.target = self
        notifyCheckbox.action = #selector(toggleNotifyCheckbox)
        notifyCheckbox.frame = NSRect(x: pad, y: 48, width: 240, height: 18)
        listContainer.addSubview(notifyCheckbox)

        let div = NSBox(frame: NSRect(x: pad, y: 40, width: w - pad * 2, height: 1))
        div.boxType = .separator
        listContainer.addSubview(div)

        listSpinner.style = .spinning
        listSpinner.controlSize = .small
        listSpinner.isDisplayedWhenStopped = false
        listSpinner.frame = NSRect(x: w - pad - 108, y: 14, width: 16, height: 16)
        listContainer.addSubview(listSpinner)

        closeButton.bezelStyle = .rounded
        closeButton.keyEquivalent = "\u{1b}"
        closeButton.target = self
        closeButton.action = #selector(closeTapped)
        closeButton.frame = NSRect(x: w - pad - 82, y: 10, width: 82, height: 26)
        listContainer.addSubview(closeButton)

        rootView.addSubview(listContainer)
    }

    // MARK: - 构建新增 / 编辑视图

    private func buildEditorUI() {
        let w = panelSize.width
        let h = panelSize.height
        let pad: CGFloat = 24
        let fw = w - pad * 2
        editorContainer.frame = NSRect(origin: .zero, size: panelSize)
        editorContainer.isHidden = true

        backButton.bezelStyle = .rounded
        backButton.controlSize = .small
        backButton.target = self
        backButton.action = #selector(backToListTapped)
        backButton.frame = NSRect(x: pad, y: h - 42, width: 82, height: 22)
        editorContainer.addSubview(backButton)

        editorTitleLabel.font = NSFont.systemFont(ofSize: 16, weight: .semibold)
        editorTitleLabel.frame = NSRect(x: pad + 92, y: h - 42, width: fw - 92, height: 22)
        editorContainer.addSubview(editorTitleLabel)

        let divTop = NSBox(frame: NSRect(x: pad, y: h - 54, width: fw, height: 1))
        divTop.boxType = .separator
        editorContainer.addSubview(divTop)

        let urlLbl = NSTextField(labelWithString: "服务器地址")
        urlLbl.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        urlLbl.frame = NSRect(x: pad, y: h - 84, width: fw, height: 16)
        editorContainer.addSubview(urlLbl)

        urlField.placeholderString = "https://ownward.example.ts.net 或 http://192.168.1.10:4517"
        urlField.font = NSFont.monospacedSystemFont(ofSize: 12.5, weight: .regular)
        urlField.delegate = self
        urlField.frame = NSRect(x: pad, y: h - 114, width: fw, height: 24)
        editorContainer.addSubview(urlField)

        let tokLbl = NSTextField(labelWithString: "访问令牌")
        tokLbl.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        tokLbl.frame = NSRect(x: pad, y: h - 144, width: 90, height: 16)
        editorContainer.addSubview(tokLbl)

        tokenHintLabel.font = NSFont.systemFont(ofSize: 11)
        tokenHintLabel.textColor = .secondaryLabelColor
        tokenHintLabel.alignment = .right
        tokenHintLabel.frame = NSRect(x: pad + 94, y: h - 144, width: fw - 94, height: 16)
        editorContainer.addSubview(tokenHintLabel)

        tokenField.placeholderString = "主机 data/secrets/api-token.txt 中的访问令牌"
        tokenField.font = NSFont.monospacedSystemFont(ofSize: 12.5, weight: .regular)
        tokenField.delegate = self
        tokenField.frame = NSRect(x: pad, y: h - 174, width: fw, height: 24)
        editorContainer.addSubview(tokenField)

        let nameLbl = NSTextField(labelWithString: "设备名称 / 备注（可选）")
        nameLbl.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        nameLbl.frame = NSRect(x: pad, y: h - 204, width: fw, height: 16)
        editorContainer.addSubview(nameLbl)

        labelField.placeholderString = "留空则自动使用主机名（例如 Mac Studio）"
        labelField.font = NSFont.systemFont(ofSize: 12.5)
        labelField.delegate = self
        labelField.frame = NSRect(x: pad, y: h - 234, width: fw, height: 24)
        editorContainer.addSubview(labelField)

        let tipLbl = NSTextField(wrappingLabelWithString: "同时仅连接一台设备：切到远程设备后会自动停止本机后台服务（保留数据，切回本机时自动拉起）；公网 / Tailscale IP 请使用 HTTPS。")
        tipLbl.font = NSFont.systemFont(ofSize: 11.5)
        tipLbl.textColor = .tertiaryLabelColor
        tipLbl.frame = NSRect(x: pad, y: h - 290, width: fw, height: 42)
        editorContainer.addSubview(tipLbl)

        editorErrorLabel.font = NSFont.systemFont(ofSize: 11.5)
        editorErrorLabel.textColor = .systemRed
        editorErrorLabel.isSelectable = true
        editorErrorLabel.frame = NSRect(x: pad, y: 52, width: fw, height: 50)
        editorErrorLabel.isHidden = true
        editorContainer.addSubview(editorErrorLabel)

        let div = NSBox(frame: NSRect(x: pad, y: 44, width: fw, height: 1))
        div.boxType = .separator
        editorContainer.addSubview(div)

        clearCredsButton.bezelStyle = .rounded
        clearCredsButton.target = self
        clearCredsButton.action = #selector(clearCredentialsTapped)
        clearCredsButton.frame = NSRect(x: pad, y: 12, width: 84, height: 26)
        editorContainer.addSubview(clearCredsButton)

        editorSpinner.style = .spinning
        editorSpinner.controlSize = .small
        editorSpinner.isDisplayedWhenStopped = false
        editorSpinner.frame = NSRect(x: pad + 92, y: 17, width: 16, height: 16)
        editorContainer.addSubview(editorSpinner)

        editorCancelButton.bezelStyle = .rounded
        editorCancelButton.keyEquivalent = "\u{1b}"
        editorCancelButton.target = self
        editorCancelButton.action = #selector(backToListTapped)
        editorCancelButton.frame = NSRect(x: w - pad - 266, y: 12, width: 66, height: 26)
        editorContainer.addSubview(editorCancelButton)

        editorSecondaryButton.bezelStyle = .rounded
        editorSecondaryButton.target = self
        editorSecondaryButton.action = #selector(editorSecondaryTapped)
        editorSecondaryButton.frame = NSRect(x: w - pad - 194, y: 12, width: 76, height: 26)
        editorContainer.addSubview(editorSecondaryButton)

        editorPrimaryButton.bezelStyle = .rounded
        editorPrimaryButton.keyEquivalent = "\r"
        editorPrimaryButton.target = self
        editorPrimaryButton.action = #selector(editorPrimaryTapped)
        editorPrimaryButton.frame = NSRect(x: w - pad - 112, y: 12, width: 112, height: 26)
        editorContainer.addSubview(editorPrimaryButton)

        rootView.addSubview(editorContainer)
    }

    // MARK: - 视图切换与刷新

    private func showListView(clearError: Bool) {
        viewMode = .list
        listContainer.isHidden = false
        editorContainer.isHidden = true
        if clearError { showListError(nil) }
        reloadListContent()
    }

    private func openEditor(mode: ViewMode, initialError: String? = nil) {
        viewMode = mode
        listContainer.isHidden = true
        editorContainer.isHidden = false
        let cm = ConnectionManager.shared

        switch mode {
        case .add:
            editorTitleLabel.stringValue = "添加远程设备"
            urlField.stringValue = ""
            tokenField.stringValue = ""
            labelField.stringValue = ""
            tokenHintLabel.stringValue = "存于本机钥匙串"
        case .edit(let id):
            let profile = cm.profile(id: id)
            editorTitleLabel.stringValue = "编辑设备 · \(profile?.displayLabel ?? "")"
            urlField.stringValue = profile?.urlString ?? ""
            labelField.stringValue = profile?.name ?? ""
            tokenField.stringValue = ""
            let hasSaved = profile.flatMap { cm.savedToken(for: $0.id) } != nil
            tokenHintLabel.stringValue = hasSaved ? "钥匙串已保存（留空则沿用）" : "存于本机钥匙串"
        case .list:
            break
        }

        showEditorError(initialError)
        updateEditorState()
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.window?.makeFirstResponder(self.urlField.stringValue.isEmpty ? self.urlField : self.tokenField)
        }
    }

    private func reloadListContent() {
        let cm = ConnectionManager.shared
        let allowRemote = cm.canConnectRemote

        if cm.isRemote {
            currentStatusLabel.stringValue = "当前：远程设备 · \(cm.serverLabel)（\(cm.baseURL.absoluteString)）"
        } else {
            currentStatusLabel.stringValue = "当前：本机模式（\(cm.localBaseURL.absoluteString)）"
        }

        addButton.isEnabled = allowRemote && !isBusy
        addButton.toolTip = allowRemote ? "添加一台新的远程 Ownward 设备" : "请先完成本机 Ownward 安装后再添加远程设备"
        notifyCheckbox.state = cm.localNotificationsEnabled ? .on : .off
        closeButton.isEnabled = !isBusy

        listDocView.subviews.forEach { $0.removeFromSuperview() }
        let width = listScrollView.contentSize.width > 0 ? listScrollView.contentSize.width : (panelSize.width - 44)
        var y: CGFloat = 4

        // 1. 本机模式卡片
        let localCard = makeLocalCard(width: width, isActive: cm.isLocal, allowRemote: allowRemote)
        localCard.frame.origin = NSPoint(x: 0, y: y)
        listDocView.addSubview(localCard)
        y += localCard.frame.height + 14

        // 2. 已保存的远程设备分组头
        let secHeader = NSTextField(labelWithString: "已保存的远程设备（\(cm.profiles.count)）")
        secHeader.font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
        secHeader.textColor = .secondaryLabelColor
        secHeader.frame = NSRect(x: 2, y: y, width: width - 4, height: 16)
        listDocView.addSubview(secHeader)
        y += 22

        if cm.profiles.isEmpty {
            let emptyBox = makeCardBox(width: width, height: 54, highlighted: false)
            let msg = allowRemote
                ? "暂无已保存的远程设备，点击右上角「+ 添加设备」接入其他 Mac 或服务器。"
                : "请先完成本机 Ownward 安装并启动，完成后即可添加和切换远程设备。"
            let emptyLbl = NSTextField(wrappingLabelWithString: msg)
            emptyLbl.font = NSFont.systemFont(ofSize: 12)
            emptyLbl.textColor = .secondaryLabelColor
            emptyLbl.frame = NSRect(x: 12, y: 10, width: width - 24, height: 34)
            emptyBox.addSubview(emptyLbl)
            emptyBox.frame.origin = NSPoint(x: 0, y: y)
            listDocView.addSubview(emptyBox)
            y += emptyBox.frame.height + 8
        } else {
            for profile in cm.profiles {
                let isActive = cm.isRemote && cm.activeProfile?.id == profile.id
                let hasToken = cm.savedToken(for: profile.id) != nil
                let card = makeProfileCard(
                    profile: profile,
                    width: width,
                    isActive: isActive,
                    hasToken: hasToken,
                    allowRemote: allowRemote
                )
                card.frame.origin = NSPoint(x: 0, y: y)
                listDocView.addSubview(card)
                y += card.frame.height + 8
            }
        }

        listDocView.frame = NSRect(x: 0, y: 0, width: width, height: max(y + 4, listScrollView.frame.height))
    }

    private func makeCardBox(width: CGFloat, height: CGFloat, highlighted: Bool) -> FlippedView {
        let card = FlippedView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        card.wantsLayer = true
        card.layer?.cornerRadius = 9
        card.layer?.borderWidth = highlighted ? 1.2 : 1
        card.layer?.borderColor = (highlighted ? NSColor.controlAccentColor.withAlphaComponent(0.65) : NSColor.separatorColor).cgColor
        card.layer?.backgroundColor = (highlighted ? NSColor.controlAccentColor.withAlphaComponent(0.07) : NSColor.controlBackgroundColor).cgColor
        return card
    }

    private func makeLocalCard(width: CGFloat, isActive: Bool, allowRemote: Bool) -> NSView {
        let card = makeCardBox(width: width, height: 60, highlighted: isActive)

        let dot = NSView(frame: NSRect(x: 12, y: 18, width: 8, height: 8))
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 4
        dot.layer?.backgroundColor = (isActive ? NSColor.systemGreen : NSColor.tertiaryLabelColor).cgColor
        card.addSubview(dot)

        let title = NSTextField(labelWithString: isActive ? "本机模式 · 当前连接" : "本机模式")
        title.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        title.textColor = isActive ? .labelColor : .secondaryLabelColor
        title.frame = NSRect(x: 28, y: 11, width: width - 120, height: 18)
        card.addSubview(title)

        let subText = allowRemote
            ? "\(ConnectionManager.shared.localBaseURL.absoluteString) · 切回本机时自动恢复后台服务"
            : "\(ConnectionManager.shared.localBaseURL.absoluteString) · 需先完成本机安装"
        let sub = NSTextField(labelWithString: subText)
        sub.font = NSFont.systemFont(ofSize: 11.5)
        sub.textColor = .secondaryLabelColor
        sub.lineBreakMode = .byTruncatingTail
        sub.frame = NSRect(x: 28, y: 32, width: width - 120, height: 16)
        card.addSubview(sub)

        if !isActive {
            let btn = NSButton(title: "切换本机", target: self, action: #selector(switchToLocalTapped))
            btn.bezelStyle = .rounded
            btn.controlSize = .small
            btn.isEnabled = !isBusy
            btn.frame = NSRect(x: width - 84, y: 18, width: 72, height: 24)
            card.addSubview(btn)
        }
        return card
    }

    private func makeProfileCard(
        profile: ServerProfile,
        width: CGFloat,
        isActive: Bool,
        hasToken: Bool,
        allowRemote: Bool
    ) -> NSView {
        let cm = ConnectionManager.shared
        let hasAuthErr = isActive && cm.authState != .ok
        let isSwitchingThis = isBusy && switchingProfileId == profile.id
        let card = makeCardBox(width: width, height: 68, highlighted: isActive)

        let dot = NSView(frame: NSRect(x: 12, y: 19, width: 8, height: 8))
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 4
        if isActive {
            dot.layer?.backgroundColor = (hasAuthErr ? NSColor.systemOrange : NSColor.systemGreen).cgColor
        } else {
            dot.layer?.backgroundColor = NSColor.tertiaryLabelColor.withAlphaComponent(0.5).cgColor
        }
        card.addSubview(dot)

        let rightControlsWidth: CGFloat = isActive && !hasAuthErr ? 116 : 180
        let textWidth = max(120, width - 36 - rightControlsWidth)

        let badge = isActive ? (hasAuthErr ? " · 需重新验证" : " · 当前连接") : ""
        let title = NSTextField(labelWithString: "\(profile.displayLabel)\(badge)")
        title.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        title.textColor = hasAuthErr ? .systemOrange : .labelColor
        title.lineBreakMode = .byTruncatingTail
        title.frame = NSRect(x: 28, y: 10, width: textWidth, height: 18)
        card.addSubview(title)

        let urlLbl = NSTextField(labelWithString: profile.urlString)
        urlLbl.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        urlLbl.textColor = .secondaryLabelColor
        urlLbl.lineBreakMode = .byTruncatingMiddle
        urlLbl.frame = NSRect(x: 28, y: 30, width: textWidth, height: 15)
        card.addSubview(urlLbl)

        var metaParts: [String] = []
        if let ts = profile.lastConnectedAt {
            metaParts.append("最近连接：\(Self.formatRelativeTime(ts))")
        }
        metaParts.append(hasToken ? "已保存令牌" : "未保存令牌")
        let meta = NSTextField(labelWithString: metaParts.joined(separator: " · "))
        meta.font = NSFont.systemFont(ofSize: 10.5)
        meta.textColor = .tertiaryLabelColor
        meta.lineBreakMode = .byTruncatingTail
        meta.frame = NSRect(x: 28, y: 47, width: textWidth, height: 14)
        card.addSubview(meta)

        var rx = width - 10
        let delBtn = TaggedButton(title: "删除", target: self, action: #selector(deleteProfileTapped(_:)))
        delBtn.profileId = profile.id
        delBtn.bezelStyle = .rounded
        delBtn.controlSize = .small
        delBtn.isEnabled = !isBusy
        rx -= 48
        delBtn.frame = NSRect(x: rx, y: 22, width: 48, height: 24)
        card.addSubview(delBtn)

        let editBtn = TaggedButton(title: "编辑", target: self, action: #selector(editProfileTapped(_:)))
        editBtn.profileId = profile.id
        editBtn.bezelStyle = .rounded
        editBtn.controlSize = .small
        editBtn.isEnabled = !isBusy
        rx -= 54
        editBtn.frame = NSRect(x: rx, y: 22, width: 48, height: 24)
        card.addSubview(editBtn)

        if !isActive || hasAuthErr {
            let titleText = isSwitchingThis ? "连接中" : (hasAuthErr ? "重连" : "切换")
            let connectBtn = TaggedButton(title: titleText, target: self, action: #selector(switchProfileTapped(_:)))
            connectBtn.profileId = profile.id
            connectBtn.bezelStyle = .rounded
            connectBtn.controlSize = .small
            connectBtn.isEnabled = !isBusy && allowRemote
            rx -= 62
            connectBtn.frame = NSRect(x: rx, y: 22, width: 56, height: 24)
            card.addSubview(connectBtn)
        }

        return card
    }

    private func updateEditorState() {
        let cm = ConnectionManager.shared
        let allowRemote = cm.canConnectRemote

        switch viewMode {
        case .add:
            clearCredsButton.isHidden = true
            editorSecondaryButton.isHidden = true
            editorPrimaryButton.title = "验证并连接"
            editorPrimaryButton.isEnabled = !isBusy && allowRemote
            editorCancelButton.frame = NSRect(x: panelSize.width - 24 - 188, y: 12, width: 68, height: 26)
        case .edit(let id):
            let hasSaved = cm.savedToken(for: id) != nil
            let isActive = cm.isRemote && cm.activeProfile?.id == id
            clearCredsButton.isHidden = !hasSaved
            clearCredsButton.isEnabled = !isBusy
            if isActive {
                editorSecondaryButton.isHidden = true
                editorPrimaryButton.title = "保存"
                editorPrimaryButton.isEnabled = !isBusy
                editorCancelButton.frame = NSRect(x: panelSize.width - 24 - 188, y: 12, width: 68, height: 26)
            } else {
                editorSecondaryButton.isHidden = false
                editorSecondaryButton.isEnabled = !isBusy
                editorPrimaryButton.title = "保存并连接"
                editorPrimaryButton.isEnabled = !isBusy && allowRemote
                editorCancelButton.frame = NSRect(x: panelSize.width - 24 - 266, y: 12, width: 66, height: 26)
            }
        case .list:
            break
        }

        backButton.isEnabled = !isBusy
        editorCancelButton.isEnabled = !isBusy
        urlField.isEnabled = !isBusy
        tokenField.isEnabled = !isBusy
        labelField.isEnabled = !isBusy
    }

    private func showListError(_ message: String?) {
        listErrorLabel.stringValue = message ?? ""
        listErrorLabel.isHidden = (message?.isEmpty ?? true)
    }

    private func showEditorError(_ message: String?) {
        editorErrorLabel.stringValue = message ?? ""
        editorErrorLabel.isHidden = (message?.isEmpty ?? true)
    }

    private func setBusy(_ busy: Bool, switchingId: String? = nil) {
        isBusy = busy
        switchingProfileId = busy ? switchingId : nil
        if busy {
            if viewMode == .list { listSpinner.startAnimation(nil) }
            else { editorSpinner.startAnimation(nil) }
        } else {
            listSpinner.stopAnimation(nil)
            editorSpinner.stopAnimation(nil)
        }
        if viewMode == .list {
            reloadListContent()
        } else {
            updateEditorState()
        }
    }

    // MARK: - 列表动作

    @objc private func addDeviceTapped() {
        guard !isBusy, ConnectionManager.shared.canConnectRemote else { return }
        openEditor(mode: .add, initialError: nil)
    }

    @objc private func switchToLocalTapped() {
        guard !isBusy else { return }
        showListError(nil)
        ConnectionManager.shared.chooseLocalMode()
        reloadListContent()
    }

    @objc private func switchProfileTapped(_ sender: Any?) {
        guard !isBusy, let btn = sender as? TaggedButton, !btn.profileId.isEmpty else { return }
        let targetId = btn.profileId
        showListError(nil)
        setBusy(true, switchingId: targetId)

        ConnectionManager.shared.switchToProfile(id: targetId) { [weak self] result in
            guard let self else { return }
            self.setBusy(false)
            switch result {
            case .success:
                self.reloadListContent()
                self.window?.close()
            case .failure(let err):
                if err.isAuthOrRateLimit {
                    self.openEditor(mode: .edit(targetId), initialError: err.localizedDescription)
                } else {
                    self.showListError(err.localizedDescription)
                }
            }
        }
    }

    @objc private func editProfileTapped(_ sender: Any?) {
        guard !isBusy, let btn = sender as? TaggedButton, !btn.profileId.isEmpty else { return }
        openEditor(mode: .edit(btn.profileId), initialError: nil)
    }

    @objc private func deleteProfileTapped(_ sender: Any?) {
        guard !isBusy, let btn = sender as? TaggedButton, !btn.profileId.isEmpty else { return }
        let cm = ConnectionManager.shared
        guard let profile = cm.profile(id: btn.profileId) else { return }
        let isActive = cm.isRemote && cm.activeProfile?.id == profile.id

        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "删除设备「\(profile.displayLabel)」？"
        alert.informativeText = isActive
            ? "这是当前正在连接的远程设备。删除后将安全断开连接、清除本机钥匙串令牌与隔离缓存，并自动切回本机模式。"
            : "删除后将清除该设备保存在本机钥匙串中的访问令牌与隔离缓存，不影响当前正在连接的设备。"
        alert.addButton(withTitle: "删除")
        alert.addButton(withTitle: "取消")
        if let win = window {
            alert.beginSheetModal(for: win) { [weak self] response in
                MainActor.assumeIsolated {
                    guard response == .alertFirstButtonReturn else { return }
                    self?.performDelete(profileId: profile.id)
                }
            }
        } else if alert.runModal() == .alertFirstButtonReturn {
            performDelete(profileId: profile.id)
        }
    }

    private func performDelete(profileId: String) {
        setBusy(true)
        ConnectionManager.shared.deleteProfile(id: profileId) { [weak self] in
            guard let self else { return }
            self.setBusy(false)
            self.showListError(nil)
            self.reloadListContent()
        }
    }

    @objc private func toggleNotifyCheckbox() {
        ConnectionManager.shared.localNotificationsEnabled = (notifyCheckbox.state == .on)
    }

    @objc private func closeTapped() {
        guard !isBusy else { return }
        window?.close()
    }

    // MARK: - 编辑器动作

    @objc private func backToListTapped() {
        guard !isBusy else { return }
        showListView(clearError: true)
    }

    @objc private func clearCredentialsTapped() {
        guard !isBusy, case .edit(let id) = viewMode else { return }
        setBusy(true)
        ConnectionManager.shared.clearCredentials(for: id) { [weak self] in
            guard let self else { return }
            self.setBusy(false)
            self.tokenField.stringValue = ""
            self.tokenHintLabel.stringValue = "已清除，请重新输入"
            self.showEditorError("已清除该设备保存在本机的访问令牌与 Cookie。")
            self.updateEditorState()
        }
    }

    @objc private func editorSecondaryTapped() {
        guard !isBusy, case .edit(let id) = viewMode else { return }
        submitEdit(id: id, activateAfterSave: false)
    }

    @objc private func editorPrimaryTapped() {
        guard !isBusy else { return }
        switch viewMode {
        case .add:
            let rawURL = urlField.stringValue
            let token = tokenField.stringValue
            let label = labelField.stringValue
            showEditorError(nil)
            setBusy(true)
            ConnectionManager.shared.connectRemote(rawURL: rawURL, tokenInput: token, label: label) { [weak self] result in
                guard let self else { return }
                self.setBusy(false)
                switch result {
                case .success:
                    self.showListView(clearError: true)
                    self.window?.close()
                case .failure(let err):
                    self.showEditorError(err.localizedDescription)
                }
            }
        case .edit(let id):
            let cm = ConnectionManager.shared
            let isActive = cm.isRemote && cm.activeProfile?.id == id
            submitEdit(id: id, activateAfterSave: !isActive)
        case .list:
            break
        }
    }

    private func submitEdit(id: String, activateAfterSave: Bool) {
        let rawURL = urlField.stringValue
        let token = tokenField.stringValue
        let label = labelField.stringValue
        showEditorError(nil)
        setBusy(true)
        ConnectionManager.shared.updateProfile(
            id: id,
            rawURL: rawURL,
            tokenInput: token,
            name: label,
            activateAfterSave: activateAfterSave
        ) { [weak self] result in
            guard let self else { return }
            self.setBusy(false)
            switch result {
            case .success:
                self.showListView(clearError: true)
                if activateAfterSave {
                    self.window?.close()
                }
            case .failure(let err):
                self.showEditorError(err.localizedDescription)
            }
        }
    }

    private static func formatRelativeTime(_ ts: TimeInterval) -> String {
        let diff = Int(Date().timeIntervalSince1970 - ts)
        if diff < 60 { return "刚刚" }
        if diff < 3600 { return "\(diff / 60) 分钟前" }
        if diff < 86400 { return "\(diff / 3600) 小时前" }
        let df = DateFormatter()
        df.dateFormat = "MM-dd HH:mm"
        return df.string(from: Date(timeIntervalSince1970: ts))
    }
}
