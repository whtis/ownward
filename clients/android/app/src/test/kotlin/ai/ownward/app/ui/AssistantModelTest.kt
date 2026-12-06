package ai.ownward.app.ui

import ai.ownward.app.data.AppJson
import ai.ownward.app.data.AskUserAnswer
import ai.ownward.app.data.AskUserAnswers
import ai.ownward.app.data.AskUserOption
import ai.ownward.app.data.AskUserPick
import ai.ownward.app.data.AskUserQuestion
import ai.ownward.app.data.AssistantActivity
import ai.ownward.app.data.AssistantAskUser
import ai.ownward.app.data.AssistantAsk
import ai.ownward.app.data.AssistantAskOption
import ai.ownward.app.data.AssistantDispatch
import ai.ownward.app.data.AssistantMsg
import ai.ownward.app.data.AssistantReport
import ai.ownward.app.data.AssistantState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// 共享预期表：与 web/src/assistant/model.test.ts 一一对应（同一份夹具、同一组期望；iOS AssistantModelTests 同表）。
private const val H = 3_600_000L
private val NOW = java.time.Instant.parse("2026-11-04T12:00:00Z").toEpochMilli()
private fun iso(ms: Long) = java.time.Instant.ofEpochMilli(ms).toString().let { if (it.length == 20) it.dropLast(1) + ".000Z" else it }
private fun m(id: String, role: String, ts: Long, replyTo: String? = null, threadId: String? = null, dispatch: AssistantDispatch? = null, ask: AssistantAsk? = null,
              reportFor: String? = null, report: AssistantReport? = null, error: Boolean = false, askUser: AssistantAskUser? = null, answers: AskUserAnswers? = null, text: String = id) =
    AssistantMsg(id = id, role = role, text = text, ts = iso(ts), replyTo = replyTo, threadId = threadId, dispatch = dispatch, ask = ask, reportFor = reportFor, report = report, error = error, askUser = askUser, answers = answers)

private val ST = AssistantState(
    busy = listOf("u3"), orphans = listOf("u5"), resolvedAsks = emptyList(),
    messages = listOf(
        m("u1", "user", NOW - (1.5 * H).toLong()), m("a1", "assistant", NOW - (1.4 * H).toLong(), replyTo = "u1", dispatch = AssistantDispatch("run1", roleName = "ERP", mode = "new")),
        m("u2", "user", NOW - 2 * H), m("a2", "assistant", NOW - 2 * H + 60_000, replyTo = "u2"),
        m("u3", "user", NOW - (0.1 * H).toLong()),
        m("u4", "user", NOW - (0.5 * H).toLong()), m("a4", "assistant", NOW - (0.5 * H).toLong() + 1000, replyTo = "u4", ask = AssistantAsk(listOf(AssistantAskOption("erp", "ERP")), "改日报编号")),
        m("u5", "user", NOW - 3 * H),
        m("a6", "assistant", NOW - 4 * H, replyTo = "gone", dispatch = AssistantDispatch("t6", mode = "new")),
        m("r6", "assistant", NOW - (0.2 * H).toLong(), replyTo = "gone", reportFor = "a6", report = AssistantReport("t6", outcome = "done")),
    ),
)

class AssistantModelTest {
    @Test fun `一问一块：回复按 replyTo 收进那一问；问题不在窗口里的单独成块；按最近动静排`() {
        val th = asThreads(ST)
        assertEquals(listOf("u5", "u2", "u1", "u4", "gone", "u3"), th.map { it.key })
        assertEquals(listOf("a1"), th.first { it.key == "u1" }.items.map { it.id })
        val gone = th.first { it.key == "gone" }
        assertNull(gone.user)
        assertEquals(listOf("a6", "r6"), gone.items.map { it.id })
        assertEquals(iso(NOW - (0.2 * H).toLong()), gone.lastTs)
        assertEquals(emptyList<AsThread>(), asThreads(null))
    }

