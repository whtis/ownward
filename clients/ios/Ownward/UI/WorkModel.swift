// 「工作」页的纯逻辑：分组、每行一句状态、角色色、点行去哪、时间。不碰 SwiftUI（WorkModelTests 直接测）。
// 判列 / 标题 / 结论都是服务端投影（src/work-items.ts，判列用例表在 src/work-items.test.ts）给的，这里不重判——
// 只决定怎么排、怎么说。与 web/src/work/list-model.ts 同口径，预期表对应 list-model.test.ts，
// android 那份是 ui/WorkModel.kt + WorkModelTest.kt（SELF.md 规则 12）。
import Foundation

struct WorkGroupDef: Equatable, Sendable { let key: String; let label: String }

var workGroups: [WorkGroupDef] { [
    WorkGroupDef(key: "needs-you", label: tr("等你", "Waiting for you")),
    WorkGroupDef(key: "running", label: tr("在跑", "Running")),
    WorkGroupDef(key: "done", label: tr("有结论", "Concluded")),
    WorkGroupDef(key: "pr", label: "PR"),
] }

/// 这件事进哪一组：按服务端 column；7 天没动静、没点「不再提醒」的 PR（aged=pr）单独一组，不算「有结论」（W8 评审 H2）
func groupKey(_ it: WorkItem) -> String { it.aged == "pr" && !it.seen ? "pr" : it.column }
/// 没看过的失败（服务端 failed）：在等你组还是降进了有结论组，都画 ✕ + 危险色原因（不拿 reason 文案猜）
func failedUnseen(_ it: WorkItem) -> Bool { it.failed == true && !it.seen }

/// 角色色：与 web roleColor（旧 web convRoleColor 的兜底）逐字一致——按 code point 走 h = h*31 + cp（uint32 回绕）
let rolePalette = ["#3F8E9B", "#5B74C9", "#B8743F", "#4F9A6E", "#8B6BC2", "#B5557A", "#7A6FBF", "#6B8E3F"]

func roleColor(_ roleName: String?, _ project: String? = nil) -> String {
    let s = (roleName?.isEmpty == false ? roleName : nil) ?? (project?.isEmpty == false ? project : nil) ?? "?"
    var h: UInt32 = 0
    for u in s.unicodeScalars { h = h &* 31 &+ u.value }
    return rolePalette[Int(h % UInt32(rolePalette.count))]
}

/// 头像色：角色表配过的（#rrggbb）优先，没配按名字哈希
func itemColor(_ it: WorkItem) -> String {
    if let own = it.who.color, own.range(of: "^#[0-9a-fA-F]{6}$", options: .regularExpression) != nil { return own }
    return roleColor(it.who.roleName, it.who.project)
}

func whoName(_ it: WorkItem) -> String { it.kind == "ask" ? "Ownward" : (it.who.roleName.isEmpty ? it.who.project : it.who.roleName) }

/// 头像上那一个字：主助手固定 O，PR 卡固定 PR，其余取谁在办的第一个字
func avatarText(_ it: WorkItem) -> String {
    if it.kind == "ask" { return "O" }
    if it.kind == "pr" { return "PR" }
    let n = whoName(it).trimmingCharacters(in: .whitespacesAndNewlines)
    guard let first = n.unicodeScalars.first else { return "?" }
    return String(first).uppercased()
}

/// 搜索：标题 / 谁在办 / 项目 / id，大小写不敏感，空格分词都要命中
func matchesQuery(_ it: WorkItem, _ query: String) -> Bool {
    let words = query.lowercased().split(whereSeparator: { $0.isWhitespace }).map(String.init)
    if words.isEmpty { return true }
    let hay = "\(it.title) \(whoName(it)) \(it.who.project) \(it.id)".lowercased()
    return words.allSatisfy { hay.contains($0) }
}

struct WorkGroup: Equatable, Sendable, Identifiable {
    let key: String
    let label: String
    let items: [WorkItem]
    let seen: [WorkItem]
    var childrenByRoot: [String: [WorkItem]] = [:]
    var id: String { key }
}

