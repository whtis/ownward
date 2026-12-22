import Foundation
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct ChatListModelTests {
    private let topic = AssistantState(messages: [
        AssistantMsg(id: "u1", role: "user", text: "发布计划", ts: "2026-12-01T01:00:00Z"),
        AssistantMsg(id: "d1", role: "assistant", text: "检查清单", ts: "2026-12-01T01:01:00Z", replyTo: "u1",
            dispatch: AssistantDispatch(taskId: "t1", roleId: nil, roleName: "发布助手", project: "api", mode: "new")),
        AssistantMsg(id: "u2", role: "user", text: "核对设备", ts: "2026-12-01T01:02:00Z", threadId: "u1"),
        AssistantMsg(id: "u3", role: "user", text: "另一个会话", ts: "2026-12-01T01:03:00Z"),
        AssistantMsg(id: "a1", role: "assistant", text: "设备已经全部就绪", ts: "2026-12-01T01:04:00Z", replyTo: "u1"),
    ])

    private func decode<T: Decodable>(_ raw: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(raw.utf8))
    }

    @Test func 按根话题聚合并按最近消息排序_较早轮次的迟到回报同样显示() {
        let items = [WorkItem(id: "t1"), WorkItem(id: "as:u1", kind: "ask", headline: "检查发布", unreadCount: 3)]
        let index = ChatIndex(assistant: topic, items: items)
        let rows = index.visible(scope: .all, query: "")
        #expect(rows.map(\.id) == ["as:u1", "as:u3"])
        #expect(rows.first?.title == "检查发布")
        #expect(rows.first?.preview == "设备已经全部就绪")
        #expect(rows.first?.signal.unreadCount == 3)
        #expect(rows.first?.route == .assistant(focus: "u1"))
        #expect(index.visible(scope: .assistant, query: "核对 API").map(\.id) == ["as:u1"])
        #expect(index.visible(scope: .roles, query: "").map(\.id) == ["t1"])
        #expect(index.visible(scope: .assistant, query: "核对").first?.preview.contains("核对设备") == true)
        #expect(focusedThread(topic, key: "u2")?.key == "u1")
        #expect(focusedThread(topic, key: "a1")?.key == "u1")
        #expect(focusedThread(topic, key: "missing") == nil)
        #expect(focusedThread(topic, key: "") == nil)
    }

    @Test func 归档按话题隔离_搜索包含历史命中_新回复复活() throws {
        var state = topic
        state.archivedThreads = ["u1": "2026-12-01T01:05:00Z", "u3": "2026-12-01T01:01:00Z"]
        let hits: [SearchHit] = try decode(#"[{"taskId":"as:old","title":"旧会话","snippet":"设备升级","archived":true,"lastAt":994},{"taskId":"as:u1","snippet":"核对设备","archived":true},{"taskId":"as:old","title":"重复项","archived":true}]"#)
        let index = ChatIndex(assistant: state, items: [])
        #expect(index.visible(scope: .all, query: "").map(\.id) == ["as:u3"])
        let archive = index.visible(scope: .archive, query: "", hits: hits)
        #expect(archive.map(\.id) == ["as:u1", "as:old"])
        #expect(archive.last?.route == .assistant(focus: "old"))
        #expect(index.visible(scope: .all, query: "设备", hits: hits).map(\.id) == ["as:u1", "as:old"])
        #expect(index.visible(scope: .roles, query: "设备", hits: hits).isEmpty)
    }

    @Test func 角色任务去重_保留置顶和线程定位() throws {
        let recent: [RecentSession] = try decode(#"[{"id":"t","title":"完整会话"},{"id":"r","title":"最近记录","lastAt":200},{"id":"r","title":"重复记录"}]"#)
        let pins: [PinnedSession] = try decode(#"[{"kind":"task","ref":"r","pinnedAt":100},{"kind":"cc","ref":"c","pinnedAt":999}]"#)
        let items = [
            WorkItem(id: "t#1", kind: "thread", title: "第一问", lastAt: 600,
                links: WorkLinks(sessionId: "t", threadIndex: 1, prUrl: nil, url: nil)),
            WorkItem(id: "t#2", kind: "thread", title: "第二问", lastAt: 700,
                links: WorkLinks(sessionId: "t", threadIndex: 2, prUrl: nil, url: nil)),
            WorkItem(id: "pr:a", kind: "pr"),
            WorkItem(id: "auto", automated: true),
        ]
        let index = ChatIndex(assistant: nil, items: items, pinned: pins, recent: recent)
        let all = index.visible(scope: .all, query: "")
        #expect(all.map(\.id) == ["r", "t#2", "t#1"])
        #expect(all.first?.pinnedAt == 100)
        #expect(all.last?.route == .taskThread(id: "t", thread: 1))
        #expect(index.visible(scope: .roles, query: "").map(\.id) == ["r", "t#2", "t#1", "auto"])
        let hits: [SearchHit] = try decode(#"[{"taskId":"t","snippet":"第一问的答案"}]"#)
        #expect(index.visible(scope: .all, query: "第一问", hits: hits).map(\.id) == ["t#1"])
    }

    @Test func 阻塞中的派发保留_仅普通未读可自动标记() throws {
        let st = try #require(focusedThread(topic, key: "u1"))
        let items = [
            WorkItem(id: "as:u1", kind: "ask"),
            WorkItem(id: "t1", column: "needs-you", pending: 1),
            WorkItem(id: "t2", seen: false)
        ]
        #expect(unreadItems(st, work: items) == ["as:u1"])
        let index = ChatIndex(assistant: topic, items: items)
        let all = index.visible(scope: .all, query: "")
        #expect(all.contains { $0.id == "t1" && !$0.canArchive && $0.signal.kind == .action })
        #expect(all.contains { $0.id == "as:u1" && !$0.canArchive })
        let hits: [SearchHit] = try decode(#"[{"taskId":"t1","snippet":"线上记录"}]"#)
        let matched = index.visible(scope: .roles, query: "线上记录", hits: hits)
        #expect(matched.first?.signal.kind == .action)
        #expect(matched.first?.preview == "线上记录")
    }

    @Test func 详情与搜索请求只在需要时扩展() {
        #expect(OwnwardClient.assistantPath(threadId: nil) == "/api/assistant")
        #expect(OwnwardClient.assistantPath(threadId: "") == "/api/assistant")
        #expect(OwnwardClient.assistantPath(threadId: "a+b&c#2") == "/api/assistant?threadId=a%2Bb%26c%232")
        #expect(OwnwardClient.searchPath(query: "", limit: 100, history: true) == "/api/search?q=&limit=100&history=1")
        #expect(OwnwardClient.searchPath(query: "a b") == "/api/search?q=a%20b&limit=30")
    }

    @Test func 丢包重试复用幂等键_新内容和附件使用新键() {
        var retry = AssistantDraftRetry()
        let original = retry.key(text: "消息", images: [], uploadScope: nil, uploads: [], engine: nil)
        let again = retry.key(text: "消息", images: [], uploadScope: nil, uploads: [], engine: nil)
        let edited = retry.key(text: "修改", images: [], uploadScope: nil, uploads: [], engine: nil)
        let photos = retry.key(text: "修改", images: [UUID()], uploadScope: nil, uploads: [], engine: nil)
        #expect(original == again)
        #expect(edited != again)
        #expect(photos != edited)
    }

    @Test func 重置上下文时不能把分隔线当会话打开() {
        #expect(resetsAssistantContext("/NEW ", hasAttachments: false))
        #expect(resetsAssistantContext(" /clear", hasAttachments: false))
        #expect(!resetsAssistantContext("/new", hasAttachments: true))
        #expect(!resetsAssistantContext("/clear the list", hasAttachments: false))
    }

    @Test func 话题外轮次可以停止_同组队列按消息id隔离() {
        var state = topic
        state.controls = [AssistantTurnControl(
            active: AssistantActiveTurn(commandId: "active", messageId: "lost"),
            queued: [
                AssistantQueuedTurn(queueId: "q1", messageId: "u1"),
                AssistantQueuedTurn(queueId: "q2", messageId: "lost2")
            ],
            stalled: AssistantStalledTurn(commandId: "stalled")
        )]
        let index = ChatIndex(assistant: state, items: [])
        #expect(index.otherControls.first?.active?.commandId == "active")
        #expect(index.otherControls.first?.queued.map(\.queueId) == ["q2"])
        #expect(index.otherControls.first?.stalled?.commandId == "stalled")
        let inside = visibleTurnControls(state, turnIds: ["u1"])
        #expect(inside.first?.queued.map(\.queueId) == ["q1"])
        #expect(inside.first?.active == nil)
    }

    @Test func 角色独立追问保留入口_主助手仅代读已回报且未再更新的任务() throws {
        var state = topic
        let ts = "2026-12-01T02:00:00Z"
        let at = Int64(try #require(TimeFormat.parse(ts)).timeIntervalSince1970 * 1000)
        let report = AssistantReport(taskId: "t1", roleName: nil, project: nil, outcome: "done", truncated: nil)
        state.messages.append(AssistantMsg(id: "r", role: "assistant", text: "回报", ts: ts, replyTo: "u1", report: report))
        let thread = try #require(focusedThread(state, key: "u1"))
        let covered = WorkItem(id: "t1", lastAt: at)
        let pending = WorkItem(id: "t1", pending: 1, lastAt: at)
        let room = WorkItem(id: "room:room1", lastAt: at - 1, links: WorkLinks(sessionId: "t1", threadIndex: nil, prUrl: nil, url: nil))
        let later = WorkItem(id: "t1", lastAt: at + 1, collaboration: WorkCollaboration(rootTaskId: "as:u1", total: 1, running: 0, needsAttention: 0, reported: 1))
        let index = ChatIndex(assistant: state, items: [WorkItem(id: "as:u1", kind: "ask"), later])
        #expect(index.visible(scope: .all, query: "").contains { $0.id == "t1" })
        #expect(unreadItems(thread, work: [covered]) == ["t1"])
        #expect(unreadItems(thread, work: [later, pending, room]).isEmpty)
        #expect(unreadItems(thread, work: [covered], pending: ["t1"]).isEmpty)
        let manual = WorkItem(id: "t1", lastAt: at, collaboration: later.collaboration, manualUnread: true)
        let separate = WorkItem(id: "t1#1", kind: "thread", lastAt: at,
                                links: WorkLinks(sessionId: "t1", threadIndex: 1, prUrl: nil, url: nil))
        for item in [manual, separate] {
            #expect(unreadItems(thread, work: [item]).isEmpty)
            let rows = ChatIndex(assistant: state, items: [item]).visible(scope: .all, query: "")
            #expect(rows.contains { $0.id == item.id })
        }
    }

    @Test func 撤销归档只恢复本次关联项() throws {
        let result: SessionArchiveResult = try decode(#"{"ok":true,"syncedTaskIds":["t1"],"syncedRoomIds":[]}"#)
        let undo = OwnwardClient.assistantArchiveBody(threadId: "u1", archived: false, undo: result)
        #expect(undo["taskIds"] == .array([.string("t1")]))
        #expect(undo["roomIds"] == .array([]))
        let restore = OwnwardClient.assistantArchiveBody(threadId: "u1", archived: false)
        #expect(restore["taskIds"] == nil && restore["roomIds"] == nil)
    }

    @Test func 非空检索先按范围筛选再截断_空检索保留旧路径() {
        let scopes: [(ChatScope, String)] = [(.all, ""), (.assistant, "&scope=assistant"),
                                            (.roles, "&scope=roles"), (.archive, "&scope=archived")]
        for (scope, suffix) in scopes {
            let search = OwnwardClient.searchPath(query: "a+b", limit: 100, history: true, scope: scope.searchScope)
            #expect(search == "/api/search?q=a%2Bb&limit=100&history=1" + suffix)
            #expect(OwnwardClient.searchPath(query: "", limit: 100, history: true, scope: scope.searchScope)
                    == "/api/search?q=&limit=100&history=1")
            #expect(OwnwardClient.searchPath(query: "x", scope: scope.searchScope) == "/api/search?q=x&limit=30")
        }
        let keys = ChatScope.allCases.map { ChatSearch(query: "x", scope: $0) }
        #expect(Set(keys).count == 4)
        #expect(!keys.contains(ChatSearch(query: "y", scope: .all)))
    }
}
