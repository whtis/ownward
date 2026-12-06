// ＋ 新建（sheet）：像 IM 选联系人——搜索框 + 分组 主助手 / 项目 Owner / 领域角色 / 跨项目角色 / 其他。
// 工作页右上 ＋ 和侧边栏「派任务」进的是同一个 sheet。分组 / 排序 / 搜索在 UI/NewModel.swift（与 web new/contacts.ts 同一张表）。
// 选主助手 / 角色 → 草稿态的一件事页（DraftView）；指定目录 → 现有派任务表单（RootView 分流）。
import SwiftUI

struct NewSheet: View {
    let client: OwnwardClient
    let pick: (Contact) -> Void
    @State private var roles: [AgentRole]?
    @State private var recent: [RecentRoleUse] = []
    @State private var query = ""
    @State private var error: String?

    var body: some View {
        let groups = contactGroups(roles: roles, recent: recent, query: query)
        NavigationStack {
            List {
                if let error { Text(error).font(.owBodyS).foregroundStyle(OW.danger) }
                ForEach(groups) { g in
                    Section(g.label) {
                        ForEach(g.items) { c in
                            Button { Haptics.tap(); pick(c) } label: { ContactRow(contact: c) }
                                .buttonStyle(.plain)
                        }
                    }
                }
                if roles == nil && error == nil {
                    HStack(spacing: 8) { ProgressView(); Text(tr("正在读角色…", "Loading roles…")).caption() }
                }
                if groups.isEmpty { Text(tr("没有匹配「\(query)」的", "Nothing matches “\(query)”")).caption() }
            }
            .listStyle(.insetGrouped)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: tr("搜索角色、项目", "Search roles, projects"))
            .navigationTitle(tr("新建", "New")).navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .task {
            do { roles = try await client.roles().roles }
            catch { self.error = tr("角色读不到：", "Couldn't load roles: ") + error.userMessage; roles = [] }
            if let s = try? await client.recentSessions() {
                recent = s.compactMap { r in r.roleName.flatMap { $0.isEmpty ? nil : RecentRoleUse(roleName: $0, lastAt: r.lastAt) } }
            }
        }
    }
}

/// 一行联系人：头像（主助手实色 O、角色淡底首字、其他用图标）+ 名字 + 一句说明
struct ContactRow: View {
    let contact: Contact
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(spacing: 12) {
            // 头像是定尺寸的圆：字号封顶，否则辅助功能字号下首字溢出圈外；读屏跳过（名字已经读了）
            avatar.frame(width: 34, height: 34).dynamicTypeSize(...DynamicTypeSize.xLarge).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(contact.name).font(.owBodyM).foregroundStyle(OW.text).lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                if !contact.sub.isEmpty { Text(contact.sub).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(typeSize.isAccessibilitySize ? 4 : 1) }
            }
            Spacer(minLength: 0)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var avatar: some View {
        switch contact.key {
        case .assistant:
            Image("ShibaAvatar")
                .resizable()
                .scaledToFill()
                .frame(width: 34, height: 34)
                .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(OW.outline, lineWidth: 0.75))
        case .role:
            let c = Color(hexString: contact.role.map(roleHue) ?? roleColor(contact.name))
            Text(String(contact.name.prefix(1)).uppercased()).font(.owLabelM).foregroundStyle(c).frame(width: 34, height: 34)
                .background(c.opacity(0.16), in: Circle())
        case .dir:
            Image(systemName: "folder").foregroundStyle(OW.textDim).frame(width: 34, height: 34)
                .background(OW.surface2, in: Circle())
        }
    }
}

