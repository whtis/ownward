// 主对话 / 过程分段：web/src/conversation/split.ts 的 splitConversation 原样移植（语义一个字不改）。
// 预期表与 web/src/conversation/split.test.ts、src/web-feed.test.ts 是同一张（SplitTests.swift 逐条搬过来，SELF.md 规则 12）。
// 手机上「过程」页按它切轮：一次只看一轮，轮里的 process 再用 foldToolRuns 折（Feed.swift 的共享表不变）。
//
// 按 user 消息切段；首句之前的系统消息并进第一段。思考、工具、中途旁白、系统消息进 process；
// 你的话、每段最后的回复、截图、真错误、换引擎 / 分叉的分隔线、角色主会话的结论与目录变脏进 main。
// 失败永远留在 main 并计数（规则 9）；本轮后台任务的通知投影成 name=background（进 process、不计出错、仍是分界），遗留 / 超时的是 name=warning；
// 更早的投影是 ⚠️ + name=error，isBgDone 兜底。
import Foundation

struct Segment: Equatable, Sendable {
    var start: Int
    var main: [Int]
    var process: [Int]
    var tools: Int
    var thinking: Int
    var errors: Int
    var running: Bool
    var toolCalls: Int
    var hasCallIds: Bool
    var systemErrors: Int
    var toolErrors: Int

    init(
        start: Int,
        main: [Int],
        process: [Int],
        tools: Int,
        thinking: Int,
        errors: Int,
        running: Bool,
        toolCalls: Int? = nil,
        hasCallIds: Bool = false,
        systemErrors: Int = 0,
        toolErrors: Int? = nil
    ) {
        self.start = start
        self.main = main
        self.process = process
        self.tools = tools
        self.thinking = thinking
        self.errors = errors
        self.running = running
        self.toolCalls = toolCalls ?? tools
        self.hasCallIds = hasCallIds
        self.systemErrors = systemErrors
        self.toolErrors = toolErrors ?? errors
    }
}

struct SegmentEditsResult: Equatable, Sendable {
    var paths: [String]
    var proven: Bool
}

struct SegmentVerification: Equatable, Sendable {
    var label: String
    var scope: String
    var ok: Bool?
}

struct TurnAlert: Equatable, Sendable {
    var tone: String // bad | warn | muted
    var kind: String // failed | unknown | interrupted | verify_failed
    var label: String
}

struct VerifySummary: Equatable, Sendable {
    var text: String
    var tone: String // ok | bad | none
}

private func matches(_ s: String, _ pattern: String) -> Bool { s.range(of: pattern, options: .regularExpression) != nil }

