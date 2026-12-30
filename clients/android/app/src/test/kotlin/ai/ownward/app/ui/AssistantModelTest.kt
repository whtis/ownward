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
import ai.ownward.app.data.BreakerIncident
import ai.ownward.app.data.WorkItemDetailLite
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
        assertEquals("""{"text":"改日报","newThread":true}""", assistantSendBody("改日报").toString())
        assertEquals("""{"text":"改日报","clientMutationId":"m-1","newThread":true}""", assistantSendBody("改日报", "m-1").toString())
        assertEquals("""{"text":"截短版","clientMutationId":"m-2","resendOf":"u1"}""", assistantSendBody("截短版", "m-2", "u1").toString())
        assertEquals("""{"text":"可以开始改","clientMutationId":"m-3","threadId":"m1"}""", assistantSendBody("可以开始改", "m-3", threadId = "m1").toString())
        assertEquals("""{"roleId":"erp","text":"改日报"}""", assistantDispatchRoleBody("erp", "改日报").toString())
        assertEquals(
            """{"roleId":"erp","text":"看附件","images":[{"media_type":"image/png","data":"AA=="}],"uploadScope":"draft-11111111-2222-3333-4444-555555555555"}""",
            assistantDispatchRoleBody(
                "erp",
                "看附件",
                images = listOf(ai.ownward.app.data.OutImage("image/png", "AA==")),
                uploadScope = "draft-11111111-2222-3333-4444-555555555555",
            ).toString(),
        )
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

    @Test fun `Shift 定时异常与业务告警卡：分态区分、去重标题正文且置顶可收口`() {
        val raw = """{"messages":[{"id":"sh-err-1","role":"assistant","text":"⚠️ 定时异常 · 记忆整理员（工作）\nCLI 连接超时","ts":"2026-11-04T11:54:00.000Z","error":true,"shift":{"jobId":"work-daily-curator","jobName":"记忆整理员（工作）","taskId":"20261205-sh9","status":"error"}},{"id":"sh-alert-1","role":"assistant","text":"⚠️ 定时告警 · 记忆整理员（工作）｜每日归档与日会周表草稿\n飞书授权已过期，无法拉取昨日会议纪要。","ts":"2026-11-04T11:57:00.000Z","error":true,"shift":{"jobId":"work-daily-curator","jobName":"记忆整理员（工作）｜每日归档与日会周表草稿","taskId":"20261208-jaew","status":"alert"}}],"busy":[],"orphans":[],"resolvedAsks":[]}"""
        val decoded = AppJson.decodeFromString<AssistantState>(raw)
        val errMsg = decoded.messages.first { it.id == "sh-err-1" }
        val alertMsg = decoded.messages.first { it.id == "sh-alert-1" }
        assertEquals("work-daily-curator", errMsg.shift?.jobId)
        assertEquals("20261205-sh9", errMsg.shift?.taskId)
        assertEquals("error", errMsg.shift?.status)
        assertEquals("alert", alertMsg.shift?.status)
        assertTrue(isRealErrorMsg(errMsg))
        assertFalse(isShiftAlertMsg(errMsg))
        assertTrue(isShiftAlertMsg(alertMsg))
        assertFalse(isRealErrorMsg(alertMsg))

        val combined = ST.copy(messages = ST.messages + listOf(errMsg, alertMsg))
        val th = asThreads(combined)
        val errCard = th.first { it.key == "sh-err-1" }
        val alertCard = th.first { it.key == "sh-alert-1" }

        assertEquals(AsState("bad", "定时任务执行出错"), asThreadState(errCard, combined))
        assertEquals("记忆整理员（工作）", threadBriefTitle(errCard))
        assertEquals("CLI 连接超时", shiftMessageBody(errMsg))
        assertEquals("CLI 连接超时", threadSummaryText(errCard))
        assertEquals("20261205-sh9", threadShiftTaskId(errCard))
        assertEquals(emptyList<String>(), threadTaskIds(errCard))

        assertEquals(AsState("warn", "定时任务报告异常"), asThreadState(alertCard, combined))
        assertEquals("记忆整理员（工作）｜每日归档与日会周表草稿", threadBriefTitle(alertCard))
        assertEquals("飞书授权已过期，无法拉取昨日会议纪要。", shiftMessageBody(alertMsg))
        assertEquals("飞书授权已过期，无法拉取昨日会议纪要。", threadSummaryText(alertCard))
        assertEquals("20261208-jaew", threadShiftTaskId(alertCard))

        val split = splitBentoThreads(th, combined, { if (it == "run1") "running" else "" }, setOf("20261205-sh9", "20261208-jaew"))
        assertEquals(listOf("u4", "sh-alert-1", "sh-err-1"), split.active.take(3).map { it.key })

        val archivedSt = combined.copy(archivedThreads = mapOf("sh-alert-1" to iso(NOW)))
        val splitArch = splitBentoThreads(th, archivedSt, { if (it == "run1") "running" else "" })
        assertTrue(splitArch.settled.any { it.key == "sh-alert-1" })
    }

    // 三端共享表（Web model.test.ts ↔ Android AssistantModelTest.kt ↔ iOS AssistantModelTests.swift）：
    // 停留期间卡片顺序锁定（stabilizeBentoOrder）+ focusKey 真实滚动下标计算
    @Test fun `stabilizeBentoOrder：停留期间锁序、新卡置顶、归档复活正常迁移`() {
        fun mk(key: String, min: Int): AsThread {
            val u = m(key, "user", NOW + min * 60_000L)
            return AsThread(
                key = key,
                user = u,
                items = emptyList(),
                lastTs = iso(NOW + min * 60_000L),
                turns = listOf(AsTurn(key = key, user = u, items = emptyList(), lastTs = iso(NOW + min * 60_000L))),
            )
        }
        val a = mk("a", 1); val b = mk("b", 2); val c = mk("c", 3); val d = mk("d", 4); val s1 = mk("s1", -10)

        val r0 = stabilizeBentoOrder(AsBentoGroups(listOf(a, b, c), listOf(s1)), emptyList(), emptyList())
        assertEquals(listOf("a", "b", "c"), r0.activeOrder)
        assertEquals(listOf("s1"), r0.settledOrder)
        assertEquals(false, r0.orderDrifted)

        val r1 = stabilizeBentoOrder(AsBentoGroups(listOf(c, b, a), listOf(s1)), r0.activeOrder, r0.settledOrder)
        assertEquals(listOf("a", "b", "c"), r1.active.map { it.key })
        assertEquals(true, r1.orderDrifted)

        val r2 = stabilizeBentoOrder(AsBentoGroups(listOf(d, c, b, a), listOf(s1)), r1.activeOrder, r1.settledOrder)
        assertEquals(listOf("d", "a", "b", "c"), r2.active.map { it.key })
        assertEquals(true, r2.orderDrifted)

        val r3 = stabilizeBentoOrder(AsBentoGroups(listOf(d, c, a), listOf(b, s1)), r2.activeOrder, r2.settledOrder)
        assertEquals(listOf("d", "a", "c"), r3.active.map { it.key })
        assertEquals(listOf("b", "s1"), r3.settled.map { it.key })

        val r4 = stabilizeBentoOrder(AsBentoGroups(listOf(s1, d, a, c), listOf(b)), r3.activeOrder, r3.settledOrder)
        assertEquals(listOf("s1", "d", "a", "c"), r4.active.map { it.key })
        assertEquals(listOf("b"), r4.settled.map { it.key })
        assertEquals(false, r4.orderDrifted)
    }

    @Test fun `assistantCardScrollIndex：计入新开卡框与状态提示行，不再写死偏位`() {
        // hero(1) + newEditor(1) + asking(1) + busy(1) = 4 个前置项，active[1] 下标应为 5
        assertEquals(5 to false, assistantCardScrollIndex(
            focusKey = "b",
            activeKeys = listOf("a", "b"),
            settledKeys = listOf("s1"),
            showNewEditor = true,
            hasAsking = true,
            hasHint = false,
            hasBusy = true,
            filter = "all",
        ))
        // settled[0]：prefix(1 hero) + active(2) + settled-toggle(1) = 4
        assertEquals(4 to true, assistantCardScrollIndex(
            focusKey = "s1",
            activeKeys = listOf("a", "b"),
            settledKeys = listOf("s1"),
            showNewEditor = false,
            hasAsking = false,
            hasHint = false,
            hasBusy = false,
            filter = "all",
        ))
    }

    @Test fun `后台 AI 暂停熔断：解码 breaker 且 busy 事卡标记为异常暂停`() {
        val raw = """{"messages":[{"id":"u-brk","role":"user","text":"检查构建","ts":"2026-12-08T03:00:00.000Z"}],"busy":["u-brk"],"orphans":[],"resolvedAsks":[],"breaker":{"status":"paused","incidentId":"inc-1","reason":"登录认证失效","retryAt":null}}"""
        val decoded = AppJson.decodeFromString<AssistantState>(raw)
        assertEquals(BreakerIncident(status = "paused", incidentId = "inc-1", reason = "登录认证失效", retryAt = null), decoded.breaker)
        val th = asThreads(decoded)
        val card = th.first { it.key == "u-brk" }
        assertEquals(AsState("bad", "后台 AI 已暂停"), asThreadState(card, decoded))
    }

    @Test fun `工具耗时和排队按各自时间显示，没有工具证据时仅提示事件间隔`() {
        val raw = """
        {
          "messages": [
            {"id":"u1","role":"user","text":"排查","ts":"2026-11-04T11:58:00.000Z"},
            {"id":"u2","role":"user","threadId":"u1","text":"继续","ts":"2026-11-04T11:59:36.000Z"}
          ],
          "controls": [{
            "active": {
              "commandId":"cmd","messageId":"u1","phase":"thinking","lastEventAt":"2026-11-04T11:58:30.000Z",
              "stepCount":3, "runningTools":[
                {"tool":"list_tasks","startedAt":"2026-11-04T11:59:50.000Z"},
                {"tool":"other","startedAt":"2026-11-04T11:58:40.000Z"}
              ],
              "partial":" ", "lastProgress":" 正在核对 "
            },
            "queued":[{"queueId":"q","messageId":"u2"},{"queueId":"other","messageId":"u3"}]
          }]
        }
        """.trimIndent()
        val state = AppJson.decodeFromString<AssistantState>(raw)
        val active = state.controls.first().active!!
        assertEquals("本轮正在处理 · 1 条排队中", asThreadState(asThreads(state).first(), state).label)
        assertEquals("已排队 24 秒", queuedTurnLabel(state.messages.last().ts, NOW))
        assertEquals("消息排队中", queuedTurnLabel("?", NOW))
        assertEquals("消息排队中", queuedTurnLabel(iso(NOW + 1_000), NOW))
        assertEquals("正在并行调用 2 个工具", activeTurnHeadline(active).title)
        assertEquals("正在停止本轮…", activeTurnHeadline(active, stopping = true).title)
        assertEquals("list_tasks · other", activeTurnHeadline(active).detail)
        assertEquals("最长已运行 1 分 20 秒", activeTurnMeta(active, NOW).heartbeat)
        assertEquals("", activeTurnMeta(active, NOW).steps)
        assertEquals("正在核对", active.progressText)
        assertEquals("新进展", active.copy(partial = "新进展").progressText)
        val single = active.copy(phase = "tool", runningTools = active.runningTools.take(1))
        assertEquals("正在查看最近任务", activeTurnHeadline(single).title)
        assertEquals("工具已运行 10 秒", activeTurnMeta(single, NOW).heartbeat)
        assertEquals("", activeTurnMeta(single, NOW).steps)
        val waiting = active.copy(waiting = true)
        assertEquals("本轮等待你决定", activeTurnHeadline(waiting).title)
        assertEquals("", activeTurnMeta(waiting, NOW).heartbeat)
        val quiet = active.copy(runningTools = emptyList())
        assertEquals("本轮正在处理", activeTurnHeadline(quiet).title)
        assertEquals("已完成 3 步", activeTurnMeta(quiet, NOW).steps)
        assertEquals("已 1 分 30 秒 无新事件", activeTurnMeta(quiet, NOW).heartbeat)
        assertTrue(activeTurnMeta(quiet, NOW).heartbeatQuiet)
        val fresh = activeTurnMeta(quiet.copy(lastEventAt = iso(NOW - 15_000)), NOW)
        assertEquals("已 15 秒 无新事件", fresh.heartbeat)
        assertFalse(fresh.heartbeatQuiet)
    }

    @Test fun `单执行会话保留派发前对话，兼容旧服务`() {
        val raw = """{"assistantThread":{"threadId":"u","history":[{"role":"user","text":"查","ts":"a"},{"role":"assistant","text":"明白","ts":"b"}]}}"""
        val detail = AppJson.decodeFromString<WorkItemDetailLite>(raw)
        assertEquals(listOf("查", "明白"), detail.assistantThread?.history?.map { it.text })
        val legacy = """{"assistantThread":{"threadId":"u"}}"""
        val old = AppJson.decodeFromString<WorkItemDetailLite>(legacy)
        assertTrue(old.assistantThread!!.history.isEmpty())
    }

    @Test fun `主对话实时进度控制、双视图直派角色与归档联动守卫`() {
        val raw = """
        {
          "messages": [
            {"id":"u-live","role":"user","text":"排查构建问题","ts":"2026-12-10T01:00:00.000Z"}
          ],
          "busy": ["u-live"],
          "controls": [{
            "active": {
              "commandId": "cmd-1",
              "messageId": "u-live",
              "sessionId": "as-main",
              "waiting": false,
              "startedAt": "2026-12-10T01:00:00.000Z",
              "lastEventAt": "2026-12-10T01:00:12.000Z",
              "model": "sonnet",
              "phase": "tool",
              "stepCount": 3,
              "contextTokens": 12000,
              "currentTool": {"tool": "Bash", "detail": "bun test"},
              "recentSteps": [{"tool": "Bash", "detail": "bun test", "at": "2026-12-10T01:00:01.000Z"}]
            },
            "queued": [{"queueId": "q-1", "messageId": "u-q1"}],
            "stalled": null
          }]
        }
        """.trimIndent()
        val decoded = AppJson.decodeFromString<AssistantState>(raw)
        val controls = visibleTurnControls(decoded)
        assertEquals(1, controls.size)
        val active = controls.first().active!!
        val head = activeTurnHeadline(active)
        assertTrue(head.title.contains("Bash"))
        assertEquals("bun test", head.detail)
        val checkNowMs = java.time.Instant.parse("2026-12-10T01:00:15.000Z").toEpochMilli()
        val meta = activeTurnMeta(active, checkNowMs)
        assertEquals("第 3 步", meta.steps)
        assertTrue(meta.context.contains("12k"))
        assertEquals("12k", compactTokenText(12_000))
        assertTrue(activeTurnCompactSummary(active, checkNowMs).contains("Bash"))

        val runningCard = ai.ownward.app.data.WorkItem(
            id = "run1", kind = "task", title = "主对话已覆盖",
            who = ai.ownward.app.data.WorkWho(roleId = "erp", roleName = "ERP", project = "erp"),
            column = "running", links = ai.ownward.app.data.WorkLinks(sessionId = "run1"), lastAt = 2100,
        )
        val doneCard = runningCard.copy(column = "done", conclusion = "很长的结论文本不应放进短标")
        val waitCard = runningCard.copy(id = "w-1", column = "needs-you", reason = "可交付放行", pending = 1, links = ai.ownward.app.data.WorkLinks(sessionId = "w-1"))
        assertEquals(ItemStatus("run", "进行中"), dispatchCardStatus(runningCard))
        assertEquals(ItemStatus("done", "有结论"), dispatchCardStatus(doneCard))
        assertEquals(ItemStatus("wait", "待放行"), dispatchCardStatus(waitCard))

        val th = asThreads(ST)
        val u1 = th.first { it.key == "u1" }
        assertTrue(hasActiveLinkedWork(u1, listOf(runningCard)))
        assertFalse(hasActiveLinkedWork(u1, listOf(doneCard)))

        val directItem = runningCard.copy(id = "direct-1", title = "直派角色任务", links = ai.ownward.app.data.WorkLinks(sessionId = "direct-1"), lastAt = 2000)
        val prItem = ai.ownward.app.data.WorkItem(id = "pr:o/r#1", kind = "pr", title = "PR", column = "needs-you", reason = "CI", lastAt = 2200)
        val directs = directRoleWorkItems(listOf(directItem, runningCard, prItem), th)
        assertEquals(listOf("direct-1"), directs.map { it.id })
    }

    @Test fun `资料库分享模型：筛选、同源重复检测、有效期与打包文案`() {
        val json = """
        {
          "ok": true,
          "shares": [
            {
              "id": "sh-new", "token": "tok1", "title": "架构评审报告", "summary": "最新版", "slug": "arch-v2",
              "visibility": "passcode", "visibilityLabel": "凭码访问", "url": "https://example.com/share/code/tok1",
              "path": "/share/code/tok1", "previewPath": "/share/preview/sh-new", "isDir": false,
              "hasPasscode": true, "passcode": "654321", "passcodeVersion": 1,
              "source": {"taskId": "t-100", "roleName": "架构师"},
              "createdAt": "2026-12-10T02:00:00.000Z", "updatedAt": "2026-12-10T03:00:00.000Z",
              "expiresAt": "2026-12-12T03:00:00.000Z", "expired": false, "bytes": 2048, "storageBytes": 4096,
              "revision": 2, "revisions": []
            },
            {
              "id": "sh-old", "token": "tok0", "title": "架构评审草稿", "summary": "旧版", "slug": "arch-v1",
              "visibility": "link", "visibilityLabel": "免登外发", "url": "https://example.com/share/link/tok0",
              "path": "/share/link/tok0", "previewPath": "/share/preview/sh-old", "isDir": false,
              "hasPasscode": false, "passcodeVersion": 0,
              "source": {"taskId": "t-100", "roleName": "架构师"},
              "createdAt": "2026-12-09T02:00:00.000Z", "expired": true, "bytes": 1024, "storageBytes": 1024,
              "revision": 1, "revisions": []
            }
          ]
        }
        """.trimIndent()
        val resp = AppJson.decodeFromString<ai.ownward.app.data.SharesListResponse>(json)
        assertEquals(2, resp.shares.size)
        assertEquals(listOf("sh-new"), filterShares(resp.shares, hideExpired = true).map { it.id })
        assertEquals(listOf("sh-new"), filterShares(resp.shares, query = "架构师", visibility = ShareVisibilityFilter.PASSCODE).map { it.id })
        val dups = findDuplicateShareGroups(resp.shares)
        assertEquals(1, dups.size)
        assertEquals("sh-new", dups[0].latest.id)
        assertEquals(listOf("sh-old"), dups[0].older.map { it.id })
        assertEquals(1024L, dups[0].olderBytes)
        val nowMs = java.time.Instant.parse("2026-12-10T03:00:00.000Z").toEpochMilli()
        assertEquals("soon", shareValidityInfo(resp.shares[0], nowMs).tone)
        assertEquals("expired", shareValidityInfo(resp.shares[1], nowMs).tone)
        val bundle = formatShareCopyBundle(resp.shares[0])
        assertTrue(bundle.contains("架构评审报告"))
        assertTrue(bundle.contains("https://example.com/share/code/tok1#code=654321"))
        assertTrue(bundle.contains("654321"))
        assertTrue(bundle.contains("点链自动填入"))
        assertEquals("https://example.com/share/code/tok1#code=654321", shareDirectUrl(resp.shares[0]))
        assertEquals("https://example.com/share/code/tok1", sharePlainUrl(resp.shares[0]))
        assertEquals("https://example.com/share/link/tok0", shareDirectUrl(resp.shares[1]))
        assertEquals("2026-12-12", formatShareExpiryDate("2026-12-12T03:00:00.000Z", "UTC"))
        assertNull(validateShareCustomDate("2026-12-12", nowMs, "UTC"))
        assertTrue(validateShareCustomDate("2026-12-09", nowMs, "UTC") != null)
        assertTrue(validateShareCustomDate("2026-02-30", nowMs, "UTC") != null)
        assertEquals("2.0 KB", formatShareBytes(2048))
    }

    @Test fun `主动提醒卡可续聊与标题去井号，孤立 replyTo 不可续聊`() {
        val gitMsg = m("git-1", "assistant", NOW - (0.5 * H).toLong(), text = "### 🧹 Git 清理提醒：30 个仓库未提交/未推送 · 10 个残留 Worktree\n- repo-a")
        val st = ST.copy(
            messages = ST.messages + listOf(
                gitMsg,
                m("u-git-follow", "user", NOW - (0.2 * H).toLong(), threadId = "git-1", text = "帮我清理已合分支"),
                m("a-git-follow", "assistant", NOW - (0.1 * H).toLong(), replyTo = "u-git-follow", threadId = "git-1", text = "已派角色清理"),
            ),
        )
        val th = asThreads(st)
        val u1 = th.first { it.key == "u1" }
        val gone = th.first { it.key == "gone" }
        val gitCard = th.first { it.key == "git-1" }

        assertTrue(canContinueThread(u1))
        assertTrue(canContinueThread(gitCard))
        assertFalse(canContinueThread(gone))
        assertNull(gitCard.user)
        assertEquals(2, gitCard.turns.size)
        assertEquals("🧹 Git 清理提醒：30 个仓库未提交/未推送 · 10 个残留 Worktree", threadBriefTitle(gitCard))

        val onlyGit = asThreads(AssistantState(messages = listOf(gitMsg))).first()
        assertTrue(canContinueThread(onlyGit))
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
