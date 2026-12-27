// 契约样例解码（ProtocolTests 的姊妹篇，单独成文件：只依赖 Models / 纯逻辑，能软链进 SwiftPM 包在 macOS 上跑）。
import Foundation
import Testing
@testable import Ownward

// MARK: - 契约样例解码（与安卓 data/PayloadDecodeTest.kt 同一组文件、同一组断言）
// 读仓库根 test/contract/payloads/（隔离 daemon 上的原样响应，bun scripts/contract-snapshot.ts --update --payload 产出），
// 用 App 里真在用的模型解，断言关键字段真的解出来、不是默认值。服务端改了字段名 / 类型 → 重拍样例 → 这里红。
// 目录：环境变量 OWNWARD_PAYLOADS 优先；否则按本文件真实路径（解掉 SwiftPM 临时包的软链）回推 ios/OwnwardTests → 仓库根。

private enum Payload {
    static var dir: URL {
        if let p = ProcessInfo.processInfo.environment["OWNWARD_PAYLOADS"], !p.isEmpty { return URL(fileURLWithPath: p) }
        let base = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let direct = base.appendingPathComponent("test/contract/payloads")
        if FileManager.default.fileExists(atPath: direct.path) { return direct }
        return base.deletingLastPathComponent().appendingPathComponent("test/contract/payloads")
    }
    static func data(_ name: String) throws -> Data {
        let f = dir.appendingPathComponent(name + ".json")
        guard let d = FileManager.default.contents(atPath: f.path) else {
            throw ApiError(code: -1, message: "缺样例 \(f.path)（bun scripts/contract-snapshot.ts --update --payload）")
        }
        return d
    }
    static func decode<T: Decodable>(_ name: String, as: T.Type = T.self) throws -> T { try JSONDecoder().decode(T.self, from: data(name)) }
    /// sse.json：{ state, feed, tasks, inbox, work, decision } 各一帧的 data
    static func frames() throws -> [String: JSONValue] {
        guard case .object(let o) = try JSONDecoder().decode(JSONValue.self, from: data("sse")) else { throw ApiError(code: -1, message: "sse.json 不是对象") }
        return o
    }
    static func frame<T: Decodable>(_ event: String, as: T.Type = T.self) throws -> T {
        guard let v = try frames()[event] else { throw ApiError(code: -1, message: "sse.json 缺 \(event) 帧") }
        return try JSONDecoder().decode(T.self, from: JSONEncoder().encode(v))
    }
}

@Suite(.lang(.zh))
struct PayloadDecodeTests {
    @Test func state带时区与now() throws {
        let s = try Payload.decode("state", as: StateSnapshot.self)
        #expect(s.timezone == "Asia/Shanghai")
        #expect(s.assistantEngine?.provider == "claude")
        #expect(s.now.hasPrefix("2026-11-04T"))
        #expect(s.pid > 0)
    }

    @Test func decisions_pending与decided都有_自带rememberLimit与policyWhy() throws {
        let list = try Payload.decode("decisions", as: [Decision].self)
        let pending = try #require(list.first { $0.state == "pending" && $0.kind == "bash" })
        let question = try #require(list.first { $0.state == "pending" && $0.kind == "question" })
        let signoff = try #require(list.first { $0.state == "pending" && $0.kind == "signoff" })
        #expect(list.filter { $0.state == "pending" && $0.kind == "bash" }.count == 1)
        #expect(question.rememberLimit == "none")
        #expect(question.subject?.options?.map(\.label) == ["拨打总数", "接通数"])
        #expect(signoff.origin == "action")
        #expect(signoff.actionId == "deliver:20261104-ctrt")
        #expect(signoff.gate == "other")
        #expect(signoff.rememberLimit == "none")
        #expect(signoff.risky == false)
        #expect(signoff.subject?.options?.map(\.label) == ["预发布并上线", "仅放预发布", "提交并开 PR", "暂不发布"])
        #expect(signoffOf(pendingPerm(signoff, rememberLimit: signoff.rememberLimit)).summary.contains("摘要："))
        let decided = try #require(list.first { $0.state == "decided" })
        #expect(pending.rememberLimit == "none")
        #expect(pending.policy?.why == "推到受保护分支 master")
        #expect(pending.policy?.verdict == "ask")
        #expect(pending.subject?.command == "git push origin master")
        #expect(decided.outcome?.by == "human")
        #expect(decided.outcome?.via == "mobile")
        #expect(decided.outcome?.choice == "allow")
        #expect(decided.rememberLimit != nil)
        let one = try Payload.decode("decision", as: Decision.self)
        #expect(one.id == pending.id)
        #expect(one.rememberLimit == "none")
    }

