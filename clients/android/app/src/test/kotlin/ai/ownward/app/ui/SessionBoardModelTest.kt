package ai.ownward.app.ui

import ai.ownward.app.data.*
import org.junit.Assert.*
import org.junit.Test

/** 与 web/src/today/board-model.test.ts 及 web/src/assistant/handoff.test.ts 共用的行为表。 */
class SessionBoardModelTest {
    private val group = WorkCollaboration("as:plan", total = 3, needsAttention = 2)
    private fun request(task: String, id: String) = Decision(id, taskId = task, sessionId = task, state = "pending", requestedAt = "2026-12-22T10:00:00Z")

    @Test fun crossDayAndParentDeduplication() {
        val items = listOf(
            WorkItem("as:plan", kind = "ask", column = "needs-you", collaboration = group.copy(ownColumn = "done")),
            WorkItem("ship", collaboration = group, column = "needs-you", pending = 1),
            WorkItem("device", collaboration = group, column = "needs-you", pending = 2),
            WorkItem("return", column = "running", lastAt = 1),
            WorkItem("offer"), WorkItem("bill", failed = true, aged = "failure"),
            WorkItem("buy", column = "running"), WorkItem("deliver", column = "running"),
            WorkItem("translated", seen = true),
        )
        val ds = listOf(request("device", "os"), request("ship", "approve"), request("translated", "check"),
            request("device", "model").copy(requestedAt = "2026-12-21T10:00:00Z"))
        val board = sessionBoard(items, ds)
        val rows = board.flatMap { it.rows }
        assertEquals(7, board.size)
        assertEquals(listOf(8, 3, 1, 1, 3, 0, 0), BoardFilter.entries.map { view -> rows.count { it.matches(view) } })
        assertEquals(4, rows.sumOf { it.waiting })
        assertEquals("as:plan", board.first().parent?.id)
        assertEquals(listOf("device", "ship"), board.first().rows.map { it.id })
        assertEquals(listOf("model", "os"), rows.first().requests.map { it.id })
        assertEquals(2, sessionBoard(items.take(2), listOf(request("as:plan", "other"))).single().rows.size)
    }

    @Test fun oldThreadsAndOutOfWindowApprovals() {
        fun thread(i: Int) = WorkItem("t#$i", kind = "thread", links = WorkLinks(sessionId = "t", threadIndex = i))
        val old = request("t", "approve")
        val list = sessionBoard(listOf(thread(2), thread(1)), listOf(old, request("missing", "confirm"), old, request("x", "expired").copy(state = "expired")))
        val rows = list.flatMap { it.rows }
        assertEquals(listOf("t#2", "missing"), rows.filter { it.waiting > 0 }.map { it.destination })
        assertEquals(2, rows.sumOf { it.waiting })
        val explicit = sessionBoard(listOf(thread(2), thread(1).copy(decisionIds = listOf("approve"))), listOf(old))
        assertEquals("t#1", explicit.first().rows.first().destination)
    }

    @Test fun sharedRunnerNullIsNotLegacy() {
        val current = WorkItem("as:current", kind = "ask", links = WorkLinks(sessionId = "shared"), column = "running")
        val unknown = AppJson.decodeFromString<Decision>("""{"id":"old","state":"pending","sessionId":"shared","workItemId":null}""")
        val legacy = AppJson.decodeFromString<Decision>("""{"id":"old","state":"pending","sessionId":"shared"}""")
        val board = sessionBoard(listOf(current), listOf(unknown))
        assertEquals(2, board.size)
        assertNull(board.first().rows.single().destination)
        assertEquals(BoardFilter.RUNNING, board.last().rows.single().state)
        assertEquals("as:current", sessionBoard(listOf(current), listOf(legacy)).single().id)
        val mapped = legacy.copy(workItemId = "as:elsewhere")
        val other = sessionBoard(listOf(current), listOf(mapped, mapped.copy(id = "next")))
        assertEquals("as:elsewhere", other.first().rows.single().destination)
        assertEquals(2, other.first().rows.single().requests.size)
    }

    @Test fun pinFallbackAndHiddenWork() {
        val board = sessionBoard(listOf(
            WorkItem("read", seen = true),
            WorkItem("issue", seen = true, nodes = listOf(WorkNode(state = "failed"))),
            WorkItem("routine", automated = true), WorkItem("blocked", automated = true, pending = 2),
            WorkItem("pr:12", kind = "pr"), WorkItem("ongoing", column = "running"),
        ), emptyList(), listOf(PinnedSession(ref = "pin", pinnedAt = 10), PinnedSession(ref = "ongoing", pinnedAt = 9)))
        val rows = board.flatMap { it.rows }
        assertEquals(listOf("blocked", "issue", "ongoing", "pin"), rows.filter { it.matches(BoardFilter.ACTIVE) }.map { it.id })
        assertEquals(2, rows.count { it.matches(BoardFilter.PINNED) })
        assertEquals(0L, rows.single { it.id == "pin" }.at)
        assertEquals("read", rows.single { it.matches(BoardFilter.READ) }.id)
    }

