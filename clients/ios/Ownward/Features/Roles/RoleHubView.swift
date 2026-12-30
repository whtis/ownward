// V4 角色主页（对齐桌面 RoleChat.tsx）：点角色不再盲跳新建表单，而是查看「正在推进横幅 + 最近会话 + 记忆摘要」，
// 底部支持「续聊 | 新派」直接发话（续聊发给最近的非 role-main 会话并跳过去，新派建新任务并跳过去）。
import SwiftUI
import PhotosUI
import UniformTypeIdentifiers

private enum RoleHubTab: String, CaseIterable {
    case sessions, memory
    var label: String {
        switch self {
        case .sessions: tr("角色对话", "Sessions")
        case .memory: tr("记忆摘要", "Memory")
        }
    }
}

private enum RoleSendMode: String, CaseIterable {
    case cont, fresh
    var label: String {
        switch self {
        case .cont: tr("续聊", "Continue")
        case .fresh: tr("新派", "New")
        }
    }
}

struct RoleHubView: View {
    let client: OwnwardClient
    let roleId: String
    let openTask: (String) -> Void
    let openDispatchRole: (String) -> Void

    @State private var tab: RoleHubTab = .sessions
    @State private var detail: RoleDetailResponse?
    @State private var sessions: RoleSessionsResponse?
    @State private var error: String?
    @State private var loading = true
    @State private var showArchived = false
    @State private var sendMode: RoleSendMode = .cont
    @State private var input = ""
    @State private var pendingImages: [PendingImage] = []
    @State private var pickerItems: [PhotosPickerItem] = []
    @State private var uploadScope: String?
    @State private var pendingUploads: [AssistantUpload] = []
    @State private var uploadingCount = 0
    @State private var fileImporterPresented = false
    @State private var sending = false
    @State private var newEngine: ActiveEngineSpec?
    @State private var engineState: StateSnapshot?
    @State private var continued: (taskId: String, engine: ActiveEngineSpec?)?
    @State private var notice: String?
    @FocusState private var focused: Bool

    private var roleName: String {
        if let n = detail?.role?.name, !n.isEmpty { return n }
        if let n = sessions?.roles.first(where: { $0.roleId == roleId })?.roleName, !n.isEmpty { return n }
        return roleId
    }

    private var activeTaskId: String {
        sessions?.roles.first(where: { $0.roleId == roleId })?.activeTaskId ?? ""
    }

    private var mainTaskId: String {
        detail?.role?.mainTaskId ?? sessions?.roles.first(where: { $0.roleId == roleId })?.mainTaskId ?? ""
    }

    private var continuable: RoleSessionItem? {
        guard let list = sessions?.items else { return nil }
        if !activeTaskId.isEmpty, activeTaskId != mainTaskId,
           let active = list.first(where: { $0.id == activeTaskId && $0.kind != "role-main" }) {
            return active
        }
        return list.first(where: { !$0.archived && $0.kind != "role-main" && $0.id != mainTaskId })
    }

    private var effectiveMode: RoleSendMode {
        continuable != nil && sendMode == .cont ? .cont : .fresh
    }

    private var canDispatch: Bool {
        guard let r = detail?.role else { return true }
        return r.status != "archived" && (!r.dirs.isEmpty || !r.primaryProject.isEmpty)
    }

    private var composerEngine: ActiveEngineSpec? {
        if effectiveMode == .cont { return continued?.taskId == continuable?.id ? continued?.engine : nil }
        return newEngine ?? roleEngine
    }

