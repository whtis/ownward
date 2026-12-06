package ai.ownward.app.ui

import ai.ownward.app.data.Action
import ai.ownward.app.data.ActionRef
import ai.ownward.app.data.ActionStage
import ai.ownward.app.data.AttentionItem
import ai.ownward.app.data.Goal
import ai.ownward.app.data.GoalsSummary
import ai.ownward.app.data.StewardInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 用例表 = web/src/today/model.test.ts（同名 describe / test 一一对应；web 独有的货架 / 日程 / 简报 chip 不在移动端） */
class TodayModelTest {
    private fun A(id: String = "x", kind: String = "reply", source: String = "lark", title: String = "t", reason: String = "r", state: String = "open",
                  ref: ActionRef = ActionRef(), stage: ActionStage? = null) =
        Action(id = id, kind = kind, source = source, title = title, reason = reason, state = state, ref = ref, stage = stage)
    private fun S(id: String = "s", presence: String = "normal", running: Int = 0, open: Int = 0, gitDirty: Boolean = false, staleLog: Boolean = false, changes: Int = 0) =
        StewardInfo(id = id, name = "S", presence = presence, runningTaskCount = running, openActionCount = open, gitDirty = gitDirty, staleLog = staleLog, changes = changes)

    // ---- 行动项：审批类不进今日 ----
    @Test fun `perm 与 pipeline 是任务类，去工作页「等你」`() {
        assertTrue(isTaskClass("perm:20261104-ab:req1"))
        assertTrue(isTaskClass("pipeline:20261104-ab"))
        assertFalse(isTaskClass("lark:oc_1"))
        assertFalse(isTaskClass("evolve:20261104-ab"))
    }

    @Test fun `只留 open snoozed、去掉任务类与旧 routine；approve 排前面，其余保持服务端顺序`() {
        val list = listOf(
            A("a1"), A("perm:t:1", kind = "approve"), A("routine:standup:2026-11-10", kind = "decide"), A("a2", state = "resolved"), A("a3", state = "snoozed"),
            A("evolve:t", kind = "approve"), A("pipeline:t", kind = "review"), A("a4", state = "dismissed"), A("a5"),
        )
        assertEquals(listOf("evolve:t", "a1", "a3", "a5"), todayActions(list).map { it.id })
        assertTrue(isLegacyRoutine("routine:standup:2026-11-10"))
        assertFalse(isLegacyRoutine("lark:oc_1"))
    }

    @Test fun `已桥接的拍板行动卡从今日去重`() {
        val bridged = ai.ownward.app.data.Decision(id = "t1:action:deliver:t1", taskId = "t1", sessionId = "t1", requestId = "action:deliver:t1", kind = "signoff", actionId = "deliver:t1", state = "pending", requestedAt = "2026-11-04T10:00:00Z")
        val legacy = ai.ownward.app.data.Decision(id = "t2:action:watchdog:t2", taskId = "t2", sessionId = "t2", requestId = "action:watchdog:t2", kind = "signoff", state = "pending", requestedAt = "2026-11-04T10:00:00Z")
        val done = ai.ownward.app.data.Decision(id = "t3:action:deliver:t3", taskId = "t3", sessionId = "t3", requestId = "action:deliver:t3", kind = "signoff", actionId = "deliver:t3", state = "decided", requestedAt = "2026-11-04T10:00:00Z")
        val ids = signoffActionIds(listOf(bridged, legacy, done))
        assertEquals(setOf("deliver:t1", "watchdog:t2"), ids)
        val acts = listOf(A("deliver:t1", kind = "decide"), A("watchdog:t2", kind = "decide"), A("deliver:t3", kind = "decide"), A("lark:1"))
        assertEquals(listOf("deliver:t3", "lark:1"), todayActions(acts, excluding = ids).map { it.id })
    }

    @Test fun `行动项状态的请求体：ids 数组 + state + 暂缓 120 分钟；单卡用 id`() {
        assertEquals("""{"ids":["a","b"],"state":"dismissed","snoozeMin":120}""", actionStateBody(listOf("a", "b"), "dismissed").toString())
        assertEquals("""{"id":"a","state":"resolved","snoozeMin":120}""", actionStateBody("a", "resolved").toString())
    }

    @Test fun `一键排查的口径同服务端：跟进 CI 失败 crash，货架开的不算`() {
        assertTrue(investigable(A(kind = "follow_up")))
        assertTrue(investigable(A(title = "CI 红了")))
        assertTrue(investigable(A(reason = "App crash on boot")))
        assertFalse(investigable(A(source = "assistant", kind = "follow_up")))
        assertFalse(investigable(A(kind = "reply", title = "回复张三")))
    }

