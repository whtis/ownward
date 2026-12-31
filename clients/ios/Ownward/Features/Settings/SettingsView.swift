// 设置：已保存设备列表与单选切换、语言与时区、关于（检查更新 / 源代码 / 项目主页）、页脚署名。
// 版本号只在页脚出现一次；「检查更新」行的副标题说的是更新状态，不重复当前版本；
// 检查结果就近显示在「关于」区，不混进服务器区的状态提示。
import SwiftUI

enum AppVersion {
    static var name: String {
        (Bundle.main.object(forInfoDictionaryKey: "OwnwardVersionName") as? String)
            ?? (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.0.0"
    }
    static var build: Int {
        Int((Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String) ?? "") ?? 0
    }
}

/// 公开仓库与项目主页：设置页「关于」里的两条外链（docs/app-guidelines.md 要求设置页必须能找到仓库）
private let repoURL = URL(string: "https://github.com/whtis/ownward")!
private let homepageURL = URL(string: "https://whtis.github.io/ownward/")!

private enum ProfileSheetMode: Identifiable {
    case add
    case edit(ServerProfile)

    var id: String {
        switch self {
        case .add: return "add"
        case .edit(let p): return "edit-\(p.id)"
        }
    }
}

struct SettingsView: View {
    @Environment(AppSettings.self) private var settings
    @Environment(UpdateManager.self) private var updater
    @Environment(\.openURL) private var openURL
    @State private var switchingProfileId: String?
    @State private var statusMessage: String?
    @State private var statusIsError = false
    @State private var editorSheet: ProfileSheetMode?
    @State private var pendingDelete: ServerProfile?
    @State private var serverTZ: String?         // /api/state.timezone：今日 / 工作 / 来源的时间都按它
    @State private var langChoice = UILang.choice()

    var body: some View {
        List {
            Section {
                ForEach(settings.profiles) { profile in
                    deviceRow(profile)
                }
                if let statusMessage {
                    Text(statusMessage)
                        .font(.owBodyS)
                        .foregroundStyle(statusIsError ? OW.danger : OW.success)
                }
                Button {
                    Haptics.tap()
                    statusMessage = nil
                    editorSheet = .add
                } label: {
                    Label(tr("添加设备", "Add Device"), systemImage: "plus.circle")
                        .font(.owBodyM)
                        .foregroundStyle(OW.accent)
                }
                .disabled(switchingProfileId != nil)
            } header: {
                Text(tr("服务器与设备", "Devices & Server"))
            } footer: {
                Text(tr("同时仅连接一台设备，点选列表项可一键切换。", "Only one device is connected at a time. Tap any saved device to switch."))
                    .font(.owBodyS)
            }

            Section(tr("显示", "Display")) {
                Toggle(
                    isOn: Binding(
                        get: { settings.useUnifiedNextWorkbench },
                        set: { next in
                            Haptics.selection()
                            settings.setUnifiedNextWorkbench(next)
                        }
                    )
                ) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(tr("新版统一工作台（/next）", "Unified Next Workbench (/next)"))
                            .font(.owBody)
                        Text(tr("开启后直连主机 React 统一界面，顶部可一键切回旧原生版", "Use host-served React unified UI; switch back anytime"))
                            .font(.owBodyS)
                            .foregroundStyle(OW.textSecondary)
                    }
                }
                // 语言：跟随系统 / 中文 / English。换了就重建整棵视图树（已经画出来的字不会自己变），再回到这一页
                Picker(tr("语言", "Language"), selection: $langChoice) {
                    ForEach(UILang.choices, id: \.self) { Text(UILang.choiceLabel($0)).tag($0) }
                }
                .font(.owBody)
                .onChange(of: langChoice) { _, c in
                    guard c != UILang.choice() else { return }
                    UILang.setChoice(c)
                    Haptics.selection()
                    settings.routeAfterRebuild = .settings
                    settings.langRevision += 1
                }
                // 老 daemon 不下发 timezone 时不画这一行（那时各页按手机本地时区）
                if let serverTZ {
                    Text(tr("时间按服务端时区 \(serverTZ) 显示", "Times are shown in the server time zone \(serverTZ)")).font(.owBodyS).foregroundStyle(OW.textDim)
                }
            }