/// 草稿态的一件事页：只有头部（写明发给谁）+ 输入框。发主助手走 /api/assistant/send，发角色走 /api/assistant/dispatch-role；
/// 成功后回工作列表并高亮新卡（id 从响应取：as:<那一问> / 任务号；取不到就等 SSE `work`）
struct DraftView: View {
    let client: OwnwardClient
    let target: NewTarget
    var openAssistant: () -> Void = {}
    let onSent: (WorkFocus) -> Void
    @State private var text = ""
    @State private var sending = false
    @State private var error: String?
    @State private var cid = mutationId()
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            DraftHead(target: target, openAssistant: openAssistant)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    Text(hint).caption()
                    ErrorBanner(message: error)
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(OW.bg)
        .safeAreaBar(edge: .bottom) {
            PlainComposer(text: $text, placeholder: placeholder, busy: sending, focused: $focused) { Task { await send() } }
        }
        .toolbar(.hidden, for: .tabBar)
        .navigationTitle(tr("新的一件事", "New item")).navigationBarTitleDisplayMode(.inline)
        .onAppear { focused = true }
    }

    private var hint: String {
        switch target {
        case .assistant: tr("说一句要办的事，比如「派发弹窗的最近目录排序不对，改一下」。Ownward 会交给对应的角色；拿不准找谁才问你。", "Say what needs doing, e.g. “The recent-folders order in the dispatch dialog is wrong, fix it.” Ownward hands it to the right role and only asks you when it isn't sure who.")
        case .role(_, let name, _, _): tr("直接交给「\(name)」：它在自己的目录里开一个新任务，带着它的记忆。", "Goes straight to “\(name)”: it starts a new task in its own folder, with its memory.")
        }
    }
    private var placeholder: String {
        switch target {
        case .assistant: tr("跟 Ownward 说要办的事", "Tell Ownward what needs doing")
        case .role(_, let name, _, _): tr("交给 \(name) 的事", "What should \(name) do?")
        }
    }

    private func send() async {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, !sending else { return }
        sending = true; error = nil
        defer { sending = false }
        let sentAt = Int64(Date().timeIntervalSince1970 * 1000)
        do {
            let cardId: String?
            switch target {
            case .assistant:
                let r = try await client.assistantSend(text: t, clientMutationId: cid)
                if !r.ok { throw ApiError(code: 200, message: r.msg.isEmpty ? tr("没发出去", "Not sent") : r.msg) }
                cardId = draftCardId(target, sendId: r.id, taskId: nil)
            case .role(let id, _, _, _):
                let r = try await client.assistantDispatchRole(roleId: id, text: t)
                if !r.ok { throw ApiError(code: 200, message: r.msg.isEmpty ? tr("没派出去", "Not dispatched") : r.msg) }
                cardId = draftCardId(target, sendId: nil, taskId: r.taskId)
            }
            Haptics.success()
            text = ""; cid = mutationId()
            onSent(cardId.map { .id($0) } ?? .newSince(sentAt))
        } catch {
            self.error = error.userMessage; Haptics.error()
        }
    }
}

/// 草稿 / 主助手页的头部：头像 + 发给谁 + 一句说明
struct DraftHead: View {
    let target: NewTarget
    var openAssistant: (() -> Void)? = nil

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Group {
                switch target {
                case .assistant:
                    Image("ShibaAvatar")
                        .resizable()
                        .scaledToFill()
                        .frame(width: 40, height: 40)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(OW.outline, lineWidth: 0.75))
                case .role(_, let name, _, let color):
                    let c = Color(hexString: color)
                    Text(String(name.prefix(1)).uppercased()).font(.owLabelM).foregroundStyle(c).frame(width: 40, height: 40)
                        .background(c.opacity(0.16), in: Circle())
                }
            }
            .dynamicTypeSize(...DynamicTypeSize.xLarge).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                switch target {
                case .assistant:
                    Text(tr("发给 Ownward", "Send to Ownward")).font(.owTitleS)
                    Text(tr("主助手 · 你说事，它派给合适的角色；拿不准找谁才问你", "Assistant · you say what, it picks the right role; asks you only when unsure")).font(.owLabelS).foregroundStyle(OW.textDim)
                    if let openAssistant {
                        Button(tr("看主助手的全部对话 ›", "See the full assistant conversation ›")) { Haptics.tap(); openAssistant() }.font(.owLabelS).buttonStyle(.borderless).padding(.top, 2)
                    }
                case .role(_, let name, let sub, _):
                    Text(tr("发给 \(name)", "Send to \(name)")).font(.owTitleS)
                    if !sub.isEmpty { Text(sub).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(2) }
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }
}

/// 只发文字的输入条（主助手 / 草稿用；会话页的 ComposerBar 带图片、排队、斜杠补全，这里都不需要）
struct PlainComposer: View {
    @Binding var text: String
    var placeholder = tr("发消息…", "Message…")
    var busy = false
    @FocusState.Binding var focused: Bool
    let onSend: () -> Void

    var body: some View {
        let can = !busy && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        HStack(alignment: .bottom, spacing: 8) {
            TextField(placeholder, text: $text, axis: .vertical)
                .lineLimit(1...6)
                .font(.owBodyM)
                .focused($focused)
                .padding(.horizontal, 14).padding(.vertical, 10)
            Button { Haptics.action(); onSend() } label: {
                Group {
                    if busy { ProgressView() } else { Image(systemName: "arrow.up").font(.system(size: 16, weight: .bold)) }
                }
                .frame(width: 36, height: 36)
            }
            .buttonStyle(.glassProminent)
            .frame(minWidth: 44, minHeight: 44)
            .disabled(!can)
            .padding(.trailing, 6).padding(.bottom, 4)
            .accessibilityLabel(tr("发送", "Send"))
        }
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .padding(.horizontal, 12).padding(.bottom, 8)
    }
}
