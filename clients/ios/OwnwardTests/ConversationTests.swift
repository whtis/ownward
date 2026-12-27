import Foundation
import UIKit
import SwiftUI
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct ConversationTests {
    private let url = "https://example.org/share/code/demo?ref=A%2FB&tab=1#code=DEMO42"

    @Test func inlineContextsAndLibraryUrls() throws {
        let path = "/library?tab=shares&id=42#code=A%2BB"
        let long = "https://example.org/" + String(repeating: "x", count: 2500) + "(v2)?a=+&b=%2F#code=ABCDEF"
        #expect(MarkdownParser.inlineRuns("已经做好了，**[点击体验演练（v2）](\(url))**。") == [
            .text("已经做好了，"), .link(text: "点击体验演练（v2）", url: url, bold: true), .text("。")
        ])
        #expect(MarkdownParser.inlineRuns("**开 [文档](\(path)) 和 [练习](\(long))** `[x](\(url))` \(url)。") == [
            .bold("开 "), .link(text: "文档", url: path, bold: true), .bold(" 和 "),
            .link(text: "练习", url: long, bold: true), .text(" "), .code("[x](\(url))"), .text(" "),
            .link(text: url, url: url), .text("。")
        ])
        #expect(MarkdownParser.inlineRuns("**[资料](\(url))**", plain: true) == [.link(text: "资料", url: url, bold: true)])
        #expect(MarkdownParser.inlineRuns("[危险](javascript:alert(1))") == [.text("[危险](javascript:alert(1))")])
        let msg = try JSONDecoder().decode(AssistantMsg.self, from: Data(#"{"id":"1","role":"user","text":"请查看 **[演练资料](\#(long))**。"}"#.utf8))
        #expect(threadBriefTitle(AssistantThread(key: "1", user: msg, items: [], lastTs: "")) == "请查看 演练资料。")
        var item = try JSONDecoder().decode(ShareAdminItem.self, from: Data(#"{"visibility":"passcode","url":"\#(url)"}"#.utf8))
        #expect(shareDirectUrl(item) == url)
        item.previewPath = "/share/code/demo/?preview=1"
        #expect(sharePreviewURL(item, base: "https://lan")?.absoluteString == "https://lan/share/code/demo/?preview=1#code=DEMO42")
        #expect(libraryURL("http://localhost:4517" + path, base: "https://lan") == "https://lan" + path)
        #expect(libraryURL(url, base: "https://lan") == url)
    }

    @MainActor @Test func nativeSelectionAndWrapping() throws {
        let target = "/share/code/demo?ref=A%2FB&tab=1#code=DEMO42"
        let long = "https://example.org/" + String(repeating: "x", count: 160) + "?v=2#code=DEMO42"
        let host = UIHostingController(rootView:
            MarkdownText(text: "**[演练](\(target))**\n\n\(long)\n\n```text\nDemo\n```")
                .environment(\.libraryBase, "https://lan").frame(width: 320))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        let root = try #require(host.view)
        root.setNeedsLayout()
        root.layoutIfNeeded()
        func fields(_ v: UIView) -> [UITextView] {
            if let t = v as? UITextView { return [t] }
            return v.subviews.flatMap { fields($0) }
        }
        let views = fields(root)
        #expect(views.count == 3)
        #expect(views.allSatisfy { $0.isSelectable && !$0.isEditable && !$0.isScrollEnabled })
        let link = try #require(views.first { $0.text == "演练" })
        let address = link.attributedText.attribute(.link, at: 0, effectiveRange: nil) as? URL
        #expect(address?.absoluteString == "https://lan" + target)
        let bare = try #require(views.first { $0.text == long })
        #expect(bare.bounds.width <= 320 && bare.bounds.height > link.bounds.height * 2)
    }

    @Test func redactWebCases() throws {
        struct Cases: Decodable {
            let exact: [[String]]
            struct Sentence: Decodable { let input: String; let mustHide: [String]; let mustKeep: [String] }
            let sentence: Sentence
        }
        let root = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let file = "test/share-redact-cases.json"
        let data = try Data(contentsOf: [root, root.deletingLastPathComponent()].map { $0.appendingPathComponent(file) }
            .first { FileManager.default.fileExists(atPath: $0.path) } ?? root.appendingPathComponent(file))
        let cases = try JSONDecoder().decode(Cases.self, from: data)
        for pair in cases.exact { #expect(redactShare(pair[0]) == pair[1]) }
        let result = redactShare(cases.sentence.input)
        for x in cases.sentence.mustHide { #expect(!result.contains(x)) }
        for x in cases.sentence.mustKeep { #expect(result.contains(x)) }
    }

    @MainActor @Test func shareFiltersAndSnapshot() throws {
        let raw = "**[演练](\(url))** 凭码访问 `DEMO42`。 [查看](/share/code/demo#code=aB%2B1) aB+1\n" +
            "访问码：QWERTY\n| 访问码 | abcd1234 |\npassword: \"correct horse battery\"\n口令 “hello world”\na || b"
        let clean = shareText(raw)
        #expect(clean.contains("演练") && clean.contains("a || b"))
        for x in ["DEMO42", "QWERTY", "/share/", "aB+1", "abcd1234", "battery", "world"] { #expect(!clean.contains(x)) }
        let user = ShareLine(id: "0", user: true, text: "问题\n\n[附件]\n- /Users/test/a.txt (10 KB)")
        let answer = ShareLine(id: "4", user: false, text: raw)
        let draft = try #require(ShareDraft([user, answer], origin: answer))
        #expect(draft.lines.map(\.text) == ["问题", clean])
        #expect(draft.id == "4")
        #expect(ShareDraft([user], origin: answer) == nil)
        #expect(ShareDraft([answer, answer], origin: answer) == nil)
        let link = ShareLine(id: "1", user: false, text: "**[资料](/share/code/demo#code=a(x)2)**。")
        let reply = ShareLine(id: "2", user: true, text: "收到 a(x)2")
        #expect(ShareDraft([link, reply], origin: reply)?.lines.last?.text == "收到 ••••")
        for role in ["tool", "thinking", "system"] {
            let msg = try JSONDecoder().decode(DevMsg.self, from: Data(#"{"role":"\#(role)","text":"hidden"}"#.utf8))
            #expect(ShareLine.message(msg, index: 0) == nil)
        }
        #expect(renderShare(draft.lines)?.size.width == 390)
        #expect(renderShare([]) == nil)
        #expect(renderShare([ShareLine(id: "1", user: false, text: String(repeating: "x\n", count: 2000))]) == nil)
    }
}