    @MainActor @Test func workSnapshotsShareOrder() throws {
        let http = try Payload.decode("work_items", as: WorkItemsPayload.self)
        let sse = try Payload.frame("work", as: WorkItemsPayload.self)
        let order = WorkSnapshotOrder()
        let request = order.beginRequest()
        #expect(order.receive(sse) == .apply)
        #expect(order.receive(http, request: request) == .ignore)
        #expect(order.receive(sse) == .confirmed)
    }

    @Test func workItems_column与whoColor_线程卡带threadIndex() throws {
        let p = try Payload.decode("work_items", as: WorkItemsPayload.self)
        #expect(p.instanceId == "daemon-fixture-a")
        #expect(p.revision == 42)
        #expect(!p.items.isEmpty)
        #expect(Set(p.items.map(\.column)) == ["needs-you", "running", "done"])
        let task = try #require(p.items.first { $0.id == "20261104-ctrt" })
        #expect(task.column == "running") // 父轮次已结束，但协作子事项仍在办。
        #expect(task.collaboration?.rootTaskId == task.id)
        #expect(task.who.color == "#3a7bd5")
        #expect(task.lastAt > 0)
        #expect(p.items.first { $0.id == "20261104-ctmq#2" }?.links.threadIndex == 2)
        #expect(p.items.contains { $0.kind == "pr" && $0.column == "needs-you" })
        #expect(p.columns?.done == p.items.filter { $0.column == "done" }.count)
        #expect(p.columns?.running == groupWorkItems(p.items).flatMap(\.items).filter { $0.column == "running" }.count)
    }

    @Test func 一件事详情_任务卡与线程切片fromOrd() throws {
        let task = try Payload.decode("work_items_id", as: WorkItemDetailResponse.self)
        #expect(task.item?.status == "exited")
        #expect(task.item?.final == "契约快照预置回答")
        #expect(task.card?.id == "20261104-ctrt")
        #expect(task.card?.who.color == "#3a7bd5")
        let collab = try #require(task.collaboration)
        #expect(collab.rootTaskId == "20261104-ctrt")
        #expect(collab.nodes.count == 2)
        #expect(collab.nodes[1].taskId == "20261104-ctpl")
        #expect(collab.nodes[1].parentTaskId == "20261104-ctrt")
        #expect(collab.nodes[1].depth == 1)
        #expect(collab.nodes[1].state == "running")
        #expect(collab.running == 1)
        #expect(collab.lastAt > 0)
        let thread = try Payload.decode("work_items_thread", as: WorkItemDetailResponse.self)
        #expect(thread.thread?.index == 2)
        #expect(thread.thread?.fromOrd == 2)
        #expect(thread.thread?.messages.first?.text == "契约快照多问会话的第二问")
    }

    @Test func 会话分叉与账号额度限制() throws {
        let state = try Payload.decode("dev_messages_fork", as: AgentState.self)
        #expect(state.forkUnavailableReason == "disabled")
        #expect(state.quotaUnavailable == true)
    }

    @Test func 会话DTO的pending_审批带decisionId与policy_提问带question与options() throws {
        let st = try Payload.decode("dev_messages_pending", as: AgentState.self)
        #expect(st.messages.first?.quoteId == "q-sample")
        #expect(st.messages.dropFirst().first?.quote == MessageQuote(messageId: "q-sample", role: "assistant", text: "通过测试"))
        let bash = try #require(st.pending.first { $0.kind == "bash" })
        #expect(bash.decisionId == "20261104-ctap:approval-request")
        #expect(bash.policy?.why == "推到受保护分支 master")
        #expect(bash.rememberLimit == "none")
        #expect(bash.at > 0)   // Runner 链的 at 是 ISO 串
        let q = try #require(st.pending.first { $0.kind == "question" })
        #expect(q.question == "空号率的分母用哪个？")
        #expect(q.options?.map(\.label) == ["拨打总数", "接通数"])
        #expect(q.options?.first?.description == "含未接通")
        #expect(q.rememberLimit == "none")
        #expect(q.decisionId == "20261104-ctap:approval-question")
    }

