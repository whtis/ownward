// ask_user 卡的纯逻辑：一开始选上什么、点一下怎么变、能不能提交、发给主助手的那句话。不碰 SwiftUI。
// web/src/assistant/ask-model.ts 的移动端同口径实现，预期表对应 web/src/assistant/ask-model.test.ts（AskModelTests.swift 同一份夹具）。
// 卡还在不在等你（askWaiting）在 AssistantModel.swift，主对话的块状态要用。
import Foundation

/// 一开始选上什么：推荐项（多数时候直接点提交就行）；单选题最多一个
func askInitialPicks(_ card: AssistantAskUser) -> [String: [String]] {
    var out: [String: [String]] = [:]
    for q in card.questions {
        let rec = q.options.filter { $0.recommended == true }.map(\.label)
        out[q.id] = q.multiSelect == true ? rec : Array(rec.prefix(1))
    }
    return out
}

/// 点了一个选项：单选换成它，多选开关它（按卡上的顺序排）
func askToggle(_ q: AskUserQuestion, _ cur: [String], _ label: String) -> [String] {
    guard q.multiSelect == true else { return [label] }
    var on = Set(cur)
    if on.contains(label) { on.remove(label) } else { on.insert(label) }
    return q.options.map(\.label).filter { on.contains($0) }
}

/// 每题都选了至少一个才能提交
func askComplete(_ card: AssistantAskUser, _ picks: [String: [String]]) -> Bool {
    card.questions.allSatisfy { !(picks[$0.id] ?? []).isEmpty }
}

/// 提交给服务端的 picks（只带选了的题，按卡上题目的顺序）
func askPickList(_ card: AssistantAskUser, _ picks: [String: [String]]) -> [AskPick] {
    card.questions.compactMap { q in
        let l = picks[q.id] ?? []
        return l.isEmpty ? nil : AskPick(id: q.id, labels: l)
    }
}

/// 发给主助手的那句话：结构化的「问题 → 选择」列表（服务端会按 picks 重新生成，这里是兜底）。
/// sep 默认随界面语言：中文「、」，英文「, 」（web askAnswerText 的调用方同口径）
func askAnswerText(_ card: AssistantAskUser, _ picks: [AskPick], sep: String? = nil) -> String {
    let sep = sep ?? (UILang.current == .en ? ", " : "、")
    var lines = [tr("我的选择：", "My choices:")]
    for (i, q) in card.questions.enumerated() {
        let l = picks.first { $0.id == q.id }?.labels ?? []
        lines.append("\(i + 1). \(q.question) → \(l.isEmpty ? tr("没选，按默认", "No choice, use the default") : l.joined(separator: sep))")
    }
    return lines.joined(separator: "\n")
}

/// 「提交」的回包是不是「这张卡已经答过了」（服务端 src/assistant.ts assistantSend 的 dup 分支，ok:true）：也算成功
func askAlreadyAnswered(_ msg: String) -> Bool { msg.contains(#"已经答过了"#) }

// MARK: - 会话内结构化提问卡（AskUserQuestion / ask_question）

func isAskToolMsg(_ msg: DevMsg) -> Bool {
    msg.role == "tool" && (msg.name == "AskUserQuestion" || msg.name == "ask_question")
}

private func isRejectedUserTurn(_ msgs: [DevMsg], userIndex: Int) -> Bool {
    var hasProgress = false
    var hasFailure = false
    for k in (userIndex + 1)..<msgs.count {
        let next = msgs[k]
        if next.role == "user" { break }
        if (next.role == "assistant" && !next.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) || next.role == "thinking" || next.role == "tool" {
            hasProgress = true
        } else if isFailureSystemMsgSplit(next), next.text.range(of: #"后台任务 \S+ → (completed|success|succeeded|done)(?![A-Za-z0-9_-])"#, options: .regularExpression) == nil {
            hasFailure = true
        }
    }
    return !hasProgress && hasFailure
}

func resolveSessionAskAnswer(_ card: AssistantAskUser, msgs: [DevMsg], askIndex: Int) -> AskAnswer? {
    if let ans = card.answer { return ans }
    guard askIndex >= 0 && askIndex < msgs.count else { return nil }
    for j in (askIndex + 1)..<msgs.count {
        let m = msgs[j]
        if m.role == "user", !isRejectedUserTurn(msgs, userIndex: j) {
            return AskAnswer(msgId: "", ts: m.ts, picks: parseAskPicksFromText(card, text: m.text) ?? [])
        }
    }
    for j in (askIndex + 1)..<msgs.count {
        let m = msgs[j]
        if m.role == "assistant", !m.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return AskAnswer(msgId: "", ts: m.ts, picks: [])
        }
        if m.role == "tool", m.name != "AskUserQuestion", m.name != "ask_question", m.name != "image" {
            return AskAnswer(msgId: "", ts: m.ts, picks: [])
        }
    }
    return nil
}

private func parseAskPicksFromText(_ card: AssistantAskUser, text: String) -> [AskPick]? {
    let lines = text.trimmingCharacters(in: .whitespacesAndNewlines)
        .split(whereSeparator: \.isNewline)
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty }
    guard lines.count >= 2, lines[0] == #"我的选择："# || lines[0] == "My choices:" else { return nil }
    let body = Array(lines.dropFirst())
    guard body.count == card.questions.count else { return nil }
    var picks: [AskPick] = []
    for (i, q) in card.questions.enumerated() {
        let prefix = "\(i + 1). \(q.question) → "
        guard body[i].hasPrefix(prefix) else { return nil }
        let rhs = String(body[i].dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
        if rhs == #"没选，按默认"# || rhs == "No choice, use the default" || rhs == "Not chosen, go with the default" { continue }
        let labels = q.options.map(\.label)
        if q.multiSelect != true {
            guard labels.contains(rhs) else { return nil }
            picks.append(AskPick(id: q.id, labels: [rhs]))
        } else {
            let parts = rhs.components(separatedBy: #"、"#).flatMap { $0.components(separatedBy: ", ") }.map { $0.trimmingCharacters(in: .whitespaces) }
            let matched = labels.filter { parts.contains($0) }
            guard !matched.isEmpty else { return nil }
            picks.append(AskPick(id: q.id, labels: matched))
        }
    }
    return picks
}