/// 三组竖排（有旧 PR 时多一组「PR」，空了不画），组内按服务端的顺序；看过的收进组尾「看过的 N 件」。
/// 协作有主事项时折叠子事项；筛选不含主事项时子事项仍成行。其余每件事恰好出现一次。
func groupWorkItems(_ items: [WorkItem], query: String = "", role: String = "") -> [WorkGroup] {
    func pass(_ it: WorkItem) -> Bool { matchesQuery(it, query) && (role.isEmpty || whoName(it) == role) }
    let matching = items.filter(pass), ids = Set(matching.map(\.id))
    let visible = matching.filter { it in
        guard let root = it.collaboration?.rootTaskId else { return true }
        return root == it.id || !ids.contains(root)
    }
    return workGroups.compactMap { g in
        let list = visible.filter { groupKey($0) == g.key }
        if g.key == "pr" && list.isEmpty { return nil }
        return WorkGroup(key: g.key, label: g.label, items: list.filter { !$0.seen }, seen: list.filter { $0.seen })
    }
}

/// 可以「全部标为看过」的：有结论组里没看过的（含挂在未读父行下的未读子任务），不含失败（失败一条条看过再标，W8 评审 M4）
func unseenDone(_ g: WorkGroup) -> [String] {
    let mounted: [WorkItem] = g.key == "done" ? g.items.flatMap { g.childrenByRoot[$0.id] ?? [] } : []
    return (g.items + mounted).filter { canQuickMarkSeen($0) }.map(\.id)
}

private func childUrgency(_ it: WorkItem) -> Int {
    switch groupKey(it) {
    case "needs-you": return it.seen ? 4 : 0
    case "running": return 1
    case "done": return it.seen ? 4 : 2
    case "pr": return it.seen ? 4 : 3
    default: return 4
    }
}

/// 判断父事项的子任务里是否有活跃/未读/待处理项或当前高亮项（有则列表默认展开子行）
func hasActiveSubtask(_ children: [WorkItem], selectedId: String? = nil) -> Bool {
    children.contains { c in
        if let selectedId, !selectedId.isEmpty, c.id == selectedId { return true }
        switch groupKey(c) {
        case "running": return true
        case "needs-you", "done": return !c.seen
        default: return false
        }
    }
}

let collabAttentionStates: Set<String> = ["waiting", "failed", "unknown", "missing"]

func collabStateLabel(_ state: String) -> String {
    switch state {
    case "running": tr("正在处理", "Running")
    case "waiting": tr("等待处理", "Waiting")
    case "reported": tr("已有回报", "Reported")
    case "ended": tr("本轮已结束", "Turn ended")
    case "failed": tr("未办成", "Failed")
    case "unknown": tr("结果待确认", "Status unknown")
    case "missing": tr("派工待确认", "Dispatch pending")
    default: state
    }
}

func collabPurposeLabel(_ purpose: String) -> String {
    switch purpose {
    case "review": tr("独立评审", "Review")
    case "research": tr("核查", "Research")
    default: tr("协作", "Work")
    }
}

func collabSummaryText(_ view: CollaborationView) -> String {
    let children = view.nodes.filter { $0.depth > 0 }
    if children.isEmpty {
        return [
            tr("\(String(view.running)) 项在办", "\(String(view.running)) running"),
            tr("\(String(view.needsAttention)) 项需处理", "\(String(view.needsAttention)) need attention"),
        ].joined(separator: " · ")
    }
    let att = children.filter { collabAttentionStates.contains($0.state) }.count
    let run = children.filter { $0.state == "running" }.count
    let rep = children.filter { $0.state == "reported" }.count
    let ended = children.filter { $0.state == "ended" }.count
    var parts: [String] = []
    if att > 0 { parts.append(tr("\(String(att)) 项需处理", "\(String(att)) need attention")) }
    if run > 0 { parts.append(tr("\(String(run)) 项在办", "\(String(run)) running")) }
    if rep > 0 { parts.append(tr("\(String(rep)) 项已回报", "\(String(rep)) reported")) }
    if parts.isEmpty && ended > 0 { parts.append(tr("\(String(ended)) 项已结束", "\(String(ended)) ended")) }
    return parts.joined(separator: " · ")
}

func collabQuickNodes(_ view: CollaborationView, selectedTaskId: String) -> [CollaborationNode] {
    view.nodes.filter { node in
        guard let tid = node.taskId, !tid.isEmpty else { return false }
        return tid != selectedTaskId
    }
}

func isSafeGithubPrUrl(_ url: String) -> Bool {
    url.hasPrefix("https://github.com/")
}

/// 列表行与详情页顶栏的一键「标为已读」判定：有结论且未看过、非失败
func canQuickMarkSeen(_ it: WorkItem) -> Bool {
    it.column == "done" && !it.seen && it.failed != true && groupKey(it) == "done"
}

// MARK: - V4 移动端「事项」合一页规则（与 web/src/work/mobile-model.ts、android ui/WorkModel.kt 同一张表）

