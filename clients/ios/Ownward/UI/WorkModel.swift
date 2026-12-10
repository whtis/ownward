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

/// 服务端浓缩短标题优先，回退原话 / id
func workHeadline(_ it: WorkItem) -> String {
    if let h = it.headline?.trimmingCharacters(in: .whitespacesAndNewlines), !h.isEmpty { return h }
    return it.title.isEmpty ? it.id : it.title
}

func isPrWorkItem(_ it: WorkItem) -> Bool {
    it.kind == "pr" || it.aged == "pr"
}

/// 归档接口目标 ID：主对话卡用 as:<key>，协作室用 room:<id>，其余普通任务/线程用 links.sessionId || id
func mobileArchiveTargetId(_ it: WorkItem) -> String {
    if it.kind == "ask" || it.room != nil || it.id.hasPrefix("room:") { return it.id }
    return it.links.sessionId.isEmpty ? it.id : it.links.sessionId
}

/// 判断事项当前是否允许手动归档：进行中或存在明确待处理请求时禁止，已结束或失败可归档
func canArchiveMobileItem(_ it: WorkItem) -> Bool {
    if it.id.isEmpty || it.kind == "pr" || it.id.hasPrefix("cc:") { return false }
    if it.column == "running" { return false }
    if it.pending > 0 { return false }
    if let st = it.room?.status, st == "running" || st == "ready_to_deliver" || st == "halted" { return false }
    if it.column == "needs-you" && it.failed != true { return false }
    return true
}

/// 今日页静默展示的未读 GitHub PR 列表（全部 PR 移出工作事项列表，留在今日页安静折叠查看）
func quietPrItems(_ items: [WorkItem]) -> [WorkItem] {
    items.filter { isPrWorkItem($0) && !$0.seen }.sorted { $0.lastAt > $1.lastAt }
}

/// 列表行与详情页顶栏的一键「标为已读」判定：普通未读（done、非失败、非 PR）
func canQuickMarkSeen(_ it: WorkItem) -> Bool {
    it.column == "done" && (!it.seen || it.manualUnread == true) && it.failed != true && !isPrWorkItem(it) && groupKey(it) == "done"
}

/// 点开事项自动消未读判定：仅限普通未读（done、非失败、非 PR），绝不自动消除待处理
func canAutoMarkSeen(_ it: WorkItem) -> Bool {
    if it.column != "done" { return false }
    if it.failed == true { return false }
    if it.kind == "pr" || it.aged == "pr" { return false }
    return !it.seen || it.manualUnread == true
}

/// 列表行与详情页的手动「标为未读」判定：已读的普通事项可标为未读（PR / 失败 / 旁观 / 运行中 / 待处理除外）
func canMarkUnread(_ it: WorkItem, ownSignal: MobileRowSignal? = nil) -> Bool {
    if it.kind == "pr" || it.aged == "pr" || it.id.hasPrefix("cc:") || it.failed == true { return false }
    if let ownSignal {
        return ownSignal.kind == .read && (it.column == "done" || it.collaboration?.ownColumn == "done")
    }
    return it.column == "done" && it.seen
}

/// 列表行右侧的一键「忽略 / 不再提醒」判定：失败或 PR 未读；独立于 canQuickMarkSeen，绝不进「全部已读」
func canQuickDismiss(_ it: WorkItem) -> Bool {
    !it.seen && (it.failed == true || it.kind == "pr")
}

let mobilePinCap = 5

/// 提取一条事项的置顶引用（kind, ref）；PR 与主助手事卡不参与会话置顶
func pinRefOfItem(_ it: WorkItem) -> (kind: String, ref: String)? {
    if it.id.hasPrefix("room:") {
        let ref = String(it.id.dropFirst("room:".count))
        return ref.isEmpty ? nil : ("room", ref)
    }
    if it.kind == "pr" || it.kind == "ask" || it.id.hasPrefix("cc:") { return nil }
    let ref = !it.links.sessionId.isEmpty ? it.links.sessionId : (it.kind == "task" ? it.id : "")
    return ref.isEmpty ? nil : ("task", ref)
}

