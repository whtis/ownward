import SwiftUI

private func chatResult<Value: Sendable>(_ load: () async throws -> Value) async -> Result<Value, Error> {
    do { return .success(try await load()) }
    catch { return .failure(error) }
}

@MainActor @Observable
private final class ChatListStore {
    let client: OwnwardClient
    private(set) var assistant: AssistantState?
    private var work: WorkItemsPayload?
    private let workOrder = WorkSnapshotOrder(polling: true)
    private var recent: [RecentSession] = []
    private var archive: [RecentSession] = []
    private var archiveError: String?
    private var generation = 0
    private var searchGeneration = 0
    private var activeSearch: ChatSearch?
    private var resultSearch: ChatSearch?
    private var hits: [SearchHit] = []
    var index: ChatIndex?
    var timezone: String?
    var error: String?
    var searchError: String?
    var searching = false
    var toast: ActionToast?
    var mutating: Set<String> = []
    var pending: Set<String> = [] { didSet { if pending != oldValue { rebuildIndex() } } }

    init(client: OwnwardClient) { self.client = client }

    var breaker: BreakerIncident? { assistant?.breaker }
    func results(for search: ChatSearch) -> [SearchHit] { resultSearch == search ? hits : [] }

    private func rebuildIndex() {
        index = ChatIndex(assistant: assistant, items: work?.items ?? [], pinned: work?.pinned ?? [],
                          recent: recent, archived: archive, pending: pending, assistantName: assistant?.name ?? "Ownward")
    }

    func refresh() async {
        generation += 1
        let token = generation
        async let st = chatResult { try await client.assistant() }
        let request = workOrder.beginRequest()
        async let board = chatResult { try await client.workItems() }
        async let sessions = chatResult { try await client.recentSessions() }
        let (a, w, r) = await (st, board, sessions)
        guard !Task.isCancelled else { return }
        if case .success(let value) = w, workOrder.receive(value, request: request) == .apply {
            work = value
            if token != generation { rebuildIndex() }
        }
        guard token == generation else { return }
        var failures: [String] = []
        switch a {
        case .success(let value): assistant = value
        case .failure(let e): failures.append(tr("主助手加载失败", "Assistant unavailable") + " · " + e.userMessage)
        }
        if case .failure(let e) = w, workOrder.isCurrent(request) {
            failures.append(tr("事项加载失败", "Work unavailable") + " · " + e.userMessage)
        }
        switch r {
        case .success(let value): recent = value
        case .failure(let e): failures.append(tr("历史会话加载失败", "History unavailable") + " · " + e.userMessage)
        }
        error = failures.first
        rebuildIndex()
        if timezone == nil, let state = try? await client.state() { timezone = state.timezone }
    }

    /// 空查询只在归档页请求主助手的历史摘要。输入变化时既取消旧请求，也检查响应对应的查询。
    func search(_ request: ChatSearch) async {
        activeSearch = request
        let query = request.query
        let showArchive = request.scope == .archive
        searchGeneration += 1
        let token = searchGeneration
        searchError = nil
        guard !query.isEmpty || showArchive else {
            searching = false
            return
        }
        searching = true
        if !query.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
        guard !Task.isCancelled, token == searchGeneration else { return }
        async let history = chatResult { try await client.searchSessions(query: query, limit: 100, history: true, scope: request.scope.searchScope) }
        if showArchive || archive.isEmpty || archiveError != nil {
            let older = await chatResult { try await client.recentSessions(archived: true) }
            guard !Task.isCancelled, token == searchGeneration else { return }
            switch older {
            case .success(let value):
                archive = value
                archiveError = nil
                rebuildIndex()
            case .failure(let e): archiveError = e.userMessage
            }
        }
        let response = await history
        guard !Task.isCancelled, token == searchGeneration else { return }
        searching = false
        if let archiveError { searchError = tr("归档加载失败", "Archive unavailable") + " · " + archiveError }
        switch response {
        case .success(let value) where value.ok:
            hits = value.hits
            resultSearch = request
        case .success: searchError = tr("历史搜索失败", "History search failed")
        case .failure(let e): searchError = tr("历史搜索失败", "History search failed") + " · " + e.userMessage
        }
    }