    private var roleEngine: ActiveEngineSpec? {
        .roleDefault(state: engineState, role: detail?.role)
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker(tr("角色视图", "Role view"), selection: $tab) {
                ForEach(RoleHubTab.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 16).padding(.vertical, 8)

            if tab == .sessions {
                sessionsPane
            } else {
                memoryPane
            }
        }
        .background(OW.bg)
        .navigationTitle(roleName)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Haptics.tap()
                    openDispatchRole(roleId)
                } label: {
                    Image(systemName: "plus")
                }
                .disabled(!canDispatch)
                .accessibilityLabel(tr("新建会话", "New session"))
            }
        }
        .safeAreaBar(edge: .bottom) {
            if tab == .sessions && canDispatch {
                composerBar
            }
        }
        .onChange(of: pickerItems) { _, items in
            guard !items.isEmpty else { return }
            Task {
                let (imgs, failed) = await PendingImage.load(items)
                withOWAnimation(.snappy) {
                    pendingImages = Array((pendingImages + imgs).prefix(ImageEncoder.maxImages))
                }
                if failed > 0 {
                    notice = tr("部分图片读取失败或超过 5MB", "Some images failed to load or exceeded 5MB")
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
            case .failure(let err): notice = err.localizedDescription; Haptics.error()
            }
        }
        .toast($notice)
        .refreshable { Haptics.tap(); await load() }
        .task(id: roleId) {
            pendingImages = []; pendingUploads = []; uploadScope = nil; newEngine = nil
            await load()
        }
    }

    private var sessionsPane: some View {
        let allItems = sessions?.items ?? []
        let liveItems = allItems.filter { !$0.archived }
        let archivedItems = allItems.filter { $0.archived }
        return List {
            if let error {
                Text(error).font(.owBodyS).foregroundStyle(OW.danger).listRowBackground(Color.clear)
            }
            if !activeTaskId.isEmpty {
                let activeRow = allItems.first(where: { $0.id == activeTaskId })
                Section {
                    Button {
                        Haptics.tap()
                        openTask(activeTaskId)
                    } label: {
                        HStack(spacing: 10) {
                            Circle().fill(OW.accent).frame(width: 8, height: 8)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(tr("正在推进", "In progress")).font(.owLabelS).foregroundStyle(OW.accent)
                                Text(activeRow?.askTitle ?? activeRow?.title ?? activeTaskId)
                                    .font(.owBodyM.weight(.semibold)).foregroundStyle(OW.text).lineLimit(1)
                            }
                            Spacer()
                            Text(tr("继续会话 ›", "Continue ›")).font(.owLabelS).foregroundStyle(OW.accent)
                        }
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                }
            }

            if !liveItems.isEmpty {
                Section(tr("最近会话 (\(String(liveItems.count)))", "Recent sessions (\(String(liveItems.count)))")) {
                    ForEach(liveItems) { s in sessionRow(s) }
                }
            } else if !loading && error == nil {
                Text(tr("这个角色还没有近期会话，直接在下方输入即可派发。", "No recent sessions for this role yet. Type below to start one."))
                    .caption().listRowBackground(Color.clear)
            }

            if !archivedItems.isEmpty {
                Section {
                    Button(showArchived ? tr("收起已归档会话", "Hide archived") : tr("已归档会话 (\(String(archivedItems.count)))", "Archived (\(String(archivedItems.count)))")) {
                        withOWAnimation(.snappy) { showArchived.toggle() }
                    }
                    .font(.owLabelS).foregroundStyle(OW.textDim)
                    if showArchived {
                        ForEach(archivedItems) { s in sessionRow(s) }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
    }

    private func sessionRow(_ s: RoleSessionItem) -> some View {
        let title = (s.askTitle?.isEmpty == false ? s.askTitle! : s.title).isEmpty ? s.id : (s.askTitle?.isEmpty == false ? s.askTitle! : s.title)
        let running = s.status == "running"
        return Button {
            Haptics.tap()
            openTask(s.id)
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Circle().fill(running ? OW.success : OW.textDim.opacity(0.45)).frame(width: 7, height: 7)
                    Text(title).font(.owBodyM).foregroundStyle(OW.text).lineLimit(1)
                    Spacer()
                    Text(TimeFormat.ago(epochMs: s.lastAt)).font(.owLabelS).foregroundStyle(OW.textDim)
                }
                if !s.last.isEmpty {
                    Text(s.last).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(2)
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var memoryPane: some View {
        List {
            if let r = detail?.role {
                Section(tr("角色设定", "Profile")) {
                    if !r.description.isEmpty {
                        Text(r.description).font(.owBodyS).foregroundStyle(OW.text)
                    }
                    if !r.primaryProject.isEmpty {
                        LabeledContent(tr("主项目", "Primary project"), value: r.primaryProject)
                    }
                    if !r.projects.isEmpty {
                        LabeledContent(tr("关联项目", "Projects"), value: r.projects.joined(separator: ", "))
                    }
                    if let eng = r.engine, !eng.isEmpty {
                        let spec = [eng, r.model ?? "", r.effort ?? ""].filter { !$0.isEmpty }.joined(separator: " / ")
                        LabeledContent(tr("默认引擎", "Default engine"), value: spec)
                    } else {
                        LabeledContent(tr("默认引擎", "Default engine"), value: tr("跟随全局派发默认", "Follows global default"))
                    }
                    if let inst = r.instructions, !inst.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(tr("职责说明", "Instructions")).font(.owLabelS).foregroundStyle(OW.textDim)
                            Text(inst).font(.owBodyS).foregroundStyle(OW.text).lineLimit(8)
                        }
                    }
                }
            }
            if let autos = detail?.autoDecisions, !autos.isEmpty {
                Section(tr("最近记入的决策 (\(String(autos.count)))", "Recent decisions (\(String(autos.count)))")) {
                    ForEach(autos.prefix(10)) { d in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(d.text).font(.owBodyS).foregroundStyle(OW.text)
                            if !d.addedAt.isEmpty {
                                Text(TimeFormat.ago(iso: d.addedAt)).font(.owLabelS).foregroundStyle(OW.textDim)
                            }
                        }
                    }
                }
            }
            let cands = (detail?.candidates ?? []) + (detail?.projectCandidates ?? [])
            if !cands.isEmpty {
                Section(tr("待审记忆候选 (\(String(cands.count)))", "Pending memory candidates (\(String(cands.count)))")) {
                    ForEach(cands.prefix(10)) { c in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(c.text).font(.owBodyS).foregroundStyle(OW.text)
                            if !c.evidence.isEmpty {
                                Text(c.evidence).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(2)
                            }
                        }
                    }
                    Text(tr("候选晋升需人工确认，请在桌面端「角色与记忆」审阅。", "Candidate promotion requires confirmation on Desktop."))
                        .font(.owLabelS).foregroundStyle(OW.textDim)
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
    }

    private var composerBar: some View {
        VStack(spacing: 6) {
            if let cont = continuable {
                HStack(spacing: 6) {
                    ForEach(RoleSendMode.allCases, id: \.self) { m in
                        Button {
                            Haptics.selection()
                            sendMode = m
                        } label: {
                            Text(m.label)
                                .font(.owLabelS)
                                .foregroundStyle(effectiveMode == m ? .white : OW.textDim)
                                .padding(.horizontal, 10).padding(.vertical, 4)
                                .background(effectiveMode == m ? OW.accent : OW.surface2, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    if effectiveMode == .cont {
                        Text(tr("目标：\(cont.askTitle ?? cont.title)", "To: \(cont.askTitle ?? cont.title)"))
                            .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                        Spacer()
                    } else { Spacer() }
                }
                .padding(.horizontal, 16).padding(.top, 6)
            } else {
                HStack(spacing: 6) {
                    Text(tr("开启独立新会话", "Starts a new session"))
                        .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                    Spacer()
                }
                .padding(.horizontal, 16).padding(.top, 6)
            }
            HStack(spacing: 6) {
                if effectiveMode == .cont {
                    Text(composerEngine?.pickerLabel ?? "").font(.owLabelS).lineLimit(1)
                } else {
                    DraftEnginePicker(client: client, selection: $newEngine, defaultLabel: roleEngine?.pickerLabel)
                        .frame(minWidth: 44, minHeight: 44)
                }
                CodexFastButton(client: client, engine: composerEngine)
                Spacer(minLength: 0)
            }.padding(.horizontal, 16)
            CodexFastMessage(client: client)
            LiveQuotaButton(client: client, engine: composerEngine,
                            timezone: engineState?.timezone, verifiedSession: effectiveMode == .cont)
                .padding(.horizontal, 16)
            ComposerBar(
                text: $input,
                pendingImages: $pendingImages,
                pickerItems: $pickerItems,
                canSend: !sending,
                busy: sending,
                sendBlocked: client.codexFast.blocksSend(composerEngine?.provider),
                placeholder: effectiveMode == .cont ? tr("继续在当前会话跟 \(roleName) 说…", "Continue chatting with \(roleName)…") : tr("派新事项给 \(roleName)…", "Dispatch new work to \(roleName)…"),
                onSend: { Task { await submit() } },
                pendingUploads: pendingUploads,
                uploadingCount: uploadingCount,
                onRemoveUpload: { name in removeUpload(name) },
                onPickFiles: { fileImporterPresented = true },
                focused: $focused
            )
        }
        .background(.ultraThinMaterial)
        .poll(id: "role-engine-" + roleId) {
            let next = try? await client.state()
            if !Task.isCancelled { engineState = next }
            return .seconds(60)
        }
        .poll(id: effectiveMode == .cont ? continuable?.id : nil) {
            // 最近列表缺少真实模型和自定义账号标记，续聊时向目标任务核实。
            if effectiveMode == .cont, let id = continuable?.id {
                let state = try? await client.devMessages(id: id, tail: 1)
                if !Task.isCancelled { continued = (id, state?.quotaEngine) }
            } else { continued = nil }
            return .seconds(60)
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
                    notice = tr("一次最多附带 \(String(UploadLimits.maxFiles)) 个文件", "Up to \(String(UploadLimits.maxFiles)) files per message")
                    Haptics.error()
                    uploadingCount = max(0, uploadingCount - 1)
                    continue
                }
                let existingBytes = pendingUploads.reduce(Int64(0)) { $0 + $1.bytes }
                switch await readFileForUpload(url: url, existingTotalBytes: existingBytes) {
                case .fail(let msg):
                    notice = msg; Haptics.error()
                case .ok(let name, let data):
                    do {
                        let res = try await client.uploadFile(scope: sc, name: name, data: data)
                        withOWAnimation(.snappy) {
                            pendingUploads.removeAll { $0.name == res.name }
                            pendingUploads.append(AssistantUpload(name: res.name, bytes: res.bytes))
                        }
                    } catch {
                        notice = error.userMessage; Haptics.error()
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
        Task {
            do {
                let r = try await client.removeUpload(scope: sc, name: name)
                if !r.ok {
                    notice = r.msg.isEmpty ? tr("移除失败", "Failed to remove") : r.msg
                    Haptics.error()
                    return
                }
                withOWAnimation(.snappy) { pendingUploads.removeAll { $0.name == name } }
            } catch {
                notice = error.userMessage; Haptics.error()
            }
        }
    }

    private func submit() async {
        guard !client.codexFast.blocksSend(composerEngine?.provider) else { return }
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let imgs = pendingImages.map(\.payload)
        let sc = pendingUploads.isEmpty ? nil : uploadScope
        guard (!trimmed.isEmpty || !imgs.isEmpty || sc != nil), !sending, uploadingCount == 0 else { return }
        if effectiveMode != .cont, trimmed.isEmpty {
            notice = sc != nil
                ? tr("光有附件不知道要办什么：说一句话再发", "Add a short note with the files before sending")
                : tr("光有图不知道要办什么：说一句话再发", "Add a short note with the image before sending")
            Haptics.warning()
            return
        }
        sending = true
        defer { sending = false }
        do {
            if effectiveMode == .cont, let cont = continuable {
                let r = try await client.devSend(id: cont.id, text: trimmed, images: imgs, uploadScope: sc)
                if !r.ok { throw ApiError(code: 200, message: r.msg.isEmpty ? tr("没发出去", "Not sent") : r.msg) }
                input = ""; pendingImages = []; pendingUploads = []; uploadScope = nil
                Haptics.success()
                openTask(cont.id)
            } else {
                let r = try await client.assistantDispatchRole(roleId: roleId, text: trimmed, engine: newEngine, images: imgs, uploadScope: sc)
                if !r.ok { throw ApiError(code: 200, message: r.msg.isEmpty ? tr("没派出去", "Not dispatched") : r.msg) }
                input = ""; pendingImages = []; pendingUploads = []; uploadScope = nil; newEngine = nil
                Haptics.success()
                if let tid = r.taskId, !tid.isEmpty { openTask(tid) }
                else { await load() }
            }
        } catch {
            Haptics.error()
            notice = error.userMessage
        }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        async let d = try? client.roleDetail(id: roleId)
        do {
            sessions = try await client.roleSessions(role: roleId)
            error = nil
        } catch {
            self.error = error.userMessage
        }
        detail = await d
    }
}