enum WorkSourceFilter: String, CaseIterable, Sendable {
    case hand, auto, all
    var label: String {
        switch self {
        case .hand: tr("手头", "In hand")
        case .auto: tr("自动运行", "Automated")
        case .all: tr("全部来源", "All sources")
        }
    }
}

private func sessionKeyOf(_ it: WorkItem) -> String { !it.links.sessionId.isEmpty ? it.links.sessionId : it.id }

func needsYouBadgeCount(_ items: [WorkItem], pendingSessionIds: [String] = []) -> Int {
    var seen = Set<String>()
    for it in items where groupKey(it) == "needs-you" && !it.seen { seen.insert(sessionKeyOf(it)) }
    for sid in pendingSessionIds where !sid.isEmpty { seen.insert(sid) }
    return seen.count
}

func recentSessionAsWorkItem(_ r: RecentSession) -> WorkItem {
    let running = r.status == "running"
    let conclusion: String = {
        let trimmed = r.last.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("\u{6211}\u{FF1A}") || trimmed.hasPrefix("\u{6211}:") || trimmed.hasPrefix("Me:") { return "" }
        return String(trimmed.prefix(160))
    }()
    return WorkItem(
        id: r.id, kind: "task", title: r.title.isEmpty ? r.id : r.title,
        who: WorkWho(roleId: nil, roleName: r.roleName ?? "", project: r.project, color: nil),
        column: running ? "running" : "done", reason: running ? tr("在办", "In progress") : "",
        pending: 0, nodes: [], conclusion: conclusion, lastAt: r.lastAt, startedAt: r.startedAt,
        links: WorkLinks(sessionId: r.id, threadIndex: nil, prUrl: nil, url: nil),
        seen: true, fresh: false, failed: nil, aged: nil, collaboration: nil, automated: r.automated
    )
}

func v4WorkSections(
    _ items: [WorkItem],
    recent: [RecentSession] = [],
    pendingSessionIds: [String] = [],
    source: WorkSourceFilter = .hand,
    query: String = "",
    role: String = ""
) -> [WorkGroup] {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let covered = Set(items.map(sessionKeyOf))
    let merged: [WorkItem] = q.isEmpty
        ? items
        : items + recent.filter { !covered.contains($0.id) }.map(recentSessionAsWorkItem)

    let pendingSet = Set(pendingSessionIds.filter { !$0.isEmpty })
    func isNeedsYou(_ it: WorkItem) -> Bool {
        (groupKey(it) == "needs-you" && !it.seen) || (pendingSet.contains(sessionKeyOf(it)) && !it.seen)
    }
    func passQueryRole(_ it: WorkItem) -> Bool {
        matchesQuery(it, q) && (role.isEmpty || whoName(it) == role)
    }
    func passSource(_ it: WorkItem) -> Bool {
        switch source {
        case .all: true
        case .auto: it.automated == true
        case .hand: it.automated != true
        }
    }
    let nonNeeds = merged.filter { !isNeedsYou($0) && passQueryRole($0) && passSource($0) }
    var poolChildren: [String: [WorkItem]] = [:]
    for it in nonNeeds {
        guard let rootId = it.collaboration?.rootTaskId, !rootId.isEmpty, rootId != it.id else { continue }
        poolChildren[rootId, default: []].append(it)
    }
    for (rootId, list) in poolChildren {
        poolChildren[rootId] = list.sorted { a, b in
            let ua = childUrgency(a), ub = childUrgency(b)
            if ua != ub { return ua < ub }
            return a.lastAt > b.lastAt
        }
    }

    var placed = Set<String>()
    func attach(
        _ parents: [WorkItem],
        allowChild: (WorkItem) -> Bool = { _ in true },
        into: inout [String: [WorkItem]]
    ) {
        for p in parents {
            guard let raw = poolChildren[p.id], !raw.isEmpty else { continue }
            let picked = raw.filter { !placed.contains($0.id) && allowChild($0) }
            guard !picked.isEmpty else { continue }
            for c in picked { placed.insert(c.id) }
            into[p.id] = picked
        }
    }
    func topLevel(_ list: [WorkItem]) -> [WorkItem] {
        let ids = Set(list.map(\.id))
        return list.filter { it in
            guard let root = it.collaboration?.rootTaskId else { return true }
            return root == it.id || !ids.contains(root)
        }
    }

    var out: [WorkGroup] = []
    let needs = merged.filter { isNeedsYou($0) && passQueryRole($0) }
    if !needs.isEmpty {
        for it in needs { placed.insert(it.id) }
        var childrenByRoot: [String: [WorkItem]] = [:]
        attach(needs, into: &childrenByRoot)
        out.append(WorkGroup(key: "needs-you", label: tr("等你", "Waiting for you"), items: needs, seen: [], childrenByRoot: childrenByRoot))
    }

    let defs: [(key: String, label: String)] = [
        ("running", tr("在跑", "Running")),
        ("done", tr("有结论", "Concluded")),
        ("pr", "PR"),
    ]
    for d in defs {
        let bucket = nonNeeds.filter { it in
            if placed.contains(it.id) { return false }
            let gk = groupKey(it)
            if gk == "needs-you" { return d.key == "done" }
            return gk == d.key
        }
        let unseenTop = topLevel(bucket.filter { !$0.seen })
        for it in unseenTop { placed.insert(it.id) }
        var childrenByRoot: [String: [WorkItem]] = [:]
        attach(unseenTop, into: &childrenByRoot)

        let seenAvail = bucket.filter { $0.seen && !placed.contains($0.id) }
        let seenTop = topLevel(seenAvail)
        for it in seenTop { placed.insert(it.id) }
        attach(seenTop, allowChild: { $0.seen }, into: &childrenByRoot)

        if !unseenTop.isEmpty || !seenTop.isEmpty {
            out.append(WorkGroup(key: d.key, label: d.label, items: unseenTop, seen: seenTop, childrenByRoot: childrenByRoot))
        }
    }
    return out
}

