import Cocoa

// MARK: - 原生远程主机连接与模式切换面板（纯 AppKit，零外部依赖）

@MainActor
final class ConnectPanelController: NSWindowController, NSWindowDelegate, NSTextFieldDelegate {
    static let shared = ConnectPanelController()

    private var isBusy = false

    private let rootView = NSView()
    private let formContainer = NSView()
    private let modeSegment = NSSegmentedControl(labels: ["本机模式", "连接远程主机"], trackingMode: .selectOne, target: nil, action: nil)
    private let currentStatusLabel = NSTextField(labelWithString: "")

    private let localInfoBox = NSView()
    private let localInfoLabel = NSTextField(wrappingLabelWithString: "")

    private let remoteFieldsBox = NSView()
    private let urlField = NSTextField()
    private let tokenField = NSSecureTextField()
    private let tokenHintLabel = NSTextField(labelWithString: "")
    private let labelField = NSTextField()
    private let notifyCheckbox = NSButton(checkboxWithTitle: "在此 Mac 上接收系统通知", target: nil, action: nil)

    private let errorLabel = NSTextField(wrappingLabelWithString: "")
    private let spinner = NSProgressIndicator()
    private let clearCredsButton = NSButton(title: "清除凭证", target: nil, action: nil)
    private let cancelButton = NSButton(title: "取消", target: nil, action: nil)
    private let primaryButton = NSButton(title: "验证并连接", target: nil, action: nil)

    init() {
        let frame = NSRect(x: 0, y: 0, width: 470, height: 404)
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

        rootView.frame = NSRect(origin: .zero, size: frame.size)
        win.contentView = rootView
        buildFormUI()
    }

    required init?(coder: NSCoder) { fatalError("不用 storyboard") }

    // MARK: - 入口

