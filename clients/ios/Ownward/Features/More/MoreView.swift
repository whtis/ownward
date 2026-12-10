// V4 第四个底栏 Tab「更多」：首项放「角色与记忆」，下面依次是「笔记库」「来源」「系统设置」。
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
                moreRow(
                    icon: "person.2",
                    title: tr("角色与记忆", "Roles & Memory"),
                    sub: tr("查看进行中会话、历史记录与长期记忆", "Active sessions, history & role memory")
                ) { openRoute(.roles) }

                moreRow(
                    icon: "books.vertical",
                    title: tr("资料库", "Library"),
                    sub: tr("浏览 Vault 笔记与管理 HTML 分享", "Browse Vault notes & manage HTML shares")
                ) { openRoute(.notes) }

                moreRow(
                    icon: "paperplane",
                    title: tr("来源", "Sources"),
                    sub: tr("通知流、飞书消息与本机外部会话", "Feed, Lark & external CLI sessions")
                ) { openRoute(.sources) }
            }

            Section {
                Button {
                    Haptics.tap()
                    openRoute(.settings)
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "gearshape")
                            .font(.system(size: 18))
                            .foregroundStyle(OW.accent)
                            .frame(width: 28)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(tr("系统设置", "Settings")).font(.owBodyM).foregroundStyle(OW.text)
                                if settings.updateAvailable {
                                    Circle().fill(OW.accent).frame(width: 7, height: 7)
                                }
                            }
                            Text(tr("服务器连接、语言与版本检查", "Server connection, language & updates"))
                                .font(.owLabelS).foregroundStyle(OW.textDim)
                        }
                        Spacer()
                        Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(OW.textDim)
                    }
                    .padding(.vertical, 4)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .scrollContentBackground(.hidden)
        .background(OW.bg)
        .navigationTitle(tr("更多", "More"))
    }

    private func moreRow(icon: String, title: String, sub: String, action: @escaping () -> Void) -> some View {
        Button {
            Haptics.tap()
            action()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.system(size: 18))
                    .foregroundStyle(OW.accent)
                    .frame(width: 28)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.owBodyM).foregroundStyle(OW.text)
                    Text(sub).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                }
                Spacer()
                Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(OW.textDim)
            }
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
