import Foundation
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct SessionBoardTests {
    private func decision(_ json: String) throws -> Decision {
        try JSONDecoder().decode(Decision.self, from: Data(json.utf8))
    }

    @Test func 跨日按状态汇总且已读不消请求() throws {
        let request = try decision(#"{"id":"ask","taskId":"q","state":"pending"}"#)
        let items = [
            WorkItem(id: "q", column: "needs-you", pending: 1, lastAt: 1, seen: true),
            WorkItem(id: "r", column: "running", lastAt: 2, seen: true),
            WorkItem(id: "failed", lastAt: 3, seen: true, failed: true),
            WorkItem(id: "report", lastAt: 4),
            WorkItem(id: "read", lastAt: 5, seen: true),
            WorkItem(id: "pr:x", kind: "pr"), WorkItem(id: "routine", automated: true)
        ]
        let board = SessionBoard(items: items, pending: [request, request], pins: [])
        #expect(board.waiting == 1)
        #expect(board.filtered(.active).map(\.id) == ["q", "failed", "report", "r"])
        #expect(board.filtered(.read).map(\.id) == ["read"])
        #expect(board.count(.review) == 1)
        #expect(board.count(.running) == 1)
    }

    @Test func 请求区分原话题来源不明与旧协议() throws {
        let owned = try decision(#"{"id":"x","state":"pending","taskId":"runner","workItemId":"as:user"}"#)
        let unknown = try decision(#"{"id":"y","state":"pending","taskId":"runner","workItemId":null}"#)
        let legacy = try decision(#"{"id":"z","state":"pending","taskId":"runner"}"#)
        let stale = try decision(#"{"id":"s","state":"expired","taskId":"runner"}"#)
        let items = [1, 2].map { (i: Int) in
            WorkItem(id: "runner#\(i)", kind: "thread", links: WorkLinks(sessionId: "runner", threadIndex: i))
        }
        let board = SessionBoard(items: items, pending: [owned, unknown, legacy, stale], pins: [])
        #expect(board.waiting == 3)
        let rows = board.filtered(.waiting).flatMap(\.rows)
        #expect(rows.first?.unmapped == true)
        #expect(rows.first?.requests == [unknown])
        #expect(rows.first { $0.id == "as:user" }?.requests == [owned])
        #expect(rows.first { $0.id == "runner#2" }?.requests == [legacy])
        #expect(rows.first { $0.id == "runner#1" } == nil)
        let state = AssistantState(messages: [AssistantMsg(id: "user", role: "user")])
        let thread = try #require(asThreads(state).first)
        #expect(assistantOwns(owned, thread: thread, state: state))
        #expect(!assistantOwns(unknown, thread: thread, state: state))
        #expect(!assistantOwns(legacy, thread: thread, state: state))
        #expect(chatRoute(items[1]) == .taskThread(id: "runner", thread: 2))
    }

    @Test func 父级透出子任务不重复计数并保留父入口() throws {
        let items = try JSONDecoder().decode([WorkItem].self, from: Data(#"""
        [
          {"id":"as:root","kind":"ask","column":"needs-you","collaboration":{"rootTaskId":"as:root","ownColumn":"done"}},
          {"id":"child","column":"needs-you","pending":2,"collaboration":{"rootTaskId":"as:root"}},
          {"id":"other","column":"running","collaboration":{"rootTaskId":"as:root"}}
        ]
        """#.utf8))
        let board = SessionBoard(items: items, pending: [], pins: [])
        #expect(board.waiting == 2)
        #expect(board.groups.count == 1)
        #expect(board.groups.first?.parent?.id == "as:root")
        #expect(board.groups.first?.rows.map(\.id) == ["child","other"])
        #expect(SessionBoard(items: [items[0]], pending: [], pins: []).waiting == 1)
    }

    @Test func 置顶只收一个线程并保留窗口外会话() throws {
        let pins = try JSONDecoder().decode([PinnedSession].self, from: Data(#"[{"kind":"task","ref":"a"},{"kind":"task","ref":"old"}]"#.utf8))
        let board = SessionBoard(items: [
            WorkItem(id: "a#1", kind: "thread", column: "running", links: WorkLinks(sessionId: "a", threadIndex: 1)),
            WorkItem(id: "a#2", kind: "thread", lastAt: 10, links: WorkLinks(sessionId: "a", threadIndex: 2), seen: true)
        ], pending: [], pins: pins)
        #expect(board.filtered(.pinned).map(\.id) == ["a#1","old"])
        #expect(board.count(.review) == 0)
    }

    @Test func 只交接本轮发起且编排已结束的唯一派发() throws {
        let user = AssistantMsg(id: "u", role: "user")
        func dispatch(_ id: String, _ taskId: String, _ key: String = "u") -> AssistantMsg {
            AssistantMsg(id: id, role: "assistant", replyTo: key, dispatch: AssistantDispatch(taskId: taskId, mode: "new"))
        }
        let msgs = [user, dispatch("a", "task")]
        func handoff(_ state: AssistantState, _ action: String?) throws -> String? {
            let thread = try #require(asThreads(state).first)
            return singleHandoffTarget(thread, state, action: action)
        }
        let state = AssistantState(messages: msgs, busy: ["other"])
        #expect(try handoff(state, "u") == "task")
        #expect(try handoff(state, nil) == nil)
        #expect(try handoff(state, "other") == nil)
        #expect(try handoff(AssistantState(messages: msgs, busy: ["u"]), "u") == nil)
        #expect(try handoff(AssistantState(messages: msgs + [dispatch("b", "second")]), "u") == nil)
        let continued = msgs + [AssistantMsg(id: "v", role: "user", threadId: "u"), dispatch("b", "task", "v")]
        #expect(try handoff(AssistantState(messages: continued), "v") == "task")
        #expect(try handoff(AssistantState(messages: continued), "u") == nil)
        var quoted = continued
        quoted[2].quote = MessageQuote(messageId: "a", role: "assistant", text: "建议再评估")
        #expect(try handoff(AssistantState(messages: quoted), "v") == nil)
        let error = AssistantMsg(id: "failed", role: "assistant", replyTo: "u", error: true)
        #expect(try handoff(AssistantState(messages: msgs + [error]), "u") == nil)
        let proposal = try JSONDecoder().decode(AssistantMsg.self, from: Data(#"{"id":"a2","role":"assistant","replyTo":"u","roleProposal":{"id":"p","status":"dispatched","taskId":"new-task"}}"#.utf8))
        #expect(try handoff(AssistantState(messages: [user, proposal]), "p") == "new-task")
        #expect(try handoff(AssistantState(messages: msgs + [proposal]), "u") == nil)
    }

    @MainActor @Test func 退出后不因迟到结果交接且来源不明的请求不可猜跳() throws {
        let client = try #require(OwnwardClient(baseURL: "http://127.0.0.1:4517", token: "test"))
        let state = AssistantState(messages: [
            AssistantMsg(id: "u", role: "user"),
            AssistantMsg(id: "a", role: "assistant", replyTo: "u", dispatch: AssistantDispatch(taskId: "task", mode: "new"))
        ])
        let store = AssistantStore(client: client, focusKey: "u", justSent: true)
        store.workAvailable = true
        store.state = state
        let thread = try #require(focusedThread(state, key: "u"))
        store.thread = thread
        #expect(store.handoffTarget == "task")
        store.cancelHandoff()
        #expect(store.handoffTarget == nil)
        let approvals = ApprovalCenter(client: client)
        let ds = try [
            decision(#"{"id":"x","taskId":"shared","workItemId":"as:u","state":"pending"}"#),
            decision(#"{"id":"y","taskId":"shared","workItemId":null,"state":"pending"}"#),
            decision(#"{"id":"z","taskId":"shared","workItemId":null,"state":"pending"}"#)
        ]
        approvals.ingest(ds)
        #expect(approvals.items.first { $0.id == "x" }?.destination == .assistant(focus: "u"))
        #expect(approvals.items.filter { $0.id != "x" }.allSatisfy { $0.destination == nil && !$0.quickApprovable })
        let board = SessionBoard(items: [], pending: ds, pins: [])
        #expect(board.waiting == 3)
        #expect(board.count(.waiting) == 2)
        #expect(board.groups.first?.rows.first?.waiting == 2)
        #expect(!canArchiveThread(thread, status: ThreadState(key: .done, label: ""), work: [], pending: ["as:u"]))
    }

    @Test func 任务可回看派发话题且兼容旧服务() throws {
        let detail = try JSONDecoder().decode(WorkItemDetailResponse.self, from: Data(#"{"assistantThread":{"id":"as:u","threadId":"u","siblings":[]}}"#.utf8))
        #expect(detail.assistantThread?.threadId == "u")
        let legacy = try JSONDecoder().decode(WorkItemDetailResponse.self, from: Data(#"{}"#.utf8))
        #expect(legacy.assistantThread == nil)
    }

    @MainActor @Test func 同一请求的内容更改后拒交旧答案() async throws {
        let client = try #require(OwnwardClient(baseURL: "http://127.0.0.1:1", token: "test"))
        let center = ApprovalCenter(client: client)
        center.ingest([try decision(#"{"id":"q","state":"pending","subject":{"question":"第一题"}}"#)])
        let previous = try #require(center.items.first)
        center.ingest([try decision(#"{"id":"q","state":"pending","subject":{"question":"第二题"}}"#)])
        #expect(center.items.first?.perm != previous.perm)
        let error = await center.decide(previous, choice: "answer", answer: "旧回答")
        #expect(error != nil)
        #expect(center.phases.isEmpty)
    }
}