            Section {
                Button { Task { await checkUpdate() } } label: {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(tr("检查更新", "Check for Updates")).listBody().foregroundStyle(OW.text)
                            Text(updateSubtitle).caption()
                        }
                        Spacer()
                        if updater.phase == .checking { ProgressView().controlSize(.small) }
                        else if updater.hasUpdate { Circle().fill(OW.accent).frame(width: 8, height: 8) }
                    }
                }
                .disabled(updater.phase == .checking)
                aboutLink(tr("源代码", "Source Code"), subtitle: "github.com/whtis/ownward · Apache-2.0", url: repoURL)
                aboutLink(tr("项目主页", "Homepage"), subtitle: "whtis.github.io/ownward", url: homepageURL)
            } header: {
                Text(tr("关于", "About"))
            } footer: {
                if let aboutMessage {
                    Text(aboutMessage).font(.owBodyS)
                        .foregroundStyle(aboutIsError ? OW.danger : OW.textDim)
                }
            }

            Section {
                // 页脚署名（docs/app-guidelines.md「署名」）：居中两行，版本号只在这里出现
                VStack(spacing: 4) {
                    // Text 插值会把 Int 按 locale 格式化成 202,608,211，build 号必须 String() 包裹
                    Text("Ownward v\(AppVersion.name) (\(String(AppVersion.build)))").font(.owBodyS).foregroundStyle(OW.textDim)
                    Text("© \(String(Calendar.current.component(.year, from: Date()))) Tis Wu · Apache-2.0")
                        .font(.owBodyS).foregroundStyle(OW.textDim.opacity(0.6))
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 16)
                .listRowBackground(Color.clear)
            }
        }
        .scrollContentBackground(.hidden)
        .background(OW.bg)
        .navigationTitle(tr("设置", "Settings"))
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $editorSheet) { mode in
            ServerProfileEditorSheet(mode: mode) { notice in
                statusMessage = notice
                statusIsError = false
            }
            .environment(settings)
        }
        .alert(
            tr("删除设备", "Delete Device"),
            isPresented: Binding(
                get: { pendingDelete != nil },
                set: { if !$0 { pendingDelete = nil } }
            ),
            presenting: pendingDelete
        ) { target in
            Button(tr("删除", "Delete"), role: .destructive) {
                Haptics.tap()
                settings.deleteDevice(id: target.id)
                pendingDelete = nil
            }
            Button(tr("取消", "Cancel"), role: .cancel) {
                pendingDelete = nil
            }
        } message: { target in
            if settings.activeProfileId == target.id {
                Text(tr("「\(target.displayName)」是当前已连接的设备。删除后将断开连接并清除钥匙串中的令牌，回落到未连接引导页。", "\"\(target.displayName)\" is currently connected. Deleting it will disconnect, clear its Keychain token, and return to setup."))
            } else {
                Text(tr("删除「\(target.displayName)」将清除该设备保存在钥匙串中的令牌，不影响当前连接。", "Deleting \"\(target.displayName)\" removes its Keychain token without affecting your current connection."))
            }
        }
        .task(id: settings.config) {
            serverTZ = nil
            if let c = settings.client, let s = try? await c.state(), let tz = s.timezone, !tz.isEmpty {
                serverTZ = tz
            }
        }
    }

    private func deviceRow(_ profile: ServerProfile) -> some View {
        let isActive = settings.activeProfileId == profile.id
        let isSwitching = switchingProfileId == profile.id

        return HStack(spacing: 12) {
            Button {
                guard !isActive, switchingProfileId == nil else { return }
                Task { await switchTo(profile) }
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: isActive ? "checkmark.circle.fill" : "circle")
                        .font(.system(size: 18))
                        .foregroundStyle(isActive ? OW.accent : OW.textDim)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(profile.displayName)
                                .font(.owBodyM.weight(isActive ? .semibold : .regular))
                                .foregroundStyle(OW.text)
                                .lineLimit(1)
                            if isActive {
                                Text(tr("当前连接", "Connected"))
                                    .font(.owLabelS)
                                    .foregroundStyle(OW.success)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(OW.success.opacity(0.12), in: Capsule())
                            }
                        }
                        Text(profile.baseURL)
                            .font(.owMonoS)
                            .foregroundStyle(OW.textDim)
                            .lineLimit(1)
                        if let ts = profile.lastConnectedAt {
                            Text(tr("最近连接：\(ServerProfileLogic.relativeConnectedTime(ts))", "Last connected: \(ServerProfileLogic.relativeConnectedTime(ts))"))
                                .font(.owLabelS)
                                .foregroundStyle(OW.textDim.opacity(0.85))
                        }
                    }
                    Spacer(minLength: 4)
                    if isSwitching {
                        ProgressView().controlSize(.small)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(switchingProfileId != nil && !isSwitching)

            Menu {
                if !isActive {
                    Button {
                        Task { await switchTo(profile) }
                    } label: {
                        Label(tr("切换到此设备", "Switch to Device"), systemImage: "arrow.triangle.2.circlepath")
                    }
                }
                Button {
                    statusMessage = nil
                    editorSheet = .edit(profile)
                } label: {
                    Label(tr("编辑设备", "Edit Device"), systemImage: "pencil")
                }
                Button(role: .destructive) {
                    pendingDelete = profile
                } label: {
                    Label(tr("删除设备", "Delete Device"), systemImage: "trash")
                }
            } label: {
                Image(systemName: "ellipsis.circle")
                    .font(.system(size: 17))
                    .foregroundStyle(OW.textDim)
                    .frame(width: 32, height: 32)
            }
            .accessibilityLabel(tr("管理设备", "Manage Device"))
            .disabled(switchingProfileId != nil)
        }
        .padding(.vertical, 2)
    }

    private func switchTo(_ profile: ServerProfile) async {
        switchingProfileId = profile.id
        statusMessage = nil
        defer { switchingProfileId = nil }

        let tok = settings.token(for: profile.id)
        guard let probe = OwnwardClient(baseURL: profile.baseURL, token: tok) else {
            statusMessage = tr("切换失败：地址格式不对", "Switch failed: invalid URL")
            statusIsError = true
            Haptics.error()
            return
        }
        defer { probe.close() }
        do {
            let state = try await probe.probeState()
            guard settings.profile(id: profile.id) == profile, settings.token(for: profile.id) == tok else {
                throw ServerProfileError.notFound
            }
            try settings.activateDevice(id: profile.id, fallbackHostName: state.hostName)
            settings.routeAfterRebuild = .settings
            Haptics.success()
        } catch {
            statusMessage = tr("无法切换到「\(profile.displayName)」：\(error.userMessage)", "Could not switch to \"\(profile.displayName)\": \(error.userMessage)")
            statusIsError = true
            Haptics.error()
        }
    }

    private var aboutMessage: String? {
        switch updater.phase {
        case .upToDate: return tr("当前已是最新版本", "You're on the latest version")
        case .failed(let msg): return msg
        default: return nil
        }
    }

    private var aboutIsError: Bool {
        if case .failed = updater.phase { return true }
        return false
    }

    private var updateSubtitle: String {
        if updater.phase == .checking { return tr("检查中…", "Checking…") }
        if let rel = updater.release, updater.hasUpdate {
            return tr("可更新至 \(rel.versionName) (\(String(rel.versionCode)))", "Update available: \(rel.versionName) (\(String(rel.versionCode)))")
        }
        return tr("检查当前安装的版本是否有更新", "Check whether a newer version is available")
    }

    /// 「关于」里的外链行：标题 + 副标题 + 外链图标，点整行打开
    private func aboutLink(_ title: String, subtitle: String, url: URL) -> some View {
        Button { openURL(url) } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).listBody().foregroundStyle(OW.text)
                    Text(subtitle).caption()
                }
                Spacer()
                Image(systemName: "arrow.up.right.square").font(.owBodyS).foregroundStyle(OW.textDim)
            }
        }
    }

    private func checkUpdate() async {
        if updater.hasUpdate {
            updater.openSheet()
            return
        }
        guard let client = settings.client else { return }
        await updater.checkManually(client: client)
        settings.updateAvailable = updater.showMoreBadge
        if updater.hasUpdate { Haptics.success() }
    }
}

