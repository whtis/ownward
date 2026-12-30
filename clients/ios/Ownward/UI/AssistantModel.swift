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

enum ThreadStateKey: String, Sendable { case run, ask, warn, done, bad }
struct ThreadState: Equatable, Sendable { let key: ThreadStateKey; let label: String }

/// Shift 退出 0 但主动上报业务告警（兼容历史同时携带 error: true 的记录）
func isShiftAlertMsg(_ m: AssistantMsg) -> Bool { m.shift?.status == "alert" }

/// 真正的执行失败/系统报错（排除 shift.status == "alert"）
func isRealErrorMsg(_ m: AssistantMsg) -> Bool { m.error == true && !isShiftAlertMsg(m) }

/// 剥离 Shift 通知正文首行重复的「⚠️ 定时告警 · <Shift名>」等前缀标题，避免与卡片标题复读
func shiftMessageBody(_ m: AssistantMsg) -> String {
    let raw = m.text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty else { return "" }
    let lines = raw.components(separatedBy: .newlines)
    guard let firstIdx = lines.firstIndex(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty }) else { return "" }
    let firstLine = lines[firstIdx].trimmingCharacters(in: .whitespaces)
    let stripped = firstLine.replacingOccurrences(of: #"^#{1,6}\s*"#, with: "", options: .regularExpression).trimmingCharacters(in: .whitespaces)
    let jobName = m.shift?.jobName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let matchesJob: Bool = {
        guard !jobName.isEmpty, let dot = stripped.firstIndex(of: "·") else { return false }
        return stripped[stripped.index(after: dot)...].trimmingCharacters(in: .whitespaces) == jobName
    }()
    let matchesIconHeading = (stripped.hasPrefix("⚠️") || stripped.hasPrefix("⏱️") || stripped.hasPrefix("🔔")) && stripped.contains("·")
    guard matchesJob || matchesIconHeading else { return raw }
    let rest = lines.dropFirst(firstIdx + 1).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    return rest.isEmpty ? raw : rest
}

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

/// 提取当前主对话活跃控制条（兼容 control 与多条 controls；传 turnIds 时按卡片轮次过滤）
func visibleTurnControls(_ st: AssistantState?, turnIds: Set<String>? = nil) -> [AssistantTurnControl] {
    guard let st else { return [] }
    let all: [AssistantTurnControl] = !st.controls.isEmpty ? st.controls : (st.control.map { [$0] } ?? [])
    guard let turnIds else {
        return all.filter { $0.active != nil || !$0.queued.isEmpty || $0.stalled != nil }
    }
    func belongs(_ id: String?) -> Bool {
        guard let id, !id.isEmpty else { return false }
        return turnIds.contains(id)
    }
    return all.compactMap { c in
        let active = belongs(c.active?.messageId) ? c.active : nil
        let queued = c.queued.filter { belongs($0.messageId) }
        let stalled = belongs(c.stalled?.messageId) ? c.stalled : nil
        if active == nil && queued.isEmpty && stalled == nil { return nil }
        return AssistantTurnControl(active: active, queued: queued, stalled: stalled)
    }
}

