import Testing
import UIKit
@testable import Ownward

@Suite(.lang(.zh))
struct MessageQuoteTests {
    @Test func 只可同会话带上原句追问且不得附着命令() throws {
        let draft = try #require(QuoteDraft(scope: "task", messageId: "m1", role: "assistant", text: " 前文\n"))
        #expect(draft.quote.text == "前文" && !draft.truncated)
        #expect(draft.allowsReply("这里是什么意思？", in: "task"))
        #expect(!draft.allowsReply("这里是什么意思？", in: "other"))
        for text in ["", "  ", " /new ", "/clear", "/btw 问", "/model model-id"] {
            #expect(!draft.allowsReply(text, in: "task"))
        }
        #expect(QuoteDraft(scope: "t", messageId: "", role: "assistant", text: "test") == nil)
        #expect(QuoteDraft(scope: "t", messageId: "m", role: "tool", text: "test") == nil)
        #expect(QuoteDraft(scope: "t", messageId: "m", role: "user", text: " \n") == nil)
    }

    @Test func 以UTF16限制长度且不截断表情() throws {
        let text = String(repeating: "甲", count: 3999)
        let draft = try #require(QuoteDraft(scope: "t", messageId: "m", role: "user", text: text + "🦊"))
        #expect(draft.truncated && draft.quote.text == text)
        let full = try #require(QuoteDraft(scope: "t", messageId: "m", role: "user", text: text + "乙"))
        #expect(!full.truncated && full.quote.text.utf16.count == 4000)
    }

    @Test func 同一引用重试复用幂等键_换原消息或改选区使用新键() {
        var retry = AssistantDraftRetry()
        func key(_ id: String, _ text: String) -> String {
            retry.key(text: "?", images: [], uploadScope: nil, uploads: [], engine: nil,
                      quote: MessageQuote(messageId: id, role: "assistant", text: text))
        }
        let original = key("m1", "成本")
        let again = key("m1", "成本")
        let another = key("m2", "成本")
        let selected = key("m2", "成本增加")
        #expect(again == original)
        #expect(another != original)
        #expect(selected != another)
    }

    @MainActor @Test func 只在可引用消息的单个选区添加引用回复并保留原菜单() throws {
        let delegate = SelectableText.Coordinator()
        let view = UITextView()
        view.text = "🦊额外成本"
        let ranges = [NSValue(range: NSRange(location: 2, length: 2))]
        let copy = UIAction(title: "copy") { _ in }
        func menu(_ selection: [NSValue]) -> UIMenu? {
            delegate.textView(view, editMenuForTextInRanges: selection, suggestedActions: [copy])
        }
        #expect(delegate.responds(to: NSSelectorFromString("textView:editMenuForTextInRanges:suggestedActions:")))
        #expect(menu(ranges) == nil)
        var selected = ""
        delegate.quote = { selected = $0 }
        #expect(menu(ranges + ranges) == nil)
        #expect(menu([NSValue(range: NSRange(location: 99, length: 1))]) == nil)
        let actions = try #require(menu(ranges)?.children)
        #expect(actions.map(\.title) == ["引用回复", "copy"])
        let action = try #require(actions.first as? UIAction)
        let button = UIButton(primaryAction: action)
        button.sendActions(for: .primaryActionTriggered)
        #expect(selected == "额外")
    }
}