    @Test fun pinSelectsTheWaitingTurnBeforeNewerReadTurn() {
        val items = listOf(
            WorkItem("t#1", kind = "thread", links = WorkLinks(sessionId = "t", threadIndex = 1), column = "needs-you", pending = 1),
            WorkItem("t#2", kind = "thread", links = WorkLinks(sessionId = "t", threadIndex = 2), seen = true, lastAt = 999),
        )
        val rows = sessionBoard(items, emptyList(), listOf(PinnedSession(ref = "t"))).flatMap { it.rows }
        assertEquals("t#1", rows.single { it.pinned }.destination)
    }

    @Test fun crossDayUsesServerCalendarAndRequestsNeverAutoMarkSeen() {
        val now = java.time.Instant.parse("2026-12-25T16:05:00Z").toEpochMilli()
        val running = WorkItem("running", startedAt = "2026-12-25T15:55:00Z", lastAt = now, column = "running")
        val row = sessionBoard(listOf(running), emptyList()).single().rows.single()
        assertTrue(row.carriedOver(now, "Asia/Shanghai"))
        assertFalse(row.carriedOver(now, "UTC"))
        assertFalse(canAutoMarkSeen(WorkItem("pending", pending = 1)))
        assertFalse(canAutoMarkSeen(WorkItem("failed", nodes = listOf(WorkNode(state = "failed")))))
        assertTrue(canAutoMarkSeen(WorkItem("ordinary")))
    }

    @Test fun originalThreadLinkRequiresServerBinding() {
        val linked = AppJson.decodeFromString<WorkItemDetailLite>("""{"assistantThread":{"threadId":"u1","id":"as:u1"}}""")
        assertEquals("u1", linked.assistantThread?.threadId)
        assertNull(AppJson.decodeFromString<WorkItemDetailLite>("{}").assistantThread)
        val answer = assistantAnswerBody("yes", "m1", "ask", emptyList(), threadId = "u1")
        assertEquals("\"u1\"", answer["threadId"].toString())
        assertTrue("newThread" !in answer)
    }

    @Test fun singleDispatchIsBoundToCurrentActionAndAllTurns() {
        val user = AssistantMsg(id = "u1", role = "user", text = "start")
        val answer = AssistantMsg(id = "a1", role = "assistant", replyTo = "u1", dispatch = AssistantDispatch("task"))
        val base = AssistantState(messages = listOf(user, answer))
        fun target(state: AssistantState, id: String? = "u1") = singleHandoffTarget(asThreads(state).first(), state, id)
        assertEquals("task", target(base))
        val quoted = user.copy(quote = MessageQuote("prior", "assistant", "已有派发"))
        assertNull(target(base.copy(messages = listOf(quoted, answer))))
        assertNull(target(base, null))
        assertNull(target(base, "other"))
        assertNull(target(base.copy(busy = listOf("u1"))))
        assertEquals("task", target(base.copy(busy = listOf("other"))))
        assertNull(target(base.copy(control = AssistantTurnControl(queued = listOf(AssistantQueuedTurn(messageId = "u1"))))))
        assertNull(target(base.copy(messages = base.messages + answer.copy(id = "err", error = true))))
        assertNull(target(base.copy(messages = base.messages + answer.copy(id = "ask", ask = AssistantAsk()))))
        assertEquals("task", target(base.copy(messages = listOf(user, answer.copy(resolves = "pick"))), "pick"))
        val turn = user.copy(id = "u2", threadId = "u1")
        val next = answer.copy(id = "a2", replyTo = "u2")
        val same = base.copy(messages = base.messages + listOf(turn, next))
        assertNull(target(same))
        assertEquals("task", target(same, "u2"))
        assertNull(target(same.copy(messages = base.messages + listOf(turn, next.copy(dispatch = AssistantDispatch("other")))), "u2"))
        val proposal = answer.copy(dispatch = null, roleProposal = AssistantRoleProposalLite("p", status = "dispatched", taskId = "new"))
        assertEquals("new", target(base.copy(messages = listOf(user, proposal)), "p"))
        assertNull(target(base.copy(messages = base.messages + proposal), "p"))
    }
}
