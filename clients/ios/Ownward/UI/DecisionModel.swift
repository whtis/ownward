// 审批 / 提问卡与档位的纯逻辑，不碰 SwiftUI（DecisionModelTests 直接测）。
// 这是 web/src/work/decision-model.ts 的移动端同口径实现：三端各一份，就用同一张预期表
// （web/src/work/decision-model.test.ts ↔ android DecisionModelTest.kt ↔ OwnwardTests/DecisionModelTests.swift，SELF.md 规则 12）。
// 作答走 POST /api/decisions/:id（规则 13）；pending 没有 decisionId（还没被判、宽限后露出来的）才回退旧 /api/dev/decision。
import Foundation

struct AskOption: Equatable, Sendable, Hashable {
    let label: String
    let description: String
}

// MARK: - 卡片状态机

/// idle：等你点；submitting：请求在路上（按钮锁住）；settled：答过了，灰着等轮询把它收走；error：没答上，原因摆出来、可以再点
enum CardPhase: Equatable, Sendable {
    case idle
    case submitting(choice: String)
    case settled(choice: String, by: String, at: String, via: String? = nil, answer: String? = nil)
    case error(String)
}

enum CardEvent: Sendable {
    case submit(String)
    /// 2xx：服务端确认这一答落到了 Decision 上
    case ok(decision: Decision?, at: String)
    /// 失败：status + errorCode + 服务端 msg；409 DECISION_ALREADY_SETTLED 带当时那条 decision
    case fail(status: Int, errorCode: String?, msg: String, decision: Decision?, at: String)
}

private func nonEmpty(_ s: String?) -> String? { (s?.isEmpty ?? true) ? nil : s }

func nextPhase(_ cur: CardPhase, _ ev: CardEvent) -> CardPhase {
    if case let .submit(choice) = ev {
        switch cur { case .submitting, .settled: return cur; default: return .submitting(choice: choice) }
    }
    guard case let .submitting(curChoice) = cur else { return cur }   // 迟到的回包不改状态
    switch ev {
    case let .ok(decision, at):
        let o = decision?.outcome
        return .settled(choice: nonEmpty(o?.choice) ?? curChoice, by: "you", at: nonEmpty(o?.at) ?? at, answer: nonEmpty(o?.answer))
    case let .fail(status, errorCode, msg, decision, at):
        // 已在别处答过（飞书 / 网页 / 策略 / 超时）：不是错误，照那条 decision 显示
        if status == 409 && errorCode == "DECISION_ALREADY_SETTLED" {
            let o = decision?.outcome
            return .settled(choice: nonEmpty(o?.choice) ?? "deny", by: "elsewhere", at: nonEmpty(o?.at) ?? at, via: nonEmpty(o?.via), answer: nonEmpty(o?.answer))
        }
        return .error(!msg.isEmpty ? msg : (status != 0 ? String(status) : tr("没答上", "Not answered")))
    case .submit:
        return cur
    }
}

/// 卡上的灰态一句：「已允许 · 你 · 刚刚」/「已在别处处理（飞书） · 已拒绝 · 3m 前」
func settledText(choice: String, by: String, via: String?, age: String) -> String {
    let what = choice == "allow" ? tr("已允许", "Allowed") : choice == "answer" ? tr("已回答", "Answered") : tr("已拒绝", "Denied")
    if by == "you" { return [what, tr("你", "you"), age].filter { !$0.isEmpty }.joined(separator: " · ") }
    let where_ = via == "lark" ? tr("飞书", "Lark") : via == "mobile" ? tr("手机", "phone") : via == "web" ? tr("网页", "web") : tr("飞书 / 手机", "Lark / phone")
    return [tr("已在别处处理（\(where_)）", "Handled elsewhere (\(where_))"), what, age].filter { !$0.isEmpty }.joined(separator: " · ")
}

// MARK: - 类别与内容

func pendingKind(_ p: PendingPerm) -> String {
    if p.kind == "signoff" { return "signoff" }
    if p.kind == "question" || p.toolName == "AskUserQuestion" { return "question" }
    if p.kind == "bash" || p.toolName == "Bash" { return "bash" }
    return "tool"
}

struct SignoffView: Equatable, Sendable {
    let title: String
    let summary: String
    let options: [AskOption]
    let gate: String?
}

