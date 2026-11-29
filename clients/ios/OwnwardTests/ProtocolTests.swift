import Foundation
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct ProtocolTests {
    @Test func defaultsTolerateMissingAndNull() throws {
        let json = #"{"messages":[{"role":"assistant","text":null}],"turn":"running","pending":[{"requestId":"r1","toolName":"Bash","input":{"command":"ls"},"brief":"跑 ls"}]}"#
        let s = try JSONDecoder().decode(AgentState.self, from: Data(json.utf8))
        #expect(s.isRunning)
        #expect(s.messages.first?.text == "")
        #expect(s.pending.first?.input?["command"]?.stringValue == "ls")
        #expect(s.control == "")
        #expect(s.canInput == false)   // control 缺失 ≠ ownward，不许输入
    }

    @Test func askQuestionParsing() throws {
        let json = #"{"requestId":"q1","toolName":"AskUserQuestion","input":{"questions":[{"question":"选哪个？","multiSelect":true,"options":[{"label":"A","description":"甲"},{"label":"B"}]}]}}"#
        let perm = try JSONDecoder().decode(PendingPerm.self, from: Data(json.utf8))
        // 老形状（input.questions[0]）走 questionOf 的兜底分支（PermCard / AskQuestion 已随旧收件箱审批区退役）
        let ask = questionOf(perm)
        #expect(pendingKind(perm) == "question")
        #expect(ask.question == "选哪个？")
        #expect(ask.multiSelect)
        #expect(ask.options == [AskOption(label: "A", description: "甲"), AskOption(label: "B", description: "")])
        #expect(pendingKind(PendingPerm(requestId: "x", toolName: "Bash", input: nil, at: 0, brief: "")) == "bash")
    }

    @Test func imageSniff() {
        #expect(ImageEncoder.sniff(Data([0x89, 0x50, 0x4E, 0x47, 0, 0, 0, 0, 0, 0])) == "image/png")
        #expect(ImageEncoder.sniff(Data([0xFF, 0xD8, 0xFF, 0xE0])) == "image/jpeg")
        #expect(ImageEncoder.sniff(Data("GIF89a....".utf8)) == "image/gif")
        #expect(ImageEncoder.sniff(Data("RIFF....WEBPVP8 ".utf8)) == "image/webp")
        #expect(ImageEncoder.sniff(Data("hello".utf8)) == nil)
    }

    @Test func timeFormatting() {
        #expect(TimeFormat.clock("2026-08-14T09:30:00+08:00") == "09:30")
        #expect(TimeFormat.clock("bad") == "bad")
        let now = Date()
        #expect(TimeFormat.ago(now.addingTimeInterval(-30), now: now) == "刚刚")
        #expect(TimeFormat.ago(now.addingTimeInterval(-600), now: now) == "10 分钟前")
        #expect(TimeFormat.ago(now.addingTimeInterval(-7200), now: now) == "2 小时前")
        #expect(TimeFormat.ago(now.addingTimeInterval(-3 * 86400), now: now) == "3 天前")
        #expect(TimeFormat.parse("2026-08-20T09:20:49.925Z") != nil)
        #expect(TimeFormat.parse("2026-08-14T09:30:00+08:00") != nil)
    }
}
