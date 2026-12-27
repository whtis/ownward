package ai.ownward.app.data

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * 契约样例解码：读仓库根 test/contract/payloads/（隔离 daemon 上的原样响应，scripts/contract-snapshot.ts --update --payload 产出），
 * 用 App 里真在用的模型解，断言关键字段真的解出来、不是默认值。iOS 的 ProtocolTests 读同一份文件（SELF.md 规则 12）。
 * 服务端改了字段名 / 类型 → 重拍样例 → 这里红，比真机上「整份 AgentState 解码失败、页面空白」早发现。
 */
class PayloadDecodeTest {
    private val dir = File(System.getProperty("ownward.payloads") ?: "../../../test/contract/payloads").let {
        if (it.isDirectory) it else File("../../test/contract/payloads")
    }
    private fun text(name: String): String {
        val f = File(dir, "$name.json")
        assertTrue("缺样例 ${f.absolutePath}（bun scripts/contract-snapshot.ts --update --payload）", f.isFile)
        return f.readText()
    }
    private inline fun <reified T> decode(name: String): T = AppJson.decodeFromString(text(name))
    private fun sse(): JsonObject = AppJson.parseToJsonElement(text("sse")).jsonObject
    private inline fun <reified T> frame(event: String): T = AppJson.decodeFromJsonElement(sse()[event] ?: error("sse.json 缺 $event 帧"))

    @Test fun `state 带时区与 now`() {
        val s = decode<StateSnapshot>("state")
        assertEquals("claude", s.assistantEngine?.provider)
        assertEquals("Asia/Shanghai", s.timezone)
        assertTrue(s.now.startsWith("2026-11-04T"))
        assertTrue(s.pid > 0)
    }

    @Test fun `decisions：pending 与 decided 都有，自带 rememberLimit 与 policy why`() {
        val list = decode<List<Decision>>("decisions")
        val pending = list.single { it.state == "pending" && it.kind == "bash" }
        val question = list.single { it.state == "pending" && it.kind == "question" }
        val signoff = list.single { it.state == "pending" && it.kind == "signoff" }
        assertEquals("none", question.rememberLimit)
        assertEquals(listOf("拨打总数", "接通数"), question.subject.options?.map { it.label })
        assertEquals("action", signoff.origin)
        assertEquals("deliver:20261104-ctrt", signoff.actionId)
        assertEquals("other", signoff.gate)
        assertEquals("none", signoff.rememberLimit)
        assertEquals(false, signoff.risky)
        assertEquals(listOf("预发布并上线", "仅放预发布", "提交并开 PR", "暂不发布"), signoff.subject.options?.map { it.label })
        assertTrue(ai.ownward.app.ui.signoffOf(ai.ownward.app.ui.decisionToPerm(signoff)).summary.contains("摘要："))
        val decided = list.single { it.state == "decided" }
        assertEquals("none", pending.rememberLimit)
        assertEquals("推到受保护分支 master", pending.policy?.why)
        assertEquals("ask", pending.policy?.verdict)
        assertEquals("git push origin master", pending.subject.command)
        assertEquals("human", decided.outcome?.by)
        assertEquals("mobile", decided.outcome?.via)
        assertEquals("allow", decided.outcome?.choice)
        assertNotNull(decided.rememberLimit)
        val one = decode<Decision>("decision")
        assertEquals(pending.id, one.id)
        assertEquals("none", one.rememberLimit)
    }

    @Test fun forkAndAccountRestrictions() {
        val state = decode<AgentState>("dev_messages_fork")
        assertEquals("disabled", state.forkUnavailableReason)
        assertTrue(state.quotaUnavailable)
    }

    @Test fun workSnapshotsShareOrder() {
        val http = decode<WorkItemsPayload>("work_items")
        val sse = frame<WorkItemsPayload>("work")
        val order = WorkSnapshotOrder()
        val request = order.beginRequest()
        assertEquals(WorkSnapshotOrder.Result.APPLY, order.receive(sse))
        assertEquals(WorkSnapshotOrder.Result.IGNORE, order.receive(http, request))
        assertEquals(WorkSnapshotOrder.Result.CONFIRMED, order.receive(sse))
    }

