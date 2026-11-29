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
