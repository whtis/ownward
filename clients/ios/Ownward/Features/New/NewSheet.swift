// ＋ 新建（sheet）：像 IM 选联系人——搜索框 + 分组 主助手 / 项目 Owner / 领域角色 / 跨项目角色 / 其他。
// 工作页右上 ＋ 和侧边栏「派任务」进的是同一个 sheet。分组 / 排序 / 搜索在 UI/NewModel.swift（与 web new/contacts.ts 同一张表）。
// 选主助手 / 角色 → 草稿态的一件事页（DraftView）；指定目录 → 现有派任务表单（RootView 分流）。
import SwiftUI
import PhotosUI
import UniformTypeIdentifiers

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
            .navigationTitle(tr("新建会话", "New chat")).navigationBarTitleDisplayMode(.inline)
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
/// 成功后由导航栈用真实 id 替换草稿页，继续同一个会话。
struct DraftView: View {
    let client: OwnwardClient
    let target: NewTarget
    var openAssistant: () -> Void = {}
    let onSent: (WorkFocus) -> Void
    @State private var text: String

    init(client: OwnwardClient, target: NewTarget, text: String = "", openAssistant: @escaping () -> Void = {}, onSent: @escaping (WorkFocus) -> Void) {
        self.client = client
        self.target = target
        self.openAssistant = openAssistant
        self.onSent = onSent
        _text = State(initialValue: text)
    }
    @State private var pendingImages: [PendingImage] = []
    @State private var pickerItems: [PhotosPickerItem] = []
    @State private var uploadScope: String?
    @State private var pendingUploads: [AssistantUpload] = []
    @State private var uploadingCount = 0
    @State private var fileImporterPresented = false
    @State private var sending = false
    @State private var newEngine: ActiveEngineSpec?
    @State private var defaultEngine: ActiveEngineSpec?
    @State private var timezone: String?
    @State private var error: String?
    @State private var retry = AssistantDraftRetry()
    @State private var notice: String?
    @State private var visit = 0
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
        .onDisappear { visit += 1 }
        .safeAreaBar(edge: .bottom) {
            VStack(spacing: 4) {
                DraftEngineBar(client: client, selection: $newEngine, defaultEngine: defaultEngine, timezone: timezone)
                ComposerBar(
                    text: $text,
                    pendingImages: $pendingImages,
                    pickerItems: $pickerItems,
                    canSend: !sending,
                    busy: sending,
                    sendBlocked: client.codexFast.blocksSend((newEngine ?? defaultEngine)?.provider),
                    placeholder: placeholder,
                    onSend: { Task { await send() } },
                    pendingUploads: pendingUploads,
                    uploadingCount: uploadingCount,
                    onRemoveUpload: { name in removeUpload(name) },
                    onPickFiles: { fileImporterPresented = true },
                    focused: $focused
                )
            }
            .disabled(sending)
            .background(.ultraThinMaterial)
        }
        .onChange(of: pickerItems) { _, items in
            guard !items.isEmpty else { return }
            uploadingCount += 1
            Task {
                defer { uploadingCount -= 1 }
                let (imgs, failed) = await PendingImage.load(items)
                withOWAnimation(.snappy) {
                    pendingImages = Array((pendingImages + imgs).prefix(ImageEncoder.maxImages))
                }
                if failed > 0 {
                    error = tr("部分图片读取失败或超过 5MB", "Some images failed to load or exceeded 5MB")
                    Haptics.error()
                }
                pickerItems = []
            }
        }
        .fileImporter(
            isPresented: $fileImporterPresented,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            switch result {
            case .success(let urls): handlePickedFiles(urls)
            case .failure(let err): error = err.localizedDescription; Haptics.error()
            }
        }
        .toolbar(.hidden, for: .tabBar)
        .navigationTitle(tr("新建会话", "New chat")).navigationBarTitleDisplayMode(.inline)
        .toast($notice)
        .onAppear { focused = true }
        .poll(id: "draft-engine") {
            let state = try? await client.state()
            guard !Task.isCancelled else { return .seconds(60) }
            timezone = state?.timezone
            switch target {
            case .assistant:
                defaultEngine = state?.assistantEngine
            case .role(let id, _, _, _):
                let role = state?.activeEngine?.provider.isEmpty == false ? nil : try? await client.roleDetail(id: id).role
                if !Task.isCancelled { defaultEngine = .roleDefault(state: state, role: role) }
            }
            return .seconds(60)
        }
    }

    private var hint: String {
        switch target {
        case .assistant: tr("可以附上图片或文件。发送后会在这里继续对话。", "Attach images or files if needed. This chat will continue here.")
        case .role(_, let name, _, _): tr("直接交给「\(name)」：它在自己的目录里开一个新任务，带着它的记忆。", "Goes straight to “\(name)”: it starts a new task in its own folder, with its memory.")
        }
    }
    private var placeholder: String {
        switch target {
        case .assistant: tr("跟 Ownward 说要办的事", "Tell Ownward what needs doing")
        case .role(_, let name, _, _): tr("交给 \(name) 的事", "What should \(name) do?")
        }
    }

    private func handlePickedFiles(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        let sc = uploadScope ?? UploadLimits.newDraftScope()
        uploadScope = sc
        uploadingCount += urls.count
        Task {
            for url in urls {
                if pendingUploads.count >= UploadLimits.maxFiles {
                    error = tr("一次最多附带 \(String(UploadLimits.maxFiles)) 个文件", "Up to \(String(UploadLimits.maxFiles)) files per message")
                    Haptics.error()
                    uploadingCount = max(0, uploadingCount - 1)
                    continue
                }
                let existingBytes = pendingUploads.reduce(Int64(0)) { $0 + $1.bytes }
                switch await readFileForUpload(url: url, existingTotalBytes: existingBytes) {
                case .fail(let msg):
                    error = msg; Haptics.error()
                case .ok(let name, let data):
                    do {
                        let res = try await client.uploadFile(scope: sc, name: name, data: data)
                        withOWAnimation(.snappy) {
                            retry = AssistantDraftRetry()
                            pendingUploads.removeAll { $0.name == res.name }
                            pendingUploads.append(AssistantUpload(name: res.name, bytes: res.bytes))
                        }
                    } catch {
                        self.error = error.userMessage; Haptics.error()
                    }
                }
                withOWAnimation(.snappy) {
                    uploadingCount = max(0, uploadingCount - 1)
                }
            }
        }
    }

    private func removeUpload(_ name: String) {
        guard let sc = uploadScope else { return }
        uploadingCount += 1
        Task {
            defer { uploadingCount -= 1 }
            do {
                let r = try await client.removeUpload(scope: sc, name: name)
                if !r.ok {
                    error = r.msg.isEmpty ? tr("移除失败", "Failed to remove") : r.msg
                    Haptics.error()
                    return
                }
                withOWAnimation(.snappy) { pendingUploads.removeAll { $0.name == name } }
            } catch {
                self.error = error.userMessage; Haptics.error()
            }
        }
    }

    private func send() async {
        guard !client.codexFast.blocksSend((newEngine ?? defaultEngine)?.provider) else { return }
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let imgs = pendingImages.map(\.payload)
        let sc = pendingUploads.isEmpty ? nil : uploadScope
        guard (!t.isEmpty || !imgs.isEmpty || sc != nil), !sending, uploadingCount == 0 else { return }
        if t.isEmpty {
            error = sc != nil
                ? tr("光有附件不知道要办什么：说一句话再发", "Add a short note with the files before sending")
                : tr("光有图不知道要办什么：说一句话再发", "Add a short note with the image before sending")
            Haptics.warning()
            return
        }
        sending = true; error = nil
        let current = visit
        defer { sending = false }
        let sentAt = Int64(Date().timeIntervalSince1970 * 1000)
        do {
            let cardId: String?
            switch target {
            case .assistant:
                if resetsAssistantContext(t, hasAttachments: !imgs.isEmpty || sc != nil) {
                    retry = AssistantDraftRetry()
                    text = ""
                    notice = tr("主助手已开启新对话", "Started a new assistant chat")
                    focused = true
                    return
                }
                let cid = retry.key(text: t, images: pendingImages.map(\.id), uploadScope: sc, uploads: pendingUploads, engine: newEngine)
                let r = try await client.assistantSend(text: t, clientMutationId: cid, newThread: true, engine: newEngine, images: imgs, uploadScope: sc)
                if !r.ok { throw ApiError(code: 200, message: r.msg.isEmpty ? tr("没发出去", "Not sent") : r.msg) }
                cardId = draftCardId(target, sendId: r.id, taskId: nil)
            case .role(let id, _, _, _):
                let r = try await client.assistantDispatchRole(roleId: id, text: t, engine: newEngine, images: imgs, uploadScope: sc)
                if !r.ok { throw ApiError(code: 200, message: r.msg.isEmpty ? tr("没派出去", "Not dispatched") : r.msg) }
                cardId = draftCardId(target, sendId: nil, taskId: r.taskId)
            }
            Haptics.success()
            text = ""; pendingImages = []; pendingUploads = []; uploadScope = nil; newEngine = nil; retry = AssistantDraftRetry()
            guard current == visit, !Task.isCancelled else { return }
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
                        Button(tr("返回会话列表", "Back to chats")) { Haptics.tap(); openAssistant() }.font(.owLabelS).buttonStyle(.borderless).padding(.top, 2)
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