    func togglePin(_ row: ChatRow) async {
        guard let item = row.work, let pin = pinRefOfItem(item), mutating.insert(row.id).inserted else { return }
        defer { mutating.remove(row.id) }
        do {
            try await client.setSessionPinned(kind: pin.kind, ref: pin.ref, pin: row.pinnedAt == nil,
                                              project: item.who.project, title: row.title).requireOk()
            Haptics.success()
            await refresh()
        } catch { toast = ActionToast(message: error.userMessage); Haptics.error() }
    }

    func setArchive(_ row: ChatRow, archived: Bool, undo: SessionArchiveResult? = nil) async {
        guard (!archived || row.canArchive), mutating.insert(row.id).inserted else { return }
        do {
            let result: SessionArchiveResult
            if row.isAssistant {
                result = try await client.assistantArchive(threadId: askKeyOf(row.id), archived: archived, undo: undo)
            } else {
                result = try await client.archiveSessions(ids: [row.archiveId], restore: !archived)
            }
            guard result.ok else { throw ApiError(code: 200, message: firstError(result.msg)) }
            hits.removeAll { $0.taskId == row.id || $0.taskId == row.archiveId }
            if !archived { archive.removeAll { $0.id == row.archiveId } }
            if archived {
                toast = ActionToast(message: tr("会话已归档", "Chat archived"), actionLabel: tr("撤销", "Undo")) { [weak self] in
                    Task { await self?.setArchive(row, archived: false, undo: result) }
                }
            } else {
                toast = ActionToast(message: tr("会话已恢复", "Chat restored"))
            }
            Haptics.success()
            mutating.remove(row.id)
            await refresh()
            if let request = activeSearch {
                await search(request)
            }
        } catch { mutating.remove(row.id); toast = ActionToast(message: error.userMessage); Haptics.error() }
    }

    var batchBusy = false

    func batch(_ rows: [ChatRow]) -> ChatBatch {
        ChatBatch(rows: rows, items: work?.items ?? [], pending: pending)
    }

    func archive(_ ids: [String], skipped: Int = 0, undo: SessionArchiveResult? = nil) async -> Bool {
        guard !batchBusy, !ids.isEmpty else { return false }
        guard ids.count <= 200 else {
            toast = ActionToast(message: tr("每次最多归档 200 个会话", "Archive up to 200 chats at a time"))
            return false
        }
        batchBusy = true
        defer { batchBusy = false }
        do {
            let result = try await client.archiveBatch(ids: ids, undo: undo)
            guard result.ok, !result.ids.isEmpty else { throw ApiError(code: 200, message: firstError(result.msg)) }
            let done = String(result.ids.count)
            let omitted = String(skipped + ids.count - result.ids.count)
            hits.removeAll { result.ids.contains($0.taskId) }
            if undo == nil {
                toast = ActionToast(message: tr("已归档 \(done) 个会话，跳过 \(omitted) 个", "Archived \(done), skipped \(omitted)"),
                                    actionLabel: tr("撤销", "Undo")) { [weak self] in
                    Task { _ = await self?.archive(result.ids, undo: result) }
                }
            } else {
                archive.removeAll { result.ids.contains($0.id) }
                toast = ActionToast(message: tr("已恢复 \(done) 个会话，跳过 \(omitted) 个", "Restored \(done), skipped \(omitted)"))
            }
            Task {
                await refresh()
                if let request = activeSearch { await search(request) }
            }
            return true
        } catch {
            toast = ActionToast(message: error.userMessage)
            return false
        }
    }