// MARK: - 今日 · 例行回报（×N 归并）与笔记辅助纯函数

struct RoutineReportEntry: Equatable, Sendable, Identifiable {
    let key: String
    let item: WorkItem
    var count: Int
    var id: String { item.id }
}

func routineReports(_ items: [WorkItem]) -> [RoutineReportEntry] {
    let autoItems = items
        .filter { $0.automated == true && $0.column != "needs-you" }
        .sorted { $0.lastAt > $1.lastAt }
    var order: [String] = []
    var byKey: [String: RoutineReportEntry] = [:]
    for it in autoItems {
        let title = it.title.isEmpty ? it.id : it.title
        let k = "\(it.who.roleId ?? "")::\(title)"
        if var existing = byKey[k] {
            existing.count += 1
            byKey[k] = existing
        } else {
            order.append(k)
            byKey[k] = RoutineReportEntry(key: k, item: it, count: 1)
        }
    }
    return order.compactMap { byKey[$0] }
}

func noteNameMatches(_ files: [VaultNoteFile], query: String) -> [VaultNoteFile] {
    let terms = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
    if terms.isEmpty { return files }
    return files.filter { f in
        let rel = f.relPath.lowercased()
        return terms.allSatisfy { rel.contains($0) }
    }
}

func stripNoteFrontmatter(_ raw: String) -> (props: [(String, String)], body: String) {
    let lines = raw.components(separatedBy: "\n")
    guard lines.first?.trimmingCharacters(in: .whitespacesAndNewlines) == "---" else {
        return ([], raw)
    }
    guard let endIdx = lines.dropFirst().firstIndex(where: {
        let t = $0.trimmingCharacters(in: .whitespacesAndNewlines)
        return t == "---" || t == "..."
    }) else {
        return ([], raw)
    }
    var props: [(String, String)] = []
    for line in lines[1..<endIdx] {
        guard let colon = line.firstIndex(of: ":") else { continue }
        let k = line[..<colon].trimmingCharacters(in: .whitespaces)
        let v = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
        if !k.isEmpty, !k.hasPrefix("#"), !v.isEmpty { props.append((k, v)) }
    }
    let body = lines[(endIdx + 1)...].joined(separator: "\n")
    return (props, body)
}

struct ItemStatus: Equatable, Sendable {
    let tone: String     // wait | run | done | bad
    let text: String
    var count: Int? = nil
}