    @Test fun `work items：column 与 who color，线程卡带 threadIndex`() {
        val p = decode<WorkItemsPayload>("work_items")
        assertEquals("daemon-fixture-a", p.instanceId)
        assertEquals(42L, p.revision)
        assertTrue(p.items.isNotEmpty())
        assertEquals(setOf("needs-you", "running", "done"), p.items.map { it.column }.toSet())
        val task = p.items.single { it.id == "20261104-ctrt" }
        assertEquals("running", task.column) // 父轮次已结束，但协作子事项仍在办。
        assertEquals(task.id, task.collaboration?.rootTaskId)
        assertEquals("#3a7bd5", task.who.color)
        assertTrue(task.lastAt > 0)
        assertEquals(2, p.items.single { it.id == "20261104-ctmq#2" }.links.threadIndex)
        assertTrue(p.items.any { it.kind == "pr" && it.column == "needs-you" })
        assertEquals(p.items.count { it.column == "done" }, p.columns.done)
        assertEquals(ai.ownward.app.ui.groupWorkItems(p.items).flatMap { it.items }.count { it.column == "running" }, p.columns.running)
    }

    @Test fun `一件事详情：任务卡与线程切片 fromOrd`() {
        val task = decode<WorkItemDetailLite>("work_items_id")
        assertEquals("exited", task.item?.status)
        assertEquals("契约快照预置回答", task.item?.final)
        assertEquals("20261104-ctrt", task.card?.id)
        assertEquals("#3a7bd5", task.card?.who?.color)
        val collab = task.collaboration
        assertNotNull(collab)
        assertEquals("20261104-ctrt", collab?.rootTaskId)
        assertEquals(2, collab?.nodes?.size)
        assertEquals("20261104-ctpl", collab?.nodes?.get(1)?.taskId)
        assertEquals("20261104-ctrt", collab?.nodes?.get(1)?.parentTaskId)
        assertEquals(1, collab?.nodes?.get(1)?.depth)
        assertEquals("running", collab?.nodes?.get(1)?.state)
        assertEquals(1, collab?.running)
        assertTrue((collab?.lastAt ?: 0L) > 0L)
        val thread = decode<WorkItemDetailLite>("work_items_thread")
        assertEquals(2, thread.thread?.index)
        assertEquals(2, thread.thread?.fromOrd)
        assertEquals("契约快照多问会话的第二问", thread.thread?.messages?.first()?.text)
    }

    @Test fun `会话 DTO 的 pending：审批带 decisionId policy rememberLimit，提问带 question options`() {
        val st = decode<AgentState>("dev_messages_pending")
        assertEquals("q-sample", st.messages[0].quoteId)
        assertEquals(MessageQuote("q-sample", "assistant", "通过测试"), st.messages[1].quote)
        val bash = st.pending.single { it.kind == "bash" }
        assertEquals("20261104-ctap:approval-request", bash.decisionId)
        assertEquals("推到受保护分支 master", bash.policy?.why)
        assertEquals("none", bash.rememberLimit)
        assertTrue(bash.atMs > 0)   // Runner 链的 at 是 ISO 串
        val q = st.pending.single { it.kind == "question" }
        assertEquals("空号率的分母用哪个？", q.question)
        assertEquals(listOf("拨打总数", "接通数"), q.options?.map { it.label })
        assertEquals("含未接通", q.options?.first()?.description)
        assertEquals("none", q.rememberLimit)
        assertEquals("20261104-ctap:approval-question", q.decisionId)
    }

    @Test fun `今日：actions`() {
        val actions = decode<List<Action>>("actions")
        assertEquals("20261104-ctrt", actions.single().ref.task_id)
        assertEquals("decide", actions.single().kind)
    }

