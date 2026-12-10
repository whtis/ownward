// V4「事项」Tab：合并桌面端的「手头事项」与「事项库」，零空桶、跨来源置顶「等你」，
// 顶部用「手头 | 自动运行 | 全部来源」胶囊分流；搜索时自动并入 /api/dev/recent 的更早会话。
import SwiftUI

struct AgentListView: View {
    let client: OwnwardClient
    let openTask: (String) -> Void
    let openDispatch: () -> Void
    var openRoles: () -> Void = {}
    var openThread: (_ taskId: String, _ threadIndex: Int) -> Void = { _, _ in }
    var openAssistant: (_ focus: String?) -> Void = { _ in }
    var pendingSessionIds: [String] = []
    var pendingRequestedAt: [String: Int64] = [:]
    var focus: Binding<WorkFocus?> = .constant(nil)

    @AppStorage("ownward.v4WorkSource") private var sourceRaw: String = WorkSourceFilter.hand.rawValue
    @State private var work: WorkListStore?
    @State private var recent: [RecentSession] = []
    @State private var attentionFilter: WorkAttentionFilter = .all
    @State private var roleFilter = ""
    @State private var query = ""
    @State private var showArchivedSheet = false
    @State private var searchHits: [SearchHit] = []
    @State private var searchingArchive = false
    @Environment(\.openURL) private var openURL