    @Test fun `每块的状态：正在安排 大于 没处理完 大于 等你选角色 大于 派出去等批准 大于 在跑 大于 结论`() {
        val by = asThreads(ST).associate { g -> g.key to asThreadState(g, ST) { id -> if (id == "run1") "running" else "" }.let { "${it.key}:${it.label}" } }
        assertEquals(mapOf("u3" to "run:正在安排", "u5" to "bad:没处理完", "u4" to "ask:等你选角色", "u1" to "run:在跑", "u2" to "done:已回复", "gone" to "done:有结论"), by)
        val g1 = asThreads(ST).first { it.key == "u1" }
        assertEquals(AsState("ask", "等你处理"), asThreadState(g1, ST) { "pending" })
        // 选过角色的卡不再算等你
        val g4 = asThreads(ST).first { it.key == "u4" }
        assertEquals("done", asThreadState(g4, ST.copy(resolvedAsks = listOf("a4"))).key)
        // 结论不是 done：照 outcome 说
        val bad = AsThread("x", null, listOf(m("d", "assistant", NOW, dispatch = AssistantDispatch("t", mode = "new")), m("r", "assistant", NOW, reportFor = "d", report = AssistantReport("t", outcome = "interrupted"))), "")
        assertEquals(AsState("bad", "被停掉了"), asThreadState(bad, ST))
        assertEquals(AsState("bad", "出错了"), asThreadState(bad.copy(items = listOf(m("e", "assistant", NOW, error = true))), ST))
    }

    @Test fun `新结论、状态条计数与筛选`() {
        val th = asThreads(ST)
        val seen = iso(NOW - H)
        assertEquals(listOf("gone"), th.filter { asIsNew(it, seen) }.map { it.key })
        assertFalse(th.any { asIsNew(it, "") })   // 从没打开过：不标新
        assertEquals(AsCounts(6, 2, 1, 1), asCounts(th, ST, seen))
        assertEquals(listOf("u1", "u3"), asFiltered(th, ST, "run", seen).map { it.key })
        assertEquals(listOf("gone"), asFiltered(th, ST, "new", seen).map { it.key })
        assertEquals(6, asFiltered(th, ST, "all", seen).size)
    }

    @Test fun `结论折叠：只露第一段；ask 卡 id 到块 key`() {
        assertEquals(ReportFold("第一段", true), reportFold("第一段\n\n第二段"))
        assertEquals(ReportFold("只有一段", false), reportFold("只有一段"))
        assertEquals(401, reportFold("x".repeat(500)).short.length)
        assertEquals("u4", askKeyOf("as:u4"))
        assertEquals("", askKeyOf("20261104-abcd"))
    }

    @Test fun `GET api assistant 的形状能解（字段可缺）`() {
        val st = AppJson.decodeFromString<AssistantState>("""{"messages":[{"id":"u","role":"user","text":"改一下","ts":"2026-11-04T12:00:00.000Z","cid":"x"},
            {"id":"a","role":"assistant","text":"拿不准","ts":"2026-11-04T12:00:01.000Z","replyTo":"u","ask":{"instruction":"改","options":[{"roleId":"erp","name":"ERP","why":"像"}]}}],
            "busy":[],"orphans":["u"],"resolvedAsks":[]}""")
        assertEquals("erp", st.messages[1].ask!!.options[0].roleId)
        assertEquals(AsState("bad", "没处理完"), asThreadState(asThreads(st)[0], st))
    }

    @Test fun `主助手三个 POST 的 body（与 src workbench ts 逐字对齐）`() {
        val engine = ai.ownward.app.data.ActiveEngineSpec("codex", "m1", "high")
        assertEquals(
            """{"text":"x","threadId":"card","engine":{"provider":"codex","model":"m1","effort":"high"}}""",
            assistantSendBody("x", threadId = "card", engine = engine).toString(),
        )
        assertEquals("""{"text":"改日报"}""", assistantSendBody("改日报").toString())
        assertEquals("""{"text":"改日报","clientMutationId":"m-1"}""", assistantSendBody("改日报", "m-1").toString())
        assertEquals("""{"text":"截短版","clientMutationId":"m-2","resendOf":"u1"}""", assistantSendBody("截短版", "m-2", "u1").toString())
        assertEquals("""{"text":"可以开始改","clientMutationId":"m-3","threadId":"m1"}""", assistantSendBody("可以开始改", "m-3", threadId = "m1").toString())
        assertEquals("""{"roleId":"erp","text":"改日报"}""", assistantDispatchRoleBody("erp", "改日报").toString())
        assertEquals("""{"askId":"a4","roleId":"erp"}""", assistantChooseBody("a4", "erp").toString())
    }