func isItemPinned(_ it: WorkItem, pinned: [PinnedSession]) -> Bool {
    guard let p = pinRefOfItem(it) else { return false }
    return pinned.contains { $0.kind == p.kind && $0.ref == p.ref }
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

enum WorkAttentionFilter: String, CaseIterable, Sendable {
    case all, pending, unread
}

private func sessionKeyOf(_ it: WorkItem) -> String { !it.links.sessionId.isEmpty ? it.links.sessionId : it.id }

/// 方案 A「需要你」两级分层：Tier 0 硬阻塞优先，Tier 1 失败 / 自己 PR 阻塞次之
func needsYouTier(_ it: WorkItem) -> Int {
    if it.pending > 0 { return 0 }
    if it.kind == "ask" && it.failed != true { return 0 }
    if it.failed == true || it.kind == "pr" { return 1 }
    return 0
}

func compareNeedsYou(_ a: WorkItem, _ b: WorkItem, pendingRequestedAt: [String: Int64] = [:]) -> Bool {
    let ta = needsYouTier(a), tb = needsYouTier(b)
    if ta != tb { return ta < tb }
    if ta == 0 {
        let wa = pendingRequestedAt[sessionKeyOf(a)] ?? pendingRequestedAt[a.id] ?? a.lastAt
        let wb = pendingRequestedAt[sessionKeyOf(b)] ?? pendingRequestedAt[b.id] ?? b.lastAt
        if wa != wb { return wa < wb }
        return a.lastAt > b.lastAt
    }
    return a.lastAt > b.lastAt
}

private func delegatedOnlyParentIds(_ items: [WorkItem], isNeeds: (WorkItem) -> Bool) -> Set<String> {
    var rootsWithVisibleNeedsChild = Set<String>()
    for it in items {
        guard let rootId = it.collaboration?.rootTaskId, !rootId.isEmpty, rootId != it.id else { continue }
        if isNeeds(it) { rootsWithVisibleNeedsChild.insert(rootId) }
    }
    var out = Set<String>()
    for it in items {
        if let col = it.collaboration,
           col.rootTaskId == it.id,
           rootsWithVisibleNeedsChild.contains(it.id),
           it.pending == 0,
           let ownColumn = col.ownColumn,
           ownColumn != "needs-you" {
            out.insert(it.id)
        }
    }
    return out
}

private func effectiveGroupKey(_ it: WorkItem, delegatedParents: Set<String>) -> String {
    if delegatedParents.contains(it.id) {
        let col = it.collaboration
        return (col?.ownColumn == "running" || (col?.running ?? 0) > 0) ? "running" : "done"
    }
    return groupKey(it)
}

func pinnedFallbackWorkItem(_ p: PinnedSession) -> WorkItem {
    let label: String = {
        if let t = p.title, !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return t }
        if let pr = p.project, !pr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return pr }
        return p.ref
    }()
    let id = p.kind == "room" ? "room:\(p.ref)" : p.ref
    return WorkItem(
        id: id,
        kind: "task",
        title: label,
        who: WorkWho(roleId: nil, roleName: p.kind == "room" ? tr("协作室", "Room") : "", project: p.project ?? "", color: nil),
        column: "done",
        reason: "",
        pending: 0,
        nodes: [],
        conclusion: "",
        lastAt: p.pinnedAt,
        startedAt: nil,
        links: WorkLinks(sessionId: p.kind == "room" ? "" : p.ref, threadIndex: nil, prUrl: nil, url: nil),
        seen: true,
        fresh: false,
        failed: nil,
        aged: nil,
        collaboration: nil,
        automated: nil
    )
}

