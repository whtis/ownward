// 主助手页的纯逻辑：一件事一块（asThreads）、每块的状态（asThreadState）、结论折叠、ask 卡 id → 块、
// ask_user 卡还在不在等你（askWaiting）、「了解情况」（activity 挂哪块、状态字、计时）。不碰 SwiftUI。
// web/src/assistant/model.ts 的移动端同口径实现，预期表对应 web/src/assistant/model.test.ts
// （AssistantModelTests.swift 用同一份夹具；服务端 src/work-items.ts 的 assistantGroups 投影 ask 卡，语义一致）。
import Foundation

struct AssistantTurn: Equatable, Sendable, Identifiable {
    let key: String
    var user: AssistantMsg?
    var items: [AssistantMsg]
    var lastTs: String
    var id: String { key }
}

struct AssistantThread: Equatable, Sendable, Identifiable {
    let key: String
    var user: AssistantMsg?
    var items: [AssistantMsg]
    var lastTs: String
    var turns: [AssistantTurn] = []
    var id: String { key }
}

/// 计算每轮归属的事项根 key（web/src/assistant/model.ts threadParents 同口径）
func threadParents(_ msgs: [AssistantMsg]) -> (String) -> String {
    var order: [String: Int] = [:]
    var parent: [String: String] = [:]
    var askOwner: [String: String] = [:]
    var roleAskOwner: [String: String] = [:]
    var taskOwner: [String: String] = [:]
    func noteKey(_ k: String) { if !k.isEmpty, order[k] == nil { order[k] = order.count } }
    func link(_ child: String, _ cand: String?) {
        guard !child.isEmpty, let cand, !cand.isEmpty, child != cand, parent[child] == nil,
              let ci = order[child], let pi = order[cand], pi < ci else { return }
        parent[child] = cand
    }
    for m in msgs {
        if m.divider == true { continue }
        let k = m.role == "user" ? m.id : (m.replyTo.flatMap { $0.isEmpty ? nil : $0 } ?? m.id)
        noteKey(k)
        if m.role == "user" {
            link(k, m.threadId)
            if let askId = m.answers?.askId, !askId.isEmpty { link(k, askOwner[askId]) }
        } else {
            let tid = m.threadId.flatMap { $0.isEmpty ? nil : $0 }
            if let askId = m.askUser?.id, !askId.isEmpty, askOwner[askId] == nil { askOwner[askId] = tid ?? k }
            if m.ask != nil, roleAskOwner[m.id] == nil { roleAskOwner[m.id] = tid ?? k }
            link(k, tid)
            if let res = m.resolves, !res.isEmpty { link(k, roleAskOwner[res]) }
            if let d = m.dispatch, !d.taskId.isEmpty {
                if let prev = taskOwner[d.taskId] {
                    if d.mode == "follow" { link(k, prev) }
                } else {
                    taskOwner[d.taskId] = tid ?? k
                }
            }
        }
    }
    return { key in
        var cur = key
        var seen: Set<String> = []
        while let next = parent[cur], seen.insert(cur).inserted { cur = next }
        return cur
    }
}

/// 一件事一块：同一件事的多轮归入同一个根 key；按最近动静排，同一时刻保持出现顺序（Swift 的 sort 不稳定，下标写进比较键）
func asThreads(_ st: AssistantState?) -> [AssistantThread] {
    let msgs = st?.messages ?? []
    let rootOf = threadParents(msgs)
    var turnOrder: [String] = []
    var rawTurns: [String: AssistantTurn] = [:]
    for m in msgs {
        if m.divider == true { continue }
        let k = m.role == "user" ? m.id : (m.replyTo.flatMap { $0.isEmpty ? nil : $0 } ?? m.id)
        if rawTurns[k] == nil { turnOrder.append(k); rawTurns[k] = AssistantTurn(key: k, user: nil, items: [], lastTs: m.ts) }
        if m.role == "user" { rawTurns[k]!.user = m } else { rawTurns[k]!.items.append(m) }
        if m.ts > rawTurns[k]!.lastTs { rawTurns[k]!.lastTs = m.ts }
    }
    var order: [String] = []
    var groups: [String: AssistantThread] = [:]
    for k in turnOrder {
        let t = rawTurns[k]!
        let root = rootOf(t.key)
        if groups[root] == nil {
            order.append(root)
            groups[root] = AssistantThread(key: root, user: t.user, items: [], lastTs: t.lastTs, turns: [])
        }
        if groups[root]!.user == nil, let u = t.user, t.key == root { groups[root]!.user = u }
        groups[root]!.turns.append(t)
        groups[root]!.items.append(contentsOf: t.items)
        if t.lastTs > groups[root]!.lastTs { groups[root]!.lastTs = t.lastTs }
    }
    return order.enumerated()
        .sorted { a, b in
            let (ta, tb) = (groups[a.element]!.lastTs, groups[b.element]!.lastTs)
            return ta == tb ? a.offset < b.offset : ta < tb
        }
        .map { groups[$0.element]! }
}