    // ---- 多角色编排阶段 1：「了解情况」（web model.test.ts 的 ACT 夹具 + 挂哪块、时间窗、状态字、计时文字） ----

    @Test fun `了解情况挂哪块：replyTo = 块 key；空串和对不上的进其他了解情况；都按 startedAt 正序`() {
        val r = activityByThread(ST.copy(activity = ACT), NOW)
        assertEquals(mapOf("u1" to listOf("ERP", "ERP2", "late"), "gone" to listOf("old")), r.byThread.mapValues { e -> e.value.map { it.id } })
        assertEquals(listOf("gone2", "orphan"), r.other.map { it.id })
        // 和 busy 无关：那句忙完了（busy 清空），replyTo 空的照样在「其他」里，不会消失
        assertEquals(listOf("gone2", "orphan"), activityByThread(ST.copy(busy = emptyList(), activity = ACT), NOW).other.map { it.id })
        assertEquals(0, activityByThread(ST.copy(busy = listOf("u4", "u3"), activity = listOf(act("x", "", 0, state = "running"))), NOW).byThread.size)
        // 老 daemon：没有 activity 字段 / 不是数组 → 空（解码宽松，整份状态不因它失败）
        for (st in listOf(ST, null, AppJson.decodeFromString<AssistantState>("""{"messages":[],"activity":"x"}"""))) {
            val x = activityByThread(st, NOW)
            assertEquals(listOf(0, 0), listOf(x.byThread.size, x.other.size))
        }
        assertEquals(1, AppJson.decodeFromString<AssistantState>("""{"messages":[],"activity":[{"id":"a","roleId":"erp","roleName":"ERP","question":"q","state":"running","startedAt":"2026-11-04T12:00:00.000Z","replyTo":""},7]}""").activity.size)
    }

    @Test fun `其他了解情况限时间窗（2 小时）：在跑的都收；已结束的按 lateAt 或 endedAt 或 startedAt 算；按块挂上的不受影响`() {
        assertEquals(2 * H, OTHER_WINDOW_MS)
        val list = listOf(
            act("fresh", "", -100, state = "answered", endedAt = iso(NOW - (1.5 * H).toLong())),
            act("edge", "nope", -200, state = "failed", endedAt = iso(NOW - 2 * H)),
            act("stale", "", -200, state = "answered", endedAt = iso(NOW - 2 * H - 60_000)),
            act("staleStart", "nope", -180, state = "timeout"),
            act("lateDone", "", -300, state = "timeout", late = true, outcome = "done", endedAt = iso(NOW - 4 * H), lateAt = iso(NOW - 3 * H)),
            act("lateFresh", "", -240, state = "timeout", late = true, outcome = "done", endedAt = iso(NOW - (3.9 * H).toLong()), lateAt = iso(NOW - (1.9 * H).toLong())),
            act("longRun", "", -600, state = "running"),
            act("oldThread", "u1", -600, state = "answered", endedAt = iso(NOW - 9 * H)),
        )
        val r = activityByThread(ST.copy(activity = list), NOW)
        assertEquals(listOf("longRun", "lateFresh", "edge", "fresh"), r.other.map { it.id })
        assertEquals(listOf("oldThread"), r.byThread["u1"]?.map { it.id })
        assertEquals(listOf("longRun"), activityByThread(ST.copy(activity = list), NOW + 3 * H).other.map { it.id })
    }

