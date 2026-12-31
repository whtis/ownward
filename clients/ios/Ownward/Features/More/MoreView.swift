import SwiftUI

struct MoreView: View {
    let client: OwnwardClient
    let openRoute: (Route) -> Void
    @Environment(AppSettings.self) private var settings
    @Environment(UpdateManager.self) private var updater

    var body: some View {
        List {
            if updater.showMoreBadge, let rel = updater.release {
                Section {
                    UpdateMoreRow(
                        release: rel,
                        mandatory: updater.mandatory,
                        onOpen: { updater.openSheet() },
                        onDismiss: { updater.dismissCurrent() }
                    )
                }
            }
            Section {
                Button {
                    Haptics.selection()
                    settings.setUnifiedNextWorkbench(true)
                } label: {
                    HStack(spacing: 14) {
                        Image(systemName: "sparkles.rectangle.stack")
                            .font(.owTitleM)
                            .foregroundStyle(OW.accent)
                            .frame(width: 36, height: 36)
                            .background(OW.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: OWRadius.m))
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(tr("体验新版统一工作台（/next）", "Try Unified Next Workbench (/next)"))
                                .font(.owBody.weight(.semibold))
                                .foregroundStyle(OW.text)
                            Text(tr("直连主机标准 React 五端统一界面，顶部可随时一键切回旧原生版", "Live React unified UI from your host; switch back to native UI anytime"))
                                .font(.owBodyS)
                                .foregroundStyle(OW.textSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 0)
                        Image(systemName: "arrow.up.forward.app")
                            .font(.owBody)
                            .foregroundStyle(OW.accent)
                            .accessibilityHidden(true)
                    }
                    .padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .listRowBackground(OW.surface1)

            Section {
                entry("person.2", tr("角色与记忆", "Roles & Memory"),
                      tr("按角色查找历史会话和长期记忆", "Browse chats and memory by role"), .roles)
                entry("books.vertical", tr("资料库", "Library"),
                      tr("笔记、分享和文件传输", "Notes, shares and file transfers"), .notes)
                entry("tray", tr("来源", "Sources"),
                      tr("通知、飞书消息和外部会话", "Notifications, Lark and external sessions"), .sources)
            }
            .listRowBackground(OW.surface1)

            Section {
                entry("gearshape", tr("系统设置", "Settings"),
                      tr("切换设备、语言和检查更新", "Devices, language and updates"), .settings,
                      dot: settings.updateAvailable || updater.showMoreBadge)
            } header: {
                if let name = settings.activeProfile?.displayName, !name.isEmpty {
                    Label(tr("当前设备 · \(name)", "Current device · \(name)"), systemImage: "desktopcomputer")
                        .textCase(nil).foregroundStyle(OW.textSecondary)
                }
            }
            .listRowBackground(OW.surface1)
        }
        .scrollContentBackground(.hidden)
        .background(OW.bg)
        .navigationTitle(tr("更多", "More"))
    }

    private func entry(_ icon: String, _ title: String, _ sub: String, _ route: Route, dot: Bool = false) -> some View {
        Button {
            Haptics.tap()
            openRoute(route)
        } label: {
            HStack(spacing: 14) {
                Image(systemName: icon)
                    .font(.owTitleM)
                    .foregroundStyle(OW.textSecondary)
                    .frame(width: 36, height: 36)
                    .background(OW.bg, in: RoundedRectangle(cornerRadius: OWRadius.m))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).font(.owBody.weight(.semibold)).foregroundStyle(OW.text)
                    Text(sub).font(.owBodyS).foregroundStyle(OW.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                if dot {
                    Circle().fill(OW.accent).frame(width: 7, height: 7)
                        .accessibilityLabel(tr("有可用更新", "Update available"))
                }
                Image(systemName: "chevron.right").font(.owLabel).foregroundStyle(OW.textDim)
                    .accessibilityHidden(true)
            }
            .padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