/// 每行那一句状态：等你说为什么等你（暖色）；在跑说走到哪；有结论给结论第一句
func itemStatus(_ it: WorkItem) -> ItemStatus {
    switch it.column {
    case "needs-you":
        let bad = failedUnseen(it) || it.reason.range(of: "失败|没过|待确认", options: .regularExpression) != nil
        return ItemStatus(tone: bad ? "bad" : "wait", text: it.reason.isEmpty ? tr("等你处理", "Waiting for you") : it.reason, count: it.pending > 1 ? it.pending : nil)
    case "running":
        if let cur = it.nodes.first(where: { $0.state == "running" }), it.nodes.count > 2 {
            return ItemStatus(tone: "run", text: cur.label + (cur.model.map { " · \($0)" } ?? ""))
        }
        return ItemStatus(tone: "run", text: it.reason.isEmpty ? tr("在办", "In progress") : it.reason)
    default:
        if failedUnseen(it) { return ItemStatus(tone: "bad", text: it.reason.isEmpty ? tr("失败", "Failed") : it.reason) }
        return ItemStatus(tone: "done", text: !it.conclusion.isEmpty ? it.conclusion : (!it.reason.isEmpty ? it.reason : tr("有结论", "Concluded")))
    }
}

/// 点一行去哪：任务 / 线程 → 那个会话（线程带第几问）；ask → 主助手页（定位到这一问）；PR → 外链
enum WorkTarget: Equatable, Sendable {
    case session(id: String, threadIndex: Int?)
    case assistant
    case url(String)
    case none
}

func workTarget(_ it: WorkItem) -> WorkTarget {
    switch it.kind {
    case "ask": return .assistant
    case "pr":
        guard let u = it.links.url ?? it.links.prUrl, u.hasPrefix("https://") || u.hasPrefix("http://") else { return .none }
        return .url(u)
    default:
        let sid = !it.links.sessionId.isEmpty ? it.links.sessionId : (it.kind == "task" ? it.id : "")
        if sid.isEmpty { return .none }
        return .session(id: sid, threadIndex: it.kind == "thread" ? it.links.threadIndex : nil)
    }
}

// MARK: - 时间（web/src/time.ts 同口径）

/// JS Math.round：.5 往正无穷进（Swift 的 .rounded() 对负数方向不同，这里只会是非负数，但口径写清楚）
private func jsRound(_ x: Double) -> Int64 { Int64((x + 0.5).rounded(.down)) }

/// 多久前：90 秒内按秒、90 分钟内按分、48 小时内按时，再往后按天。时间差与时区无关
func ageText(ms: Int64, now: Int64) -> String {
    guard ms > 0 else { return "" }
    let s = max(0, jsRound(Double(now - ms) / 1000))
    if s < 90 { return tr("\(s)s 前", "\(s)s ago") }
    if s < 5400 { return tr("\(jsRound(Double(s) / 60))m 前", "\(jsRound(Double(s) / 60))m ago") }
    if s < 172_800 { return tr("\(jsRound(Double(s) / 3600))h 前", "\(jsRound(Double(s) / 3600))h ago") }
    return tr("\(jsRound(Double(s) / 86400))d 前", "\(jsRound(Double(s) / 86400))d ago")
}

/// 列表上的时间：48 小时内说多久前；更早的写日期时刻（MM/dd HH:mm），按 daemon 的时区（/api/state.timezone），不认手机本地
func workTimeLabel(ms: Int64, now: Int64, timezone: String?) -> String {
    guard ms > 0 else { return "" }
    if now - ms < 172_800_000 { return ageText(ms: ms, now: now) }
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "MM/dd HH:mm"
    f.timeZone = timezone.flatMap { $0.isEmpty ? nil : TimeZone(identifier: $0) } ?? .current
    return f.string(from: Date(timeIntervalSince1970: Double(ms) / 1000))
}

/// 行上的第二行：谁 · 多久前
func workSubtitle(_ it: WorkItem, now: Int64, timezone: String?) -> String {
    [whoName(it), workTimeLabel(ms: it.lastAt, now: now, timezone: timezone)].filter { !$0.isEmpty }.joined(separator: " · ")
}

/// 线程卡进会话后定位：起点 ≤ 这一问 ord 的最后一项（user 消息不折叠，通常正好落在那条上）；找不到是 nil
func threadFeedIndex(_ feed: [FeedItem], ord: Int) -> Int? { feed.lastIndex { $0.index <= ord } }

/// VoiceOver 读「工作」的一行：「标题 · 谁 · 状态」；等你的有几条带上条数，有结论还没看过的说「未看」
func workRowAccessibilityLabel(_ it: WorkItem) -> String {
    let st = itemStatus(it)
    let status = st.text + (st.count.map { tr("（\(String($0)) 条）", " (\(String($0)))") } ?? "")
    var parts = [it.title.isEmpty ? it.id : it.title, whoName(it), status].filter { !$0.isEmpty }
    if it.column == "done" && !it.seen { parts.append(tr("未看", "unread")) }
    return parts.joined(separator: " · ")
}

