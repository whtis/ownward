import Foundation
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct ApprovalTests {
    @Test func RememberHint文案生成() {
        let h1 = RememberHint(kind: "bash", pattern: "git push", risky: false)
        #expect(h1.scopeText == "「git push」这类命令")

        let h2 = RememberHint(kind: "tool", pattern: "Edit", risky: false)
        #expect(h2.scopeText == "Edit 工具")
    }

    @MainActor
    @Test func ApprovalCenter数据摄入与乐观过滤() {
        guard let client = OwnwardClient(baseURL: "http://127.0.0.1:4517", token: "test") else {
            Issue.record("Failed to create client")
            return
        }
        let center = ApprovalCenter(client: client)

        func d(_ task: String, _ req: String, state: String = "pending") throws -> Decision {
            try JSONDecoder().decode(Decision.self, from: Data(#"{"id":"\#(task):\#(req)","taskId":"\#(task)","sessionId":"\#(task)","requestId":"\#(req)","kind":"bash","subject":{"toolName":"Bash","command":"ls","brief":"Bash: ls"},"policy":{"verdict":"ask","why":"x"},"state":"\#(state)","requestedAt":"2026-11-04T10:00:0\#(req.suffix(1)).000Z"}"#.utf8))
        }
        guard let a1 = try? d("t1", "r1"), let a2 = try? d("t2", "r2"), let gone = try? d("t1", "r1", state: "decided") else {
            Issue.record("decode"); return
        }
        center.ingest([a2, a1])
        #expect(center.items.map(\.id) == ["t1:r1", "t2:r2"])     // 按出现时间排
        // 还没补到 rememberLimit：不能一键批
        #expect(center.items.allSatisfy { !$0.quickApprovable })
        // SSE：decided 从条上移除；同一条 pending 再来不重复
        center.apply(gone)
        #expect(center.items.map(\.id) == ["t2:r2"])
        center.apply(a2)
        #expect(center.items.count == 1)
        center.apply(a1)
        #expect(center.items.count == 2)
        #expect(center.pending.count == 2)

        // 拍板（交付放行卡）摄入后不可一键批准，且 markSettled 立刻移出
        let signoff = try? JSONDecoder().decode(Decision.self, from: Data(#"{"id":"20261205-cyet:action:deliver:20261205-cyet","taskId":"20261205-cyet","sessionId":"20261205-cyet","requestId":"action:deliver:20261205-cyet","kind":"signoff","origin":"action","actionId":"deliver:20261205-cyet","gate":"other","subject":{"toolName":"拍板","brief":"可交付放行：修复故障","question":"分支已就绪","options":[{"label":"预发布并上线"},{"label":"暂不发布"}]},"policy":null,"state":"pending","requestedAt":"2026-11-04T10:00:00.000Z","rememberLimit":"none","risky":false}"#.utf8))
        guard let signoff else { Issue.record("decode signoff"); return }
        center.apply(signoff)
        let first = center.items.first
        #expect(first?.id == signoff.id)
        #expect(first?.quickApprovable == false)
        #expect(pendingKind(first!.perm) == "signoff")
        #expect(signoffOf(first!.perm).options.map(\.label) == ["预发布并上线", "暂不发布"])
        center.markSettled(id: signoff.id)
        #expect(!center.items.contains { $0.id == signoff.id })
    }
}