    @Test fun `来源：通知流、飞书会话与消息`() {
        val feed = decode<List<FeedEntry>>("feed")
        assertEquals(listOf("macos"), feed.single { it.kind == "notify" }.channels)
        assertEquals("https://example.invalid/pr/1", feed.single { it.kind == "log" }.link)
        val chats = decode<List<LarkChat>>("lark_chats")
        assertTrue(chats.any { it.chat_id == "oc_p2p1" && it.mode == "p2p" && it.name == "张三" })
        assertTrue(chats.any { it.mode == "group" })
        val msgs = decode<List<LarkMessage>>("lark_messages")
        assertEquals(listOf("明天评审几点？", "评审改到下午两点"), msgs.map { it.text })
        assertTrue(msgs.all { ai.ownward.app.ui.larkTsMs(it.ts) > 0 })
    }

    @Test fun `归档摘要保留话题键、时间和末句`() {
        val hit = decode<SearchResponse>("assistant_history").hits.single()
        assertEquals("as:first", hit.taskId)
        assertEquals("周五的评审", hit.title)
        assertEquals("上午十点开始", hit.snippet)
        assertEquals(1793782804000L, hit.lastAt)
        assertTrue(hit.archived)
    }

    @Test fun `角色与主助手`() {
        val roles = decode<RolesResponse>("roles")
        assertTrue(roles.roles.any { it.id == "fixture" })
        val a = decode<AssistantState>("assistant")
        assertEquals(MessageQuote("fixture-1", "user", "预置的一问"), a.messages.single { it.id == "fixture-quote" }.quote)
        assertEquals("sonnet", a.replyEngine?.model)
        assertTrue(a.messages.any { it.role == "user" && it.text == "契约快照预置的一问" })
        assertTrue(a.messages.any { it.role == "assistant" })
        // 多角色编排阶段 1：mode / activity（样例里还没问过谁 = 空数组）、回话上的 mode=simple
        assertEquals("session", a.mode)
        assertEquals("Ownward", a.name)
        assertTrue(a.activity.isEmpty())
        assertEquals("simple", a.messages.single { it.id == "fixture-2" }.mode)
        // ask_user 卡：题、header、多选、推荐项、说明都解出来；没答过（answer 空）
        val card = a.messages.single { it.askUser != null }.askUser!!
        assertEquals("ask-contractfixture", card.id)
        assertEquals(listOf("q1", "q2"), card.questions.map { it.id })
        assertEquals("范围", card.questions[0].header)
        assertEquals(false, card.questions[0].multiSelect)
        assertEquals(true, card.questions[1].multiSelect)
        assertEquals(listOf("只改网页", "三端一起"), card.questions[0].options.map { it.label })
        assertEquals(listOf(true, false), card.questions[0].options.map { it.recommended })
        assertEquals("移动端不动", card.questions[0].options[0].description)
        assertEquals(null, card.answer)
        assertEquals(mapOf("q1" to listOf("只改网页"), "q2" to listOf("预发布")), ai.ownward.app.ui.askInitialPicks(card))
        // 没答、之后没人再说话 = 这一块「等你回答」
        val g = ai.ownward.app.ui.asThreads(a).single { it.key == "contract-ask-u1" }
        assertEquals("等你回答", ai.ownward.app.ui.asThreadState(g, a).label)
    }

    @Test fun `SSE 六种帧各一`() {
        assertEquals(setOf("state", "feed", "tasks", "inbox", "work", "decision"), sse().keys)
        assertEquals("Asia/Shanghai", frame<StateSnapshot>("state").timezone)
        frame<FeedEntry>("feed").let { assertEquals("lark", it.source); assertEquals(listOf("macos", "lark"), it.channels) }
        assertTrue(frame<List<WorkTask>>("tasks").any { it.id == "20261104-ctrt" && it.roleName == "fixture" })
        assertTrue(sse()["inbox"]!!.jsonObject["rev"]!!.jsonPrimitive.long > 0)
        val board = frame<WorkItemsPayload>("work")
        assertTrue(board.items.any { it.column == "needs-you" })
        assertEquals("daemon-fixture-a", board.instanceId)
        assertEquals(43L, board.revision)
        frame<Decision>("decision").let {
            assertEquals("pending", it.state)
            assertEquals("20261104-ctse:approval-sse", it.id)
            assertEquals("any", it.rememberLimit)
        }
        val rs = decode<RoleSessionsResponse>("role_sessions")
        assertTrue(rs.ok && rs.total == 3)
        assertTrue(rs.roles.any { it.activeTaskId == "20261104-ctpl" })
    }