    private var source: WorkSourceFilter { WorkSourceFilter(rawValue: sourceRaw) ?? .hand }
    private var q: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        let items = work?.payload?.items ?? []
        let highlight = focusedCardId(items, focus: focus.wrappedValue)
        let roles = Array(Set(items.filter { !isPrWorkItem($0) }.map(whoName).filter { !$0.isEmpty })).sorted()
        let pendingCount = countMobilePendingAttention(
            items,
            pendingSessionIds: pendingSessionIds,
            query: q,
            role: roleFilter
        )
        let plainUnreadCount = countMobilePlainUnread(
            items,
            pendingSessionIds: pendingSessionIds,
            source: source,
            query: q,
            role: roleFilter
        )
        let plainUnreadIds = mobilePlainUnreadIds(
            items,
            pendingSessionIds: pendingSessionIds,
            source: source,
            query: q,
            role: roleFilter
        )
        let archivedCount = work?.payload?.archivedCount ?? 0
        let sections = v4WorkSections(
            items,
            recent: recent,
            pendingSessionIds: pendingSessionIds,
            source: source,
            query: q,
            role: roleFilter,
            pinned: work?.pinned ?? [],
            pendingRequestedAt: pendingRequestedAt,
            attentionFilter: attentionFilter
        )
        let displayedIds: Set<String> = {
            var s = Set<String>()
            for g in sections {
                for it in g.items { s.insert(it.id); if !it.links.sessionId.isEmpty { s.insert(it.links.sessionId) } }
                for it in g.seen { s.insert(it.id); if !it.links.sessionId.isEmpty { s.insert(it.links.sessionId) } }
                for (_, kids) in g.childrenByRoot {
                    for k in kids { s.insert(k.id); if !k.links.sessionId.isEmpty { s.insert(k.links.sessionId) } }
                }
            }
            return s
        }()
        let extraHits = q.count >= 2 ? searchHits.filter { !displayedIds.contains($0.taskId) } : []
        let toastBinding = Binding<ActionToast?>(
            get: { work?.toast },
            set: { work?.toast = $0 }
        )
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    filterBar(roles: roles, pendingCount: pendingCount, plainUnreadCount: plainUnreadCount, archivedCount: archivedCount)
                    if let work {
                        WorkListSection(
                            store: work,
                            groups: sections,
                            query: q,
                            allItems: items,
                            pendingSessionIds: pendingSessionIds,
                            source: source,
                            highlight: highlight
                        ) { openWork($0) }
                        if q.count >= 2 && (!extraHits.isEmpty || searchingArchive) {
                            searchHitsSection(extraHits, searching: searchingArchive, store: work)
                        }
                        if work.payload != nil, sections.isEmpty, extraHits.isEmpty, !searchingArchive, work.error == nil {
                            if attentionFilter != .all {
                                VStack(alignment: .leading, spacing: 10) {
                                    Text(attentionFilter == .pending
                                         ? tr("当前没有待处理事项", "No items waiting for you")
                                         : tr("已全部已读", "All caught up"))
                                        .listBody()
                                        .foregroundStyle(OW.textDim)
                                    Button(tr("查看全部", "View all")) {
                                        Haptics.selection()
                                        attentionFilter = .all
                                    }
                                    .font(.owLabel)
                                    .foregroundStyle(OW.accent)
                                    .buttonStyle(.plain)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(32)
                            } else {
                                EmptyHint(text: emptyMessage)
                            }
                        }
                    }
                    Spacer(minLength: 24)
                }
                .padding(.top, 4)
            }
            .onChange(of: highlight) { _, id in
                guard let id else { return }
                withOWAnimation(.snappy) { proxy.scrollTo(id, anchor: .center) }
                Haptics.success()
                Task { try? await Task.sleep(nanoseconds: 3_000_000_000); focus.wrappedValue = nil }
            }
        }
        .background(OW.bg)
        .actionToast(toastBinding)
        .navigationTitle(tr("事项", "Work"))
        .searchable(text: $query, prompt: tr("搜索标题、角色、项目或已归档会话", "Search titles, roles, projects or archived"))
        .toolbar {
            if !plainUnreadIds.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(tr("全部已读", "Read all")) {
                        Haptics.tap()
                        Task { await work?.markAllPlainUnread(ids: plainUnreadIds, includeAutomated: source != .hand) }
                    }
                    .font(.owLabelM)
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { Haptics.tap(); openDispatch() } label: { Image(systemName: "plus") }
                    .accessibilityLabel(tr("新建", "New"))
            }
        }
        .sheet(isPresented: $showArchivedSheet) {
            ArchivedSessionsSheet(
                client: client,
                openTask: { id in
                    showArchivedSheet = false
                    openTask(id)
                },
                openAssistant: { focus in
                    showArchivedSheet = false
                    openAssistant(focus)
                },
                onRestored: {
                    Task { await work?.refresh() }
                }
            )
        }
        .refreshable {
            Haptics.tap()
            await work?.refresh()
            if !q.isEmpty { await refreshRecent() }
        }
        .task {
            if work == nil { work = WorkListStore(client: client) }
            guard let work else { return }
            if work.timezone == nil { await work.loadTimezone() }
            await work.refreshPinned()
            await work.refresh()
            await work.stream()
        }
        .onChange(of: q.isEmpty) { _, empty in
            if !empty && recent.isEmpty { Task { await refreshRecent() } }
        }
        .task(id: q) {
            guard q.count >= 2 else { searchHits = []; searchingArchive = false; return }
            searchingArchive = true
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
            if let res = try? await client.searchSessions(query: q, limit: 30), res.ok {
                searchHits = res.hits
            } else {
                searchHits = []
            }
            searchingArchive = false
        }
        .poll(id: "v4-work-items") { await work?.refresh(); return .seconds(30) }
    }

    private var emptyMessage: String {
        if !q.isEmpty { return tr("没有匹配「\(q)」的事项", "Nothing matches “\(q)”") }
        switch source {
        case .hand: return tr("暂无手头事项，点右上角 + 新建或在主对话交代", "No active handoff items. Tap + or tell Main chat.")
        case .auto: return tr("最近没有自动运行的记录", "No automated runs recently")
        case .all: return tr("还没有事项", "No items yet")
        }
    }

    private func filterBar(roles: [String], pendingCount: Int, plainUnreadCount: Int, archivedCount: Int) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Button {
                    Haptics.selection()
                    attentionFilter = (attentionFilter == .pending) ? .all : .pending
                } label: {
                    HStack(spacing: 5) {
                        if attentionFilter != .pending && pendingCount > 0 {
                            Circle().fill(OW.warn).frame(width: 6, height: 6)
                        }
                        Text(tr("待处理 \(String(pendingCount))", "Action \(String(pendingCount))"))
                            .font(.owLabelS.monospacedDigit())
                    }
                    .foregroundStyle(attentionFilter == .pending ? OW.warn : (pendingCount > 0 ? OW.text : OW.textDim))
                    .padding(.horizontal, 11).padding(.vertical, 6)
                    .background(attentionFilter == .pending ? OW.warn.opacity(0.16) : OW.surface1, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(attentionFilter == .pending ? .isSelected : [])

                Button {
                    Haptics.selection()
                    attentionFilter = (attentionFilter == .unread) ? .all : .unread
                } label: {
                    HStack(spacing: 5) {
                        if attentionFilter != .unread && plainUnreadCount > 0 {
                            Circle().fill(OW.accent).frame(width: 6, height: 6)
                        }
                        Text(tr("未读 \(String(plainUnreadCount))", "Unread \(String(plainUnreadCount))"))
                            .font(.owLabelS.monospacedDigit())
                    }
                    .foregroundStyle(attentionFilter == .unread ? OW.accent : (plainUnreadCount > 0 ? OW.text : OW.textDim))
                    .padding(.horizontal, 11).padding(.vertical, 6)
                    .background(attentionFilter == .unread ? OW.accent.opacity(0.14) : OW.surface1, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(attentionFilter == .unread ? .isSelected : [])

                ForEach(WorkSourceFilter.allCases, id: \.self) { f in
                    Button {
                        Haptics.selection()
                        sourceRaw = f.rawValue
                    } label: {
                        Text(f.label)
                            .font(.owLabelS)
                            .foregroundStyle(source == f ? OW.accent : OW.textDim)
                            .padding(.horizontal, 11).padding(.vertical, 6)
                            .background(source == f ? OW.accent.opacity(0.14) : OW.surface1, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(source == f ? .isSelected : [])
                }
                if !roles.isEmpty {
                    Menu {
                        Button(tr("全部角色", "All roles")) { roleFilter = "" }
                        ForEach(roles, id: \.self) { r in
                            Button(r) { roleFilter = r }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(roleFilter.isEmpty ? tr("角色", "Role") : roleFilter).font(.owLabelS).lineLimit(1)
                            Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold))
                        }
                        .foregroundStyle(roleFilter.isEmpty ? OW.textDim : OW.accent)
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .background(roleFilter.isEmpty ? OW.surface1 : OW.accent.opacity(0.14), in: Capsule())
                    }
                }
                if archivedCount > 0 {
                    Button {
                        Haptics.tap()
                        presentOW { showArchivedSheet = true }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "archivebox").font(.system(size: 11))
                            Text(tr("已归档 \(String(archivedCount))", "Archived \(String(archivedCount))"))
                                .font(.owLabelS.monospacedDigit())
                        }
                        .foregroundStyle(OW.textDim)
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .background(OW.surface1, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 6)
        }
    }

    @ViewBuilder
    private func searchHitsSection(_ hits: [SearchHit], searching: Bool, store: WorkListStore) -> some View {
        SectionHeader(
            text: searching
                ? tr("正在检索已归档与全文…", "Searching archived & full text…")
                : tr("归档与全文命中 \(String(hits.count))", "Archived & full-text matches \(String(hits.count))")
        )
        ForEach(hits) { hit in
            HStack(alignment: .top, spacing: 10) {
                Button {
                    Haptics.tap()
                    if hit.taskId.hasPrefix("as:") {
                        openAssistant(askKeyOf(hit.taskId))
                    } else {
                        openTask(hit.taskId)
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(hit.title.isEmpty ? hit.taskId : hit.title)
                                .font(.owBodyS.weight(.medium))
                                .foregroundStyle(OW.text)
                                .lineLimit(1)
                            if hit.archived {
                                Text(tr("已归档", "Archived"))
                                    .font(.owLabelS)
                                    .foregroundStyle(OW.textDim)
                                    .padding(.horizontal, 6).padding(.vertical, 1)
                                    .background(OW.surface2, in: Capsule())
                            }
                            Spacer(minLength: 4)
                            if hit.lastAt > 0 {
                                Text(TimeFormat.ago(epochMs: hit.lastAt))
                                    .font(.owLabelS).foregroundStyle(OW.textDim)
                            }
                        }
                        if let snippet = hit.snippet, !snippet.isEmpty {
                            Text(snippet)
                                .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(2)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if hit.archived {
                    Button(tr("恢复", "Restore")) {
                        Haptics.tap()
                        Task {
                            await store.restoreSession(hit.taskId)
                            searchHits.removeAll { $0.taskId == hit.taskId }
                        }
                    }
                    .font(.owLabelS.weight(.semibold))
                    .foregroundStyle(OW.accent)
                    .buttonStyle(.plain)
                    .padding(.top, 2)
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 8)
            Divider().padding(.leading, 16)
        }
    }

    private func openWork(_ it: WorkItem) {
        Haptics.tap()
        if canAutoMarkSeen(it) {
            Task { await work?.markSeen([it.id], silent: true) }
        }
        switch workTarget(it) {
        case let .session(id, n): if let n { openThread(id, n) } else { openTask(id) }
        case let .url(u): if let url = URL(string: u) { openURL(url) }
        case .assistant: openAssistant(askKeyOf(it.id))
        case .none: break
        }
    }

    private func refreshRecent() async {
        if let list = try? await client.recentSessions() { recent = list }
    }
}

private struct ArchivedSessionsSheet: View {
    let client: OwnwardClient
    let openTask: (String) -> Void
    let openAssistant: (String?) -> Void
    let onRestored: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var archivedTasks: [RecentSession] = []
    @State private var archivedAssistantKeys: [(key: String, at: String)] = []
    @State private var loading = true
    @State private var busyIds: Set<String> = []
    @State private var error: String?
    @State private var toast: String?

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    Text(error).font(.owBodyS).foregroundStyle(OW.danger).listRowBackground(Color.clear)
                }
                if loading {
                    HStack { Spacer(); ProgressView(); Spacer() }.listRowBackground(Color.clear)
                } else if archivedTasks.isEmpty && archivedAssistantKeys.isEmpty {
                    Text(tr("暂无已归档会话", "No archived sessions"))
                        .caption()
                        .listRowBackground(Color.clear)
                } else {
                    if !archivedTasks.isEmpty {
                        Section(tr("已归档会话 (\(String(archivedTasks.count)))", "Archived sessions (\(String(archivedTasks.count)))")) {
                            ForEach(archivedTasks) { s in
                                HStack(spacing: 10) {
                                    Button {
                                        Haptics.tap()
                                        openTask(s.id)
                                    } label: {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(s.title.isEmpty ? s.id : s.title)
                                                .font(.owBodyS.weight(.medium))
                                                .foregroundStyle(OW.text)
                                                .lineLimit(2)
                                            let meta = [s.roleName ?? "", s.project, s.lastAt > 0 ? TimeFormat.ago(epochMs: s.lastAt) : ""]
                                                .filter { !$0.isEmpty }.joined(separator: " · ")
                                            if !meta.isEmpty {
                                                Text(meta).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                                            }
                                        }
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)

                                    Button(tr("恢复", "Restore")) {
                                        Task { await restore(id: s.id) }
                                    }
                                    .font(.owLabelS.weight(.semibold))
                                    .foregroundStyle(OW.accent)
                                    .buttonStyle(.bordered)
                                    .disabled(busyIds.contains(s.id))
                                }
                            }
                        }
                    }
                    if !archivedAssistantKeys.isEmpty {
                        Section(tr("已归档主对话事卡 (\(String(archivedAssistantKeys.count)))", "Archived main chat cards (\(String(archivedAssistantKeys.count)))")) {
                            ForEach(archivedAssistantKeys, id: \.key) { entry in
                                HStack(spacing: 10) {
                                    Button {
                                        Haptics.tap()
                                        openAssistant(entry.key)
                                    } label: {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(tr("主对话事卡 · \(String(entry.key.prefix(12)))", "Main chat card · \(String(entry.key.prefix(12)))"))
                                                .font(.owBodyS.weight(.medium))
                                                .foregroundStyle(OW.text)
                                            if !entry.at.isEmpty {
                                                Text(TimeFormat.ago(iso: entry.at))
                                                    .font(.owLabelS).foregroundStyle(OW.textDim)
                                            }
                                        }
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)

                                    Button(tr("恢复", "Restore")) {
                                        Task { await restore(id: "as:\(entry.key)") }
                                    }
                                    .font(.owLabelS.weight(.semibold))
                                    .foregroundStyle(OW.accent)
                                    .buttonStyle(.bordered)
                                    .disabled(busyIds.contains("as:\(entry.key)"))
                                }
                            }
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(OW.bg)
            .navigationTitle(tr("已归档", "Archived"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(tr("关闭", "Close")) { dismiss() }
                }
            }
            .toast($toast)
            .task { await load() }
            .refreshable { await load() }
        }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        async let rec = try? client.recentSessions(archived: true)
        async let idx = try? client.archivedSessions()
        if let list = await rec {
            archivedTasks = list.sorted { $0.lastAt > $1.lastAt }
        }
        if let res = await idx, res.ok {
            archivedAssistantKeys = res.assistantArchived
                .map { (key: $0.key, at: $0.value) }
                .sorted { $0.at > $1.at }
            error = nil
        } else if archivedTasks.isEmpty {
            error = tr("已归档列表加载失败", "Failed to load archived list")
        }
    }

    private func restore(id: String) async {
        guard !busyIds.contains(id) else { return }
        busyIds.insert(id)
        defer { busyIds.remove(id) }
        do {
            _ = try await client.archiveSessions(ids: [id], restore: true)
            Haptics.success()
            toast = tr("已恢复到工作中", "Restored to active")
            archivedTasks.removeAll { $0.id == id }
            if id.hasPrefix("as:") {
                let k = String(id.dropFirst(3))
                archivedAssistantKeys.removeAll { $0.key == k }
            }
            onRestored()
        } catch {
            Haptics.error()
            toast = error.userMessage
        }
    }
}