    func markRead(_ ids: [String], undo: Bool = false) async -> Bool {
        guard !batchBusy, !ids.isEmpty else { return false }
        guard ids.count <= 500 else {
            toast = ActionToast(message: tr("每次最多标记 500 个会话", "Mark up to 500 chats at a time"))
            return false
        }
        batchBusy = true
        defer { batchBusy = false }
        do {
            if undo {
                try await client.workItemsUnread(ids: ids).requireOk()
                toast = ActionToast(message: tr("已标为未读", "Marked as unread"))
            } else {
                let result = try await client.workItemsSeenAll(ids: ids, includeAutomated: false)
                guard result.ok else { throw ApiError(code: 200, message: firstError(result.msg)) }
                if result.marked.isEmpty {
                    toast = ActionToast(message: tr("暂无普通未读项", "No plain unread items"))
                } else {
                    let done = String(result.marked.count)
                    toast = ActionToast(message: tr("已将 \(done) 项标为已读", "Marked \(done) read"),
                                        actionLabel: tr("撤销", "Undo")) { [weak self] in
                        Task { _ = await self?.markRead(result.marked, undo: true) }
                    }
                }
            }
            Task { await refresh() }
            return true
        } catch {
            toast = ActionToast(message: error.userMessage)
            return false
        }
    }

    private func firstError(_ message: String) -> String {
        message.isEmpty ? tr("操作失败", "Action failed") : message
    }
}

struct ChatListView: View {
    let open: (Route) -> Void
    let newChat: (() -> Void)?
    let archiveOnly: Bool
    let pendingSessionIds: [String]
    @State private var store: ChatListStore
    @State private var scope = ChatScope.all
    @State private var query = ""
    @FocusState private var editing: Bool
    @State private var roomToOpen: String?
    @State private var picking = false
    @State private var picked = Set<String>()

    init(client: OwnwardClient, pendingSessionIds: [String], initialQuery: String = "", archiveOnly: Bool = false,
         open: @escaping (Route) -> Void, newChat: (() -> Void)? = nil) {
        self.open = open
        self.newChat = newChat
        self.archiveOnly = archiveOnly
        _query = State(initialValue: initialQuery)
        _scope = State(initialValue: archiveOnly ? .archive : .all)
        self.pendingSessionIds = pendingSessionIds
        _store = State(initialValue: ChatListStore(client: client))
    }

    private var q: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var request: ChatSearch { ChatSearch(query: q, scope: scope) }

