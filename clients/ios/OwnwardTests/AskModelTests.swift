// 共享预期表：ask_user 卡的纯逻辑与 web/src/assistant/ask-model.test.ts 同一份夹具、同一组期望
// （推荐项预选、单选换 / 多选开关、能不能提交、发给主助手的「问题 → 选择」）。
import Foundation
import Testing
@testable import Ownward

private func o(_ label: String, _ recommended: Bool = false) -> AskUserOption {
    AskUserOption(label: label, description: "\(label) 的说明", recommended: recommended ? true : nil)
}
private let CARD = AssistantAskUser(id: "ask-1", questions: [
    AskUserQuestion(id: "q1", question: "改动范围多大？", options: [o("只改网页", true), o("三端一起")]),
    AskUserQuestion(id: "q2", question: "怎么上线？", multiSelect: true, options: [o("预发布", true), o("直接上生产"), o("先不上", true)]),
    AskUserQuestion(id: "q3", question: "要不要补测试？", options: [o("要"), o("不要")]),
])

@Suite(.lang(.zh))
struct AskModelTests {
    @Test func 一开始选上推荐项_没推荐的题空着() {
        #expect(askInitialPicks(CARD) == ["q1": ["只改网页"], "q2": ["预发布", "先不上"], "q3": []])
        // 单选题标了两个推荐（模型写岔了）：只取第一个
        let two = AssistantAskUser(id: "x", questions: [AskUserQuestion(id: "q", question: "?", options: [o("a", true), o("b", true)])])
        #expect(askInitialPicks(two) == ["q": ["a"]])
    }

    @Test func 单选点谁换成谁_多选开关_按卡上的顺序排() {
        let (q1, q2) = (CARD.questions[0], CARD.questions[1])
        #expect(askToggle(q1, ["只改网页"], "三端一起") == ["三端一起"])
        #expect(askToggle(q2, ["先不上"], "预发布") == ["预发布", "先不上"])
        #expect(askToggle(q2, ["预发布", "先不上"], "预发布") == ["先不上"])
    }

    @Test func 每题都选了才能提交_提交只带选了的题() {
        var picks = askInitialPicks(CARD)
        #expect(askComplete(CARD, picks) == false)
        #expect(askPickList(CARD, picks) == [AskPick(id: "q1", labels: ["只改网页"]), AskPick(id: "q2", labels: ["预发布", "先不上"])])
        picks["q3"] = ["要"]
        #expect(askComplete(CARD, picks) == true)
    }

    @Test func 发给主助手的那句_编号问题到选择_没选的写按默认() {
        #expect(askAnswerText(CARD, [AskPick(id: "q1", labels: ["三端一起"]), AskPick(id: "q2", labels: ["预发布", "先不上"])]) ==
            "我的选择：\n1. 改动范围多大？ → 三端一起\n2. 怎么上线？ → 预发布、先不上\n3. 要不要补测试？ → 没选，按默认")
        #expect(askAnswerText(CARD, [AskPick(id: "q2", labels: ["预发布", "先不上"])], sep: ", ").contains("预发布, 先不上"))
    }

    @Test func 服务端回这张卡已经答过了_也算成功() {
        #expect(askAlreadyAnswered("这张卡已经答过了"))
        #expect(!askAlreadyAnswered("已收到"))
        #expect(!askAlreadyAnswered(""))
    }
}
