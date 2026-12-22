package ai.ownward.app.ui

import ai.ownward.app.data.*
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

// 和 iOS ChatListModelTests 同表。身份只来自服务端的根话题 / taskId / threadIndex。
class ChatInboxModelTest {
    private val topic = AssistantState(messages = listOf(
        AssistantMsg(id = "u1", role = "user", text = "发布计划", ts = "2026-12-01T01:00:00Z"),
        AssistantMsg(id = "d1", role = "assistant", text = "检查清单", ts = "2026-12-01T01:01:00Z", replyTo = "u1",
            dispatch = AssistantDispatch(taskId = "t1", roleName = "发布助手", project = "api", mode = "new")),
        AssistantMsg(id = "u2", role = "user", text = "核对设备", ts = "2026-12-01T01:02:00Z", threadId = "u1"),
        AssistantMsg(id = "u3", role = "user", text = "另一个会话", ts = "2026-12-01T01:03:00Z"),
        AssistantMsg(id = "a1", role = "assistant", text = "设备已经全部就绪", ts = "2026-12-01T01:04:00Z", replyTo = "u1"),
    ))

    @Test fun groupByRootAndPreviewLatestEvenWhenEarlierTurnReturnsLate() {
        val items = listOf(WorkItem("t1"), WorkItem("as:u1", kind = "ask", headline = "检查发布", unreadCount = 3))
        val rows = chatRows(topic, items)
        assertEquals(listOf("as:u1", "as:u3"), rows.map { it.id })
        assertEquals("检查发布", rows.first().title)
        assertEquals("设备已经全部就绪", rows.first().preview)
        assertEquals(3, rows.first().unreadCount)
        assertEquals("as:u1", rows.first().destination)
        assertEquals(listOf("as:u1"), chatRows(topic, items, scope = ChatScope.ASSISTANT, query = "核对 API").map { it.id })
        assertEquals(listOf("t1"), chatRows(topic, items, scope = ChatScope.ROLE).map { it.id })
        assertEquals("u1", focusedThread(topic, "u2")?.key)
        assertEquals("u1", focusedThread(topic, "a1")?.key)
        assertNull(focusedThread(topic, "missing"))
        assertNull(focusedThread(topic, ""))
    }

    @Test fun archivedThreadsStaySeparateAndNewRepliesRevive() {
        val state = topic.copy(archivedThreads = mapOf("u1" to "2026-12-01T01:05:00Z", "u3" to "2026-12-01T01:01:00Z"))
        val hits = listOf(
            SearchHit("as:old", title = "旧会话", snippet = "设备升级", archived = true, lastAt = 994),
            SearchHit("as:u1", snippet = "核对设备", archived = true),
            SearchHit("as:old", title = "重复项", archived = true),
        )
        assertEquals(listOf("as:u3"), chatRows(state, emptyList()).map { it.id })
        val archive = chatRows(state, emptyList(), scope = ChatScope.ARCHIVED, hits = hits)
        assertEquals(listOf("as:u1", "as:old"), archive.map { it.id })
        assertEquals("as:old", archive.last().destination)
        assertEquals(listOf("as:u1", "as:old"), chatRows(state, emptyList(), query = "设备", hits = hits).map { it.id })
        assertTrue(chatRows(state, emptyList(), scope = ChatScope.ROLE, query = "设备", hits = hits).isEmpty())
    }

    @Test fun deduplicateRolesAndKeepPinsAndThreadPosition() {
        val recent = listOf(RecentSession("t", title = "完整会话"), RecentSession("r", title = "最近记录", lastAt = 200), RecentSession("r", title = "重复记录"))
        val pins = listOf(PinnedSession(ref = "r", pinnedAt = 100), PinnedSession(kind = "cc", ref = "c", pinnedAt = 999))
        val items = listOf(
            WorkItem("t#1", kind = "thread", title = "第一问", lastAt = 600, links = WorkLinks(sessionId = "t", threadIndex = 1)),
            WorkItem("t#2", kind = "thread", title = "第二问", lastAt = 700, links = WorkLinks(sessionId = "t", threadIndex = 2)),
            WorkItem("pr:a", kind = "pr"), WorkItem("auto", automated = true),
        )
        val all = chatRows(null, items, recent = recent, pinned = pins)
        assertEquals(listOf("r", "t#2", "t#1"), all.map { it.id })
        assertEquals(100L, all.first().pinTime)
        assertEquals("t#1", all.last().destination)
        assertEquals("t", all.last().sessionId)
        val roles = chatRows(null, items, recent = recent, pinned = pins, scope = ChatScope.ROLE)
        assertEquals(listOf("r", "t#2", "t#1", "auto"), roles.map { it.id })
        val hits = listOf(SearchHit("t", snippet = "第一问的答案"))
        assertEquals(listOf("t#1"), chatRows(null, items, recent = recent, pinned = pins, query = "第一问", hits = hits).map { it.id })
    }