enum ThreadStateKey: String, Sendable { case run, ask, done, bad }
struct ThreadState: Equatable, Sendable { let key: ThreadStateKey; let label: String }

/// 派出去的那个任务现在怎样：pending = 等人批准 / 回答；其余照列表的口径；查不到是 ""
typealias TaskLookup = (String) -> String

/// 看板上那张卡说了算（web AssistantView taskLookup 同口径）：等你 + 有待批准 = pending，等你没待批准 = failed
func taskLookup(from items: [WorkItem]) -> TaskLookup {
    { id in
        guard let it = items.first(where: { $0.id == id || $0.links.sessionId == id }) else { return "" }
        switch it.column {
        case "needs-you": return it.pending > 0 ? "pending" : "failed"
        case "running": return "running"
        default: return "done"
        }
    }
}

private var outcomeBad: [String: String] { ["interrupted": tr("被停掉了", "Stopped"), "cancelled": tr("没有下发", "Not dispatched")] }

/// 这一块现在什么状态：正在安排 > 没处理完 > 等你选角色 > 派出去等批准 > 在跑 > 结论 / 出错 / 已回复
func asThreadState(_ g: AssistantThread, _ st: AssistantState, task: TaskLookup = { _ in "" }) -> ThreadState {
    let memberIds = g.turns.isEmpty ? Set([g.key]) : Set(g.turns.map(\.key))
    if memberIds.contains(where: { st.busy.contains($0) }) { return ThreadState(key: .run, label: tr("正在安排", "Arranging")) }
    if memberIds.contains(where: { st.orphans.contains($0) }) { return ThreadState(key: .bad, label: tr("没处理完", "Unfinished")) }
    let resolved = Set(st.resolvedAsks)
    if g.items.contains(where: { $0.ask != nil && !resolved.contains($0.id) }) { return ThreadState(key: .ask, label: tr("等你选角色", "Pick a role")) }
    if g.items.contains(where: { askWaiting($0, st.messages) }) { return ThreadState(key: .ask, label: tr("等你回答", "Waiting for your answer")) }
    let reported = Set(g.items.compactMap { $0.reportFor.flatMap { $0.isEmpty ? nil : $0 } })
    let open = g.items.filter { $0.dispatch != nil && !reported.contains($0.id) }
    if open.contains(where: { task($0.dispatch!.taskId) == "pending" }) { return ThreadState(key: .ask, label: tr("等你处理", "Waiting for you")) }
    if !open.isEmpty { return ThreadState(key: .run, label: tr("在跑", "Running")) }
    let lastSettledItems = g.turns.isEmpty ? g.items : (g.turns.last(where: { !$0.items.isEmpty }) ?? g.turns.last!).items
    if let turnLast = lastSettledItems.last(where: { $0.report != nil }) {
        let o = turnLast.report!.outcome
        return o == "done" ? ThreadState(key: .done, label: tr("有结论", "Concluded")) : ThreadState(key: .bad, label: outcomeBad[o] ?? tr("没办成", "Didn't get done"))
    }
    if lastSettledItems.contains(where: { $0.error == true }) { return ThreadState(key: .bad, label: tr("出错了", "Error")) }
    if let last = g.items.last(where: { $0.report != nil }) {
        let o = last.report!.outcome
        return o == "done" ? ThreadState(key: .done, label: tr("有结论", "Concluded")) : ThreadState(key: .bad, label: outcomeBad[o] ?? tr("没办成", "Didn't get done"))
    }
    if g.turns.isEmpty && g.items.contains(where: { $0.error == true }) { return ThreadState(key: .bad, label: tr("出错了", "Error")) }
    return ThreadState(key: .done, label: tr("已回复", "Replied"))
}