func needsYouBadgeCount(_ items: [WorkItem], pendingSessionIds: [String] = []) -> Int {
    let pendingSet = Set(pendingSessionIds.filter { !$0.isEmpty })
    let nonPr = items.filter { !isPrWorkItem($0) }
    func isNeeds(_ it: WorkItem) -> Bool {
        (it.column == "needs-you" && !it.seen) || (pendingSet.contains(sessionKeyOf(it)) && !it.seen)
    }
    let delegatedParents = delegatedOnlyParentIds(nonPr, isNeeds: isNeeds)
    var seen = Set<String>()
    for it in nonPr where !delegatedParents.contains(it.id) && it.column == "needs-you" && !it.seen {
        seen.insert(sessionKeyOf(it))
    }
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

enum MobileSignalKind: String, Equatable, Sendable {
    case running, action, unread, read
}

enum MobileActionTag: String, Equatable, Sendable {
    case error, deliver, decide, reply, confirm

    var label: String {
        switch self {
        case .error: tr("出错", "Error")
        case .deliver: tr("待放行", "Release")
        case .decide: tr("待拍板", "Decide")
        case .reply: tr("待回复", "Reply")
        case .confirm: tr("待确认", "Confirm")
        }
    }

    var isDanger: Bool { self == .error }
}

struct MobileRowSignal: Equatable, Sendable {
    let kind: MobileSignalKind
    var actionTag: MobileActionTag? = nil
    var unreadCount: Int? = nil
    var manualUnread: Bool = false
}

struct MobileSubtasksAggregate: Equatable, Sendable {
    let kind: String // action | unread | running | none
    let actionCount: Int
    var actionTag: MobileActionTag? = nil
    let unreadCount: Int
    let unreadItemCount: Int
    let runningCount: Int
}

private func rootsWithVisibleChildren(_ items: [WorkItem]) -> Set<String> {
    var out = Set<String>()
    for it in items {
        if let rootId = it.collaboration?.rootTaskId, !rootId.isEmpty, rootId != it.id {
            out.insert(rootId)
        }
    }
    return out
}

func mobileDelegatedParents(_ items: [WorkItem], pendingSessionIds: [String] = []) -> Set<String> {
    let pendingSet = Set(pendingSessionIds.filter { !$0.isEmpty })
    let nonPr = items.filter { !isPrWorkItem($0) }
    return delegatedOnlyParentIds(nonPr) { it in
        (it.column == "needs-you" && !it.seen) || (pendingSet.contains(sessionKeyOf(it)) && !it.seen)
    }
}

/// 移动端四态层级判定（明确待处理动作[出错/待放行/待拍板/待回复/待确认] > 进行中 > 普通未读 > 已读留白；PR 绝不进入待处理）
func mobileRowSignal(
    _ it: WorkItem,
    delegatedParents: Set<String> = [],
    pendingSet: Set<String> = [],
    hasVisibleChildren: Bool = false
) -> MobileRowSignal {
    if isPrWorkItem(it) { return MobileRowSignal(kind: .read) }
    let gk = effectiveGroupKey(it, delegatedParents: delegatedParents)
    let delegatedDoneWithKids = hasVisibleChildren
        && delegatedParents.contains(it.id)
        && it.collaboration?.ownColumn == "done"
    let ownFailed = delegatedParents.contains(it.id)
        ? (it.collaboration?.ownFailed == true)
        : (it.failed == true)
    let isFailed = ownFailed && !it.seen
    let isNeeds = (gk == "needs-you" && !it.seen)
        || (!delegatedParents.contains(it.id) && (it.pending > 0 || pendingSet.contains(sessionKeyOf(it))) && !it.seen)
    if isNeeds || isFailed {
        if isFailed
            || it.room?.status == "halted"
            || (it.column == "needs-you" && it.reason.range(of: #"失败|没过"#, options: .regularExpression) != nil) {
            return MobileRowSignal(kind: .action, actionTag: .error)
        }
        if it.reason.range(of: #"待答复|等你回答|待回复"#, options: .regularExpression) != nil {
            return MobileRowSignal(kind: .action, actionTag: .reply)
        }
        if it.room?.status == "ready_to_deliver"
            || it.reason.range(of: #"可交付|放行"#, options: .regularExpression) != nil {
            return MobileRowSignal(kind: .action, actionTag: .deliver)
        }
        if it.kind == "ask"
            || it.reason.range(of: #"拍板|选角色|确认角色"#, options: .regularExpression) != nil {
            return MobileRowSignal(kind: .action, actionTag: .decide)
        }
        return MobileRowSignal(kind: .action, actionTag: .confirm)
    }
    if gk == "running" && !delegatedDoneWithKids { return MobileRowSignal(kind: .running) }
    let ownUnreadDone = delegatedDoneWithKids && !ownFailed && it.collaboration?.ownSeen != true
    if ((gk == "done" || ownUnreadDone) && !ownFailed && !it.seen) || it.manualUnread == true {
        if hasVisibleChildren, it.manualUnread != true, it.collaboration?.rootTaskId == it.id, it.collaboration?.ownSeen == true {
            return MobileRowSignal(kind: .read)
        }
        let count = (it.unreadCount ?? 0) > 0 ? it.unreadCount : nil
        return MobileRowSignal(kind: .unread, unreadCount: count, manualUnread: it.manualUnread == true)
    }
    return MobileRowSignal(kind: .read)
}

private func actionTagPriority(_ tag: MobileActionTag) -> Int {
    switch tag {
    case .error: 0
    case .deliver: 1
    case .decide: 2
    case .reply: 3
    case .confirm: 4
    }
}

/// 汇总父节点下子任务状态（折叠态向上透出：待处理 > 未读 > 进行中）
func aggregateMobileSubtasksSignal(
    _ children: [WorkItem],
    delegatedParents: Set<String> = [],
    pendingSet: Set<String> = []
) -> MobileSubtasksAggregate {
    var actionCount = 0
    var actionTag: MobileActionTag? = nil
    var unreadCount = 0
    var unreadItemCount = 0
    var runningCount = 0
    for c in children {
        let sig = mobileRowSignal(c, delegatedParents: delegatedParents, pendingSet: pendingSet, hasVisibleChildren: false)
        if sig.kind == .action, let tag = sig.actionTag {
            actionCount += 1
            if actionTag == nil || actionTagPriority(tag) < actionTagPriority(actionTag!) {
                actionTag = tag
            }
        } else if sig.kind == .unread {
            unreadItemCount += 1
            unreadCount += (sig.unreadCount ?? 0) > 0 ? sig.unreadCount! : 1
        } else if sig.kind == .running {
            runningCount += 1
        }
    }
    let kind = actionCount > 0 ? "action" : (unreadItemCount > 0 ? "unread" : (runningCount > 0 ? "running" : "none"))
    return MobileSubtasksAggregate(kind: kind, actionCount: actionCount, actionTag: actionTag, unreadCount: unreadCount, unreadItemCount: unreadItemCount, runningCount: runningCount)
}

/// 计算父行最终呈现信号：展开时各自独立精确展示自身态；折叠时子任务待处理优先于父行运行态透出，未读次之
func effectiveMobileParentSignal(
    _ own: MobileRowSignal,
    childrenAgg: MobileSubtasksAggregate,
    subExpanded: Bool
) -> MobileRowSignal {
    if subExpanded || childrenAgg.kind == "none" { return own }
    if own.kind == .action { return own }
    if childrenAgg.kind == "action", let tag = childrenAgg.actionTag {
        return MobileRowSignal(kind: .action, actionTag: tag)
    }
    if own.kind == .running { return own }
    if own.kind == .unread {
        if childrenAgg.kind == "unread" && childrenAgg.unreadCount > 0 {
            let ownN = (own.unreadCount ?? 0) > 0 ? own.unreadCount! : 1
            return MobileRowSignal(kind: .unread, unreadCount: ownN + childrenAgg.unreadCount, manualUnread: own.manualUnread)
        }
        return own
    }
    if childrenAgg.kind == "unread" {
        return MobileRowSignal(kind: .unread, unreadCount: childrenAgg.unreadCount > 0 ? childrenAgg.unreadCount : nil)
    }
    if childrenAgg.kind == "running" { return MobileRowSignal(kind: .running) }
    return own
}

private func passMobileSourceForUnread(_ it: WorkItem, source: WorkSourceFilter) -> Bool {
    switch source {
    case .all: true
    case .auto: it.automated == true
    case .hand: it.automated != true || it.manualUnread == true
    }
}

func isMobilePendingAction(
    _ it: WorkItem,
    delegatedParents: Set<String> = [],
    pendingSet: Set<String> = [],
    rootsWithKids: Set<String> = []
) -> Bool {
    mobileRowSignal(it, delegatedParents: delegatedParents, pendingSet: pendingSet, hasVisibleChildren: rootsWithKids.contains(it.id)).kind == .action
}

func isMobilePlainUnread(
    _ it: WorkItem,
    delegatedParents: Set<String> = [],
    pendingSet: Set<String> = [],
    rootsWithKids: Set<String> = [],
    source: WorkSourceFilter = .hand
) -> Bool {
    let sig = mobileRowSignal(it, delegatedParents: delegatedParents, pendingSet: pendingSet, hasVisibleChildren: rootsWithKids.contains(it.id))
    return sig.kind == .unread && passMobileSourceForUnread(it, source: source)
}

func isMobileUnreadOrAction(
    _ it: WorkItem,
    delegatedParents: Set<String> = [],
    pendingSet: Set<String> = [],
    rootsWithKids: Set<String> = [],
    source: WorkSourceFilter = .hand
) -> Bool {
    isMobilePendingAction(it, delegatedParents: delegatedParents, pendingSet: pendingSet, rootsWithKids: rootsWithKids)
        || isMobilePlainUnread(it, delegatedParents: delegatedParents, pendingSet: pendingSet, rootsWithKids: rootsWithKids, source: source)
}

/// 移动端顶部「待处理 N」计数（仅统计明确待处理动作条目，不含 PR 与普通未读）
func countMobilePendingAttention(
    _ items: [WorkItem],
    pendingSessionIds: [String] = [],
    query: String = "",
    role: String = ""
) -> Int {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let pendingSet = Set(pendingSessionIds.filter { !$0.isEmpty })
    let scoped = items.filter { !isPrWorkItem($0) && matchesQuery($0, q) && (role.isEmpty || whoName($0) == role) }
    let delegated = delegatedOnlyParentIds(scoped) { it in
        (it.column == "needs-you" && !it.seen) || (pendingSet.contains(sessionKeyOf(it)) && !it.seen)
    }
    let rootsWithKids = rootsWithVisibleChildren(scoped)
    return scoped.filter { isMobilePendingAction($0, delegatedParents: delegated, pendingSet: pendingSet, rootsWithKids: rootsWithKids) }.count
}

/// 移动端顶部「未读 M」计数（与「待处理 N」正交，严格仅统计当前来源下的普通未读条目）
func countMobilePlainUnread(
    _ items: [WorkItem],
    pendingSessionIds: [String] = [],
    source: WorkSourceFilter = .hand,
    query: String = "",
    role: String = ""
) -> Int {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let pendingSet = Set(pendingSessionIds.filter { !$0.isEmpty })
    let scoped = items.filter { !isPrWorkItem($0) && matchesQuery($0, q) && (role.isEmpty || whoName($0) == role) }
    let delegated = delegatedOnlyParentIds(scoped) { it in
        (it.column == "needs-you" && !it.seen) || (pendingSet.contains(sessionKeyOf(it)) && !it.seen)
    }
    let rootsWithKids = rootsWithVisibleChildren(scoped)
    return scoped.filter { isMobilePlainUnread($0, delegatedParents: delegated, pendingSet: pendingSet, rootsWithKids: rootsWithKids, source: source) }.count
}

/// 兼容统计：待处理 + 普通未读总数
func countMobileUnreadAttention(
    _ items: [WorkItem],
    pendingSessionIds: [String] = [],
    source: WorkSourceFilter = .hand,
    query: String = "",
    role: String = ""
) -> Int {
    countMobilePendingAttention(items, pendingSessionIds: pendingSessionIds, query: query, role: role)
        + countMobilePlainUnread(items, pendingSessionIds: pendingSessionIds, source: source, query: query, role: role)
}

/// 移动端安全一键「全部已读」目标列表（严格只包含普通未读，保留待处理 / 失败 / PR / 进行中）
func mobilePlainUnreadIds(
    _ items: [WorkItem],
    pendingSessionIds: [String] = [],
    source: WorkSourceFilter = .hand,
    query: String = "",
    role: String = ""
) -> [String] {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let pendingSet = Set(pendingSessionIds.filter { !$0.isEmpty })
    let scoped = items.filter { !isPrWorkItem($0) && matchesQuery($0, q) && (role.isEmpty || whoName($0) == role) }
    let delegated = delegatedOnlyParentIds(scoped) { it in
        (it.column == "needs-you" && !it.seen) || (pendingSet.contains(sessionKeyOf(it)) && !it.seen)
    }
    let rootsWithKids = rootsWithVisibleChildren(scoped)
    var seenIds = Set<String>()
    var out: [String] = []
    for it in scoped {
        if seenIds.contains(it.id) { continue }
        guard isMobilePlainUnread(it, delegatedParents: delegated, pendingSet: pendingSet, rootsWithKids: rootsWithKids, source: source) else { continue }
        seenIds.insert(it.id)
        out.append(it.id)
    }
    return out
}

private func needsYouRep(
    _ root: WorkItem,
    children: [WorkItem]?,
    isNeeds: (WorkItem) -> Bool,
    pendingRequestedAt: [String: Int64]
) -> WorkItem {
    var waiting: [WorkItem] = []
    if isNeeds(root) { waiting.append(root) }
    if let children {
        for c in children where isNeeds(c) { waiting.append(c) }
    }
    if waiting.count <= 1 { return waiting.first ?? root }
    return waiting.sorted { compareNeedsYou($0, $1, pendingRequestedAt: pendingRequestedAt) }.first ?? root
}

func v4WorkSections(
    _ items: [WorkItem],
    recent: [RecentSession] = [],
    pendingSessionIds: [String] = [],
    source: WorkSourceFilter = .hand,
    query: String = "",
    role: String = "",
    pinned: [PinnedSession] = [],
    pendingRequestedAt: [String: Int64] = [:],
    attentionFilter: WorkAttentionFilter = .all
) -> [WorkGroup] {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let boardNonPr = items.filter { !isPrWorkItem($0) }
    let covered = Set(boardNonPr.map(sessionKeyOf))
    let merged: [WorkItem] = q.isEmpty
        ? boardNonPr
        : boardNonPr + recent.filter { !covered.contains($0.id) }.map(recentSessionAsWorkItem)

    let pendingSet = Set(pendingSessionIds.filter { !$0.isEmpty })
    func rawNeedsYou(_ it: WorkItem) -> Bool {
        (it.column == "needs-you" && !it.seen) || (pendingSet.contains(sessionKeyOf(it)) && !it.seen)
    }
    func passQueryRole(_ it: WorkItem) -> Bool {
        matchesQuery(it, q) && (role.isEmpty || whoName(it) == role)
    }
    func passSource(_ it: WorkItem) -> Bool {
        switch source {
        case .all: true
        case .auto: it.automated == true
        case .hand: it.automated != true || it.manualUnread == true
        }
    }

    let queryScoped = merged.filter(passQueryRole)
    let scopedIds = Set(queryScoped.map(\.id))
    let delegatedParents = delegatedOnlyParentIds(queryScoped, isNeeds: rawNeedsYou)
    let rootsWithKids = rootsWithVisibleChildren(queryScoped)
    func isNeedsYou(_ it: WorkItem) -> Bool { !delegatedParents.contains(it.id) && rawNeedsYou(it) }
    func matchesPending(_ it: WorkItem) -> Bool {
        isMobilePendingAction(it, delegatedParents: delegatedParents, pendingSet: pendingSet, rootsWithKids: rootsWithKids)
    }
    func matchesPlainUnread(_ it: WorkItem) -> Bool {
        isMobilePlainUnread(it, delegatedParents: delegatedParents, pendingSet: pendingSet, rootsWithKids: rootsWithKids, source: source)
    }
    func matchesFilter(_ it: WorkItem) -> Bool {
        switch attentionFilter {
        case .all: true
        case .pending: matchesPending(it)
        case .unread: matchesPlainUnread(it)
        }
    }
    func ownRead(_ it: WorkItem) -> Bool {
        if delegatedParents.contains(it.id), it.manualUnread != true, let ownSeen = it.collaboration?.ownSeen {
            return ownSeen
        }
        return it.seen
    }

    var placed = Set<String>()
    func topLevel(_ list: [WorkItem]) -> [WorkItem] {
        let ids = Set(list.map(\.id))
        return list.filter { it in
            guard let root = it.collaboration?.rootTaskId else { return true }
            return root == it.id || !ids.contains(root)
        }
    }

    var out: [WorkGroup] = []

    // 0. 顶部独立「置顶」区：跨来源稳定置顶（按 pinnedAt 倒序），与下方严格去重，滑出 3 天窗口用快照兜底
    var pinnedParentIds = Set<String>()
    var pinnedItems: [WorkItem] = []
    if !pinned.isEmpty {
        for p in pinned.sorted(by: { $0.pinnedAt > $1.pinnedAt }) {
            if p.ref.isEmpty || p.kind == "cc" { continue }
            let matches = queryScoped.filter { it in
                if p.kind == "room" { return it.room?.id == p.ref || it.id == "room:\(p.ref)" }
                return it.kind != "pr" && it.kind != "ask" && it.room == nil && !it.id.hasPrefix("room:") && (it.id == p.ref || it.links.sessionId == p.ref)
            }
            let best = matches.sorted { a, b in
                let ua = childUrgency(a), ub = childUrgency(b)
                if ua != ub { return ua < ub }
                return a.lastAt > b.lastAt
            }.first
            if let best {
                if attentionFilter != .all {
                    let hasMatchingChild = queryScoped.contains { c in
                        c.collaboration?.rootTaskId == best.id && c.id != best.id && matchesFilter(c)
                    }
                    if !matchesFilter(best) && !hasMatchingChild { continue }
                }
                if !placed.contains(best.id) {
                    placed.insert(best.id)
                    pinnedItems.append(best)
                    pinnedParentIds.insert(best.id)
                }
            } else if attentionFilter == .all {
                let fb = pinnedFallbackWorkItem(p)
                if passQueryRole(fb) && !placed.contains(fb.id) {
                    placed.insert(fb.id)
                    pinnedItems.append(fb)
                    pinnedParentIds.insert(fb.id)
                }
            }
        }
    }

    // 收集协作子任务（完整父子层级树）：只要父任务在当前池中可见，子任务（含 needs-you 弹卡子任务）始终挂载在父任务下，不拆平脱离父行
    var poolChildren: [String: [WorkItem]] = [:]
    for it in queryScoped {
        guard let rootId = it.collaboration?.rootTaskId, !rootId.isEmpty, rootId != it.id, scopedIds.contains(rootId) else { continue }
        let isPinnedParent = pinnedParentIds.contains(rootId)
        if !isPinnedParent && !isNeedsYou(it) && !matchesPending(it) && !passSource(it) { continue }
        if attentionFilter != .all && !matchesFilter(it) { continue }
        poolChildren[rootId, default: []].append(it)
    }
    for (rootId, list) in poolChildren {
        poolChildren[rootId] = list.sorted { a, b in
            let ua = childUrgency(a), ub = childUrgency(b)
            if ua != ub { return ua < ub }
            if ua == 0 { return compareNeedsYou(a, b, pendingRequestedAt: pendingRequestedAt) }
            return a.lastAt > b.lastAt
        }
    }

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

    if !pinnedItems.isEmpty {
        var childrenByRoot: [String: [WorkItem]] = [:]
        attach(pinnedItems, into: &childrenByRoot)
        out.append(WorkGroup(key: "pinned", label: tr("置顶", "Pinned"), items: pinnedItems, seen: [], childrenByRoot: childrenByRoot))
    }

    // 1. 「等你」区：两级分层排序 + 保留完整协作父子层级树 + 与置顶区去重（unread 筛选下跳过）
    if attentionFilter != .unread {
        let unclaimedIds = Set(queryScoped.filter { !placed.contains($0.id) }.map(\.id))
        var parentsWithNeedsChild = Set<String>()
        for (rootId, kids) in poolChildren where unclaimedIds.contains(rootId) {
            if kids.contains(where: { !placed.contains($0.id) && isNeedsYou($0) }) {
                parentsWithNeedsChild.insert(rootId)
            }
        }
        var needsRoots = queryScoped.filter { it in
            if placed.contains(it.id) { return false }
            if parentsWithNeedsChild.contains(it.id) { return true }
            if !isNeedsYou(it) { return false }
            if let rootId = it.collaboration?.rootTaskId, rootId != it.id, unclaimedIds.contains(rootId),
               poolChildren[rootId]?.contains(where: { $0.id == it.id }) == true {
                return false
            }
            return true
        }
        if !needsRoots.isEmpty {
            for it in needsRoots { placed.insert(it.id) }
            var childrenByRoot: [String: [WorkItem]] = [:]
            attach(needsRoots, into: &childrenByRoot)
            needsRoots.sort { a, b in
                compareNeedsYou(
                    needsYouRep(a, children: childrenByRoot[a.id], isNeeds: isNeedsYou, pendingRequestedAt: pendingRequestedAt),
                    needsYouRep(b, children: childrenByRoot[b.id], isNeeds: isNeedsYou, pendingRequestedAt: pendingRequestedAt),
                    pendingRequestedAt: pendingRequestedAt
                )
            }
            out.append(WorkGroup(key: "needs-you", label: tr("等你", "Waiting for you"), items: needsRoots, seen: [], childrenByRoot: childrenByRoot))
        }
    }

    // 2. 其余分组（在跑 / 已完成）：PR 已移出工作区交由今日页静默查看
    let nonNeeds = queryScoped.filter { it in
        if placed.contains(it.id) { return false }
        if isNeedsYou(it) { return false }
        if attentionFilter == .pending {
            return matchesPending(it) || (poolChildren[it.id]?.contains(where: { !placed.contains($0.id) && matchesPending($0) }) ?? false)
        }
        return passSource(it)
    }

    let defs: [(key: String, label: String)] = [
        ("running", tr("在跑", "Running")),
        ("done", tr("已完成", "Completed")),
    ]
    for d in defs {
        let bucket = nonNeeds.filter { it in
            if placed.contains(it.id) { return false }
            if attentionFilter != .all {
                let hasChildMatch = poolChildren[it.id]?.contains(where: { !placed.contains($0.id) && matchesFilter($0) }) ?? false
                if !matchesFilter(it) && !hasChildMatch { return false }
            }
            let gk = effectiveGroupKey(it, delegatedParents: delegatedParents)
            if gk == "needs-you" { return d.key == "done" }
            return gk == d.key
        }
        let unseenTop = topLevel(bucket.filter { !ownRead($0) })
        for it in unseenTop { placed.insert(it.id) }
        var childrenByRoot: [String: [WorkItem]] = [:]
        attach(unseenTop, into: &childrenByRoot)

        let seenTop: [WorkItem] = attentionFilter != .all ? [] : topLevel(bucket.filter { ownRead($0) && !placed.contains($0.id) })
        for it in seenTop { placed.insert(it.id) }
        if !seenTop.isEmpty { attach(seenTop, allowChild: { ownRead($0) }, into: &childrenByRoot) }

        if !unseenTop.isEmpty || !seenTop.isEmpty {
            out.append(WorkGroup(key: d.key, label: d.label, items: unseenTop, seen: seenTop, childrenByRoot: childrenByRoot))
        }
    }
    return out
}

func v4WorkSections(
    _ items: [WorkItem],
    recent: [RecentSession] = [],
    pendingSessionIds: [String] = [],
    source: WorkSourceFilter = .hand,
    query: String = "",
    role: String = "",
    pinned: [PinnedSession] = [],
    pendingRequestedAt: [String: Int64] = [:],
    unreadOnly: Bool
) -> [WorkGroup] {
    v4WorkSections(
        items,
        recent: recent,
        pendingSessionIds: pendingSessionIds,
        source: source,
        query: query,
        role: role,
        pinned: pinned,
        pendingRequestedAt: pendingRequestedAt,
        attentionFilter: unreadOnly ? .unread : .all
    )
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
        return ItemStatus(tone: "done", text: !it.conclusion.isEmpty ? it.conclusion : it.reason)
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

/// VoiceOver 读「工作」的一行：「标题 · 谁 · 状态」；等你的有几条带上条数，未读带上真实条数或「未看」
func workRowAccessibilityLabel(_ it: WorkItem, signal: MobileRowSignal? = nil) -> String {
    let st = itemStatus(it)
    let status = st.text + (st.count.map { tr("（\(String($0)) 条）", " (\(String($0)))") } ?? "")
    var parts = [it.title.isEmpty ? it.id : it.title, whoName(it), status].filter { !$0.isEmpty }
    if let sig = signal {
        switch sig.kind {
        case .action:
            if let tag = sig.actionTag, !parts.contains(tag.label) { parts.append(tag.label) }
        case .unread:
            if let n = sig.unreadCount, n > 0 {
                parts.append(tr("\(String(n)) 条未读", "\(String(n)) unread"))
            } else {
                parts.append(tr("未看", "unread"))
            }
        case .running, .read:
            break
        }
    } else if it.column == "done" && !it.seen {
        if let n = it.unreadCount, n > 0 {
            parts.append(tr("\(String(n)) 条未读", "\(String(n)) unread"))
        } else {
            parts.append(tr("未看", "unread"))
        }
    }
    return parts.joined(separator: " · ")
}

