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
        #expect(s.now.hasPrefix("2026-11-04T"))
        #expect(s.pid > 0)
    }

    @Test func decisions_pending与decided都有_自带rememberLimit与policyWhy() throws {
        let list = try Payload.decode("decisions", as: [Decision].self)
        let pending = try #require(list.first { $0.state == "pending" && $0.kind == "bash" })
        let question = try #require(list.first { $0.state == "pending" && $0.kind == "question" })
        #expect(list.filter { $0.state == "pending" && $0.kind == "bash" }.count == 1)
        #expect(question.rememberLimit == "none")
        #expect(question.subject?.options?.map(\.label) == ["拨打总数", "接通数"])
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

    @Test func workItems_column与whoColor_线程卡带threadIndex() throws {
        let p = try Payload.decode("work_items", as: WorkItemsPayload.self)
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
        #expect(task.card?.id == "20261104-ctrt")
        #expect(task.card?.who.color == "#3a7bd5")
        let thread = try Payload.decode("work_items_thread", as: WorkItemDetailResponse.self)
        #expect(thread.thread?.index == 2)
        #expect(thread.thread?.fromOrd == 2)
        #expect(thread.thread?.messages.first?.text == "契约快照多问会话的第二问")
    }

    @Test func 会话DTO的pending_审批带decisionId与policy_提问带question与options() throws {
        let st = try Payload.decode("dev_messages_pending", as: AgentState.self)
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

    @Test func 角色与主助手() throws {
        let roles = try Payload.decode("roles", as: RolesResponse.self)
        #expect(roles.roles.contains { $0.id == "fixture" })
        let a = try Payload.decode("assistant", as: AssistantState.self)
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
        #expect(try Payload.frame("work", as: WorkItemsPayload.self).items.contains { $0.column == "needs-you" })
        let d = try Payload.frame("decision", as: Decision.self)
        #expect(d.state == "pending")
        #expect(d.id == "20261104-ctse:approval-sse")
        #expect(d.rememberLimit == "any")
        let rs = try Payload.decode("role_sessions", as: RoleSessionsResponse.self)
        #expect(rs.ok == true && rs.total == 3)
        #expect(rs.roles.contains { $0.activeTaskId == "20261104-ctpl" })
    }
}