private struct ServerProfileEditorSheet: View {
    let mode: ProfileSheetMode
    let onSaved: (String) -> Void

    @Environment(AppSettings.self) private var settings
    @Environment(\.dismiss) private var dismiss

    @State private var name = ""
    @State private var url = ""
    @State private var token = ""
    @State private var clearSavedToken = false
    @State private var saving = false
    @State private var error: String?

    private var editingProfile: ServerProfile? {
        if case .edit(let p) = mode { return p }
        return nil
    }

    private var hasExistingToken: Bool {
        guard let p = editingProfile else { return false }
        return settings.hasSavedToken(for: p.id)
    }

    private var changingAddress: Bool {
        guard let existing = editingProfile else { return false }
        return !ServerProfileLogic.sameURL(existing.baseURL, url)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(tr("设备名称（可选，留空自动获取主机名）", "Device name (optional, defaults to host name)"), text: $name)
                        .font(.owBody)
                    TextField(tr("服务地址（如 https://host 或 http://192.168.x.x:4517）", "Server URL (e.g. https://host or http://192.168.x.x:4517)"), text: $url)
                        .font(.owBody)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onChange(of: url) { _, _ in clearSavedToken = false }
                    SecureField(
                        hasExistingToken && !changingAddress && !clearSavedToken
                            ? tr("API Token（留空沿用已保存令牌）", "API Token (leave blank to keep saved)")
                            : tr("API Token（本地/免鉴权部署可留空）", "API Token (optional for local/no-auth)"),
                        text: $token
                    )
                    .font(.owBody)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .onChange(of: token) { _, val in
                        if !val.isEmpty { clearSavedToken = false }
                    }
                    if (hasExistingToken || changingAddress) && token.isEmpty {
                        Toggle(changingAddress
                            ? tr("新地址无需令牌", "Connect without a token at the new address")
                            : tr("清除已保存的令牌", "Clear saved token"), isOn: $clearSavedToken)
                            .font(.owBodyS)
                    }
                } footer: {
                    Text(changingAddress
                        ? tr("换地址需重新配对，不会发送旧令牌。仅在新主机免鉴权时选择无令牌连接。", "Pair again for a new address. The saved token will not be sent. Only connect without a token if the host does not require authentication.")
                        : tr("令牌来自主机 data/secrets/api-token.txt，仅保存在本机钥匙串。", "Token comes from data/secrets/api-token.txt on the host and is stored only in Keychain."))
                        .font(.owBodyS)
                }