    // ---- 预制草稿 ----
    @Test fun `徽标：就绪 已更新可展开，失败带原因，其余只提示`() {
        stageBadge(A(stage = ActionStage("ready", "reply_draft")))!!.let { assertTrue(it.toggle); assertEquals("accent", it.tone) }
        stageBadge(A(stage = ActionStage("stale", "reply_draft")))!!.let { assertTrue(it.toggle); assertEquals("warn", it.tone) }
        assertEquals("预制失败：今日预制额度已用完", stageBadge(A(stage = ActionStage("failed", "reply_draft", error = "budget")))?.title)
        assertNull(stageBadge(A()))
        // 折叠态预览只给就绪 / 已更新
        assertEquals("好的", stagePreview(A(stage = ActionStage("ready", "reply_draft", preview = "好的"))))
        assertEquals("", stagePreview(A(stage = ActionStage("running", "reply_draft", preview = "好的"))))
    }

    @Test fun `怎么发：review_brief 复制；Gmail 认 mail_id（可带账号）；飞书认 chat_id；缺了不能发`() {
        assertEquals(SendPlan.Copy, stageSendPlan(A(stage = ActionStage("ready", "review_brief"))))
        assertEquals(SendPlan.Mail("abc", "me@x.com", true), stageSendPlan(A(source = "gmail", ref = ActionRef(mail_id = "me@x.com:abc"))))
        assertEquals(SendPlan.None("缺邮件 id，无法直接发送"), stageSendPlan(A(source = "gmail")))
        assertEquals(SendPlan.Lark("oc1", false), stageSendPlan(A("lark:oc1", ref = ActionRef(chat_id = "oc1"))))
        assertEquals(SendPlan.Lark("oc1", true), stageSendPlan(A("other:1", ref = ActionRef(chat_id = "oc1"))))
        assertEquals(MailRefId("abc"), mailRef(A(ref = ActionRef(mail_id = "abc"))))
    }

    @Test fun `原样采用 vs 改过（首尾空白不算改）`() {
        assertEquals("sent_as_is", stageOutcome(" 好的 \n", "好的"))
        assertEquals("edited", stageOutcome("好的，明天", "好的"))
    }

    // ---- 本周目标 / 项目健康 ----
    @Test fun `本周目标：已完成 x of y`() {
        assertEquals(GoalsWeek("W45", 1, 2), goalsWeek(GoalsSummary("W45", listOf(Goal("g1", "a", false), Goal("g2", "b", true)))))
    }

    @Test fun `项目健康：忙 大于 注意 大于 休眠 大于 正常；休眠的不亮黄灯`() {
        assertEquals("running", stewardStatus(S(presence = "busy")))
        assertEquals("attention", stewardStatus(S(open = 1)))
        assertEquals("dormant", stewardStatus(S(gitDirty = true, staleLog = true)))
        assertEquals("ok", stewardStatus(S()))
        assertEquals(listOf("{0} 个任务进行中" to 2, "{0} 个未提交改动" to 1), stewardParts(S(running = 2, gitDirty = true)))
    }

    @Test fun `前排只放活跃的（最多 6），其余按 旧改动 日志旧 正常 收进 +N`() {
        val list = listOf(S("ok"), S("stale", staleLog = true), S("dirty", gitDirty = true, staleLog = true)) + (0 until 7).map { S("b$it", presence = "busy") }
        val r = healthSplit(list)
        assertEquals(listOf("b0", "b1", "b2", "b3", "b4", "b5"), r.shown.map { it.id })
        assertEquals(listOf("b6", "dirty", "stale", "ok"), r.rest.map { it.id })
        assertEquals(7, r.active)
    }

    // ---- 页头（移动端的一列：问候 + 「N 件待办」，口径 = web TodayPage 主栏计数 open + attention） ----
    @Test fun `页头问候按钟点、N 件待办 = 行动项 + 运行关注`() {
        assertEquals(listOf("夜深了", "早上好", "中午好", "下午好", "晚上好"), listOf(4, 5, 11, 14, 18).map(::hello))
        val actions = listOf(A("a1"), A("perm:t:1", kind = "approve"), A("routine:standup:2026-11-10", kind = "decide"), A("a2", state = "resolved"))
        val attention = listOf(AttentionItem(taskId = "t1", kind = "stuck"))
        assertEquals(2, todayPendingCount(actions, attention))
        assertEquals(3, todayPendingCount(actions, attention, pendingDrafts = 1))
        assertEquals(0, todayPendingCount(emptyList(), emptyList()))
        // 时区按 daemon 的：09:00Z 在上海是 17 点
        assertEquals(17, hourIn(java.time.Instant.parse("2026-11-04T09:00:00Z").toEpochMilli(), "Asia/Shanghai"))
        assertEquals(9, hourIn(java.time.Instant.parse("2026-11-04T09:00:00Z").toEpochMilli(), "UTC"))
    }
}
