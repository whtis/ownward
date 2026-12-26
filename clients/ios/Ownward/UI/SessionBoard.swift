// 与 web/src/today/board-model.ts 使用同一份服务端快照。看板不读正文，不发已读，不按本地零点截断。
import Foundation

enum BoardFilter: Int, CaseIterable {
    case active, waiting, failed, review, running, pinned, read

    var label: String {
        switch self {
        case .active: tr("跟进中", "Following")
        case .waiting: tr("需要你", "Needs you")
        case .failed: tr("异常", "Failed")
        case .review: tr("新结果", "New results")
        case .running: tr("进行中", "Running")
        case .pinned: tr("置顶", "Pinned")
        case .read: tr("最近看过", "Recently read")
        }
    }
}

struct SessionBoard {
    struct Row: Identifiable {
        let id: String
        let item: WorkItem?
        let status: BoardFilter
        let requests: [Decision]
        let waiting: Int
        let pinned: Bool
        let at: Int64

        func matches(_ filter: BoardFilter) -> Bool {
            switch filter {
            case .active: status != .read
            case .pinned: pinned
            default: status == filter
            }
        }

        var unmapped: Bool { requests.first?.workItemId == .unmapped }

        static func precedes(_ a: Row, _ b: Row) -> Bool {
            if a.unmapped != b.unmapped { return a.unmapped }
            if a.status != b.status { return a.status.rawValue < b.status.rawValue }
            if a.at == b.at { return a.id < b.id }
            return a.status == .waiting ? a.at < b.at : a.at > b.at
        }
    }

    struct Group: Identifiable {
        let id: String
        let parent: WorkItem?
        var rows: [Row]
    }

    let groups: [Group]
    let waiting: Int

    func filtered(_ filter: BoardFilter) -> [Group] {
        groups.compactMap { group in
            let rows = group.rows.filter { $0.matches(filter) }
            return rows.isEmpty ? nil : Group(id: group.id, parent: group.parent, rows: rows)
        }
    }

    func count(_ filter: BoardFilter) -> Int {
        groups.reduce(0) { n, group in n + group.rows.count { $0.matches(filter) } }
    }

    init(items: [WorkItem], pending: [Decision], pins: [PinnedSession]) {
        var pool = items.filter { !isPrWorkItem($0) }
        var pinned: Set<String> = []
        var fallbackIDs: Set<String> = []
        // 按会话置顶。一个会话拆成多问时，只取最急、最近的一条，滑出工作窗口仍保留入口。
        for pin in pins where !pin.ref.isEmpty && ["task", "room"].contains(pin.kind) {
            let matches = pool.filter { isItemPinned($0, pinned: [pin]) }
            if let best = matches.min(by: { a, b in
                func rank(_ it: WorkItem) -> Int { it.column == "needs-you" ? 0 : it.column == "running" ? 1 : 2 }
                return rank(a) == rank(b) ? a.lastAt > b.lastAt : rank(a) < rank(b)
            }) {
                pinned.insert(best.id)
            } else {
                let fallback = pinnedFallbackWorkItem(pin)
                if pinned.insert(fallback.id).inserted { pool.append(fallback); fallbackIDs.insert(fallback.id) }
            }
        }
        let requests = Self.indexRequests(pool, pending: pending)
        let byId = Dictionary(pool.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var children: [String: Set<String>] = [:]
        for it in pool {
            guard let root = it.collaboration?.rootTaskId, !root.isEmpty, root != it.id else { continue }
            children[root, default: []].insert(it.column)
            if it.pending > 0 || requests[it.id] != nil || it.failed == true || it.nodes.contains(where: { $0.state == "failed" }) {
                children[root, default: []].insert("needs-you")
            }
        }
        var groups: [String: Group] = [:]
        var total = 0
        for id in Set(byId.keys).union(requests.keys) {
            let it = byId[id], reqs = requests[id] ?? [], collab = it?.collaboration
            let isPinned = pinned.contains(id)
            // 仅当子项可见时还原父项本身的状态。子项缺失时不能把唯一异常入口一起滤掉。
            let delegated = children[id]?.contains(it?.column ?? "") == true && collab?.ownColumn != nil && collab?.ownColumn != it?.column
            let column = delegated ? collab?.ownColumn : it?.column
            let failed = delegated ? collab?.ownFailed == true : it?.failed == true || it?.nodes.contains(where: { $0.state == "failed" }) == true
            let waiting = max(reqs.count, it?.pending ?? 0, column == "needs-you" && !failed ? 1 : 0)
            let seen = (collab?.ownSeen ?? it?.seen) == true && it?.manualUnread != true
            let status: BoardFilter
            if waiting > 0 { status = .waiting }
            else if failed { status = .failed }
            else if column == "running" { status = .running }
            else if !seen { status = .review }
            else { status = isPinned ? .pinned : .read }
            if it?.kind == "ask", children[id] != nil, [.read, .review].contains(status), it?.manualUnread != true { continue }
            if it?.automated == true, !isPinned, waiting == 0, !failed, it?.manualUnread != true { continue }
            let at = reqs.first.flatMap { TimeFormat.parse($0.requestedAt) }.map { Int64($0.timeIntervalSince1970 * 1000) }
                ?? (fallbackIDs.contains(id) ? 0 : it?.lastAt ?? 0)
            let row = Row(id: id, item: it, status: status, requests: reqs, waiting: waiting, pinned: isPinned, at: at)
            let root = collab?.rootTaskId ?? it?.family.flatMap { $0.key.isEmpty ? nil : "family:" + $0.key } ?? id
            groups[root, default: Group(id: root, parent: byId[root], rows: [])].rows.append(row)
            total += waiting
        }
        self.waiting = total
        self.groups = groups.values.map { group in
            Group(id: group.id, parent: group.parent, rows: group.rows.sorted(by: Row.precedes))
        }.sorted { Row.precedes($0.rows[0], $1.rows[0]) }
    }

    private static func indexRequests(_ items: [WorkItem], pending: [Decision]) -> [String: [Decision]] {
        var explicit: [String: String] = [:], targets: [String: WorkItem] = [:]
        for it in items {
            for id in it.decisionIds ?? [] { explicit[id] = it.id }
            let key = it.links.sessionId.isEmpty ? it.id : it.links.sessionId
            if let prev = targets[key] {
                let n = it.links.threadIndex ?? -1, old = prev.links.threadIndex ?? -1
                if n > old || (n == old && it.lastAt > prev.lastAt) { targets[key] = it }
            } else { targets[key] = it }
            if key != it.id { targets[it.id] = it }
        }
        var result: [String: [Decision]] = [:], used: Set<String> = []
        for d in pending.sorted(by: { $0.requestedAt < $1.requestedAt }) where d.state == "pending" && !d.id.isEmpty && used.insert(d.id).inserted {
            let id: String
            switch d.workItemId {
            case .unmapped, .item: id = d.pendingKey
            case .legacy:
                id = explicit[d.id] ?? targets[d.taskId]?.id ?? targets[d.sessionId]?.id ?? (d.taskId.isEmpty ? d.sessionId : d.taskId)
            }
            if !id.isEmpty { result[id, default: []].append(d) }
        }
        return result
    }
}