/// 两条不变量（有测试盯着）：每个下标恰好出现一次；每段的 main、process 各自保持原顺序
func splitConversation(_ list: [DevMsg], running: Bool = false, paused: Bool = false) -> [Segment] {
    func isUser(_ m: DevMsg) -> Bool { m.role == "user" }
    // JS 的 \w 只认 ASCII，这里写成显式字符类，免得 ICU 的 Unicode \w 多认
    func isBgDone(_ m: DevMsg) -> Bool { matches(m.text, #"后台任务 \S+ → (completed|success|succeeded|done)(?![A-Za-z0-9_-])"#) }
    // legacy 会话的失败不带 name，只能认文本；带了 name 的（decision / changes / permission…）按 name 走，不猜
    func isFailure(_ m: DevMsg) -> Bool {
        guard m.role == "system" else { return false }
        if m.name == "error" { return true }
        guard m.name?.isEmpty ?? true else { return false }
        return matches(m.text, "^(⚠️|⛔|⌛)") || matches(m.text, #"本轮失败|进程退出 \(code -?\d+\)"#)
    }
    func isDivider(_ m: DevMsg) -> Bool { m.role == "system" && (m.name == "handoff" || m.name == "fork" || m.name == "compact") }
    // 后台任务通知（name=background；旧投影是 ⚠️ + name=error）不是失败，但仍是分界——和 web/src/conversation/split.ts 同口径；
    // 结构化提问（AskUserQuestion）是给用户看的内容而非后台工具，提问前的正文留在主对话
    func isBg(_ m: DevMsg) -> Bool { m.role == "system" && m.name == "background" }
    func isReceipt(_ m: DevMsg) -> Bool { m.role == "system" && m.name == "delivery-receipt" }
    func isAskTool(_ m: DevMsg) -> Bool { m.role == "tool" && (m.name == "AskUserQuestion" || m.name == "ask_question") }
    func isBoundary(_ m: DevMsg) -> Bool { isUser(m) || isFailure(m) || isBg(m) || isReceipt(m) || isAskTool(m) }

    struct Building {
        var seg: Segment
        var userSeen = false
        var replied = false
        var held: [Int] = []
        var seenCallIds: Set<String> = []
        var seenErrCallIds: Set<String> = []
    }
    var segs: [Building] = []
    for (i, m) in list.enumerated() {
        // 新段：遇到 user，且当前段已经有人回过话；段首之前的系统消息不算「回过话」
        if segs.isEmpty || (isUser(m) && segs[segs.count - 1].userSeen && segs[segs.count - 1].replied) {
            segs.append(Building(seg: Segment(start: i, main: [], process: [], tools: 0, thinking: 0, errors: 0, running: false, toolCalls: 0, hasCallIds: false, systemErrors: 0, toolErrors: 0)))
        }
        let k = segs.count - 1
        if isUser(m) { segs[k].userSeen = true; segs[k].seg.main.append(i); continue }
        if segs[k].userSeen { segs[k].replied = true }
        switch m.role {
        case "system":
            if isFailure(m) && !isBgDone(m) { segs[k].seg.main.append(i); segs[k].seg.systemErrors += 1; segs[k].seg.errors += 1 }
            else if m.name == "warning" || isDivider(m) || m.name == "role-report" || m.name == "role-dirty" || isReceipt(m) { segs[k].seg.main.append(i) }
            else { segs[k].seg.process.append(i) }
        case "tool":
            if m.name == "image" || isAskTool(m) { segs[k].seg.main.append(i); continue }
            segs[k].seg.tools += 1
            let cid = (m.callId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !cid.isEmpty {
                segs[k].seg.hasCallIds = true
                if segs[k].seenCallIds.insert(cid).inserted { segs[k].seg.toolCalls += 1 }
            } else {
                segs[k].seg.toolCalls += 1
            }
            if m.isToolError {
                if !cid.isEmpty {
                    if segs[k].seenErrCallIds.insert(cid).inserted { segs[k].seg.toolErrors += 1; segs[k].seg.errors += 1 }
                } else {
                    segs[k].seg.toolErrors += 1; segs[k].seg.errors += 1
                }
            }
            segs[k].seg.process.append(i)
        case "thinking":
            segs[k].seg.thinking += 1
            segs[k].seg.process.append(i)
        case "assistant":
            var continued = false
            var j = i + 1
            while j < list.count, !isBoundary(list[j]) {
                if list[j].role == "tool" { continued = true; break }
                j += 1
            }
            if continued { segs[k].seg.process.append(i) }
            else { segs[k].seg.main.append(i); segs[k].held.append(i) }
        default:
            segs[k].seg.process.append(i)   // 不认识的角色：宁可进过程也不丢
        }
    }
    if running, !segs.isEmpty {
        let k = segs.count - 1
        segs[k].seg.running = true
        // 还在跑、也没停下来等人的段：主对话里先撤下「看起来像结论」的回复，原位并回过程（保持原顺序）
        if !paused, !segs[k].held.isEmpty {
            let held = Set(segs[k].held)
            segs[k].seg.main.removeAll { held.contains($0) }
            segs[k].seg.process = (segs[k].seg.process + segs[k].held).sorted()
        }
    }
    return segs.map(\.seg)
}

/// 过程页看哪一轮：turnStart（段首在全量里的绝对下标）对得上就是它；没给 / 已滑出窗口 → 最新一轮（web pickSegment 同口径）
func pickSegment(_ segs: [Segment], base: Int, turnStart: Int?) -> Int {
    if let t = turnStart, let k = segs.firstIndex(where: { $0.start + base == t }) { return k }
    return segs.count - 1
}

/// 过程页每一轮的标题：这一轮你说的第一句；服务端省掉了更早的消息时，第一段多半是上一轮的尾巴
func segmentTitle(_ seg: Segment, msgs: [DevMsg], omitted: Int, k: Int) -> String {
    if let ui = seg.main.first(where: { msgs[$0].role == "user" }) {
        let t = msgs[ui].text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return String(t.prefix(120))
    }
    return omitted > 0 && k == 0 ? tr("（更早的内容）", "(earlier content)") : tr("会话开始", "Session start")
}

/// 过程页每一轮右上那一句：进行中 / 「思考 N 次 · M 次调用（或工具记录 M 条）」（出错数单独标红，不在这里）
func segmentStatus(_ seg: Segment) -> String {
    if seg.running { return tr("进行中", "In progress") }
    let toolPart: String = {
        guard seg.tools > 0 else { return "" }
        return seg.hasCallIds ? tr("\(seg.toolCalls) 次调用", "\(seg.toolCalls) calls") : tr("工具记录 \(seg.tools) 条", "\(seg.tools) tool logs")
    }()
    let parts = [seg.thinking > 0 ? tr("思考 \(seg.thinking) 次", "\(seg.thinking) thoughts") : "", toolPart].filter { !$0.isEmpty }
    return parts.isEmpty ? tr("没有过程", "No process") : parts.joined(separator: " · ")
}

struct SegmentSummary: Equatable, Sendable {
    var thinking: Int
    var tools: Int
    var edits: Int
    var durationMs: Int64
    var errors: Int
    var processCount: Int
    var toolCalls: Int
    var hasCallIds: Bool
    var editsProven: Bool
    var systemErrors: Int
    var toolErrors: Int
    var verifications: [SegmentVerification]
}

func isFailureSystemMsgSplit(_ m: DevMsg) -> Bool {
    guard m.role == "system" else { return false }
    if m.name == "error" { return true }
    guard m.name?.isEmpty ?? true else { return false }
    return matches(m.text, #"^(⚠️|⛔|⌛)"#) || matches(m.text, #"本轮失败|进程退出 \(code -?\d+\)"#)
}

func bgWaiting(_ msgs: [DevMsg], turn: String?) -> Bool {
    guard turn == "running", let last = msgs.last, last.role == "system" else { return false }
    return last.text.hasPrefix("⏳") && last.text.contains(#"后台"#)
}

func segmentEditsDetail(_ msgs: [DevMsg], seg: Segment) -> SegmentEditsResult {
    var out: [String] = []
    var seen: Set<String> = []
    var anyProven = false
    var anyInferred = false
    var failedCallIds: Set<String> = []
    var provenCallIds: Set<String> = []
    for i in seg.process where i >= 0 && i < msgs.count {
        let m = msgs[i]
        guard m.role == "tool" else { continue }
        let cid = (m.callId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !cid.isEmpty, m.isToolError, m.outcome != "partial" { failedCallIds.insert(cid) }
        if !cid.isEmpty, let ep = m.editedPaths, !ep.isEmpty { provenCallIds.insert(cid) }
    }
    func add(_ raw: String, proven: Bool) {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, !s.hasPrefix("{"), seen.insert(s).inserted else { return }
        out.append(s)
        if proven { anyProven = true } else { anyInferred = true }
    }
    for i in seg.process where i >= 0 && i < msgs.count {
        let m = msgs[i]
        guard m.role == "tool" else { continue }
        if let ep = m.editedPaths, !ep.isEmpty {
            for p in ep { add(p, proven: true) }
            continue
        }
        guard !m.isToolError else { continue }
        let cid = (m.callId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !cid.isEmpty, failedCallIds.contains(cid) || provenCallIds.contains(cid) { continue }
        let name = m.name ?? ""
        if matches(name, #"^(Edit|Write|MultiEdit|NotebookEdit)$"#) {
            let first = m.text.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
            add(first, proven: false)
        } else if name == #"✎ 文件"# {
            for raw in m.text.split(separator: "\n", omittingEmptySubsequences: true) {
                let cleaned = String(raw).replacingOccurrences(
                    of: #"^\s*(add|added|create|created|update|updated|modify|modified|delete|deleted|remove|removed|rename|renamed)\s+"#,
                    with: "",
                    options: [.regularExpression, .caseInsensitive]
                )
                add(cleaned, proven: true)
            }
        }
    }
    return SegmentEditsResult(paths: out, proven: !out.isEmpty && anyProven && !anyInferred)
}

func segmentEdits(_ msgs: [DevMsg], seg: Segment) -> [String] {
    segmentEditsDetail(msgs, seg: seg).paths
}

func segmentVerifications(_ msgs: [DevMsg], seg: Segment) -> [SegmentVerification] {
    var order: [String] = []
    var byScope: [String: SegmentVerification] = [:]
    for i in seg.process where i >= 0 && i < msgs.count {
        guard let v = msgs[i].verify, !v.label.isEmpty else { continue }
        let scope = v.scope.isEmpty ? v.label : v.scope
        order.removeAll { $0 == scope }
        order.append(scope)
        byScope[scope] = SegmentVerification(label: v.label, scope: scope, ok: v.ok)
    }
    return order.compactMap { byScope[$0] }
}

func matchSegmentTurnEnd(_ msgs: [DevMsg], segs: [Segment], k: Int, turnEnds: [TurnEnd]) -> TurnEnd? {
    guard !turnEnds.isEmpty, k >= 0, k < segs.count, !segs[k].running else { return nil }
    func segTs(_ idx: Int) -> Date? {
        let s = segs[idx]
        let ui = s.main.first { $0 >= 0 && $0 < msgs.count && msgs[$0].role == "user" }
        let raw = ui.map { msgs[$0].ts } ?? (s.start >= 0 && s.start < msgs.count ? msgs[s.start].ts : "")
        return raw.isEmpty ? nil : TimeFormat.parse(raw)
    }
    guard let from = segTs(k) else {
        return (k == segs.count - 1 && turnEnds.count == segs.count) ? turnEnds.last : nil
    }
    var to = Date.distantFuture
    if k + 1 < segs.count {
        for j in (k + 1)..<segs.count {
            if let next = segTs(j) { to = next; break }
        }
    }
    let fromSlack = from.addingTimeInterval(-5)
    var hit: TurnEnd?
    for te in turnEnds {
        guard !te.at.isEmpty, let at = TimeFormat.parse(te.at) else { continue }
        if at >= fromSlack && at < to { hit = te }
    }
    return hit
}

func segmentAlert(_ seg: Segment, msgs: [DevMsg], turnEnd: TurnEnd? = nil, taskFailed: Bool = false) -> TurnAlert? {
    if seg.running { return nil }
    if turnEnd?.type == "unknown-outcome" { return TurnAlert(tone: "warn", kind: "unknown", label: tr("结果待核实", "Outcome unverified")) }
    if turnEnd?.type == "failed" || seg.systemErrors > 0 || taskFailed { return TurnAlert(tone: "bad", kind: "failed", label: tr("本轮失败", "Turn failed")) }
    if turnEnd?.type == "interrupted" { return TurnAlert(tone: "muted", kind: "interrupted", label: tr("已中断", "Interrupted")) }
    if segmentVerifications(msgs, seg: seg).contains(where: { $0.ok == false }) {
        return TurnAlert(tone: "bad", kind: "verify_failed", label: tr("验证未通过", "Verification failed"))
    }
    return nil
}

func formatVerifySummary(_ vs: [SegmentVerification]) -> VerifySummary? {
    guard !vs.isEmpty else { return nil }
    let failed = vs.filter { $0.ok == false }
    let passed = vs.filter { $0.ok == true }
    let unknown = vs.filter { $0.ok == nil }
    if !failed.isEmpty {
        if !passed.isEmpty {
            return VerifySummary(text: tr("✗ \(failed.count) 项失败 · \(passed.count) 项通过", "✗ \(failed.count) failed · \(passed.count) passed"), tone: "bad")
        }
        return VerifySummary(text: failed.count == 1 ? "✗ \(failed[0].label)" : tr("✗ \(failed.count) 项验证失败", "✗ \(failed.count) checks failed"), tone: "bad")
    }
    if !passed.isEmpty && unknown.isEmpty {
        return VerifySummary(text: passed.count == 1 ? "✓ \(passed[0].label)" : tr("✓ \(passed.count) 项验证通过", "✓ \(passed.count) checks passed"), tone: "ok")
    }
    if !passed.isEmpty && !unknown.isEmpty {
        return VerifySummary(text: tr("✓ \(passed.count) 项通过 · ? \(unknown.count) 项未明", "✓ \(passed.count) passed · ? \(unknown.count) unclear"), tone: "none")
    }
    return VerifySummary(text: unknown.count == 1 ? "? \(unknown[0].label)" : tr("? \(unknown.count) 项验证未明", "? \(unknown.count) checks unclear"), tone: "none")
}

func isDeliveryReceiptMsg(_ m: DevMsg) -> Bool {
    m.role == "system" && m.name == "delivery-receipt"
}

func splitMainForProc(_ main: [Int], msgs: [DevMsg]) -> (beforeProc: [Int], afterProc: [Int]) {
    var cut = main.count - 1
    while cut >= 0, main[cut] < msgs.count, isDeliveryReceiptMsg(msgs[main[cut]]) {
        cut -= 1
    }
    let before = cut >= 0 ? Array(main[0...cut]) : []
    let after = cut + 1 < main.count ? Array(main[(cut + 1)...]) : []
    return (before, after)
}

private func isIgnoredInDuration(_ m: DevMsg) -> Bool {
    (m.role == "system" && m.name == "compact") || isDeliveryReceiptMsg(m)
}

func segmentDurationMs(_ seg: Segment, msgs: [DevMsg]) -> Int64 {
    let all = (seg.main + seg.process).filter { $0 >= 0 && $0 < msgs.count && !isIgnoredInDuration(msgs[$0]) }
    guard let maxIdx = all.max(), let minIdx = all.min() else { return 0 }
    let startIdx = (seg.start >= 0 && seg.start < msgs.count && !isIgnoredInDuration(msgs[seg.start])) ? seg.start : minIdx
    guard let a = TimeFormat.parse(msgs[startIdx].ts), let b = TimeFormat.parse(msgs[maxIdx].ts) else { return 0 }
    let ms = Int64((b.timeIntervalSince(a) * 1000).rounded())
    return ms >= 1000 ? ms : 0
}

func segmentSummary(_ seg: Segment, msgs: [DevMsg]) -> SegmentSummary {
    let ed = segmentEditsDetail(msgs, seg: seg)
    return SegmentSummary(
        thinking: seg.thinking,
        tools: seg.tools,
        edits: ed.paths.count,
        durationMs: segmentDurationMs(seg, msgs: msgs),
        errors: seg.errors,
        processCount: seg.process.count,
        toolCalls: seg.toolCalls,
        hasCallIds: seg.hasCallIds,
        editsProven: ed.proven,
        systemErrors: seg.systemErrors,
        toolErrors: seg.toolErrors,
        verifications: segmentVerifications(msgs, seg: seg)
    )
}

func latestErrors(_ segs: [Segment]) -> Int { segs.last?.errors ?? 0 }

func liveNowDoing(plan: [PlanStep], lastProcessMsg: DevMsg?) -> String {
    if let step = plan.first(where: { $0.status == "in_progress" })?.text.trimmingCharacters(in: .whitespacesAndNewlines), !step.isEmpty {
        return String(step.prefix(48))
    }
    guard let m = lastProcessMsg else { return "" }
    switch m.role {
    case "tool":
        let first = String((m.text.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).first ?? "").trimmingCharacters(in: .whitespaces).prefix(36))
        return [m.toolLabel, first].filter { !$0.isEmpty }.joined(separator: " ")
    case "thinking":
        return tr("思考中…", "Thinking…")
    default:
        return ""
    }
}

// MARK: - 乐观发送 & 进程内会话快照缓存

struct OptimisticSend: Identifiable, Equatable, Sendable {
    let id: String
    let text: String
    var imageCount: Int = 0
    var fileNames: [String] = []
    var baseUserCount: Int = 0
    var failedError: String? = nil
}

func reconcileOptimistic(_ pending: [OptimisticSend], serverMsgs: [DevMsg], queued: [QueuedView], omitted: Int = 0) -> [OptimisticSend] {
    guard !pending.isEmpty else { return pending }
    let totalUserCount = omitted + serverMsgs.filter { $0.role == "user" }.count
    let recentUsers = serverMsgs.filter { $0.role == "user" }.suffix(6).map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
    let queuedTexts = queued.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
    return pending.filter { opt in
        if opt.failedError != nil { return true }
        let needle = opt.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !needle.isEmpty {
            if recentUsers.contains(where: { $0 == needle || $0.hasPrefix(needle) }) { return false }
            if queuedTexts.contains(where: { $0 == needle || $0.hasPrefix(needle) }) { return false }
            return true
        }
        return totalUserCount <= opt.baseUserCount
    }
}

struct CachedSessionSnapshot: Sendable {
    var state: AgentState?
    var detail: WorkItemDetailResponse?
    var etag: String?
    var tail: Int
}

@MainActor
final class SessionSnapshotCache {
    static let shared = SessionSnapshotCache()
    private var order: [String] = []
    private var map: [String: CachedSessionSnapshot] = [:]
    private let maxEntries = 16

    func get(_ taskId: String) -> CachedSessionSnapshot? {
        guard let hit = map[taskId] else { return nil }
        order.removeAll { $0 == taskId }
        order.append(taskId)
        return hit
    }

    func put(_ taskId: String, state: AgentState?, detail: WorkItemDetailResponse?, etag: String?, tail: Int) {
        map[taskId] = CachedSessionSnapshot(state: state, detail: detail, etag: etag, tail: tail)
        order.removeAll { $0 == taskId }
        order.append(taskId)
        while order.count > maxEntries {
            let eldest = order.removeFirst()
            map.removeValue(forKey: eldest)
        }
    }
}
