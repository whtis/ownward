import Foundation
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct MobileBatchTests {
    func decode<T: Decodable>(_ json: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    @Test func 只操作勾选的普通未读与安全会话_跳过同会话及子任务中仍在处理的项目() throws {
        let child: WorkCollaboration = try decode(#"{"rootTaskId":"root"}"#)
        let items = [
            WorkItem(id: "ok", fresh: true, acts: ["seen"]),
            WorkItem(id: "running", column: "running"),
            WorkItem(id: "failed", failed: true),
            WorkItem(id: "pending", pending: 1),
            WorkItem(id: "waiting", column: "needs-you"),
            WorkItem(id: "approval"),
            WorkItem(id: "root"),
            WorkItem(id: "sub", column: "running", collaboration: child),
            WorkItem(id: "otherChild", collaboration: child),
            WorkItem(id: "session"),
            WorkItem(id: "session#1", kind: "thread", column: "running",
                     links: WorkLinks(sessionId: "session", threadIndex: 1, prUrl: nil, url: nil)),
            WorkItem(id: "unchecked", fresh: true)
        ]
        let pending: Set<String> = ["approval"]
        let rows = ChatIndex(assistant: nil, items: items, pending: pending).visible(scope: .roles, query: "")
        let batch = ChatBatch(rows: rows.filter { $0.id != "unchecked" && $0.id != "sub" && $0.id != "session#1" },
                              items: items, pending: pending)
        #expect(batch.archiveIds == ["ok"])
        #expect(batch.skipped == batch.rows.count - 1)
        #expect(batch.readIds.contains("ok"))
        #expect(Set(batch.readIds).isDisjoint(with: ["running", "failed", "pending", "waiting", "approval", "unchecked"]))
    }

    @Test func 标为已读跳过自动例行和不允许已读项_保留手动未读() {
        let items = [
            WorkItem(id: "allowed", acts: ["seen"]),
            WorkItem(id: "none"),
            WorkItem(id: "auto", acts: ["seen"], automated: true),
            WorkItem(id: "manual", automated: true, manualUnread: true),
            WorkItem(id: "pending", column: "needs-you", acts: ["seen"]),
            WorkItem(id: "error", acts: ["seen"], failed: true)
        ]
        let rows = ChatIndex(assistant: nil, items: items).visible(scope: .roles, query: "")
        let batch = ChatBatch(rows: rows, items: items, pending: [])
        #expect(Set(batch.readIds) == ["allowed", "manual"])
        #expect(OwnwardClient.workSeenAllBody(ids: batch.readIds)["includeAutomated"] == nil)
    }

    @Test func 归档请求使用执行时复核且撤销只恢复本批关联项() throws {
        let ids = ["as:first", "task"]
        let body = OwnwardClient.archiveBatchBody(ids: ids)
        #expect(body["skipActive"] == .bool(true))
        let result: SessionArchiveResult = try decode(#"{"ok":true,"ids":["as:first"],"syncedRoomIds":["room1"],"syncedThreadIds":["thread1"]}"#)
        let undo = OwnwardClient.archiveBatchBody(ids: ids, undo: result)
        #expect(undo["restore"] == .bool(true))
        #expect(undo["ids"] == .array([.string("as:first")]))
        #expect(undo["taskIds"] == .array([]))
        #expect(undo["threadIds"] == .array([.string("thread1")]))
        #expect(undo["roomIds"] == .array([.string("room1")]))
        let empty: SessionArchiveResult = try decode(#"{"ok":true,"ids":["task"]}"#)
        let restore = OwnwardClient.archiveBatchBody(ids: ids, undo: empty)
        #expect(restore["taskIds"] == .array([]))
        #expect(restore["threadIds"] == .array([]))
        #expect(restore["roomIds"] == .array([]))
        #expect(restore["skipActive"] == nil)
    }

    @Test func 一起问仅带摘要_不带搜索命中及全文_超过上限拒绝() throws {
        let items = [
            WorkItem(id: "a", title: "question", conclusion: "a\nb"),
            WorkItem(id: "b", reason: String(repeating: "p", count: 420))
        ]
        var rows = ChatIndex(assistant: nil, items: items).visible(scope: .all, query: "")
        let hits: [SearchHit] = try decode(#"[{"taskId":"other","snippet":"sensitive"}]"#)
        let hitRows = ChatIndex(assistant: nil, items: items).visible(scope: .all, query: "sensitive", hits: hits)
        let draft = try #require(ChatBatch(rows: rows + hitRows, items: items, pending: []).draft())
        #expect(hitRows.count == 1)
        #expect(!draft.contains("sensitive"))
        rows[0].preview = "sensitive"
        rows[1].searchable = "sensitive"
        #expect(ChatBatch(rows: [rows[0]], items: items, pending: []).draft() == nil)
        let text = try #require(ChatBatch(rows: rows, items: items, pending: []).draft())
        #expect(!text.contains("sensitive"))
        #expect(text.contains("a b"))
        #expect(text.contains(String(repeating: "p", count: 400)))
        #expect(!text.contains(String(repeating: "p", count: 401)))
        #expect(text.components(separatedBy: "\n").count == 3)
        #expect(ChatBatch(rows: Array(repeating: rows, count: 60).flatMap { $0 }, items: items, pending: []).draft() == nil)
    }

    @Test func 分享归档隔离_筛选全选_版本变化取消选择_提交快照() throws {
        let shares: [ShareAdminItem] = try decode(#"""
        [{"id":"a","token":"a","title":"report","stateTag":"v1","source":{"taskId":"x"}},
         {"id":"b","token":"b","title":"old report","stateTag":"v2","archived":true,"source":{"taskId":"x"}},
         {"id":"c","token":"c","title":"memo","stateTag":"v1"}]
        """#)
        let visible = filterShares(shares, query: "report")
        #expect(visible.map(\.id) == ["a"])
        #expect(filterShares(shares, query: "report", archived: true).map(\.id) == ["b"])
        #expect(findDuplicateShareGroups(shares).isEmpty)
        var selection = ShareSelection()
        selection.toggleAll(visible)
        #expect(selection.chosen(in: shares) == visible)
        var changed = shares[0]
        changed.stateTag = "v3"
        #expect(!selection.contains(changed))
        #expect(!ShareSelection.stillListed(visible, in: [changed]))
        #expect(!ShareSelection.stillListed(shares, in: visible))
        let many = (0...200).map { n in
            var item = shares[0]
            item.token = String(n)
            return item
        }
        selection = ShareSelection()
        selection.toggleAll(many)
        #expect(selection.chosen(in: many).isEmpty)
        for item in many { selection.toggle(item) }
        #expect(selection.chosen(in: many).count == 200)
        selection.toggle(many[0])
        selection.toggle(many[200])
        #expect(selection.contains(many[200]))
        let body = try ShareOperation.archive.body(visible)
        #expect(body["items"] == .array([.object(["id": .string("a"), "stateTag": .string("v1")])]))
        #expect(try ShareOperation.restore.body([shares[1]])["action"] == .string("restore"))
        #expect(throws: ApiError.self) { try ShareOperation.delete.body(Array(repeating: shares[0], count: 201)) }
        #expect(throws: ApiError.self) { try ShareOperation.archive.body([shares[1]]) }
        #expect(throws: ApiError.self) { try ShareOperation.delete.body([]) }
    }

    @Test func 选字分享只预览选段_沿用完整会话的脱敏规则() throws {
        let line = ShareLine(id: "x", user: false, text: "完整段落 选段 abc987 消息尾")
        let other = ShareLine(id: "y", user: true, text: "其他内容 #code=abc987")
        let draft = try #require(ShareDraft([line, other], origin: line, selection: "选段 abc987"))
        #expect(draft.lines.count == 1)
        #expect(draft.lines[0].text.contains("选段"))
        #expect(!draft.lines[0].text.contains("完整段落"))
        #expect(!draft.lines[0].text.contains("abc987"))
        #expect(ShareDraft([], origin: line, selection: "选段") == nil)
    }
}