    var body: some View {
        let rows = store.index?.visible(scope: scope, query: q, hits: store.results(for: request)) ?? []
        VStack(spacing: 0) {
            if picking {
                batchBar(store.batch(rows.filter { picked.contains($0.id) }))
            } else {
                searchBar
                if !archiveOnly { scopeBar } else { Spacer().frame(height: 8) }
            }
            Divider()
            if let incident = store.breaker { AssistantBreakerBanner(incident: incident) }
            if let error = store.error ?? store.searchError {
                HStack {
                    Text(error).font(.owBodyS).foregroundStyle(OW.danger)
                    Spacer()
                    Button(tr("重试", "Retry")) { Task { await reload() } }
                }
                .padding(.horizontal, 16).frame(minHeight: 44)
            }
            List {
                if !picking, q.isEmpty, scope == .all || scope == .assistant,
                   let state = store.assistant, let controls = store.index?.otherControls, !controls.isEmpty {
                    AssistantControls(client: store.client, state: state, controls: controls,
                                      notice: { store.toast = ActionToast(message: $0) }) { await store.refresh() }
                        .listRowBackground(Color.clear)
                }
                ForEach(rows) { row in
                    Button {
                        if picking {
                            if !picked.insert(row.id).inserted { picked.remove(row.id) }
                        } else { select(row) }
                    } label: {
                        HStack(spacing: 10) {
                            if picking {
                                Image(systemName: picked.contains(row.id) ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(picked.contains(row.id) ? OW.accent : OW.textDim)
                                    .accessibilityHidden(true)
                            }
                            ChatListCell(row: row, timezone: store.timezone, query: q)
                        }.contentShape(Rectangle())
                    }
                    .accessibilityAddTraits(picked.contains(row.id) ? .isSelected : [])
                    .disabled(store.batchBusy || (picking && row.archived))
                    .buttonStyle(.plain)
                    .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
                    .listRowBackground(Color.clear)
                    .listRowSeparatorTint(OW.outlineFaint)
                    .contextMenu { if !picking { actions(row) } }
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) { if !picking { actions(row) } }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.immediately)
            .overlay {
                if rows.isEmpty, store.error == nil, store.searchError == nil, store.index?.otherControls.isEmpty != false || !q.isEmpty || scope == .archive || scope == .roles {
                    if store.index == nil || store.searching { loading }
                    else { empty }
                }
            }
            .refreshable { await reload() }
        }
        .background(OW.bg)
        .navigationTitle(archiveOnly ? tr("已归档", "Archive") : tr("会话", "Chats"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if scope != .archive {
                ToolbarItem(placement: .topBarLeading) {
                    Button(picking ? tr("取消", "Cancel") : tr("多选", "Select")) {
                        editing = false
                        roomToOpen = nil
                        picking.toggle()
                        picked.removeAll()
                    }
                    .disabled(store.batchBusy || !store.mutating.isEmpty || (!picking && rows.isEmpty))
                }
            }
            if picking {
                ToolbarItem(placement: .topBarTrailing) {
                    Text(tr("已选 \(String(rows.filter { picked.contains($0.id) && !$0.archived }.count))", "\(String(rows.filter { picked.contains($0.id) && !$0.archived }.count)) selected"))
                        .font(.owLabelM)
                }
            } else if let newChat {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { editing = false; newChat() } label: { Image(systemName: "square.and.pencil") }
                        .accessibilityLabel(tr("新建会话", "New chat"))
                }
            }
        }
        .actionToast($store.toast)
        .onChange(of: pendingSessionIds, initial: true) { _, ids in store.pending = Set(ids.filter { !$0.isEmpty }) }
        .poll(id: "chats") {
            await store.refresh()
            return visibleTurnControls(store.assistant).isEmpty ? .seconds(10) : .seconds(3)
        }
        .task(id: request) {
            await store.search(request)
        }
        .task(id: roomToOpen) {
            guard let id = roomToOpen else { return }
            defer { if roomToOpen == id { roomToOpen = nil } }
            do {
                let detail = try await store.client.workItemDetail(id: id)
                guard !Task.isCancelled else { return }
                if let task = detail.item?.id, !task.isEmpty { open(.task(task)) }
                else { store.toast = ActionToast(message: tr("该协作室暂无可打开的任务", "No task is available in this room")) }
            } catch { if !Task.isCancelled { store.toast = ActionToast(message: error.userMessage) } }
        }
    }

    private func endPicking() {
        picked.removeAll()
        picking = false
    }

    private func batchBar(_ batch: ChatBatch) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 20) {
                Button(tr("归档", "Archive")) {
                    if batch.archiveIds.isEmpty {
                        store.toast = ActionToast(message: tr("已跳过所选会话，进行中、待处理、协作子任务或长期会话无法批量归档", "Skipped all. Active chats, pending actions, subtasks and role threads cannot be batch archived."))
                    } else {
                        Task { if await store.archive(batch.archiveIds, skipped: batch.skipped) { endPicking() } }
                    }
                }.disabled(batch.rows.isEmpty)
                Button(tr("标为已读", "Mark as read")) {
                    Task { if await store.markRead(batch.readIds) { endPicking() } }
                }.disabled(batch.readIds.isEmpty)
                Button(tr("一起问", "Ask together")) {
                    guard let text = batch.draft() else {
                        store.toast = ActionToast(message: tr("摘要太长，请少选几个会话", "Summaries too long. Select fewer chats."))
                        return
                    }
                    endPicking()
                    open(.draft(.assistant, text: text))
                }.disabled(batch.rows.count < 2)
            }
            .font(.owBodyM)
            .buttonStyle(.bordered)
            .controlSize(.large)
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
        }.disabled(store.batchBusy)
    }

    private func reload() async {
        async let refresh: Void = store.refresh()
        await store.search(request)
        await refresh
    }

    private func select(_ row: ChatRow) {
        Haptics.tap()
        editing = false
        roomToOpen = nil
        if row.isRoom && (row.work?.links.sessionId.isEmpty != false || row.work?.links.sessionId == row.id) {
            roomToOpen = row.id
        } else {
            open(row.route)
        }
    }

    @ViewBuilder private func actions(_ row: ChatRow) -> some View {
        if row.archived || row.canArchive {
            Button {
                Task { await store.setArchive(row, archived: !row.archived) }
            } label: {
                Label(row.archived ? tr("恢复", "Restore") : tr("归档", "Archive"),
                      systemImage: row.archived ? "tray.and.arrow.up" : "archivebox")
            }
            .disabled(store.mutating.contains(row.id))
        }
        if !row.archived, let work = row.work, pinRefOfItem(work) != nil {
            Button { Task { await store.togglePin(row) } } label: {
                Label(row.pinnedAt == nil ? tr("置顶", "Pin") : tr("取消置顶", "Unpin"),
                      systemImage: row.pinnedAt == nil ? "pin" : "pin.slash")
            }
            .tint(OW.accent)
            .disabled(store.mutating.contains(row.id))
        }
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(OW.textDim).accessibilityHidden(true)
            TextField(tr("搜索会话、角色、项目或正文", "Search chats, roles, projects or messages"), text: $query)
                .font(.owBody).focused($editing).autocorrectionDisabled()
                .textInputAutocapitalization(.never).submitLabel(.search).onSubmit { editing = false }
            if store.searching { ProgressView().controlSize(.small) }
            if !query.isEmpty {
                Button { query = "" } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(OW.textDim)
                        .frame(width: 44, height: 44)
                }
                .accessibilityLabel(tr("清除搜索", "Clear search"))
            }
        }
        .padding(.leading, 14).padding(.trailing, query.isEmpty ? 12 : 0).frame(minHeight: 44)
        .background(OW.surface2, in: RoundedRectangle(cornerRadius: 14))
        .padding(.horizontal, 16).padding(.top, 8)
    }

    private var scopeBar: some View {
        ViewThatFits(in: .horizontal) {
            filters
            ScrollView(.horizontal, showsIndicators: false) { filters }
        }
        .padding(.horizontal, 16)
    }

    private var filters: some View {
        HStack(spacing: 16) {
            ForEach(ChatScope.allCases, id: \.self) { item in
                Button {
                    Haptics.selection()
                    scope = item
                } label: {
                    Text(item.label).font(.owBodyM.weight(scope == item ? .semibold : .regular))
                        .fixedSize().foregroundStyle(scope == item ? OW.accent : OW.textDim)
                        .frame(minWidth: 44, minHeight: 48).contentShape(Rectangle())
                        .overlay(alignment: .bottom) {
                            if item == scope { Capsule().fill(OW.accent).frame(height: 2) }
                        }
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(item == scope ? .isSelected : [])
            }
            Spacer(minLength: 0)
        }
    }

    private var loading: some View {
        VStack(spacing: 0) {
            ForEach(0..<5) { _ in
                HStack(spacing: 12) {
                    Circle().fill(OW.surface2).frame(width: 44, height: 44)
                    VStack(alignment: .leading, spacing: 8) {
                        Capsule().fill(OW.surface2).frame(width: 170, height: 12)
                        Capsule().fill(OW.surface1).frame(height: 10)
                    }
                }
                .frame(height: 88)
            }
            Spacer()
        }
        .padding(.horizontal, 16)
        .accessibilityElement(children: .ignore).accessibilityLabel(tr("正在载入会话", "Loading chats"))
    }

    @ViewBuilder private var empty: some View {
        if !q.isEmpty {
            ContentUnavailableView(tr("没有匹配的会话", "No matching chats"), systemImage: "magnifyingglass", description: Text(q))
        } else if scope == .archive {
            ContentUnavailableView(tr("暂无归档会话", "No archived chats"), systemImage: "archivebox")
        } else {
            ContentUnavailableView {
                Label(tr("还没有会话", "No chats yet"), systemImage: "bubble.left.and.bubble.right")
            } description: {
                Text(tr("找主助手聊聊，或直接选择角色。", "Talk to your assistant or choose a role."))
            } actions: {
                if let newChat { Button(tr("新建会话", "New chat"), action: newChat).buttonStyle(.borderedProminent) }
            }
        }
    }
}