    @Test fun `笔记与会话时间戳兼容浮点与整数 mtime`() {
        val fileFloat = AppJson.decodeFromString<VaultFileResponse>(
            """{"ok":true,"text":"完成研发工作\n","mtime":1796375571557.461}""",
        )
        assertTrue(fileFloat.ok)
        assertEquals("完成研发工作\n", fileFloat.text)
        assertEquals(1796375571557L, fileFloat.mtime)

        val fileInt = AppJson.decodeFromString<VaultFileResponse>(
            """{"ok":true,"text":"整数","mtime":1796375571557}""",
        )
        assertEquals(1796375571557L, fileInt.mtime)

        val fileNull = AppJson.decodeFromString<VaultFileResponse>(
            """{"ok":true,"text":"缺省","mtime":null}""",
        )
        assertEquals(0L, fileNull.mtime)

        val saveFloat = AppJson.decodeFromString<VaultSaveResponse>(
            """{"ok":true,"msg":"已保存","mtime":1796375571557.999}""",
        )
        assertEquals(1796375571557L, saveFloat.mtime)
        val saveInt = AppJson.decodeFromString<VaultSaveResponse>(
            """{"ok":false,"code":"VAULT_CONFLICT","msg":"冲突","mtime":1796375571558}""",
        )
        assertEquals(1796375571558L, saveInt.mtime)

        val search = AppJson.decodeFromString<VaultSearchResponse>(
            """{"ok":true,"total":2,"truncated":false,"hits":[
                {"path":"/v/goals.md","name":"goals","dir":"memory","mtime":1796375571557.461,"matches":[{"line":1,"text":"研发"}]},
                {"path":"/v/ok.md","name":"ok","dir":"","mtime":1796375571557,"matches":[]}
            ]}""",
        )
        assertEquals(listOf(1796375571557L, 1796375571557L), search.hits.map { it.mtime })

        val observed = AppJson.decodeFromString<List<ObservedSession>>(
            """[
                {"id":"p/1","cwd":"/repo","project":"repo","title":"a","mtime":1796375571557.461,"active":false},
                {"id":"p/2","cwd":"/repo","project":"repo","title":"b","mtime":1796375571557,"active":true}
            ]""",
        )
        assertEquals(listOf(1796375571557L, 1796375571557L), observed.map { it.mtime })

        val recent = AppJson.decodeFromString<RecentSession>(
            """{"id":"t1","lastAt":1796375571557.461}""",
        )
        assertEquals(1796375571557L, recent.lastAt)

        val work = AppJson.decodeFromString<WorkItem>(
            """{"id":"w1","lastAt":1796375571557.461}""",
        )
        assertEquals(1796375571557L, work.lastAt)

        val agent = AppJson.decodeFromString<AgentState>(
            """{"lastActivityAt":1796375571557.461}""",
        )
        assertEquals(1796375571557L, agent.lastActivityAt)

        val shift = AppJson.decodeFromString<ShiftRuntimeStateSpec>(
            """{"nextRunAtMs":1796375571557.461,"runningAtMs":null,"lastRunAtMs":1796375571558}""",
        )
        assertEquals(1796375571557L, shift.nextRunAtMs)
        assertEquals(null, shift.runningAtMs)
        assertEquals(1796375571558L, shift.lastRunAtMs)

        val unreadItem = AppJson.decodeFromString<WorkItem>(
            """{"id":"u1","column":"done","seen":false,"manualUnread":true,"unreadCount":4,"collaboration":{"rootTaskId":"u1","total":2,"running":0,"needsAttention":0,"reported":1,"ownColumn":"done","ownFailed":false,"ownSeen":true}}""",
        )
        assertEquals(true, unreadItem.manualUnread)
        assertEquals(4, unreadItem.unreadCount)
        assertEquals(true, unreadItem.collaboration?.ownSeen)
        val legacyItem = AppJson.decodeFromString<WorkItem>("""{"id":"l1","column":"done","seen":true}""")
        assertEquals(false, legacyItem.manualUnread)
        assertEquals(null, legacyItem.unreadCount)
    }
}