    @Test fun `状态字：失败 没等到是 bad，超时不用暖色；超时后迟到的按 outcome 分`() {
        val table = listOf(
            a(state = "running") to ("run" to "正在问"),
            a(state = "answered") to ("done" to "已答"),
            a(state = "answered", late = true) to ("done" to "超时后已答"),
            a(state = "answered", late = true, outcome = "done") to ("done" to "超时后已答"),
            a(state = "timeout") to ("done" to "超时，答复会稍后送到"),
            a(state = "timeout", late = true, outcome = "done") to ("done" to "超时后已答"),
            a(state = "timeout", late = true, outcome = "failed") to ("bad" to "没等到"),
            a(state = "timeout", late = true, outcome = "interrupted") to ("bad" to "没等到"),
            a(state = "timeout", late = true) to ("bad" to "没等到"),
            a(state = "failed") to ("bad" to "失败"),
            a(state = "failed", late = true, outcome = "failed") to ("bad" to "失败"),
        )
        for ((x, want) in table) assertEquals(ConsultStatus(want.first, want.second), consultStatus(x))
        val md = listOf(
            a(state = "answered") to true, a(state = "timeout", late = true, outcome = "done") to true, a(state = "timeout", late = true, outcome = "failed") to true,
            a(state = "timeout") to false, a(state = "failed") to false, a(state = "running") to false,
        )
        for ((x, yes) in md) assertEquals(yes, consultAnswerIsMd(x))
        assertEquals(ConsultTally(bad = 2, timeout = 1), consultTally(listOf(a(state = "failed"), a(state = "timeout", late = true, outcome = "failed"), a(state = "timeout"), a(state = "timeout", late = true, outcome = "done"), a(state = "answered"))))
    }

    @Test fun `计时：running 用 now - startedAt；结束的用 endedAt - startedAt；解析不出给 0`() {
        val s = iso(NOW)
        assertEquals(80_000L, consultElapsed(a(state = "running", startedAt = s), NOW + 80_000))
        assertEquals(5000L, consultElapsed(a(state = "answered", startedAt = s, endedAt = iso(NOW + 5000)), NOW + 999_999))
        assertEquals(0L, consultElapsed(a(state = "failed", startedAt = s), NOW))
        assertEquals(0L, consultElapsed(a(state = "running", startedAt = "坏"), NOW))
        assertEquals(0L, consultElapsed(a(state = "running", startedAt = iso(NOW + 5000)), NOW))   // 时钟漂移：不出负数
        val table = listOf(0L to "0 秒", 59_999L to "59 秒", 60_000L to "1 分 0 秒", 80_000L to "1 分 20 秒", 3_599_000L to "59 分 59 秒", 3_600_000L to "1 小时 0 分", 3_900_000L to "1 小时 5 分")
        for ((ms, text) in table) assertEquals(text, elapsedText(ms))
    }

    @Test fun `问题前一子句、角色名去重、输入框上方正在问`() {
        assertEquals("客户 A 的合同到哪一步了", questionHead("客户 A 的合同到哪一步了，顺便看下回款"))
        assertEquals("web-portal 的登录页谁在改", questionHead("web-portal 的登录页谁在改?还有别的吗"))
        assertEquals("问 ERP：合同状态", questionHead("问 ERP：合同状态"))   // 冒号不切
        assertEquals("，开头就是标点", questionHead("，开头就是标点"))
        assertEquals(listOf("ERP", "web-portal", "x"), consultRoles(listOf(a(roleName = "ERP", roleId = "erp"), a(roleName = "web-portal", roleId = "w"), a(roleName = "ERP", roleId = "erp"), a(roleName = "", roleId = "x"))))
        val run = listOf(act("B", "u1", 5, state = "running"), act("A", "u1", 0, state = "running"), act("C", "u1", 1, state = "answered"))
        assertEquals(listOf("A", "B"), runningRoles(AssistantState(activity = run)))   // 先问的在前
        assertEquals(emptyList<String>(), runningRoles(AssistantState()))
    }

    // ---- ask_user 卡还在不在等你（src/work-items.ts askWaiting 同口径） ----
    @Test fun `没答、之后也没再说话 = 等你回答；卡上提交过、或之后直接打字回了 = 不再等`() {
        val card = AssistantAskUser("ask-1", listOf(AskUserQuestion("q1", "范围？", options = listOf(AskUserOption("a", "x"), AskUserOption("b", "y")))), modelInput = true)
        fun st(extra: List<ai.ownward.app.data.AssistantMsg> = emptyList()) = AssistantState(messages = listOf(m("u7", "user", NOW - H), m("a7", "assistant", NOW - H + 5000, replyTo = "u7", askUser = card)) + extra)
        assertTrue(askWaiting(st().messages[1], st().messages))
        assertEquals(AsState("ask", "等你回答"), asThreadState(asThreads(st()).first { it.key == "u7" }, st()))
        val typed = st(listOf(m("u8", "user", NOW - (0.5 * H).toLong())))
        assertFalse(askWaiting(typed.messages[1], typed.messages))
        val answered = AssistantState(messages = st().messages.map { x -> if (x.askUser != null) x.copy(askUser = card.copy(answer = AskUserAnswer("u8", iso(NOW), emptyList()))) else x })
        assertEquals(AsState("done", "已回复"), asThreadState(asThreads(answered).first { it.key == "u7" }, answered))
        val otherCardMsg = st(listOf(m("u-other", "user", NOW - (0.5 * H).toLong(), threadId = "u1")))
        assertTrue(askWaiting(otherCardMsg.messages[1], otherCardMsg.messages))
        assertFalse(askWaiting(m("a0", "assistant", NOW), emptyList()))
    }