private struct ChatListCell: View {
    let row: ChatRow
    let timezone: String?
    let query: String
    @Environment(\.dynamicTypeSize) private var typeSize

    private func highlighted(_ text: String) -> Text {
        guard !query.isEmpty else { return Text(text) }
        var label = AttributedString(text)
        for word in query.split(whereSeparator: \.isWhitespace) {
            if let match = label.range(of: String(word), options: .caseInsensitive) {
                label[match].inlinePresentationIntent = .stronglyEmphasized
                label[match].underlineStyle = .single
            }
        }
        return Text(label)
    }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            avatar.accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
                layout {
                    highlighted(row.title).font(.owBody.weight(.semibold)).foregroundStyle(OW.text)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1).frame(maxWidth: .infinity, alignment: .leading)
                    if row.lastAt > 0 {
                        Text(TimeFormat.short(Date(timeIntervalSince1970: Double(row.lastAt) / 1000), timezone: timezone))
                            .font(.owLabelM.monospacedDigit()).foregroundStyle(OW.textDim).fixedSize()
                    }
                }
                if !row.preview.isEmpty {
                    highlighted(row.preview).font(.owBodyM).foregroundStyle(OW.textSecondary)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : (query.isEmpty ? 1 : 2))
                }
                HStack(spacing: 6) {
                    if row.pinnedAt != nil {
                        Image(systemName: "pin.fill").accessibilityLabel(tr("置顶", "Pinned"))
                    }
                    highlighted([row.identity, row.project].filter { !$0.isEmpty }.joined(separator: " · "))
                        .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    Spacer(minLength: 0)
                    status
                }
                .font(.owLabelM).foregroundStyle(OW.textDim)
            }
        }
        .frame(minHeight: 60)
        .padding(.vertical, 12)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var avatar: some View {
        if row.isAssistant {
            Image("ShibaAvatar").resizable().scaledToFill().frame(width: 44, height: 44)
                .clipShape(RoundedRectangle(cornerRadius: 13))
        } else {
            let color = Color(hexString: row.work.map(itemColor) ?? roleColor(row.identity))
            ZStack {
                Circle().fill(color.opacity(0.14))
                if row.isRoom { Image(systemName: "person.2").foregroundStyle(OW.text) }
                else { Text(String(row.identity.prefix(1)).uppercased()).font(.owTitleM).foregroundStyle(OW.text) }
            }
            .dynamicTypeSize(...DynamicTypeSize.xLarge).frame(width: 44, height: 44)
        }
    }

    @ViewBuilder private var status: some View {
        if row.archived {
            Text(tr("已归档", "Archived"))
        } else {
            switch row.signal.kind {
            case .action:
                Text(row.signal.actionTag?.label ?? tr("待处理", "Action needed"))
                    .foregroundStyle(row.signal.actionTag == .error ? OW.danger : OW.warn)
            case .running:
                HStack(spacing: 4) {
                    Circle().frame(width: 7, height: 7)
                    Text(tr("进行中", "Running"))
                }.foregroundStyle(OW.accent)
            case .unread:
                if let count = row.signal.unreadCount {
                    Text(String(count)).font(.owLabelM.monospacedDigit())
                        .foregroundStyle(OW.onAccent).padding(.horizontal, 6).frame(minWidth: 18, minHeight: 18)
                        .background(OW.accent, in: Capsule())
                        .accessibilityLabel(tr("\(String(count)) 条未读", "\(String(count)) unread"))
                } else {
                    Circle().fill(OW.accent).frame(width: 9, height: 9)
                        .accessibilityLabel(tr("未读", "Unread"))
                }
            case .read: EmptyView()
            }
        }
    }
}