                if let error {
                    Section {
                        Text(error)
                            .font(.owBodyS)
                            .foregroundStyle(OW.danger)
                    }
                }
            }
            .disabled(saving)
            .interactiveDismissDisabled(saving)
            .navigationTitle(editingProfile == nil ? tr("添加设备", "Add Device") : tr("编辑设备", "Edit Device"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(tr("取消", "Cancel")) { dismiss() }
                        .disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await submit() }
                    } label: {
                        if saving {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(editingProfile == nil ? tr("连接", "Connect") : tr("保存", "Save"))
                        }
                    }
                    .disabled(saving || url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onAppear {
                if let p = editingProfile {
                    name = p.name
                    url = p.baseURL
                    token = ""
                    clearSavedToken = false
                }
            }
        }
    }

    private func submit() async {
        saving = true
        error = nil
        defer { saving = false }

        guard let normalized = ServerProfileLogic.normalizeURL(url) else {
            error = ServerProfileError.invalidURL.localizedDescription
            Haptics.error()
            return
        }

        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)

        if let existing = editingProfile {
            let urlUnchanged = ServerProfileLogic.sameURL(existing.baseURL, normalized)
            // 仅修改别名时不发网络请求、不断开当前会话
            if urlUnchanged && trimmedToken.isEmpty && !clearSavedToken {
                settings.renameDevice(id: existing.id, name: trimmedName)
                Haptics.success()
                onSaved(tr("已更新设备名称", "Device name updated"))
                dismiss()
                return
            }

            // 地址冲突先在本地拦截
            if let conflict = settings.profiles.first(where: { $0.id != existing.id && ServerProfileLogic.sameURL($0.baseURL, normalized) }) {
                error = ServerProfileError.duplicateURL(conflict.displayName).localizedDescription
                Haptics.error()
                return
            }

            do {
                let replacement = try ServerProfileLogic.editedToken(
                    from: existing.baseURL, to: normalized,
                    replacement: clearSavedToken ? "" : (trimmedToken.isEmpty ? nil : trimmedToken)
                )
                guard let replacement, let probe = OwnwardClient(baseURL: normalized, token: replacement) else {
                    throw ServerProfileError.invalidURL
                }
                defer { probe.close() }
                let state = try await probe.probeState()
                guard settings.profile(id: existing.id) == existing else { throw ServerProfileError.notFound }
                let resolvedName = trimmedName.isEmpty ? (state.hostName ?? "") : trimmedName
                let isEditingActive = settings.activeProfileId == existing.id
                try settings.updateDevice(
                    id: existing.id,
                    baseURL: normalized,
                    token: replacement,
                    name: resolvedName,
                    activate: isEditingActive
                )
                if isEditingActive {
                    settings.routeAfterRebuild = .settings
                }
                Haptics.success()
                onSaved(tr("设备已更新", "Device updated"))
                dismiss()
            } catch {
                self.error = tr("连接失败：\(error.userMessage)", "Connection failed: \(error.userMessage)")
                Haptics.error()
            }
        } else {
            let existingSame = settings.profiles.first(where: { ServerProfileLogic.sameURL($0.baseURL, normalized) })
            let effectiveToken = !trimmedToken.isEmpty ? trimmedToken : (existingSame.map { settings.token(for: $0.id) } ?? "")
            guard let probe = OwnwardClient(baseURL: normalized, token: effectiveToken) else {
                error = ServerProfileError.invalidURL.localizedDescription
                Haptics.error()
                return
            }
            defer { probe.close() }
            do {
                let state = try await probe.probeState()
                let resolvedName = trimmedName.isEmpty ? (state.hostName ?? "") : trimmedName
                try settings.addOrUpdateDevice(
                    baseURL: normalized,
                    token: trimmedToken,
                    name: resolvedName,
                    activate: true
                )
                settings.routeAfterRebuild = .settings
                Haptics.success()
                onSaved(tr("已连接设备", "Device connected"))
                dismiss()
            } catch {
                self.error = tr("连接失败：\(error.userMessage)", "Connection failed: \(error.userMessage)")
                Haptics.error()
            }
        }
    }
}
