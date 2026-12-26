import SwiftUI

struct SessionBoardView: View {
    let store: TodayStore
    @Binding var filter: BoardFilter
    let open: (Route) -> Void
    @Environment(ApprovalCenter.self) private var approvals
    @State private var roomToOpen: String?
    @State private var notice: String?
    @State private var pinning = false

    var body: some View {
        let board = SessionBoard(items: store.workItems, pending: approvals.decisions, pins: store.pinned)
        let groups = board.filtered(filter)
        let ready = store.boardLoaded && (approvals.loaded || approvals.unsupported)
        VStack(spacing: 0) {
            HStack {
                Menu {
                    Picker(tr("会话状态", "Session status"), selection: $filter) {
                        ForEach(BoardFilter.allCases, id: \.self) { f in
                            Text("\(f.label)  \(String(board.count(f)))").tag(f)
                        }
                    }
                } label: {
                    Label("\(filter.label)  \(String(board.count(filter)))", systemImage: "line.3.horizontal.decrease")
                        .font(.owBodyM.weight(.semibold)).frame(minHeight: 44)
                }
                Spacer()
                if board.waiting > 0 {
                    Button(tr("\(String(board.waiting)) 项等你处理", "\(String(board.waiting)) waiting for you")) {
                        filter = .waiting
                    }.font(.owLabel).foregroundStyle(OW.warn)
                }
            }.padding(.horizontal, 16)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if let message = store.boardError ?? approvals.loadError {
                        SectionErrorRow(text: message)
                    } else if approvals.unsupported {
                        SectionErrorRow(text: tr("当前服务不支持请求列表，请在工作台核对。", "Check requests on the workbench with this server."))
                    } else if !ready {
                        EmptyHint(text: tr("正在载入会话…", "Loading chats…"))
                    } else if groups.isEmpty {
                        EmptyHint(text: tr("当前筛选下没有会话", "No chats match this filter"))
                    }
                    ForEach(groups) { group in
                        if let parent = group.parent, !group.rows.contains(where: { $0.id == parent.id }) {
                            Button { openItem(parent.id, item: parent) } label: {
                                Label(workHeadline(parent), systemImage: "arrow.turn.up.left")
                                    .font(.owLabel).lineLimit(1).padding(.horizontal, 16).frame(minHeight: 44)
                            }
                        }
                        ForEach(group.rows) { row in
                            if row.unmapped {
                                SectionHeader(text: tr("无法定位原会话，请在这里核对请求", "Original chat unavailable. Review here."))
                            } else {
                                Button { openItem(row.id, item: row.item) } label: { boardLabel(row) }
                                    .buttonStyle(.plain)
                                    .contextMenu {
                                        if let item = row.item, pinRefOfItem(item) != nil {
                                            Button(row.pinned ? tr("取消置顶", "Unpin") : tr("置顶", "Pin"),
                                                   systemImage: row.pinned ? "pin.slash" : "pin") {
                                                Task { await togglePin(item, pinned: row.pinned) }
                                            }.disabled(pinning)
                                        }
                                    }
                            }
                            if row.unmapped || row.id.hasPrefix("room:") {
                                let ids = Set(row.requests.map(\.id))
                                InlineRequests(items: approvals.items.filter { ids.contains($0.id) })
                            }
                            Divider().padding(.leading, 16)
                        }
                    }
                }
            }
            .id(filter)
            .refreshable {
                async let work: Void = store.refreshBoard()
                _ = await approvals.tick()
                await work
            }
        }
        .toast($notice)
        .poll(id: "session-board") { await store.refreshBoard(); return .seconds(8) }
        .task(id: roomToOpen) {
            guard let id = roomToOpen else { return }
            defer { if roomToOpen == id { roomToOpen = nil } }
            do {
                let detail = try await store.client.workItemDetail(id: id)
                guard !Task.isCancelled else { return }
                if let task = detail.item?.id, !task.isEmpty, !task.hasPrefix("room:") { open(.task(task)) }
                else { notice = tr("该协作室暂无可打开的任务", "No task is available in this room") }
            } catch { if !Task.isCancelled { notice = error.userMessage } }
        }
    }

    private func openItem(_ id: String, item: WorkItem?) {
        roomToOpen = nil
        if id.hasPrefix("room:") { roomToOpen = id }
        else if let route = item.flatMap(chatRoute) ?? itemRoute(id, view: .chat) { open(route) }
    }

    private func togglePin(_ item: WorkItem, pinned: Bool) async {
        guard let ref = pinRefOfItem(item), !pinning else { return }
        pinning = true
        defer { pinning = false }
        do {
            _ = try await store.client.setSessionPinned(kind: ref.kind, ref: ref.ref, pin: !pinned,
                                                        project: item.who.project, title: workHeadline(item)).requireOk()
            await store.refreshBoard()
        } catch { notice = error.userMessage }
    }

    private func boardLabel(_ row: SessionBoard.Row) -> some View {
        let fallbackTitle = row.id.hasPrefix("as:") ? tr("主助手会话", "Assistant chat") :
            row.id.hasPrefix("room:") ? tr("协作室", "Room") : row.id
        let title = row.item.map(workHeadline) ?? fallbackTitle
        let tint = row.status == .waiting ? OW.warn : row.status == .failed ? OW.danger : OW.textSecondary
        let date = row.at > 0 ? Date(timeIntervalSince1970: Double(row.at) / 1000) : nil
        let started = row.item?.startedAt.flatMap(TimeFormat.parse) ?? date
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeFormat.zone(store.timezone)
        let carry = row.status != .read && started.map { $0 < Date() && !calendar.isDateInToday($0) } == true
        let owner = row.item.map { item in
            [item.who.project, item.who.roleName != item.who.project ? item.who.roleName : ""].filter { !$0.isEmpty }.joined(separator: " · ")
        } ?? ""
        return VStack(alignment: .leading, spacing: 5) {
            HStack {
                Text(row.status.label + (row.waiting > 1 ? " ×" + String(row.waiting) : "")).foregroundStyle(tint)
                if row.pinned && row.status != .pinned { Image(systemName: "pin").accessibilityLabel(tr("置顶", "Pinned")) }
                Text(owner).lineLimit(1)
                Spacer(minLength: 4)
                if carry { Text(tr("跨日", "Carried over")) }
                Text(TimeFormat.short(date, timezone: store.timezone)).monospacedDigit()
            }.font(.owLabelS).foregroundStyle(OW.textDim)
            Text(title).font(.owBodyM.weight(.medium)).foregroundStyle(OW.text).lineLimit(2)
            ForEach(row.requests, id: \.id) { d in
                Text(pendingSentence(d)).font(.owBodyS).foregroundStyle(OW.warn).lineLimit(2)
            }
            if row.requests.isEmpty, let it = row.item {
                let detail = it.reason.isEmpty ? it.conclusion : it.reason
                if !detail.isEmpty { Text(detail).font(.owBodyS).foregroundStyle(OW.textSecondary).lineLimit(2) }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
    }
}
