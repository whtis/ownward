package ai.ownward.app.ui

import ai.ownward.app.data.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class BatchManagementTest {
    private fun row(item: WorkItem) = ChatRow(item.id, "title", "sender", "private search result", 0, false,
        unread = true, item = item, canArchive = true)

    @Test fun batchSkipsPendingHiddenSiblingsChildrenThreadsAndArchivedRows() {
        val done = WorkItem("ok", acts = listOf("seen"))
        val selected = listOf(done, done.copy(id = "pending", pending = 1), done.copy(id = "failed", failed = true),
            done.copy(id = "running", column = "running"), done.copy(id = "approval"),
            WorkItem("parent"), WorkItem("child", collaboration = WorkCollaboration("parent")),
            WorkItem("long", kind = "thread"), WorkItem("main", kind = "role-main"), WorkItem("same"))
        val pool = selected + listOf(
            WorkItem("hidden", pending = 1, collaboration = WorkCollaboration("parent")),
            WorkItem("same#2", column = "running", links = WorkLinks(sessionId = "same")),
            done.copy(id = "unselected"),
        )
        val batch = chatBatch(pool, selected.map(::row) + row(done.copy(id = "old")).copy(archived = true), listOf("approval"))
        assertEquals(listOf("ok"), batch.archiveIds)
        assertEquals(listOf("ok"), batch.readIds)
    }

    @Test fun batchReadSkipsAutomatedUnlessManuallyMarkedUnread() {
        val auto = WorkItem("auto", automated = true, acts = listOf("seen"))
        val manual = auto.copy(id = "manual", manualUnread = true)
        val items = listOf(auto, manual)
        assertEquals(listOf("manual"), chatBatch(items, items.map(::row), emptyList()).readIds)
    }

    @Test fun consultDraftLimitsVisibleSummariesAndNeverCopiesSearchText() {
        val first = row(WorkItem("a", conclusion = "A".repeat(401), who = WorkWho(project = "project")))
        val second = row(WorkItem("b", reason = "one\ntwo"))
        assertNull(chatConsultDraft(listOf(first)))
        assertNull(chatConsultDraft(listOf(first, second.copy(archived = true))))
        val text = chatConsultDraft(listOf(first, second))!!
        assertFalse(text.contains("private search result"))
        val data = text.lines().drop(1).map { Json.parseToJsonElement(it).jsonArray }
        assertEquals(listOf("a", "b"), data.map { it[0].jsonPrimitive.content })
        assertEquals("project", data.first()[1].jsonPrimitive.content)
        assertEquals("A".repeat(400), data.first().last().jsonPrimitive.content)
        assertEquals("one two", data.last().last().jsonPrimitive.content)
        assertNull(chatConsultDraft(List(50) { first.copy(id = "item-$it") }))
    }

    @Test fun selectedShareContainsOnlyMaskedSelection() {
        val a = ShareLine("a", false, "background link https://example.test/#code=xxyyzz")
        val b = ShareLine("b", false, "secret note preview xxyyzz")
        val draft = shareDraft(listOf(a,b), b, "preview xxyyzz")!!
        assertEquals(listOf(b.copy(text = "preview ••••")), draft.lines)
        assertNull(shareDraft(listOf(a,b), b.copy(text = "stale"), "text"))
        assertNull(shareDraft(listOf(a,b), b, "  "))
    }

    @Test fun archiveIsGuardedAndUndoUsesReceiptOnly() = runBlocking {
        MockWebServer().use { server ->
            server.start()
            val client = OwnwardClient(server.url("/").toString(), "token")
            server.enqueue(MockResponse().setBody("""{"ok":true,"ids":["as:q"],"syncedTaskIds":["t1"]}"""))
            server.enqueue(MockResponse().setBody("""{"ok":true,"ids":["as:q"]}"""))
            val receipt = client.archiveSelected(listOf("as:q", "skipped"))
            client.archiveSelected(receipt.ids, receipt)
            val request = server.takeRequest()
            assertEquals("/api/sessions/archive-batch", request.path)
            assertEquals("""{"ids":["as:q","skipped"],"skipActive":true}""", request.body.readUtf8())
            assertEquals("""{"ids":["as:q"],"restore":true,"threadIds":[],"taskIds":["t1"],"roomIds":[]}""", server.takeRequest().body.readUtf8())
            client.close()
        }
    }

    @Test fun oldServerMustNotFallbackToSingleArchive() = runBlocking {
        MockWebServer().use { server ->
            server.start()
            val client = OwnwardClient(server.url("/").toString(), "token")
            server.enqueue(MockResponse().setResponseCode(404))
            val failure = runCatching { client.archiveSelected(listOf("a")) }.exceptionOrNull()
            assertTrue(failure?.message.orEmpty().contains("升级"))
            assertEquals(1, server.requestCount)
            assertEquals("/api/sessions/archive-batch", server.takeRequest().path)
            assertEquals("""{"ids":["a"],"restore":true,"threadIds":[],"taskIds":[],"roomIds":[]}""",
                selectedArchiveBody(listOf("a"), SessionArchiveResult()).toString())
            client.close()
        }
    }

    @Test fun archivedSearchAndOptimisticLockForEveryOperation() = runBlocking {
        MockWebServer().use { server ->
            server.start()
            val client = OwnwardClient(server.url("/").toString(), "token")
            server.enqueue(MockResponse().setBody("""{"ok":true,"shares":[{"token":"a","stateTag":"a1","title":"Doc"},{"token":"b","stateTag":"b1","archived":true,"title":"Doc"}]}"""))
            val rows = client.shares().shares
            assertEquals("/api/shares?includeExpired=1&includeArchived=1", server.takeRequest().path)
            val visible = filterShares(rows, "doc", archived = true)
            assertEquals(listOf("b"), visible.map { it.token })
            assertEquals(listOf("a"), filterShares(rows).map { it.token })
            assertTrue(shareSelectionCurrent(visible, visible))
            assertFalse(shareSelectionCurrent(visible, rows))
            assertFalse(shareSelectionCurrent(visible, listOf(visible.first().copy(stateTag = "stale"))))
            assertFalse(shareSelectionCurrent(visible, List(201) { visible.first() }))
            for (action in listOf("archive", "restore", "delete")) {
                val item = if (action == "archive") rows.first() else rows.last()
                server.enqueue(MockResponse().setBody("""{"ok":true,"count":1,"tags":{"b":"b2"}}"""))
                val result = client.organizeShares(action, listOf(item))
                assertEquals("b2", result.tags["b"])
                val request = server.takeRequest()
                assertEquals("/api/shares/organize", request.path)
                assertEquals("""{"action":"$action","items":[{"id":"${item.token}","stateTag":"${item.stateTag}"}]}""", request.body.readUtf8())
            }
            client.close()
        }
    }
}
