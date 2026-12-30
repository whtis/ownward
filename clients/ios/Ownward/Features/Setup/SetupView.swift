// 首次配置 / 删除当前活跃设备后的未连接引导页：支持直接点选其余已保存设备或新增设备连接
import SwiftUI

struct SetupView: View {
    @Environment(AppSettings.self) private var settings
    @State private var name = ""
    @State private var url = ""
    @State private var token = ""
    @State private var testing = false
    @State private var switchingId: String?
    @State private var error: String?
    @FocusState private var focus: Field?
    private enum Field { case name, url, token }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Spacer(minLength: 56)
                Text("Ownward").font(.system(size: 34, weight: .bold))
                Text(tr("连接你的 ownward daemon", "Connect your ownward daemon"))
                    .listBody()
                    .foregroundStyle(OW.textDim)
                    .padding(.top, 4)

                if !settings.profiles.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(tr("已保存的设备", "Saved Devices"))
                            .font(.owLabel)
                            .foregroundStyle(OW.textDim)
                            .padding(.top, 24)

                        ForEach(settings.profiles) { profile in
                            HStack(spacing: 10) {
                                Button {
                                    Task { await connectSaved(profile) }
                                } label: {
                                    HStack(spacing: 10) {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(profile.displayName).font(.owBodyM.weight(.medium)).foregroundStyle(OW.text)
                                            Text(profile.baseURL).font(.owMonoS).foregroundStyle(OW.textDim).lineLimit(1)
                                        }
                                        Spacer()
                                        if switchingId == profile.id {
                                            ProgressView().controlSize(.small)
                                        } else {
                                            Text(tr("连接", "Connect")).font(.owLabel).foregroundStyle(OW.accent)
                                        }
                                    }
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 12)
                                    .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                                    .overlay(RoundedRectangle(cornerRadius: OWRadius.m).strokeBorder(OW.outlineFaint, lineWidth: 1))
                                }
                                .buttonStyle(.plain)
                                .disabled(testing || switchingId != nil)

                                Button {
                                    Haptics.tap()
                                    settings.deleteDevice(id: profile.id)
                                } label: {
                                    Image(systemName: "trash")
                                        .font(.owBodyS)
                                        .foregroundStyle(OW.textDim)
                                        .frame(width: 36, height: 36)
                                }
                                .buttonStyle(.plain)
                                .disabled(testing || switchingId != nil)
                            }
                        }
                    }
                }

                VStack(spacing: 12) {
                    field(
                        tr("设备名称（可选）", "Device Name (optional)"),
                        tr("留空则自动使用主机名", "Leave blank to use host name"),
                        text: $name,
                        field: .name
                    )
                    field(
                        tr("服务地址", "Server URL"),
                        tr("https://your-domain 或 http://192.168.x.x:4517", "https://your-domain or http://192.168.x.x:4517"),
                        text: $url,
                        field: .url
                    )
                    .keyboardType(.URL).textContentType(.URL)
                    field(
                        "API Token",
                        tr("本地/免鉴权部署可留空", "Leave empty for local or no-auth setups"),
                        text: $token,
                        field: .token,
                        secure: true
                    )
                }
                .disabled(testing || switchingId != nil)
                .padding(.top, 24)

                Text(tr("daemon 机器上 data/secrets/api-token.txt 的内容", "Contents of data/secrets/api-token.txt on the daemon host"))
                    .caption()
                    .padding(.top, 6)
                    .padding(.leading, 4)

                if let error {
                    Text(error).font(.owBodyS).foregroundStyle(OW.danger).padding(.top, 12)
                        .transition(.opacity)
                }

                Button {
                    Task { await connect() }
                } label: {
                    Group {
                        if testing { ProgressView().tint(OW.bg) } else { Text(tr("连接", "Connect")).font(.owTitleS) }
                    }
                    .frame(maxWidth: .infinity).frame(height: 50)
                }
                .buttonStyle(.glassProminent)
                .disabled(testing || switchingId != nil || url.trimmingCharacters(in: .whitespaces).isEmpty)
                .padding(.top, 20)
            }
            .padding(24)
        }
        .background(OW.bg)
        .scrollDismissesKeyboard(.interactively)
        .owAnimation(.snappy, value: error)
    }

    private func field(_ label: String, _ placeholder: String, text: Binding<String>, field: Field, secure: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).font(.owLabel).foregroundStyle(OW.textDim)
            Group {
                if secure {
                    SecureField(placeholder, text: text)
                } else {
                    TextField(placeholder, text: text)
                }
            }
            .font(.owBody)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .focused($focus, equals: field)
            .padding(.horizontal, 14).frame(height: 46)
            .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
            .overlay(RoundedRectangle(cornerRadius: OWRadius.m).strokeBorder(focus == field ? OW.accent : OW.outlineFaint, lineWidth: 1))
        }
    }

    private func connectSaved(_ profile: ServerProfile) async {
        switchingId = profile.id
        error = nil
        defer { switchingId = nil }
        let tok = settings.token(for: profile.id)
        guard let client = OwnwardClient(baseURL: profile.baseURL, token: tok) else {
            error = ServerProfileError.invalidURL.localizedDescription
            Haptics.error()
            return
        }
        defer { client.close() }
        do {
            let state = try await client.probeState()
            guard settings.profile(id: profile.id) == profile, settings.token(for: profile.id) == tok else {
                throw ServerProfileError.notFound
            }
            try settings.activateDevice(id: profile.id, fallbackHostName: state.hostName)
            Haptics.success()
        } catch {
            self.error = error.userMessage
            Haptics.error()
        }
    }

    private func connect() async {
        testing = true; error = nil
        defer { testing = false }
        guard let normalized = ServerProfileLogic.normalizeURL(url) else {
            error = ServerProfileError.invalidURL.localizedDescription; Haptics.error(); return
        }
        let existing = settings.profiles.first(where: { ServerProfileLogic.sameURL($0.baseURL, normalized) })
        let entered = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let effective = entered.isEmpty ? (existing.map { settings.token(for: $0.id) } ?? "") : entered
        guard let client = OwnwardClient(baseURL: normalized, token: effective) else {
            error = ServerProfileError.invalidURL.localizedDescription; Haptics.error(); return
        }
        defer { client.close() }
        do {
            let state = try await client.probeState()
            let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
            try settings.addOrUpdateDevice(
                baseURL: normalized,
                token: entered,
                name: trimmedName.isEmpty ? (state.hostName ?? "") : trimmedName,
                activate: true
            )
            Haptics.success()
        } catch {
            self.error = error.userMessage
            Haptics.error()
        }
    }
}