/// 这一块现在什么状态：控制态 > 正在安排 > 没处理完 > 等你选角色 / 回答 / 确认角色 > 派出去等批准 > 在跑 > 结论 / 出错 / 已回复
func asThreadState(_ g: AssistantThread, _ st: AssistantState, task: TaskLookup = { _ in "" }) -> ThreadState {
    let memberIds = g.turns.isEmpty ? Set([g.key]) : Set(g.turns.map(\.key))
    let controls = visibleTurnControls(st, turnIds: memberIds)
    if controls.contains(where: { $0.active?.waiting == true }) { return ThreadState(key: .ask, label: tr("本轮等待你决定", "Waiting for your decision")) }
    if controls.contains(where: { $0.active != nil }) {
        let count = controls.reduce(0) { $0 + $1.queued.count }
        let label = count > 0
            ? tr("本轮正在处理 · \(count) 条排队中", "Processing this turn · \(count) queued")
            : tr("本轮正在处理", "Processing this turn")
        return ThreadState(key: .run, label: label)
    }
    if controls.contains(where: { $0.stalled != nil }) { return ThreadState(key: .bad, label: tr("有一轮卡在等待结果", "Turn stalled waiting for result")) }
    if controls.contains(where: { !$0.queued.isEmpty }) { return ThreadState(key: .run, label: tr("消息排队中", "Message queued")) }
    if memberIds.contains(where: { st.busy.contains($0) }) {
        return st.breaker != nil
            ? ThreadState(key: .bad, label: tr("后台 AI 已暂停", "Background AI paused"))
            : ThreadState(key: .run, label: tr("正在安排", "Arranging"))
    }
    if memberIds.contains(where: { st.orphans.contains($0) }) { return ThreadState(key: .bad, label: tr("没处理完", "Unfinished")) }
    let resolved = Set(st.resolvedAsks)
    if g.items.contains(where: { $0.ask != nil && !resolved.contains($0.id) }) { return ThreadState(key: .ask, label: tr("等你选角色", "Pick a role")) }
    if g.items.contains(where: { askWaiting($0, st.messages) }) { return ThreadState(key: .ask, label: tr("等你回答", "Waiting for your answer")) }
    let proposals = g.items.compactMap(\.roleProposal)
    if proposals.contains(where: { $0.status == "pending" }) { return ThreadState(key: .ask, label: tr("等你确认角色", "Confirm role")) }
    if let retry = proposals.first(where: { $0.status == "retry" }) {
        return ThreadState(key: .ask, label: retry.dispatch ? tr("等你重试交办", "Retry dispatch") : tr("等你重试创建", "Retry creating role"))
    }
    if proposals.contains(where: { $0.status == "unknown" }) { return ThreadState(key: .bad, label: tr("派发结果未知", "Dispatch outcome unknown")) }
    if proposals.contains(where: { $0.status == "preparing" }) { return ThreadState(key: .run, label: tr("正在准备角色", "Preparing role")) }
    let reported = Set(g.items.compactMap { $0.reportFor.flatMap { $0.isEmpty ? nil : $0 } })
    let open = g.items.filter { $0.dispatch != nil && !reported.contains($0.id) }
    if open.contains(where: { task($0.dispatch!.taskId) == "pending" }) { return ThreadState(key: .ask, label: tr("等你处理", "Waiting for you")) }
    if !open.isEmpty { return ThreadState(key: .run, label: tr("在跑", "Running")) }
    let lastSettledItems = g.turns.isEmpty ? g.items : (g.turns.last(where: { !$0.items.isEmpty }) ?? g.turns.last!).items
    if let turnLast = lastSettledItems.last(where: { $0.report != nil }) {
        let o = turnLast.report!.outcome
        return o == "done" ? ThreadState(key: .done, label: tr("有结论", "Concluded")) : ThreadState(key: .bad, label: outcomeBad[o] ?? tr("没办成", "Didn't get done"))
    }
    if let error = lastSettledItems.first(where: isRealErrorMsg) {
        switch error.shift?.status {
        case "auto_paused": return ThreadState(key: .bad, label: tr("定时任务已自动暂停", "Scheduled task automatically paused"))
        case "error": return ThreadState(key: .bad, label: tr("定时任务执行出错", "Scheduled task execution error"))
        default: return ThreadState(key: .bad, label: tr("出错了", "Error"))
        }
    }
    if lastSettledItems.contains(where: isShiftAlertMsg) { return ThreadState(key: .warn, label: tr("定时任务报告异常", "Scheduled task reported a problem")) }
    if let last = g.items.last(where: { $0.report != nil }) {
        let o = last.report!.outcome
        return o == "done" ? ThreadState(key: .done, label: tr("有结论", "Concluded")) : ThreadState(key: .bad, label: outcomeBad[o] ?? tr("没办成", "Didn't get done"))
    }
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

/// 这张事卡能否直接续聊（「接着说 / 接着这件事说」）：
/// 有首问 user、已有后续用户轮次，或由系统/主助手主动发出的独立提醒/告警/汇报卡（无 replyTo、非分隔线）均可续聊；
/// 仅当原首问已滚出最近记录且只剩带 replyTo 的孤立回复时隐藏续聊入口。
func canContinueThread(_ g: AssistantThread) -> Bool {
    if g.user != nil { return true }
    if g.turns.contains(where: { $0.user != nil }) { return true }
    return g.items.contains(where: { $0.divider != true && ($0.replyTo?.isEmpty ?? true) })
}

func threadBriefTitle(_ g: AssistantThread) -> String {
    if g.user == nil, let shiftMsg = g.items.first(where: { $0.shift != nil }) ?? g.items.first {
        if let name = shiftMsg.shift?.jobName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name.count <= 64 ? name : String(name.prefix(63)) + "…"
        }
        let first = shiftMsg.text.split(whereSeparator: \.isNewline).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
        let stripped = first.replacingOccurrences(of: #"^#{1,6}\s*"#, with: "", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        if (stripped.hasPrefix("⚠️") || stripped.hasPrefix("⏱️") || stripped.hasPrefix("🔔")), let dot = stripped.firstIndex(of: "·") {
            let extracted = stripped[stripped.index(after: dot)...].trimmingCharacters(in: .whitespaces)
            if !extracted.isEmpty { return extracted.count <= 64 ? extracted : String(extracted.prefix(63)) + "…" }
        }
    }
    let raw = g.user?.text ?? g.items.first?.text ?? ""
    let rawLine = linkLabels(raw.split(whereSeparator: \.isNewline).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? "")
    let line = g.user == nil
        ? rawLine.replacingOccurrences(of: #"^#{1,6}\s*"#, with: "", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        : rawLine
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
        let t = clean((m.shift != nil || g.user == nil) ? shiftMessageBody(m) : m.text)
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
        if let id = m.roleProposal?.taskId, !id.isEmpty, seen.insert(id).inserted { out.append(id) }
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
        if k == .bad || k == .warn { return 1 }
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

struct StableBentoResult: Equatable, Sendable {
    let active: [AssistantThread]
    let settled: [AssistantThread]
    let activeOrder: [String]
    let settledOrder: [String]
    let orderDrifted: Bool
}

/// 停留期间的卡片顺序稳定器（与 web/src/assistant/model.ts stabilizeBentoOrder 同口径）：
/// - 首次渲染（prev 为空）完全采用 fresh 的最新优先序；
/// - 停留期间仍在同一分组的旧卡原地不动（不因标已读、状态变更或后台轮询把正在阅读/点击的卡踢走）；
/// - 新出现或跨组迁移（归档/复活）的卡排在对应分组头部；
/// - 若活跃区理论顺序已与当前固定顺序不同，标记 orderDrifted 供轻入口提示「按状态重排」。
func stabilizeBentoOrder(
    _ fresh: AssistantBentoGroups,
    prevActiveOrder: [String],
    prevSettledOrder: [String]
) -> StableBentoResult {
    func stabilizeList(_ list: [AssistantThread], prev: [String]) -> [AssistantThread] {
        if prev.isEmpty || list.isEmpty { return list }
        var byKey: [String: AssistantThread] = [:]
        byKey.reserveCapacity(list.count)
        for item in list { byKey[item.key] = item }
        var kept: [AssistantThread] = []
        var keptKeys = Set<String>()
        for key in prev {
            if let item = byKey[key], keptKeys.insert(key).inserted {
                kept.append(item)
            }
        }
        let newcomers = list.filter { !keptKeys.contains($0.key) }
        return newcomers + kept
    }
    let active = stabilizeList(fresh.active, prev: prevActiveOrder)
    let settled = stabilizeList(fresh.settled, prev: prevSettledOrder)
    let activeOrder = active.map(\.key)
    let settledOrder = settled.map(\.key)
    let freshActiveKeys = fresh.active.map(\.key)
    let orderDrifted = freshActiveKeys != activeOrder
    return StableBentoResult(
        active: active,
        settled: settled,
        activeOrder: activeOrder,
        settledOrder: settledOrder,
        orderDrifted: orderDrifted
    )
}

// MARK: - 主对话派发卡短状态、双向归档保护与 B+ 双视图（web/src/assistant/model.ts & turn-progress.ts 同口径）

enum DeskScope: String, CaseIterable, Sendable {
    case all, assistant
}

/// 内联派发条与直派角色卡头的短状态标签（绝不把整段 conclusion 塞进状态位）
func dispatchCardStatus(_ it: WorkItem) -> ItemStatus {
    let isFailed = it.failed == true && !it.seen
    if it.column == "needs-you" || isFailed || it.pending > 0 {
        if isFailed || it.room?.status == "halted" { return ItemStatus(tone: "bad", text: tr("出错", "Error")) }
        if it.reason.range(of: #"待答复|等你回答|待回复"#, options: .regularExpression) != nil {
            return ItemStatus(tone: "wait", text: tr("待回复", "Reply"))
        }
        if it.room?.status == "ready_to_deliver" || it.reason.range(of: #"可交付|放行"#, options: .regularExpression) != nil {
            return ItemStatus(tone: "wait", text: tr("待放行", "Release"))
        }
        if it.kind == "ask" || it.reason.range(of: #"拍板|选角色|确认角色"#, options: .regularExpression) != nil {
            return ItemStatus(tone: "wait", text: tr("待拍板", "Decide"))
        }
        return ItemStatus(tone: "wait", text: tr("待确认", "Confirm"))
    }
    if it.column == "running" { return ItemStatus(tone: "run", text: tr("进行中", "Running")) }
    return ItemStatus(tone: "done", text: tr("有结论", "Concluded"))
}

/// 判断主对话事卡是否关联了仍在运行或有待处理请求的子任务/协作室，避免卡片侧误归档导致双侧失步
func hasActiveLinkedWork(_ g: AssistantThread, work: [WorkItem]) -> Bool {
    var ids = Set(threadTaskIds(g))
    for m in g.items {
        if let tid = m.roleProposal?.taskId, !tid.isEmpty { ids.insert(tid) }
    }
    if ids.isEmpty { return false }
    for it in work {
        let sid = it.links.sessionId.isEmpty ? it.id : it.links.sessionId
        let roomDev = it.room?.devTaskId
        let linked = ids.contains(it.id) || ids.contains(sid) || (roomDev != nil && ids.contains(roomDev!))
        if linked && !canArchiveMobileItem(it) { return true }
    }
    return false
}

/// 主对话「全部工作中」视图：纳入未被主对话事卡覆盖的活跃角色直派会话（排除 PR / 静默例行 / 协作室 / 子任务 / 已归档）
func directRoleWorkItems(
    work: [WorkItem],
    threads: [AssistantThread],
    archivedSessions: [String: Int64] = [:]
) -> [WorkItem] {
    let renderedTaskIds = Set(threads.flatMap { threadTaskIds($0) })
    return work.filter { it in
        if isPrWorkItem(it) || it.kind == "ask" || it.room != nil || it.id.hasPrefix("room:") { return false }
        if it.automated == true && it.column != "needs-you" { return false }
        if let col = it.collaboration, !col.rootTaskId.isEmpty, col.rootTaskId != it.id { return false }
        let sid = it.links.sessionId.isEmpty ? it.id : it.links.sessionId
        if renderedTaskIds.contains(it.id) || renderedTaskIds.contains(sid) { return false }
        if let at = archivedSessions[sid], it.lastAt <= at { return false }
        return true
    }
}

func roleCardIsPending(_ it: WorkItem) -> Bool { it.column == "needs-you" || it.pending > 0 }
func roleCardIsRunning(_ it: WorkItem) -> Bool { it.column == "running" }
func roleCardIsUnread(_ it: WorkItem) -> Bool { canQuickMarkSeen(it) }

func filteredDirectRoleItems(_ items: [WorkItem], filter: AssistantFilter) -> [WorkItem] {
    let matched = items.filter { it in
        switch filter {
        case .all: true
        case .ask: roleCardIsPending(it)
        case .run: roleCardIsRunning(it)
        case .new: roleCardIsUnread(it)
        }
    }
    func pri(_ it: WorkItem) -> Int {
        if roleCardIsPending(it) { return 0 }
        if roleCardIsRunning(it) { return 1 }
        if roleCardIsUnread(it) { return 2 }
        return 3
    }
    return matched.sorted { a, b in
        let pa = pri(a), pb = pri(b)
        if pa != pb { return pa < pb }
        return a.lastAt > b.lastAt
    }
}

// MARK: - 主对话实时轮次进度（web/src/assistant/turn-progress.ts 同口径）

func compactTokenText(_ tokens: Int?) -> String {
    guard let tokens, tokens > 0 else { return "" }
    if tokens >= 1_000_000 { return String(format: "%.1fM", Double(tokens) / 1_000_000.0) }
    if tokens >= 1_000 { return "\(String(Int((Double(tokens) / 1_000.0).rounded())))k" }
    return String(tokens)
}

private func toolHeadlineLabel(_ tool: String) -> String {
    switch tool {
    case "list_roles": tr("正在查阅在岗角色", "Checking active roles")
    case "list_tasks": tr("正在查看最近任务", "Checking recent tasks")
    case "dispatch_task": tr("正在派发任务", "Dispatching task")
    case "follow_task": tr("正在追加到任务", "Following up on task")
    case "ask_user": tr("正在整理问题卡", "Preparing question card")
    case "propose_role": tr("正在提交角色建议", "Proposing role")
    case "publish_share": tr("正在生成分享页面", "Publishing share page")
    case "list_shares": tr("正在查看分享列表", "Checking shares")
    case "debate_plan": tr("正在双脑推演", "Running plan review")
    case "git_hygiene_scan": tr("正在巡检仓库状态", "Scanning repo hygiene")
    case "open_room", "upgrade_task_to_room", "list_rooms": tr("正在协调协作室", "Coordinating room")
    case "Read": tr("正在查阅记忆", "Reading memory")
    case "Grep", "Glob", "LS": tr("正在搜索记忆", "Searching memory")
    case "WebSearch", "WebFetch": tr("正在联网查阅", "Searching web")
    default:
        tool.hasPrefix("shift_")
            ? tr("正在处理定时任务", "Handling scheduled task")
            : tr("正在调用 \(tool)", "Calling \(tool)")
    }
}

func stepRowVerb(_ step: AssistantTurnStep) -> String {
    switch step.tool {
    case "list_roles": tr("查阅角色", "Roles")
    case "list_tasks": tr("查看任务", "Tasks")
    case "dispatch_task": tr("派发任务", "Dispatch")
    case "follow_task": tr("追加任务", "Follow up")
    case "ask_user": tr("整理问题", "Ask")
    case "propose_role": tr("角色建议", "Propose role")
    case "publish_share": tr("生成分享", "Publish share")
    case "list_shares": tr("查看分享", "List shares")
    case "debate_plan": tr("双脑推演", "Plan review")
    case "git_hygiene_scan": tr("巡检仓库", "Git scan")
    case "open_room": tr("开协作室", "Open room")
    case "upgrade_task_to_room": tr("升协作室", "Upgrade room")
    case "list_rooms": tr("查协作室", "List rooms")
    case "Read": tr("查阅记忆", "Read")
    case "Grep": tr("搜索记忆", "Search")
    case "Glob": tr("查找记忆", "Find")
    case "LS": tr("列出目录", "List")
    case "WebSearch": tr("联网搜索", "Web search")
    case "WebFetch": tr("抓取网页", "Web fetch")
    default:
        step.tool.hasPrefix("shift_") ? tr("定时任务", "Shift") : step.tool
    }
}

func queuedTurnLabel(_ ts: String?, nowMs: Double) -> String {
    guard let queuedMs = isoMs(ts), nowMs - queuedMs >= 1_000 else { return tr("消息排队中", "Message queued") }
    let elapsed = elapsedText(nowMs - queuedMs)
    return tr("已排队 \(elapsed)", "Queued for \(elapsed)")
}

extension AssistantActiveTurn {
    var progressText: String? {
        for value in [partial, lastProgress] {
            if let text = value?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty { return text }
        }
        return nil
    }
}

struct ActiveTurnHeadline: Equatable, Sendable {
    let title: String
    let detail: String?
}

func activeTurnHeadline(_ active: AssistantActiveTurn, stopping: Bool = false) -> ActiveTurnHeadline {
    if stopping { return ActiveTurnHeadline(title: tr("正在停止本轮…", "Stopping this turn…"), detail: nil) }
    if active.waiting { return ActiveTurnHeadline(title: tr("本轮等待你决定", "Waiting for your decision"), detail: nil) }
    let count = active.runningTools.count
    if count > 1 {
        var seen = Set<String>()
        let names = active.runningTools.map(\.tool).filter { seen.insert($0).inserted }
        return ActiveTurnHeadline(
            title: tr("正在并行调用 \(count) 个工具", "Calling \(count) tools in parallel"),
            detail: names.joined(separator: " · ")
        )
    }
    let current = active.phase == "tool" ? active.currentTool : nil
    if let tool = active.runningTools.first?.tool ?? current?.tool, !tool.isEmpty {
        let detail = current?.tool == tool ? current?.detail?.trimmingCharacters(in: .whitespacesAndNewlines) : nil
        return ActiveTurnHeadline(title: toolHeadlineLabel(tool), detail: detail?.isEmpty == false ? detail : nil)
    }
    if active.phase == "responding" { return ActiveTurnHeadline(title: tr("正在生成回复…", "Writing reply…"), detail: nil) }
    return ActiveTurnHeadline(title: tr("本轮正在处理", "Processing this turn"), detail: nil)
}

struct ActiveTurnMeta: Equatable, Sendable {
    let elapsed: String
    let steps: String
    let errors: String
    let heartbeat: String
    let heartbeatQuiet: Bool
    let context: String
}

func activeTurnMeta(_ active: AssistantActiveTurn, nowMs: Double = Date().timeIntervalSince1970 * 1000) -> ActiveTurnMeta {
    var elapsed = ""
    if let startedMs = isoMs(active.startedAt) {
        let diff = max(0, nowMs - startedMs)
        if diff >= 1_000 {
            let txt = elapsedText(diff)
            elapsed = tr("已用 \(txt)", "Elapsed \(txt)")
        }
    }
    let count = active.stepCount ?? 0
    // Codex 在工具完成后才计数，不能将上一步的序号标到在途调用上。
    let steps: String = count > 0 && active.runningTools.isEmpty
        ? (active.phase == "tool" ? tr("第 \(String(count)) 步", "Step \(String(count))") : tr("已完成 \(String(count)) 步", "\(String(count)) steps"))
        : ""
    let errCount = active.errorCount ?? 0
    let errors = errCount > 0 ? tr("\(String(errCount)) 处出错", "\(String(errCount)) errors") : ""

    var heartbeat = ""
    var heartbeatQuiet = false
    if !active.waiting, let start = active.runningTools.compactMap({ isoMs($0.startedAt) }).min() {
        let txt = elapsedText(nowMs - start)
        heartbeat = active.runningTools.count > 1
            ? tr("最长已运行 \(txt)", "Longest running for \(txt)")
            : tr("工具已运行 \(txt)", "Tool running for \(txt)")
    } else if !active.waiting, active.runningTools.isEmpty, let lastMs = isoMs(active.lastEventAt) {
        let gapMs = max(0, nowMs - lastMs)
        if gapMs >= 15_000 {
            let txt = elapsedText(gapMs)
            heartbeat = tr("已 \(txt) 无新事件", "No events for \(txt)")
            heartbeatQuiet = gapMs >= 60_000
        } else if gapMs >= 5_000 {
            let txt = elapsedText(gapMs)
            heartbeat = tr("\(txt)前有进展", "Progress \(txt) ago")
        } else {
            heartbeat = tr("刚刚有进展", "Progress just now")
        }
    }
    let ctx = compactTokenText(active.contextTokens)
    let context = [
        active.model ?? "",
        active.effort ?? "",
        ctx.isEmpty ? "" : tr("上下文 \(ctx)", "Context \(ctx)"),
    ].filter { !$0.isEmpty }.joined(separator: " · ")

    return ActiveTurnMeta(elapsed: elapsed, steps: steps, errors: errors, heartbeat: heartbeat, heartbeatQuiet: heartbeatQuiet, context: context)
}

func activeTurnCompactSummary(_ active: AssistantActiveTurn, nowMs: Double = Date().timeIntervalSince1970 * 1000) -> String {
    let head = activeTurnHeadline(active, stopping: false)
    let meta = activeTurnMeta(active, nowMs: nowMs)
    let main = head.detail.map { "\(head.title) · \($0)" } ?? head.title
    return [main, meta.steps, meta.elapsed, meta.heartbeat].filter { !$0.isEmpty }.joined(separator: " · ")
}

/// 仅在本次访问刚刚发出的一轮触发。目标唯一性必须覆盖整个话题，不能在第二次派发落盘前抢跑。
func singleHandoffTarget(_ g: AssistantThread, _ st: AssistantState, action: String?) -> String? {
    guard let action, !action.isEmpty, st.breaker == nil, !isThreadArchived(g, st),
          let turn = g.turns.last, turn.user?.quote == nil, turn.items.contains(where: { m in
              (m.dispatch != nil && (turn.user?.id == action || m.resolves == action)) ||
              (m.roleProposal?.id == action && m.roleProposal?.status == "dispatched" && m.roleProposal?.taskId != nil)
          }),
          !turn.items.contains(where: { $0.error == true }),
          !g.items.contains(where: { $0.roleProposal?.status == "preparing" }) else { return nil }
    let ids = Set(g.turns.map(\.key))
    let targets = threadTaskIds(g)
    guard targets.count == 1, visibleTurnControls(st, turnIds: ids).isEmpty,
          ids.isDisjoint(with: st.busy), [.run, .done].contains(asThreadState(g, st).key) else { return nil }
    return targets[0]
}

/// 共享会话的审批只认服务端绑定的工作项；旧协议仅在助手当前活动轮次显式持有该会话时匹配。
func assistantOwns(_ decision: Decision, thread: AssistantThread, state: AssistantState) -> Bool {
    guard decision.state == "pending" else { return false }
    switch decision.workItemId {
    case .item(let id): return id == "as:" + thread.key
    case .unmapped: return false
    case .legacy:
        let controls = visibleTurnControls(state, turnIds: Set(thread.turns.map(\.key)))
        return controls.contains { control in
            guard let id = control.active?.sessionId, !id.isEmpty else { return false }
            return id == decision.taskId || id == decision.sessionId
        }
    }
}
