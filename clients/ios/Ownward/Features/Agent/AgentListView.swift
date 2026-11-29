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
    var focus: Binding<WorkFocus?> = .constant(nil)

    @AppStorage("ownward.v4WorkSource") private var sourceRaw: String = WorkSourceFilter.hand.rawValue
    @State private var work: WorkListStore?
    @State private var recent: [RecentSession] = []
    @State private var roleFilter = ""
    @State private var query = ""
    @Environment(\.openURL) private var openURL

    private var source: WorkSourceFilter { WorkSourceFilter(rawValue: sourceRaw) ?? .hand }
    private var q: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        let items = work?.payload?.items ?? []
        let highlight = focusedCardId(items, focus: focus.wrappedValue)
        let roles = Array(Set(items.map(whoName).filter { !$0.isEmpty })).sorted()
        let sections = v4WorkSections(
            items,
            recent: recent,
            pendingSessionIds: pendingSessionIds,
            source: source,
            query: q,
            role: roleFilter
        )
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    filterBar(roles: roles)
                    if let work {
                        WorkListSection(store: work, groups: sections, query: q, highlight: highlight) { openWork($0) }
                        if work.payload != nil, sections.isEmpty, work.error == nil {
                            EmptyHint(text: emptyMessage)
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
        .navigationTitle(tr("事项", "Work"))
        .searchable(text: $query, prompt: tr("搜索标题、角色、项目", "Search titles, roles, projects"))
        .toolbar {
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
        case .hand: return tr("暂无手头事项，点右上角 + 新建或在主对话交代", "No active handoff items. Tap + or tell Assistant.")
        case .auto: return tr("最近没有自动运行的记录", "No automated runs recently")
        case .all: return tr("还没有事项", "No items yet")
        }
    }

    private func filterBar(roles: [String]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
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
                if !q.isEmpty {
                    Text(tr("含更早会话", "Includes older sessions"))
                        .font(.owLabelS).foregroundStyle(OW.textDim)
                        .padding(.horizontal, 6)
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 6)
        }
    }

    private func openWork(_ it: WorkItem) {
        Haptics.tap()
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