    @Test func 今日_actions() throws {
        let actions = try Payload.decode("actions", as: [ActionItem].self)
        #expect(actions.count == 1)
        #expect(actions.first?.ref.task_id == "20261104-ctrt")
        #expect(actions.first?.kind == "decide")
    }

    @Test func 来源_通知流与飞书会话和消息() throws {
        let feed = try Payload.decode("feed", as: [FeedEntry].self)
        #expect(feed.first { $0.kind == "notify" }?.channels == ["macos"])
        #expect(feed.first { $0.kind == "log" }?.link == "https://example.invalid/pr/1")
        let chats = try Payload.decode("lark_chats", as: [LarkChat].self)
        #expect(chats.contains { $0.chat_id == "oc_p2p1" && $0.mode == "p2p" && $0.name == "张三" })
        #expect(chats.contains { $0.mode == "group" })
        let msgs = try Payload.decode("lark_messages", as: [LarkMessage].self)
        #expect(msgs.map(\.text) == ["明天评审几点？", "评审改到下午两点"])
        #expect(msgs.allSatisfy { larkTsMs($0.ts) > 0 })
    }

    @Test func 归档摘要保留话题键时间和末句() throws {
        let response = try Payload.decode("assistant_history", as: SearchResponse.self)
        let hit = try #require(response.hits.first)
        #expect(response.hits.count == 1)
        #expect(hit.taskId == "as:first")
        #expect(hit.title == "周五的评审" && hit.snippet == "上午十点开始")
        #expect(hit.lastAt == 1793782804000 && hit.archived)
    }

    @Test func 角色与主助手() throws {
        let roles = try Payload.decode("roles", as: RolesResponse.self)
        #expect(roles.roles.contains { $0.id == "fixture" })
        let a = try Payload.decode("assistant", as: AssistantState.self)
        #expect(a.messages.first { $0.id == "fixture-quote" }?.quote == MessageQuote(messageId: "fixture-1", role: "user", text: "预置的一问"))
        #expect(a.replyEngine?.model == "sonnet")
        #expect(a.messages.contains { $0.role == "user" && $0.text == "契约快照预置的一问" })
        #expect(a.messages.contains { $0.role == "assistant" })
        // 多角色编排阶段 1：mode / activity / 回话上的 mode；ask_user 卡（没答的那张：推荐项、header、多选）
        #expect(a.mode == "session")
        #expect(a.activity.isEmpty)
        #expect(a.messages.first { $0.id == "fixture-2" }?.mode == "simple")
        let card = try #require(a.messages.first { $0.askUser != nil }?.askUser)
        #expect(card.id == "ask-contractfixture" && card.modelInput && card.answer == nil)
        #expect(card.questions.map(\.id) == ["q1", "q2"])
        #expect(card.questions[0].header == "范围" && card.questions[1].multiSelect == true)
        #expect(card.questions[0].options.map(\.label) == ["只改网页", "三端一起"])
        #expect(card.questions[0].options[0].description == "移动端不动")
        #expect(askInitialPicks(card) == ["q1": ["只改网页"], "q2": ["预发布"]])
        // 没答、之后也没再说话 → 那一块「等你回答」
        let g = try #require(asThreads(a).first { $0.items.contains { $0.askUser != nil } })
        #expect(asThreadState(g, a) == ThreadState(key: .ask, label: "等你回答"))
    }

    @Test func SSE六种帧各一() throws {
        #expect(Set(try Payload.frames().keys) == ["state", "feed", "tasks", "inbox", "work", "decision"])
        #expect(try Payload.frame("state", as: StateSnapshot.self).timezone == "Asia/Shanghai")
        let f = try Payload.frame("feed", as: FeedEntry.self)
        #expect(f.source == "lark" && f.channels == ["macos", "lark"])
        #expect(try Payload.frame("tasks", as: [WorkTask].self).contains { $0.id == "20261104-ctrt" && $0.roleName == "fixture" })
        guard case .object(let inbox)? = try Payload.frames()["inbox"], case .number(let rev)? = inbox["rev"] else { Issue.record("inbox 帧缺 rev"); return }
        #expect(rev > 0)
        let board = try Payload.frame("work", as: WorkItemsPayload.self)
        #expect(board.items.contains { $0.column == "needs-you" })
        #expect(board.instanceId == "daemon-fixture-a")
        #expect(board.revision == 43)
        let d = try Payload.frame("decision", as: Decision.self)
        #expect(d.state == "pending")
        #expect(d.id == "20261104-ctse:approval-sse")
        #expect(d.rememberLimit == "any")
        let rs = try Payload.decode("role_sessions", as: RoleSessionsResponse.self)
        #expect(rs.ok == true && rs.total == 3)
        #expect(rs.roles.contains { $0.activeTaskId == "20261104-ctpl" })
    }

