// V4「事项」Tab：合并桌面端的「手头事项」与「事项库」，零空桶、跨来源置顶「等你」，
// 主行只按处理状态筛选，来源/角色放菜单。全文与归档统一使用会话列表。
import SwiftUI

struct AgentListView: View {
    let client: OwnwardClient
    let openTask: (String) -> Void
    let openDispatch: () -> Void
    let openChats: (_ query: String, _ archived: Bool) -> Void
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
        let toastBinding = Binding<ActionToast?>(
            get: { work?.toast },
            set: { work?.toast = $0 }
        )
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    filterBar(roles: roles, pendingCount: pendingCount, plainUnreadCount: plainUnreadCount, archivedCount: archivedCount)
                    if !q.isEmpty {
                        Button {
                            openChats(q, false)
                        } label: {
                            Label(tr("搜索会话正文和归档", "Search messages and archives"), systemImage: "magnifyingglass")
                                .font(.owBodyM).frame(minHeight: 44)
                        }.padding(.horizontal, 16)
                    }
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
                        if work.payload != nil, sections.isEmpty, work.error == nil {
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
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, prompt: tr("搜索事项、角色或项目", "Search work, roles or projects"))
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
        .poll(id: "v4-work-items") { await work?.refresh(); return .seconds(30) }
    }

    private var emptyMessage: String {
        if !q.isEmpty { return tr("没有匹配「\(q)」的事项", "Nothing matches “\(q)”") }
        switch source {
        case .hand: return tr("暂无手头事项，点右上角 + 新建", "No active items. Tap + to start.")
        case .auto: return tr("最近没有自动运行的记录", "No automated runs recently")
        case .all: return tr("还没有事项", "No items yet")
        }
    }

    private func filterBar(roles: [String], pendingCount: Int, plainUnreadCount: Int, archivedCount: Int) -> some View {
        HStack(spacing: 12) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 16) {
                    statusFilter(.all, label: tr("全部", "All"), count: 0)
                    statusFilter(.pending, label: tr("待处理", "Action"), count: pendingCount)
                    statusFilter(.unread, label: tr("未读", "Unread"), count: plainUnreadCount)
                }
            }
            Menu {
                Picker(tr("来源", "Source"), selection: $sourceRaw) {
                    ForEach(WorkSourceFilter.allCases, id: \.self) { f in
                        Text(f.label).tag(f.rawValue)
                    }
                }
                if !roles.isEmpty || !roleFilter.isEmpty {
                    Menu(tr("角色", "Role")) {
                        Picker(tr("角色", "Role"), selection: $roleFilter) {
                            Text(tr("全部角色", "All roles")).tag("")
                            ForEach(roles, id: \.self) { r in Text(r).tag(r) }
                        }
                    }
                }
                Divider()
                Button(tr("已归档 \(String(archivedCount))", "Archived \(String(archivedCount))"),
                       systemImage: "archivebox") { openChats(q, true) }
            } label: {
                Label(roleFilter.isEmpty ? source.label : roleFilter, systemImage: "line.3.horizontal.decrease")
                    .font(.owLabel).lineLimit(1).frame(minWidth: 44, maxWidth: 112, minHeight: 44)
                    .foregroundStyle(roleFilter.isEmpty && source == .hand ? OW.textDim : OW.accent)
            }
        }
        .padding(.horizontal, 16)
        .overlay(alignment: .bottom) { Divider() }
    }

    private func statusFilter(_ target: WorkAttentionFilter, label: String, count: Int) -> some View {
        let selected = attentionFilter == target
        let tint = target == .pending ? OW.warn : OW.accent
        return Button {
            Haptics.selection()
            attentionFilter = target
        } label: {
            HStack(spacing: 4) {
                Text(label)
                if count > 0 {
                    Text(String(count)).font(.owLabelM.monospacedDigit()).foregroundStyle(tint)
                }
            }
            .fixedSize()
            .font(.owBodyM.weight(selected ? .semibold : .regular))
            .foregroundStyle(selected ? tint : OW.textDim)
            .frame(minWidth: 44, minHeight: 48)
            .contentShape(Rectangle())
            .overlay(alignment: .bottom) {
                if selected { Capsule().fill(tint).frame(height: 2) }
            }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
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