    @Test fun pendingDelegationsStayVisibleAndNeverAutoMarkActions() {
        val items = listOf(WorkItem("as:u1", kind = "ask"), WorkItem("t1", column = "needs-you", pending = 1), WorkItem("t2"))
        assertEquals(listOf("as:u1"), chatUnreadIds(focusedThread(topic, "u1")!!, items, emptyList()))
        val rows = chatRows(topic, items)
        assertTrue(rows.any { it.id == "t1" && !it.canArchive && it.status?.key == "ask" })
        assertTrue(rows.any { it.id == "as:u1" && !it.canArchive })
        val hits = listOf(SearchHit("t1", snippet = "线上记录"))
        val row = chatRows(topic, items, scope = ChatScope.ROLE, query = "线上记录", hits = hits).single()
        assertEquals("ask", row.status?.key)
        assertEquals("线上记录", row.preview)
    }

    @Test fun neverHideActionsOrChildrenWhoseParentIsFilteredOut() {
        val child = WorkItem("child", collaboration = WorkCollaboration("root"))
        val root = WorkItem("root", automated = true)
        assertEquals("child", chatRows(null, listOf(root, child)).single().id)
        val items = listOf(root.copy(automated = false), child)
        assertEquals("root", chatRows(null, items).single().id)
        assertEquals(setOf("root", "child"), chatRows(null, items, pendingSessionIds = listOf("child")).map { it.id }.toSet())
        assertEquals(2, chatRows(null, items, scope = ChatScope.ROLE).size)
    }

    @Test fun roleFollowUpsAfterReportRemainVisibleAndUnread() {
        val reportTime = "2026-12-01T01:05:00Z"
        val report = AssistantMsg(id = "report", role = "assistant", replyTo = "u1", ts = reportTime,
            reportFor = "d1", report = AssistantReport(taskId = "t1", outcome = "done"))
        val state = topic.copy(messages = topic.messages + report)
        val thread = focusedThread(state, "u1")!!
        val original = WorkItem("t1", lastAt = isoMsOrNull(reportTime)!!)
        val newer = original.copy(lastAt = original.lastAt + 1, collaboration = WorkCollaboration("as:u1"))
        assertEquals(listOf("t1"), chatUnreadIds(thread, listOf(original), emptyList()))
        assertTrue(chatRows(state, listOf(original)).none { it.id == "t1" })
        assertTrue(chatUnreadIds(thread, listOf(newer), emptyList()).isEmpty())
        assertTrue(chatUnreadIds(thread, listOf(original.copy(manualUnread = true)), emptyList()).isEmpty())
        val separate = WorkItem("t1#1", kind = "thread", lastAt = original.lastAt, links = WorkLinks(sessionId = "t1", threadIndex = 1))
        for (item in listOf(original.copy(manualUnread = true), separate)) {
            assertTrue(chatUnreadIds(thread, listOf(item), emptyList()).isEmpty())
            assertTrue(chatRows(state, listOf(item)).any { it.id == item.id })
        }
        val rows = chatRows(state, listOf(newer))
        assertTrue(rows.any { it.id == "t1" && it.unread })
        assertTrue(rows.none { it.assistant && it.unread })
    }

    @Test fun controlsAreScopedByMessageEvenWhenTheyShareOneQueue() {
        val state = topic.copy(controls = listOf(AssistantTurnControl(
            active = AssistantActiveTurn(commandId = "active", messageId = "lost"),
            queued = listOf(AssistantQueuedTurn("q1", "u1"), AssistantQueuedTurn("q2", "lost2")),
            stalled = AssistantStalledTurn(commandId = "stalled"),
        )))
        val other = chatControls(state, null).single()
        assertEquals("active", other.active?.commandId)
        assertEquals("q2", other.queued.single().queueId)
        assertEquals("stalled", other.stalled?.commandId)
        val inside = chatControls(state, focusedThread(state, "u1")).single()
        assertEquals("q1", inside.queued.single().queueId)
        assertNull(inside.active)
        assertNull(inside.stalled)
    }