/// 拍板（signoff / 交付放行卡）的展示内容：brief = 标题、question = 摘要/理由（与标题重复则不复读）、options = 全部可选项
func signoffOf(_ p: PendingPerm) -> SignoffView {
    let rawTitle = p.brief.trimmingCharacters(in: .whitespacesAndNewlines)
    let title = rawTitle.isEmpty ? tr("待拍板事项", "Item awaiting sign-off") : rawTitle
    let rawSummary = (p.question ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let summary = rawSummary == title ? "" : rawSummary
    let options = Array((p.options ?? []).map { AskOption(label: $0.label, description: $0.description) }.filter { !$0.label.isEmpty }.prefix(20))
    return SignoffView(title: title, summary: summary, options: options, gate: p.gate)
}

/// evolve 门的第一个选项（「上线」）提示会合并代码并重启 daemon（与 web DecisionKeys 同口径）
func signoffNeedsConfirm(gate: String?, option: String, options: [AskOption]) -> Bool {
    gate == "evolve" && !option.isEmpty && options.first?.label == option
}

func signoffConfirmMessage(_ gate: String?) -> String? {
    gate == "evolve" ? tr("上线会合并代码并重启 daemon，请再次确认", "Shipping merges code and restarts the daemon. Please double-check.") : nil
}

struct QuestionView: Equatable, Sendable {
    let question: String
    let options: [AskOption]
    let multiSelect: Bool
}

/// 提问的内容：优先读 Decision 投影的 question / options / multiSelect；老形状（input.questions[0]）兜底
func questionOf(_ p: PendingPerm) -> QuestionView {
    let q0 = p.input?["questions"]?.arrayValue?.first
    let legacy = (q0?["options"]?.arrayValue ?? []).map {
        AskOption(label: $0["label"]?.stringValue ?? "", description: $0["description"]?.stringValue ?? "")
    }
    let raw = (p.options?.isEmpty == false) ? p.options!.map { AskOption(label: $0.label, description: $0.description) } : legacy
    let options = Array(raw.filter { !$0.label.isEmpty }.prefix(8))
    let text = (nonEmpty(p.question) ?? nonEmpty(q0?["question"]?.stringValue) ?? p.brief).trimmingCharacters(in: .whitespacesAndNewlines)
    return QuestionView(question: text.isEmpty ? tr("agent 有问题要问", "The agent has a question") : text, options: options,
                        multiSelect: p.multiSelect == true || q0?["multiSelect"]?.boolValue == true)
}

/// 多选的答案：按勾选的先后用「、」连起来（web DecisionCard 同款）
func multiAnswer(_ picked: [String]) -> String { picked.joined(separator: "、") }

/// 「为什么问你」：策略给的理由；策略没开 / 提问时没有
func policyWhy(_ p: PendingPerm) -> String { (p.policy?.why ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }

// MARK: - 「记住…」

struct RememberOption: Equatable, Sendable {
    let value: String
    let label: String
    let disabled: Bool
    var why: String? = nil
}

/// rememberLimit → 四项。none：只能「只这一次」；session：高危命令只能记到本任务；any：三档都行。禁用的项带原因
func rememberOptions(_ limit: String?) -> [RememberOption] {
    let l = limit ?? "none"
    let noneWhy = tr("这一类记不住，请按次确认", "This request cannot be remembered; confirm each time")
    let riskWhy = tr("高危命令只能记到本任务：2 小时 / 总是会替以后所有会话放行它", "Risky commands can only be remembered for this task: “2 hours” / “always” would allow them in every future session")
    let wideWhy: String? = l == "none" ? noneWhy : l == "session" ? riskWhy : nil
    return [
        RememberOption(value: "", label: tr("只这一次", "Just this once"), disabled: false),
        RememberOption(value: "session", label: tr("记住：本任务", "Remember: this task"), disabled: l == "none", why: l == "none" ? noneWhy : nil),
        RememberOption(value: "window", label: tr("记住：2 小时内", "Remember: for 2 hours"), disabled: l != "any", why: wideWhy),
        RememberOption(value: "global", label: tr("记住：总是允许", "Remember: always allow"), disabled: l != "any", why: wideWhy),
    ]
}

/// POST /api/decisions/:id 的 body（web decideBody 同口径）。remember 只跟 allow（只这一次 = null）；deny 的理由放 answer；空理由不带
func decideBody(_ choice: String, answer: String = "", remember: String = "") -> [String: JSONValue] {
    let a = answer.trimmingCharacters(in: .whitespacesAndNewlines)
    if choice == "allow" { return ["choice": .string(choice), "remember": remember.isEmpty ? .null : .string(remember)] }
    return a.isEmpty ? ["choice": .string(choice)] : ["choice": .string(choice), "answer": .string(a)]
}

// MARK: - 档位

struct ApprovalModeInfo: Equatable, Sendable { let mode: String; let label: String; let explain: String }

var approvalModes: [ApprovalModeInfo] { [
    ApprovalModeInfo(mode: "ask", label: tr("策略自动", "Policy decides"), explain: tr("逐条判断：策略能答的自动答（读文件、跑测试这类），其余问你；「记住」过的规则也生效。", "Case by case: the policy answers what it can (reading files, running tests and the like) and asks you about the rest; remembered rules apply.")),
    ApprovalModeInfo(mode: "never", label: tr("全部问我", "Ask me everything"), explain: tr("每条都问你：策略只给意见（卡上照写为什么），记住的规则也不生效。", "Asks you every time: the policy only advises (the card still says why), and remembered rules don't apply.")),
    ApprovalModeInfo(mode: "all-access", label: tr("全部放行", "Allow everything"), explain: tr("agent 执行命令、改文件、联网都不再逐条询问（等同派发时选 bypass），正在等的审批也会一并放行。", "The agent runs commands, edits files and goes online without asking (same as dispatching with bypass); approvals already waiting are allowed too.")),
] }

func modeLabel(_ m: String?) -> String { approvalModes.first { $0.mode == m }?.label ?? approvalModes[0].label }

/// 只有全部放行画红色（会话头的档位胶囊）
func modeIsDanger(_ m: String?) -> Bool { m == "all-access" }

struct ModeAvailability: Equatable, Sendable { let can: Bool; let why: String; let allAccess: Bool; let allWhy: String }

/// 能不能在会话里切档：只有 Runner 的 claude / codebuddy 会话；全部放行还要 allowFullAccess（已经放开的总能切回）
func modeAvailability(providerId: String?, operability: String?, fullAccess: Bool, allowFullAccess: Bool) -> ModeAvailability {
    let engine = providerId == "claude" || providerId == "codebuddy" || providerId == "agy"
    if !engine { return ModeAvailability(can: false, why: tr("只有 Claude / CodeBuddy / Antigravity 会话有审批档位（Codex 用沙箱开关）", "Only Claude / CodeBuddy / Antigravity sessions have approval modes (Codex uses its sandbox switch)"), allAccess: false, allWhy: "") }
    if operability != "active" { return ModeAvailability(can: false, why: tr("会话不在运行器里（只读 / 旁观），切不了档位", "The session isn't in the runner (read-only / observing), so the mode can't be switched"), allAccess: false, allWhy: "") }
    let all = fullAccess || allowFullAccess
    return ModeAvailability(can: true, why: "", allAccess: all, allWhy: all ? "" : tr("配置里没开 architecture.allowFullAccess，不能全部放行", "architecture.allowFullAccess is off in the config, so “Allow everything” isn't available"))
}

// MARK: - SSE 与失败体

/// SSE `decision` 的 payload 是不是这个会话的（会话页据此立刻刷新）：taskId 或 sessionId 对上即可；解不出就不算
func decisionConcerns(_ data: String, taskId: String) -> Bool {
    guard let d = try? JSONDecoder().decode(Decision.self, from: Data(data.utf8)) else { return false }
    return d.taskId == taskId || d.sessionId == taskId
}

/// 失败体里的 decision（409 DECISION_ALREADY_SETTLED 带当时那条）；解不出是 nil
func decisionFromErrorBody(_ body: Data?) -> Decision? {
    guard let body else { return nil }
    return (try? JSONDecoder().decode(DecideResult.self, from: body))?.decision
}

// MARK: - 列表上的一句话、谁答的（web decision-model.ts pendingSentence / outcomeText 同口径）

/// 压空白再截断，超了补「…」（JS clip）
func clipText(_ s: String, _ n: Int) -> String {
    let v = s.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    return v.count > n ? String(v.prefix(n)) + "…" : v
}

/// 等你那一行：「需要你批准 Bash: git push …」「等你回答：…」「等你拍板：…」
func pendingSentence(_ d: Decision?) -> String {
    guard let d else { return "" }
    let sub = d.subject
    if d.kind == "question" { return tr("等你回答：", "Waiting for your answer: ") + clipText(nonEmpty(sub?.question) ?? sub?.brief ?? "", 40) }
    if d.kind == "signoff" { return tr("等你拍板：", "Waiting for your sign-off: ") + clipText(nonEmpty(sub?.brief) ?? nonEmpty(sub?.question) ?? "", 40) }
    let tool = nonEmpty(sub?.toolName) ?? tr("工具", "Tool")
    let what = d.kind == "bash" ? (sub?.command ?? "") : (sub?.brief ?? "").replacingOccurrences(of: #"^[^:]+:\s*"#, with: "", options: .regularExpression)
    return tr("需要你批准 ", "Approve ") + tool + (what.isEmpty ? "" : ": " + clipText(what, 36))
}

var byLabel: [String: String] { ["policy": tr("策略", "policy"), "rule": tr("规则", "rule"), "human": tr("你", "you"), "timeout": tr("超时", "timeout"), "all-access": tr("全部放行", "Allow everything")] }

struct OutcomeText: Equatable, Sendable { let by: String; let what: String }

/// 已决定那一行：谁答的（策略 / 规则 / 你（飞书）/ 超时）、答了什么
func outcomeText(_ d: Decision) -> OutcomeText {
    guard let o = d.outcome else { return OutcomeText(by: "", what: d.state == "expired" ? tr("已过期", "Expired") : "") }
    let kept = o.remember == "session" ? tr("（记住：本任务）", " (remembered: this task)") : o.remember == "window" ? tr("（记住：2 小时）", " (remembered: 2 hours)") : o.remember == "global" ? tr("（记住：总是）", " (remembered: always)") : ""
    let what = o.choice == "allow" ? tr("允许", "Allow") + kept
        : o.choice == "answer" ? tr("回答：", "Answer: ") + clipText(o.answer ?? "", 30)
        : nonEmpty(o.answer).map { tr("拒绝：", "Denied: ") + clipText($0, 30) } ?? tr("拒绝", "Deny")
    let via = o.by == "human" && nonEmpty(o.via) != nil && o.via != "web"
        ? "（" + (o.via == "lark" ? tr("飞书", "Lark") : o.via == "mobile" ? tr("手机", "phone") : o.via!) + "）" : ""
    return OutcomeText(by: (byLabel[o.by] ?? o.by) + via, what: what)
}

// MARK: - 胶囊条（全局「等你审批」浮条）

/// 胶囊条上能不能一键批准：只给策略判 ask、rememberLimit=any、不是提问且不是高危的。
/// 高危 = Decision.risky == true（服务端一处算，与桌面请求坞「高危」芯片同源：git push 这类 rememberLimit=any 也可能是高危），
/// 或 rememberLimit=session；点了只打开卡，必须看「为什么问你」再答。risky 缺失（老 daemon）退回只看 rememberLimit。
/// 策略没开（policy=nil）/ 判 allow·deny 的、以及 rememberLimit 还没拿到的（nil）一律不给——拿不准是不是高危，就当它是。
func capsuleQuickApprovable(kind: String, verdict: String?, rememberLimit: String?, risky: Bool?) -> Bool {
    guard risky != true, kind != "question", kind != "signoff", verdict == "ask", let limit = rememberLimit else { return false }
    return limit == "any"
}

/// rememberLimit 用哪个：Decision 自带的优先（/api/decisions 与 SSE `decision` 自 2026-11 起带）；
/// 只有老 daemon（字段缺失）才用会话 pending[] 补来的那份；两边都没有 = nil（胶囊条当高危，不给一键批）
func effectiveRememberLimit(decision: String?, session: String?) -> String? { decision ?? session }

/// Decision（/api/decisions、SSE `decision`）→ 会话卡用的 PendingPerm；rememberLimit 由调用方按 effectiveRememberLimit 定（拿不到是 nil）
func pendingPerm(_ d: Decision, rememberLimit: String?, remember: RememberHint? = nil) -> PendingPerm {
    let s = d.subject
    let input: JSONValue? = s?.command.map { .object(["command": .string($0)]) }
    return PendingPerm(requestId: d.requestId, toolName: s?.toolName ?? "", input: input, at: Int64((TimeFormat.parse(d.requestedAt)?.timeIntervalSince1970 ?? 0) * 1000),
                       brief: s?.brief ?? "", remember: remember, decisionId: d.id, kind: d.kind, policy: d.policy,
                       rememberLimit: rememberLimit, question: s?.question, options: s?.options, multiSelect: s?.multiSelect, gate: d.gate)
}

/// 会话页底部请求坞的待处理队列：合并会话 DTO 的 pending[]（Runner 审批/提问）与该任务的 pending 拍板 Decision（signoff 不在会话 pending[] 里），按 decisionId/requestId 去重并按出现时间升序排
func mergeTaskPending(sessionPending: [PendingPerm], decisions: [Decision], taskId: String) -> [PendingPerm] {
    var out = sessionPending
    var seenDecisionIds = Set(sessionPending.compactMap(\.decisionId))
    var seenRequestIds = Set(sessionPending.map(\.requestId))
    for d in decisions where d.state == "pending" && d.kind == "signoff" && (d.taskId == taskId || d.sessionId == taskId) {
        if !d.id.isEmpty && seenDecisionIds.contains(d.id) { continue }
        if !d.requestId.isEmpty && seenRequestIds.contains(d.requestId) { continue }
        if !d.id.isEmpty { seenDecisionIds.insert(d.id) }
        if !d.requestId.isEmpty { seenRequestIds.insert(d.requestId) }
        out.append(pendingPerm(d, rememberLimit: "none"))
    }
    return out.enumerated().sorted { a, b in
        let atA = a.element.at > 0 ? a.element.at : Int64.max
        let atB = b.element.at > 0 ? b.element.at : Int64.max
        return atA != atB ? atA < atB : a.offset < b.offset
    }.map(\.element)
}

// MARK: - 胶囊条的文案（纯逻辑：DecisionModelTests 钉着；VoiceOver 的 value 也从这里出）

/// 胶囊条第一行：一条提问 / 一条拍板 / 一条审批 / N 条
func capsuleHeadline(count: Int, kind: String) -> String {
    if count == 1 {
        if kind == "question" { return tr("agent 在等你回答", "An agent is waiting for your answer") }
        if kind == "signoff" { return tr("1 个等你拍板", "1 sign-off waiting for you") }
        return tr("1 个等你审批", "1 approval waiting for you")
    }
    return tr("\(String(count)) 个等你处理", "\(String(count)) waiting for you")
}

func capsuleHeadline(count: Int, isQuestion: Bool) -> String {
    capsuleHeadline(count: count, kind: isQuestion ? "question" : "tool")
}

/// 胶囊条给 VoiceOver 的 value：「N 个等你，最早的：…」
func capsuleAccessibilityValue(count: Int, first: String) -> String {
    let n = tr("\(String(count)) 个等你", "\(String(count)) waiting")
    return first.isEmpty ? n : n + tr("，最早的：", ", earliest: ") + first
}

// MARK: - 审批卡给 VoiceOver 的提示（纯逻辑：DecisionModelTests 钉着）

/// 「允许」的 hint：说清这一下会记住多宽（选的是「只这一次」就说只这一次）
func allowAccessibilityHint(remember: String, options: [RememberOption]) -> String {
    guard !remember.isEmpty, let o = options.first(where: { $0.value == remember && !$0.disabled }) else {
        return tr("只允许这一次", "Allows this once")
    }
    return tr("允许，并", "Allows it and ") + o.label.replacingOccurrences(of: tr("记住：", "Remember: "), with: tr("记住：", "remembers: "))
}

/// 「拒绝」的 hint：有理由就说会把理由告诉 agent
func denyAccessibilityHint(reason: String) -> String {
    reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        ? tr("拒绝这一次操作", "Denies this action")
        : tr("拒绝，并把理由告诉 agent", "Denies it and sends your reason to the agent")
}

/// 拍板「确认提交」的 hint
func signoffSubmitAccessibilityHint(selected: String) -> String {
    let s = selected.trimmingCharacters(in: .whitespacesAndNewlines)
    return s.isEmpty
        ? tr("请先选一个选项再提交", "Select an option first before submitting")
        : tr("按所选「\(s)」提交拍板决定", "Submits your sign-off choice: \(s)")
}

/// 拍板「搁置」的 hint
func signoffShelveAccessibilityHint(reason: String) -> String {
    reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        ? tr("暂不拍板，收起这张卡", "Shelves this sign-off card for now")
        : tr("搁置这张卡，并把理由告诉 agent", "Shelves this card and sends your reason to the agent")
}