struct ReportFold: Equatable, Sendable { let short: String; let folded: Bool }

/// 结论默认只露第一段（≤400 字），点开看全文
func reportFold(_ text: String) -> ReportFold {
    // JS: full.split(/\n\s*\n/)[0]——第一处「空行」之前的原文
    let head: String = {
        if let r = text.range(of: #"\n\s*\n"#, options: .regularExpression) { return String(text[..<r.lowerBound]) }
        return text
    }()
    let short = head.count > 400 ? String(head.prefix(400)) + "…" : head
    return ReportFold(short: short, folded: short.count < text.trimmingCharacters(in: .whitespacesAndNewlines).count)
}

/// 看板上 ask 卡的 id 是 `as:<那一问的 id>`，点开就定位到那一块
func askKeyOf(_ itemId: String?) -> String {
    guard let id = itemId, id.hasPrefix("as:") else { return "" }
    return String(id.dropFirst(3))
}

/// 一次性 id（clientMutationId）：同一句重试时服务端按它去重
func mutationId() -> String { "m-" + UUID().uuidString.lowercased() }

// MARK: - ask_user 卡还在不在等你（服务端 src/work-items.ts askWaiting、web model.ts askWaiting 同口径）

/// 卡还在等你：没在卡上提交、卡之后同一件事（或未显式归属别卡的新话）也没再说过话
func askWaiting(_ m: AssistantMsg, _ msgs: [AssistantMsg]) -> Bool {
    guard let card = m.askUser, card.answer == nil else { return false }
    let owner = m.threadId.flatMap { $0.isEmpty ? nil : $0 } ?? m.replyTo.flatMap { $0.isEmpty ? nil : $0 } ?? ""
    return !msgs.contains { u in
        u.role == "user" && (u.delivery?.isEmpty ?? true) && u.ts > m.ts && ((u.threadId?.isEmpty ?? true) || owner.isEmpty || u.threadId == owner)
    }
}

// MARK: - 「了解情况」：主助手回答前问了哪些角色（/api/assistant 的 activity；老 daemon 没有这个字段 = 没问过谁）

/// 「其他了解情况」块的时间窗 = 服务端等迟到答复的上限（src/consult-role.ts LATE_GIVE_UP_MS，2 小时）。改那边要跟着改这里（web OTHER_WINDOW_MS 同值）
let consultOtherWindowMs: Double = 2 * 3_600_000

private func isoMs(_ s: String?) -> Double? {
    guard let s, !s.isEmpty, let d = TimeFormat.parse(s) else { return nil }
    return d.timeIntervalSince1970 * 1000
}
private func otherInWindow(_ a: AssistantActivity, _ now: Double) -> Bool {
    if a.state == "running" { return true }
    // 超时后迟到的答复：按它真正到的 lateAt 算；时间解不出：宁可留着（不许悄悄少一条）
    let s = [a.lateAt, a.endedAt].compactMap { $0 }.first { !$0.isEmpty } ?? a.startedAt
    guard let end = isoMs(s) else { return true }
    return now - end <= consultOtherWindowMs
}
/// 按 startedAt 正序；同一时刻保持原顺序（Swift 的 sort 不稳定，下标进比较键）
private func byStart(_ l: [AssistantActivity]) -> [AssistantActivity] {
    l.enumerated().sorted { a, b in a.element.startedAt == b.element.startedAt ? a.offset < b.offset : a.element.startedAt < b.element.startedAt }.map(\.element)
}

struct ActivityGroups: Equatable, Sendable {
    var byThread: [String: [AssistantActivity]]
    var other: [AssistantActivity]
}

/// 每一块（AssistantThread.key）挂哪些 consult，按 startedAt 正序：replyTo 对得上某一块 key 的挂那一块。
/// replyTo 为空、或那一问和它的回话都不在窗口里的，进 other（「其他了解情况」块，画在对话最末）；不借「正在安排」的那句。
/// other 限时间窗：在问的一律收；已结束的只收最后动静（lateAt，否则 endedAt，再没有就 startedAt）在窗口内的。按块挂上的不受影响。
func activityByThread(_ st: AssistantState?, now: Double = Date().timeIntervalSince1970 * 1000) -> ActivityGroups {
    let acts = st?.activity ?? []
    guard !acts.isEmpty else { return ActivityGroups(byThread: [:], other: []) }
    let msgs = st?.messages ?? []
    let rootOf = threadParents(msgs)
    let keys = Set(msgs.filter { $0.divider != true }.map { $0.role == "user" ? $0.id : ($0.replyTo.flatMap { $0.isEmpty ? nil : $0 } ?? $0.id) })
    var by: [String: [AssistantActivity]] = [:]
    var other: [AssistantActivity] = []
    for a in acts {
        if a.replyTo.isEmpty || !keys.contains(a.replyTo) { if otherInWindow(a, now) { other.append(a) }; continue }
        by[rootOf(a.replyTo), default: []].append(a)
    }
    return ActivityGroups(byThread: by.mapValues(byStart), other: byStart(other))
}

enum ConsultTone: String, Sendable { case run, done, bad }
struct ConsultStatus: Equatable, Sendable { let tone: ConsultTone; let label: String }

/// 一条 consult 的状态字。失败、没等到用危险色（bad），其余一律次要色；超时不是「需要你」，不用暖色。
/// 超时之后（late）才有结果的：state 仍是 timeout，按那次命令的 outcome 分——done =「超时后已答」，其它 =「没等到」
func consultStatus(_ a: AssistantActivity) -> ConsultStatus {
    switch a.state {
    case "running": return ConsultStatus(tone: .run, label: tr("正在问", "Asking"))
    case "answered": return ConsultStatus(tone: .done, label: a.late == true ? tr("超时后已答", "Answered after timeout") : tr("已答", "Answered"))
    case "timeout":
        if a.late != true { return ConsultStatus(tone: .done, label: tr("超时，答复会稍后送到", "Timed out; the answer will arrive later")) }
        return a.outcome == "done" ? ConsultStatus(tone: .done, label: tr("超时后已答", "Answered after timeout")) : ConsultStatus(tone: .bad, label: tr("没等到", "Never answered"))
    case "failed": return ConsultStatus(tone: .bad, label: tr("失败", "Failed"))
    default: return ConsultStatus(tone: .done, label: "")
    }
}

/// 答复正文按 markdown 画：答上了的（含超时后迟到的答复）；其余（超时 / 失败的一句原因）是纯文本
func consultAnswerIsMd(_ a: AssistantActivity) -> Bool { a.state == "answered" || (a.state == "timeout" && a.late == true) }

struct ConsultTally: Equatable, Sendable { let bad: Int; let timeout: Int }
/// 折起来那一行的计数：bad = 失败 + 没等到（危险色，不许折没）；timeout = 超时了、迟到的答复还没到
func consultTally(_ list: [AssistantActivity]) -> ConsultTally {
    var bad = 0, timeout = 0
    for a in list {
        if consultStatus(a).tone == .bad { bad += 1 } else if a.state == "timeout" && a.late != true { timeout += 1 }
    }
    return ConsultTally(bad: bad, timeout: timeout)
}

/// running 的已用时长（毫秒）：now - startedAt；结束了的用 endedAt - startedAt；解析不出给 0，不出负数
func consultElapsed(_ a: AssistantActivity, now: Double) -> Double {
    guard let s = isoMs(a.startedAt), let e = a.state == "running" ? now : isoMs(a.endedAt) else { return 0 }
    return max(0, e - s)
}

/// 计时文字：「12 秒」「1 分 20 秒」「1 小时 5 分」（秒级跳动，所以分钟档也带秒）
func elapsedText(_ ms: Double) -> String {
    let sec = max(0, Int((ms / 1000).rounded(.down)))
    if sec < 60 { return tr("\(sec) 秒", "\(sec)s") }
    if sec < 3600 { return tr("\(sec / 60) 分 \(sec % 60) 秒", "\(sec / 60)m \(sec % 60)s") }
    return tr("\(sec / 3600) 小时 \((sec % 3600) / 60) 分", "\(sec / 3600)h \((sec % 3600) / 60)m")
}

/// 问题的前一子句（一行里只放这么多，全文点开看）：按中英文标点 / 换行切第一段，切不出就整句
func questionHead(_ q: String) -> String {
    let s = q.trimmingCharacters(in: .whitespacesAndNewlines)
    let stops = Set("，。；！？,;!?\n")
    let head = String(s.prefix { !stops.contains($0) }).trimmingCharacters(in: .whitespacesAndNewlines)
    return head.isEmpty ? s : head
}

/// 角色名去重、按出现顺序：折叠行「问了 ERP、web-portal」与输入框上方「正在问 ERP…」共用
func consultRoles(_ list: [AssistantActivity]) -> [String] {
    var seen = Set<String>(), out: [String] = []
    for a in list {
        let n = a.roleName.isEmpty ? a.roleId : a.roleName
        if !n.isEmpty, seen.insert(n).inserted { out.append(n) }
    }
    return out
}

/// 输入框上方那一行：现在还在问的角色（整份 activity，不分块；先问的在前）
func runningRoles(_ st: AssistantState?) -> [String] {
    consultRoles(byStart((st?.activity ?? []).filter { $0.state == "running" }))
}

/// 角色名连起来：中文「、」，英文「, 」
func joinNames(_ names: [String]) -> String { names.joined(separator: UILang.current == .en ? ", " : "、") }

// MARK: - 方案 B 主页卡片纯逻辑（与 web/src/assistant/model.ts splitBentoThreads 同口径；asThreads 保持升序不动）

enum AssistantFilter: String, CaseIterable, Sendable { case all, ask, run, new }

struct AssistantBentoGroups: Equatable, Sendable {
    let active: [AssistantThread]
    let settled: [AssistantThread]
}

struct AssistantHeroCounts: Equatable, Sendable {
    let all: Int
    let ask: Int
    let run: Int
    let newCount: Int
}

func threadBriefTitle(_ g: AssistantThread) -> String {
    let raw = g.user?.text ?? g.items.first?.text ?? ""
    let line = raw.split(whereSeparator: \.isNewline).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
    if line.count <= 64 { return line }
    return String(line.prefix(63)) + "…"
}

func threadSummaryText(_ g: AssistantThread) -> String {
    func clean(_ s: String) -> String {
        s.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    for m in g.items.reversed() where m.report != nil {
        let t = clean(m.text)
        if !t.isEmpty { return t }
    }
    for m in g.items.reversed() {
        if let inst = m.ask?.instruction, !clean(inst).isEmpty { return clean(inst) }
        if let qs = m.askUser?.questions, !qs.isEmpty { return qs.map(\.question).joined(separator: " · ") }
        let t = clean(m.text)
        if !t.isEmpty { return t }
    }
    return clean(g.user?.text ?? "")
}

func threadPrimaryRole(_ g: AssistantThread) -> (name: String, project: String)? {
    for m in g.items.reversed() {
        if let r = m.report {
            let name = r.roleName.flatMap { $0.isEmpty ? nil : $0 } ?? r.project.flatMap { $0.isEmpty ? nil : $0 } ?? ""
            if !name.isEmpty { return (name, r.project ?? "") }
        }
        if let d = m.dispatch {
            let name = d.roleName.flatMap { $0.isEmpty ? nil : $0 } ?? d.project.flatMap { $0.isEmpty ? nil : $0 } ?? ""
            if !name.isEmpty { return (name, d.project ?? "") }
        }
    }
    return nil
}

func threadTaskIds(_ g: AssistantThread) -> [String] {
    var seen = Set<String>(), out: [String] = []
    for m in g.items {
        if let id = m.dispatch?.taskId, !id.isEmpty, seen.insert(id).inserted { out.append(id) }
        if let id = m.report?.taskId, !id.isEmpty, seen.insert(id).inserted { out.append(id) }
    }
    return out
}

/// Shift 定时异常/告警卡关联的最近执行任务 ID（用于直达例行执行会话，不计入主助手派发未读结论）
func threadShiftTaskId(_ g: AssistantThread) -> String {
    for m in g.items.reversed() {
        if let tid = m.shift?.taskId, !tid.isEmpty { return tid }
    }
    return ""
}

/// 卡片是否已手动收口（若之后有新回复/新结论且 lastTs > archivedAt，则自动复活回案头）
func isThreadArchived(_ g: AssistantThread, _ st: AssistantState?) -> Bool {
    guard let at = st?.archivedThreads[g.key], !at.isEmpty else { return false }
    return g.lastTs.isEmpty || g.lastTs <= at
}

func threadHasUnread(_ g: AssistantThread, unreadTaskIds: Set<String>, st: AssistantState? = nil) -> Bool {
    if isThreadArchived(g, st) { return false }
    guard !unreadTaskIds.isEmpty else { return false }
    return threadTaskIds(g).contains { unreadTaskIds.contains($0) }
}

func asHeroCounts(_ threads: [AssistantThread], _ st: AssistantState, task: TaskLookup = { _ in "" }, unreadTaskIds: Set<String> = []) -> AssistantHeroCounts {
    var ask = 0, run = 0, newCount = 0
    for g in threads {
        let k = asThreadState(g, st, task: task).key
        if k == .ask { ask += 1 }
        else if k == .run { run += 1 }
        else if k == .done && threadHasUnread(g, unreadTaskIds: unreadTaskIds, st: st) { newCount += 1 }
    }
    return AssistantHeroCounts(all: threads.count, ask: ask, run: run, newCount: newCount)
}

func asFilteredThreads(_ threads: [AssistantThread], _ st: AssistantState, filter: AssistantFilter, task: TaskLookup = { _ in "" }, unreadTaskIds: Set<String> = []) -> [AssistantThread] {
    switch filter {
    case .all: return threads
    case .ask: return threads.filter { asThreadState($0, st, task: task).key == .ask }
    case .run: return threads.filter { asThreadState($0, st, task: task).key == .run }
    case .new: return threads.filter { asThreadState($0, st, task: task).key == .done && threadHasUnread($0, unreadTaskIds: unreadTaskIds, st: st) }
    }
}

/// 方案 B 分组排序：待拍板 > 异常 > 进行中 > 未读新结论 > 未收口进活跃区，手动收口进已收口委托；同优先级按最近活跃倒序
func splitBentoThreads(_ threads: [AssistantThread], _ st: AssistantState, task: TaskLookup = { _ in "" }, unreadTaskIds: Set<String> = []) -> AssistantBentoGroups {
    func rank(_ g: AssistantThread) -> Int {
        let k = asThreadState(g, st, task: task).key
        if k == .ask { return 0 }
        if k == .run { return 2 }
        if isThreadArchived(g, st) { return 5 }
        if k == .bad { return 1 }
        return threadHasUnread(g, unreadTaskIds: unreadTaskIds, st: st) ? 3 : 4
    }
    func sortBento(_ list: [(offset: Int, element: AssistantThread)]) -> [AssistantThread] {
        list.sorted { a, b in
            let ra = rank(a.element), rb = rank(b.element)
            if ra != rb { return ra < rb }
            if a.element.lastTs != b.element.lastTs { return a.element.lastTs > b.element.lastTs }
            return a.offset > b.offset
        }.map(\.element)
    }
    var active: [(offset: Int, element: AssistantThread)] = []
    var settled: [(offset: Int, element: AssistantThread)] = []
    for pair in threads.enumerated() {
        if rank(pair.element) <= 4 { active.append(pair) }
        else { settled.append(pair) }
    }
    return AssistantBentoGroups(active: sortBento(active), settled: sortBento(settled))
}