    @Test fun chatTimeUsesServerDayBoundary() {
        val yesterday = java.time.Instant.parse("2026-12-01T15:59:00Z").toEpochMilli()
        val now = yesterday + 60_000
        assertEquals("12/01", chatTimeLabel(yesterday, now, "Asia/Shanghai"))
        assertEquals("15:59", chatTimeLabel(yesterday, now, "UTC"))
        assertEquals("", chatTimeLabel(0, now, "UTC"))
    }

    @Test fun undoRestoresOnlySessionsArchivedByThisAction() = runBlocking {
        MockWebServer().use { server ->
            server.start()
            val client = OwnwardClient(server.url("/").toString(), "tok")
            repeat(2) { server.enqueue(MockResponse().setBody("""{"ok":true}""")) }
            client.assistantArchive("u1", false, undo = SessionArchiveResult(ok = true, syncedTaskIds = listOf("t1")))
            client.assistantArchive("u1", false)
            assertEquals("""{"threadId":"u1","archived":false,"taskIds":["t1"],"roomIds":[]}""", server.takeRequest().body.readUtf8())
            assertEquals("""{"threadId":"u1","archived":false}""", server.takeRequest().body.readUtf8())
            client.close()
        }
    }

    @Test fun contextResetIsNotAnOpenableThread() {
        assertTrue(isAssistantDivider("/NEW ", false))
        assertTrue(isAssistantDivider(" /clear", false))
        assertFalse(isAssistantDivider("/new", true))
        assertFalse(isAssistantDivider("/clear the list", false))
    }

    @Test fun scopeFiltersApplyBeforeServerHitLimitAndEmptyArchiveKeepsLegacyQuery() = runBlocking {
        MockWebServer().use { server ->
            server.start()
            val client = OwnwardClient(server.url("/").toString(), "tok")
            val state = ChatInboxState(client)
            val cases = listOf(
                ChatSearch("atlas", ChatScope.ALL) to "/api/search?q=atlas&limit=100&history=1",
                ChatSearch("atlas", ChatScope.ASSISTANT) to "/api/search?q=atlas&limit=100&history=1&scope=assistant",
                ChatSearch("atlas", ChatScope.ROLE) to "/api/search?q=atlas&limit=100&history=1&scope=roles",
                ChatSearch("atlas", ChatScope.ARCHIVED) to "/api/search?q=atlas&limit=100&history=1&scope=archived",
                ChatSearch("", ChatScope.ARCHIVED) to "/api/search?q=&limit=100&history=1",
            )
            for ((key, path) in cases) {
                server.enqueue(MockResponse().setBody("""{"hits":[{"taskId":"as:1","title":"title"}]}"""))
                assertNotEquals(key, state.results?.first)
                state.search(key)
                assertEquals(path, server.takeRequest().path)
                assertEquals(key, state.results?.first)
            }
            client.close()
        }
    }

    @Test fun shortPreviewCleansMarkdownAndShowsLocalContextWhileSearching() {
        val state = topic.copy(messages = topic.messages + AssistantMsg(
            id = "a2", role = "assistant", replyTo = "u1", ts = "2026-12-02T01:04:00Z",
            text = "### **确认** `Atlas` 状态",
        ))
        assertEquals("确认 Atlas 状态", chatRows(state, emptyList()).first().preview)
        assertTrue(chatRows(state, emptyList(), query = "核对").single().preview.contains("核对设备"))
        val hits = listOf(SearchHit("as:u1", snippet = "**核对** `Atlas`"))
        assertEquals("核对 Atlas", chatRows(state, emptyList(), query = "核对", hits = hits).single().preview)
    }

    @Test fun threadAndHistoryPathsAreOptInAndUseEncodedKeys() = runBlocking {
        MockWebServer().use { server ->
            server.start()
            val client = OwnwardClient(server.url("/").toString(), "tok")
            repeat(5) { server.enqueue(MockResponse().setBody("{}")) }
            client.assistant()
            client.assistant("")
            client.assistant("a+b&c#2")
            client.searchSessions("", 100, history = true)
            client.searchSessions("a b")
            assertEquals("/api/assistant", server.takeRequest().path)
            assertEquals("/api/assistant", server.takeRequest().path)
            assertEquals("/api/assistant?threadId=a%2Bb%26c%232", server.takeRequest().path)
            assertEquals("/api/search?q=&limit=100&history=1", server.takeRequest().path)
            assertEquals("/api/search?q=a+b&limit=30", server.takeRequest().path)
            client.close()
        }
    }
}