    @Test func 笔记与会话时间戳兼容浮点与整数mtime() throws {
        let dec = JSONDecoder()

        let fileFloat = try dec.decode(VaultFileResponse.self, from: Data(#"{"ok":true,"text":"完成研发工作\n","mtime":1796375571557.461}"#.utf8))
        #expect(fileFloat.ok == true)
        #expect(fileFloat.text == "完成研发工作\n")
        #expect(fileFloat.mtime == 1796375571557)

        let fileInt = try dec.decode(VaultFileResponse.self, from: Data(#"{"ok":true,"text":"整数","mtime":1796375571557}"#.utf8))
        #expect(fileInt.mtime == 1796375571557)

        let fileNull = try dec.decode(VaultFileResponse.self, from: Data(#"{"ok":true,"text":"缺省","mtime":null}"#.utf8))
        #expect(fileNull.mtime == 0)

        let saveFloat = try dec.decode(VaultSaveResponse.self, from: Data(#"{"ok":true,"msg":"已保存","mtime":1796375571557.999}"#.utf8))
        #expect(saveFloat.mtime == 1796375571557)
        let saveInt = try dec.decode(VaultSaveResponse.self, from: Data(#"{"ok":false,"code":"VAULT_CONFLICT","msg":"冲突","mtime":1796375571558}"#.utf8))
        #expect(saveInt.mtime == 1796375571558)

        let search = try dec.decode(VaultSearchResponse.self, from: Data(#"""
        {"ok":true,"total":2,"truncated":false,"hits":[
            {"path":"/v/goals.md","name":"goals","dir":"memory","mtime":1796375571557.461,"matches":[{"line":1,"text":"研发"}]},
            {"path":"/v/ok.md","name":"ok","dir":"","mtime":1796375571557,"matches":[]}
        ]}
        """#.utf8))
        #expect(search.hits.map(\.mtime) == [1796375571557, 1796375571557])

        let observed = try dec.decode([ObservedSession].self, from: Data(#"""
        [
            {"id":"p/1","cwd":"/repo","project":"repo","title":"a","mtime":1796375571557.461,"active":false},
            {"id":"p/2","cwd":"/repo","project":"repo","title":"b","mtime":1796375571557,"active":true}
        ]
        """#.utf8))
        #expect(observed.map(\.mtime) == [1796375571557, 1796375571557])

        let recent = try dec.decode(RecentSession.self, from: Data(#"{"id":"t1","lastAt":1796375571557.461}"#.utf8))
        #expect(recent.lastAt == 1796375571557)

        let work = try dec.decode(WorkItem.self, from: Data(#"{"id":"w1","lastAt":1796375571557.461}"#.utf8))
        #expect(work.lastAt == 1796375571557)

        let agent = try dec.decode(AgentState.self, from: Data(#"{"lastActivityAt":1796375571557.461}"#.utf8))
        #expect(agent.lastActivityAt == 1796375571557)

        let shift = try dec.decode(ShiftRuntimeStateSpec.self, from: Data(#"{"nextRunAtMs":1796375571557.461,"runningAtMs":null,"lastRunAtMs":1796375571558}"#.utf8))
        #expect(shift.nextRunAtMs == 1796375571557)
        #expect(shift.runningAtMs == nil)
        #expect(shift.lastRunAtMs == 1796375571558)

        let unreadItem = try dec.decode(WorkItem.self, from: Data(#"{"id":"u1","column":"done","seen":false,"manualUnread":true,"unreadCount":4,"collaboration":{"rootTaskId":"u1","total":2,"running":0,"needsAttention":0,"reported":1,"ownColumn":"done","ownFailed":false,"ownSeen":true}}"#.utf8))
        #expect(unreadItem.manualUnread == true)
        #expect(unreadItem.unreadCount == 4)
        #expect(unreadItem.collaboration?.ownSeen == true)
        let legacyItem = try dec.decode(WorkItem.self, from: Data(#"{"id":"l1","column":"done","seen":true}"#.utf8))
        #expect(legacyItem.manualUnread == nil)
        #expect(legacyItem.unreadCount == nil)
    }
}