    // ---- 一件事一张卡（与 web/src/assistant/model.test.ts MULTI 共享表对齐） ----
    @Test fun `多事并行续聊归并：显式 threadId、answers_askId、follow_task 同 taskId 全部归入原卡片根，子轮了解情况挂回根卡`() {
        val askCard = AssistantAskUser("ask-src", listOf(AskUserQuestion("q1", "来源？", options = listOf(AskUserOption("本地库", "x"), AskUserOption("远端库", "y")))), modelInput = true)
        val multi = AssistantState(
            messages = listOf(
                m("m1", "user", NOW - 3 * H, text = "手头事项放侧边栏加二级分类更丝滑？"),
                m("a1", "assistant", NOW - (2.9 * H).toLong(), replyTo = "m1", text = "轻量二级折叠方案，对味说一声就改"),
                m("m2", "user", NOW - (2.5 * H).toLong(), text = "绘制新版图标"),
                m("a2", "assistant", NOW - (2.4 * H).toLong(), replyTo = "m2", dispatch = AssistantDispatch("t-icon", roleName = "ownward Owner", mode = "new")),
                m("r2", "assistant", NOW - (1.5 * H).toLong(), replyTo = "m2", reportFor = "a2", report = AssistantReport("t-icon", outcome = "done")),
                m("m3", "user", NOW - 2 * H, text = "群消息问答页"),
                m("a3", "assistant", NOW - (1.9 * H).toLong(), replyTo = "m3", askUser = askCard, text = "请选择来源"),
                m("m3-ans", "user", NOW - (1.8 * H).toLong(), text = "我的选择：本地库", answers = AskUserAnswers("ask-src", listOf(AskUserPick("q1", listOf("本地库"))))),
                m("a3-go", "assistant", NOW - (1.7 * H).toLong(), replyTo = "m3-ans", dispatch = AssistantDispatch("t-src", roleName = "工具链", mode = "new")),
                m("m1-go", "user", NOW - (0.8 * H).toLong(), threadId = "m1", text = "可以开始改"),
                m("a1-go", "assistant", NOW - (0.7 * H).toLong(), replyTo = "m1-go", threadId = "m1", dispatch = AssistantDispatch("t-fold", roleName = "ownward Owner", mode = "new")),
                m("m2-pick", "user", NOW - (0.4 * H).toLong(), text = "选方案 A 落四端"),
                m("a2-pick", "assistant", NOW - (0.3 * H).toLong(), replyTo = "m2-pick", dispatch = AssistantDispatch("t-icon", roleName = "ownward Owner", mode = "follow")),
            ),
            activity = listOf(act("cons-sub", "m1-go", -45, state = "answered")),
        )
        val th = asThreads(multi)
        assertEquals(listOf("m3", "m1", "m2"), th.map { it.key })
        val g1 = th.first { it.key == "m1" }
        assertEquals("手头事项放侧边栏加二级分类更丝滑？", g1.user?.text)
        assertEquals(listOf("m1", "m1-go"), g1.turns.map { it.key })
        assertEquals(listOf("a1", "a1-go"), g1.items.map { it.id })
        assertEquals(AsState("run", "在跑"), asThreadState(g1, multi) { if (it == "t-fold") "running" else "" })
        assertEquals(listOf("m2", "m2-pick"), th.first { it.key == "m2" }.turns.map { it.key })
        assertEquals(listOf("m3", "m3-ans"), th.first { it.key == "m3" }.turns.map { it.key })
        assertEquals(listOf("cons-sub"), activityByThread(multi, NOW).byThread["m1"]?.map { it.id })
    }