    func presentSettings(initialError: String? = nil, forceRemoteTab: Bool = false) {
        populateFormFromManager(forceRemoteTab: forceRemoteTab, initialError: initialError)
        window?.title = "连接与服务器"
        window?.center()
        showWindow(nil)
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    func refreshLocalInstallGate() {
        guard window?.isVisible == true else { return }
        updateFormVisibility()
    }

    // MARK: - 连接设置 / 远程配置表单

    private func buildFormUI() {
        let w: CGFloat = 470
        let h: CGFloat = 404
        let pad: CGFloat = 24
        formContainer.frame = NSRect(x: 0, y: 0, width: w, height: h)

        let title = NSTextField(labelWithString: "连接与服务器")
        title.font = NSFont.systemFont(ofSize: 17, weight: .semibold)
        title.frame = NSRect(x: pad, y: h - 42, width: 220, height: 22)
        formContainer.addSubview(title)

        currentStatusLabel.font = NSFont.systemFont(ofSize: 11.5)
        currentStatusLabel.textColor = .secondaryLabelColor
        currentStatusLabel.lineBreakMode = .byTruncatingTail
        currentStatusLabel.frame = NSRect(x: pad, y: h - 62, width: w - pad * 2, height: 16)
        formContainer.addSubview(currentStatusLabel)

        modeSegment.segmentStyle = .rounded
        modeSegment.target = self
        modeSegment.action = #selector(modeSegmentChanged)
        modeSegment.frame = NSRect(x: pad, y: h - 98, width: w - pad * 2, height: 26)
        formContainer.addSubview(modeSegment)

        // 本机模式说明区
        localInfoBox.frame = NSRect(x: pad, y: 108, width: w - pad * 2, height: 186)
        localInfoLabel.font = NSFont.systemFont(ofSize: 13)
        localInfoLabel.textColor = .secondaryLabelColor
        localInfoLabel.frame = NSRect(x: 0, y: 74, width: w - pad * 2, height: 98)
        localInfoBox.addSubview(localInfoLabel)
        formContainer.addSubview(localInfoBox)

        // 远程主机表单区
        remoteFieldsBox.frame = NSRect(x: pad, y: 96, width: w - pad * 2, height: 204)
        let fw = w - pad * 2

        let urlLbl = NSTextField(labelWithString: "服务器地址")
        urlLbl.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        urlLbl.frame = NSRect(x: 0, y: 182, width: fw, height: 16)
        remoteFieldsBox.addSubview(urlLbl)

        urlField.placeholderString = "https://ownward.example.ts.net 或 http://192.168.1.10:4517"
        urlField.font = NSFont.monospacedSystemFont(ofSize: 12.5, weight: .regular)
        urlField.delegate = self
        urlField.frame = NSRect(x: 0, y: 154, width: fw, height: 24)
        remoteFieldsBox.addSubview(urlField)

        let tokLbl = NSTextField(labelWithString: "访问令牌")
        tokLbl.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        tokLbl.frame = NSRect(x: 0, y: 128, width: 80, height: 16)
        remoteFieldsBox.addSubview(tokLbl)

        tokenHintLabel.font = NSFont.systemFont(ofSize: 11)
        tokenHintLabel.textColor = .secondaryLabelColor
        tokenHintLabel.alignment = .right
        tokenHintLabel.frame = NSRect(x: 84, y: 128, width: fw - 84, height: 16)
        remoteFieldsBox.addSubview(tokenHintLabel)

        tokenField.placeholderString = "主机 data/secrets/api-token.txt 中的访问令牌"
        tokenField.font = NSFont.monospacedSystemFont(ofSize: 12.5, weight: .regular)
        tokenField.delegate = self
        tokenField.frame = NSRect(x: 0, y: 100, width: fw, height: 24)
        remoteFieldsBox.addSubview(tokenField)

        let nameLbl = NSTextField(labelWithString: "主机备注（可选）")
        nameLbl.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        nameLbl.frame = NSRect(x: 0, y: 74, width: fw, height: 16)
        remoteFieldsBox.addSubview(nameLbl)

        labelField.placeholderString = "留空则自动使用主机名（例如 Mac Studio）"
        labelField.font = NSFont.systemFont(ofSize: 12.5)
        labelField.delegate = self
        labelField.frame = NSRect(x: 0, y: 46, width: fw, height: 24)
        remoteFieldsBox.addSubview(labelField)

        let tipLbl = NSTextField(wrappingLabelWithString: "切换到远程模式后将自动停止本机后台服务（保留数据，切回本机时自动拉起）；公网 / Tailscale IP 请使用 HTTPS。")
        tipLbl.font = NSFont.systemFont(ofSize: 11)
        tipLbl.textColor = .tertiaryLabelColor
        tipLbl.frame = NSRect(x: 0, y: 4, width: fw, height: 34)
        remoteFieldsBox.addSubview(tipLbl)

        formContainer.addSubview(remoteFieldsBox)

        // 通用开关 + 错误提示
        notifyCheckbox.font = NSFont.systemFont(ofSize: 12)
        notifyCheckbox.target = self
        notifyCheckbox.action = #selector(toggleNotifyCheckbox)
        notifyCheckbox.frame = NSRect(x: pad, y: 76, width: 220, height: 18)
        formContainer.addSubview(notifyCheckbox)

        errorLabel.font = NSFont.systemFont(ofSize: 11.5)
        errorLabel.textColor = .systemRed
        errorLabel.isSelectable = true
        errorLabel.frame = NSRect(x: pad, y: 44, width: w - pad * 2, height: 30)
        formContainer.addSubview(errorLabel)

        // 底部按钮行
        let div = NSBox(frame: NSRect(x: pad, y: 40, width: w - pad * 2, height: 1))
        div.boxType = .separator
        formContainer.addSubview(div)

        clearCredsButton.bezelStyle = .rounded
        clearCredsButton.target = self
        clearCredsButton.action = #selector(clearCredentials)
        clearCredsButton.frame = NSRect(x: pad, y: 10, width: 88, height: 26)
        formContainer.addSubview(clearCredsButton)

        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
        spinner.frame = NSRect(x: w - pad - 208, y: 15, width: 16, height: 16)
        formContainer.addSubview(spinner)

        cancelButton.bezelStyle = .rounded
        cancelButton.keyEquivalent = "\u{1b}"
        cancelButton.target = self
        cancelButton.action = #selector(cancelTapped)
        cancelButton.frame = NSRect(x: w - pad - 186, y: 10, width: 70, height: 26)
        formContainer.addSubview(cancelButton)

        primaryButton.bezelStyle = .rounded
        primaryButton.keyEquivalent = "\r"
        primaryButton.target = self
        primaryButton.action = #selector(primaryTapped)
        primaryButton.frame = NSRect(x: w - pad - 108, y: 10, width: 108, height: 26)
        formContainer.addSubview(primaryButton)

        rootView.addSubview(formContainer)
    }

    private func populateFormFromManager(forceRemoteTab: Bool, initialError: String?) {
        let cm = ConnectionManager.shared
        let allowRemote = cm.canConnectRemote
        let selectedRemote = allowRemote && (forceRemoteTab || cm.isRemote)
        modeSegment.selectedSegment = selectedRemote ? 1 : 0

        if cm.isRemote {
            currentStatusLabel.stringValue = "当前：远程客户端 · \(cm.serverLabel)（\(cm.baseURL.absoluteString)）"
        } else {
            currentStatusLabel.stringValue = "当前：本机模式（\(cm.localBaseURL.absoluteString)）"
        }

        if let p = cm.activeProfile {
            urlField.stringValue = p.urlString
            labelField.stringValue = p.name
            let hasSaved = cm.savedToken(for: p.id) != nil
            tokenField.stringValue = ""
            tokenHintLabel.stringValue = hasSaved ? "钥匙串已保存（留空则沿用）" : "存于本机钥匙串"
        } else {
            urlField.stringValue = ""
            labelField.stringValue = ""
            tokenField.stringValue = ""
            tokenHintLabel.stringValue = "存于本机钥匙串"
        }

        notifyCheckbox.state = cm.localNotificationsEnabled ? .on : .off
        if let initialError, !initialError.isEmpty {
            showError(initialError)
        } else {
            switch cm.authState {
            case .ok:
                showError(nil)
            case .expired(let msg), .rateLimited(let msg):
                showError(msg)
            }
        }
        updateFormVisibility()
    }

    private func updateFormVisibility() {
        let cm = ConnectionManager.shared
        let allowRemote = cm.canConnectRemote
        modeSegment.setEnabled(allowRemote, forSegment: 1)
        if !allowRemote && modeSegment.selectedSegment == 1 {
            modeSegment.selectedSegment = 0
        }

        if allowRemote {
            localInfoLabel.stringValue = "连接本机运行的服务（\(cm.localBaseURL.absoluteString)）。\n\n从远程切回本机模式时，将自动重新拉起本机后台服务并保留原有数据；如需把这台 Mac 作为纯远程客户端，请切到「连接远程主机」。"
        } else {
            localInfoLabel.stringValue = "连接本机运行的服务（\(cm.localBaseURL.absoluteString)）。\n\n请先在本机完成 Ownward 安装并启动，安装完成后将自动解锁「连接远程主机」。"
        }

        let remoteSelected = modeSegment.selectedSegment == 1
        localInfoBox.isHidden = remoteSelected
        remoteFieldsBox.isHidden = !remoteSelected

        let hasCreds = remoteSelected && (cm.activeProfile.flatMap { cm.savedToken(for: $0.id) } != nil)
        clearCredsButton.isHidden = !hasCreds

        primaryButton.title = remoteSelected ? "验证并连接" : "使用本机模式"
        primaryButton.isEnabled = !isBusy && (!remoteSelected || allowRemote)
        modeSegment.isEnabled = !isBusy
        urlField.isEnabled = !isBusy && allowRemote
        tokenField.isEnabled = !isBusy && allowRemote
        labelField.isEnabled = !isBusy && allowRemote
        clearCredsButton.isEnabled = !isBusy
    }

    private func showError(_ message: String?) {
        errorLabel.stringValue = message ?? ""
        errorLabel.isHidden = (message?.isEmpty ?? true)
    }

    private func setBusy(_ busy: Bool) {
        isBusy = busy
        if busy {
            spinner.startAnimation(nil)
        } else {
            spinner.stopAnimation(nil)
        }
        updateFormVisibility()
    }

    // MARK: - 交互动作

    @objc private func modeSegmentChanged() {
        showError(nil)
        updateFormVisibility()
        if modeSegment.selectedSegment == 1 {
            window?.makeFirstResponder(urlField.stringValue.isEmpty ? urlField : tokenField)
        }
    }

    @objc private func toggleNotifyCheckbox() {
        ConnectionManager.shared.localNotificationsEnabled = (notifyCheckbox.state == .on)
    }

    @objc private func clearCredentials() {
        guard !isBusy else { return }
        setBusy(true)
        ConnectionManager.shared.clearActiveRemoteCredentials { [weak self] in
            guard let self else { return }
            self.setBusy(false)
            self.tokenField.stringValue = ""
            self.tokenHintLabel.stringValue = "已清除，请重新输入"
            self.showError("已清除本机保存的远程令牌与 Cookie。")
            self.updateFormVisibility()
        }
    }

    @objc private func cancelTapped() {
        guard !isBusy else { return }
        window?.close()
    }

    @objc private func primaryTapped() {
        guard !isBusy else { return }
        if modeSegment.selectedSegment == 0 {
            ConnectionManager.shared.chooseLocalMode()
            window?.close()
            return
        }

        let rawURL = urlField.stringValue
        let token = tokenField.stringValue
        let label = labelField.stringValue
        showError(nil)
        setBusy(true)

        ConnectionManager.shared.connectRemote(rawURL: rawURL, tokenInput: token, label: label) { [weak self] result in
            guard let self else { return }
            self.setBusy(false)
            switch result {
            case .success:
                self.window?.close()
            case .failure(let err):
                self.showError(err.localizedDescription)
            }
        }
    }
}