    @Test fun `方案 B 分组排序与摘要：待拍板异常进行中未读结论优先，已收口独立分组`() {
        val th = asThreads(ST)
        val unarchived = splitBentoThreads(th, ST, { if (it == "run1") "running" else "" }, setOf("t6"))
        assertEquals(listOf("u4", "u5", "u3", "u1", "gone", "u2"), unarchived.active.map { it.key })
        assertEquals(emptyList<String>(), unarchived.settled.map { it.key })
        val stArch = ST.copy(archivedThreads = mapOf("u2" to iso(NOW), "gone" to iso(NOW)))
        val split = splitBentoThreads(th, stArch, { if (it == "run1") "running" else "" }, setOf("t6"))
        assertEquals(listOf("u4", "u5", "u3", "u1"), split.active.map { it.key })
        assertEquals(listOf("gone", "u2"), split.settled.map { it.key })
        assertEquals(AsHeroCounts(6, 1, 2, 1), asHeroCounts(th, ST, { if (it == "run1") "running" else "" }, setOf("t6")))
        val g1 = th.first { it.key == "u1" }
        assertEquals("ERP", threadPrimaryRole(g1)?.first)
        assertEquals(listOf("run1"), threadTaskIds(g1))
        val g4 = th.first { it.key == "u4" }
        assertEquals("改日报编号", threadSummaryText(g4))
    }

    @Test fun `Shift 定时异常卡：解码 shift 元数据、按 bad 置顶且可取原执行会话 ID`() {
        val raw = """{"messages":[{"id":"sh-err-1","role":"assistant","text":"⚠️ 定时异常 · 记忆整理员（工作）\nCLI 连接超时","ts":"2026-11-04T11:54:00.000Z","error":true,"shift":{"jobId":"work-daily-curator","jobName":"记忆整理员（工作）","taskId":"20261205-sh9","status":"error"}}],"busy":[],"orphans":[],"resolvedAsks":[]}"""
        val decoded = AppJson.decodeFromString<AssistantState>(raw)
        val msg = decoded.messages.single()
        assertEquals("work-daily-curator", msg.shift?.jobId)
        assertEquals("20261205-sh9", msg.shift?.taskId)
        assertEquals("error", msg.shift?.status)
        val combined = ST.copy(messages = ST.messages + msg)
        val th = asThreads(combined)
        val card = th.first { it.key == "sh-err-1" }
        assertEquals(AsState("bad", "出错了"), asThreadState(card, combined))
        assertEquals("20261205-sh9", threadShiftTaskId(card))
        assertEquals(emptyList<String>(), threadTaskIds(card))
        val split = splitBentoThreads(th, combined, { if (it == "run1") "running" else "" }, setOf("20261205-sh9"))
        assertEquals(listOf("u4", "sh-err-1"), split.active.take(2).map { it.key })
    }
}

private fun act(id: String, replyTo: String, startMin: Int, state: String = "answered", late: Boolean = false, outcome: String? = null,
                endedAt: String? = null, lateAt: String? = null) =
    AssistantActivity(id = id, kind = "consult", roleId = id.lowercase(), roleName = id, question = "问 $id", state = state,
        startedAt = iso(NOW + startMin * 60_000L), replyTo = replyTo, late = late, outcome = outcome, endedAt = endedAt, lateAt = lateAt)

private fun a(state: String = "answered", late: Boolean = false, outcome: String? = null, startedAt: String = "", endedAt: String? = null,
              roleName: String = "", roleId: String = "") =
    AssistantActivity(state = state, late = late, outcome = outcome, startedAt = startedAt, endedAt = endedAt, roleName = roleName, roleId = roleId)

/** 服务端给的顺序：新的在前 */
private val ACT = listOf(
    act("late", "u1", 30, state = "timeout", late = true, outcome = "done"),
    act("orphan", "", 20, state = "running"),           // replyTo 解不出 → 「其他了解情况」块（不借 busy 的 u3）
    act("ERP2", "u1", 10, state = "timeout"),
    act("gone2", "nope", 5, state = "failed"),          // 那一问不在窗口里、也没有回话 → 「其他了解情况」块，失败的也照画
    act("ERP", "u1", 0, state = "answered"),
    act("old", "gone", -60),                            // 问题不在窗口里但块在（回话挂着）→ 挂那一块
)
