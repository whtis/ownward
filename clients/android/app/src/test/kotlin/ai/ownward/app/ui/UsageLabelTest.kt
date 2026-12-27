package ai.ownward.app.ui

import ai.ownward.app.data.ActiveEngineSpec
import ai.ownward.app.data.AgentState
import ai.ownward.app.data.AppJson
import ai.ownward.app.data.AssistantState
import ai.ownward.app.data.StateSnapshot
import ai.ownward.app.data.RoleDetailFull
import ai.ownward.app.data.ProvidersUsage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

// 额度一行（对齐 web/tasks.js usagePillHtml、iOS UsageLabelTests）：标签格式、距重置时间、变色阈值
class UsageLabelTest {
    private val now = 1_800_000_000_000L   // 2027-01-15T08:00:00Z
    private fun usage(json: String) = AppJson.decodeFromString(ProvidersUsage.serializer(), json)

    @Test fun labelFollowsSessionEngineAndShowsTimeToReset() {
        val u = usage("""{"ok":true,"claude":{"windows":[{"label":"5h","seconds":18000,"percent":46.4,"resetsAt":"2027-01-15T11:10:00.000Z"},{"label":"周","seconds":604800,"percent":42,"resetsAt":"2027-01-17T10:00:00+00:00"}]},"codex":{"windows":[{"label":"周","seconds":604800,"percent":91}],"plan":"pro"}}""")
        assertEquals("已用 5h 46%(3h10m) · 周 42%(2d2h)", usageLabel(u.forProvider("claude"), now))
        assertEquals("已用 周 91%", usageLabel(u.forProvider("codex"), now))
        assertNull(usageLabel(u.forProvider("codebuddy"), now))
        assertEquals(2, usageSeverity(u.forProvider("codex")))
        assertEquals(0, usageSeverity(u.forProvider("claude")))
    }

    @Test fun agyUsesGroupsAndOnlyReportedResetTimes() {
        val u = usage("""{"agy":{"status":"ok","windows":[{"group":"Gemini","label":"5h","seconds":18000},{"group":"Claude/GPT","label":"5h","seconds":18000,"percent":77,"resetsAt":"2020-01-01T01:00:00Z"},{"group":"Gemini","label":"5h","seconds":18000,"percent":46.4,"resetsAt":"2027-01-15T11:10:00.000Z"},{"group":"Claude/GPT","label":"周","seconds":604800,"percent":99.8}]}}""")
        assertEquals("已用\nGemini · 5h 46%，3h10m 后重置\nClaude/GPT · 周 >99%", agyUsageLabel(u.forProvider("agy"), now))
        assertNull(u.forProvider("claude"))
        assertEquals("请检查 agy 登录", agyUsageLabel(usage("""{"agy":{"status":"sign_in"}}""").agy))
        assertEquals("暂无额度数据", agyUsageLabel(null))
    }

    @Test fun composerFollowsActualEngineWithoutAnImplicitClaudeFallback() {
        val u = usage("""{"claude":{"windows":[{"label":"5h","seconds":18000,"percent":12},{"label":"周","seconds":604800,"percent":34}]},"codex":{"windows":[{"label":"周","seconds":604800,"percent":91}]}}""")
        val session = AppJson.decodeFromString<AgentState>("""{"backend":"claude","providerId":"codex"}""")
        val reply = AppJson.decodeFromString<AssistantState>("""{"replyEngine":{"provider":"claude"}}""")
        val draft = AppJson.decodeFromString<StateSnapshot>("""{"assistantEngine":{"provider":"codex","model":"custom"}}""")
        assertEquals("Claude 已用 5h 12% · 周 34%", quotaReading(reply.replyEngine!!, u, now)?.summary)
        assertEquals("Codex 已用 周 91%", quotaReading(session.quotaEngine()!!, u, now)?.summary)
        assertEquals("Codex 已用 周 91%", quotaReading(draft.assistantEngine!!, u, now)?.summary)
        assertNull(AgentState().quotaEngine())
        assertNull(session.copy(stale = true).quotaEngine())
        assertNull(AppJson.decodeFromString<AgentState>("""{"backend":"codex","quotaUnavailable":true}""").quotaEngine())
        assertNull(quotaReading(ActiveEngineSpec("pi"), u, now))
        assertNull(quotaReading(ActiveEngineSpec(""), u, now))
        assertEquals("Codex 暂无额度数据", quotaReading(ActiveEngineSpec("codex"), u.copy(codex = null), now)?.summary)
        assertEquals("Codex 额度刷新失败", quotaReading(ActiveEngineSpec("codex"), u.copy(ok = false), now)?.summary)
    }

    @Test fun agyNeverBorrowsTheOtherGroupAndWindowsExpireIndividually() {
        val u = usage("""{"agy":{"status":"ok","windows":[{"group":"Gemini","label":"5h","seconds":18000,"percent":0.1,"resetsAt":"2027-01-15T08:01:00Z"},{"group":"Claude/GPT","label":"周","seconds":604800,"percent":99.9},{"group":"Gemini","label":"周","seconds":604800,"percent":110}]}}""")
        fun summary(model: String, stamp: Long = now) = quotaReading(ActiveEngineSpec("agy", model), u, stamp)?.summary
        assertEquals("AGY Gemini 已用 5h <1%", summary("gemini-4-carbon"))
        assertEquals("AGY Gemini 暂无额度数据", summary("gemini-4-carbon", now + 60_000))
        assertEquals("AGY Claude/GPT 已用 周 >99%", summary("gpt-oss"))
        assertEquals(summary("gpt-oss"), summary("claude-opus"))
        assertEquals("AGY 模型组额度", summary(""))
        assertEquals("AGY 模型组额度", summary("unknown"))
        assertEquals("AGY 查询限频，稍后重试", quotaReading(ActiveEngineSpec("agy"), u.copy(agy = u.agy?.copy(status = "rate_limited")), now)?.summary)
        val bad = usage("""{"codex":{"windows":[{"label":"5h","seconds":18000,"percent":12,"resetsAt":"2027-01-15T08:00:00Z"},{"label":"周","seconds":604800,"percent":34,"resetsAt":"bad"}]}}""")
        assertEquals("Codex 暂无额度数据", quotaReading(ActiveEngineSpec("codex"), bad, now)?.summary)
    }

    @Test fun nonDefaultCodexAccountOnlyAppearsAfterSessionVerification() {
        val u = usage("""{"codex":{"nonDefaultAccount":true,"windows":[{"label":"周","seconds":604800,"percent":42}]}}""")
        val engine = ActiveEngineSpec("codex")
        assertNull(quotaReading(engine, u, now))
        assertEquals("Codex 已用 周 42%", quotaReading(engine, u, now, verifiedSession = true)?.summary)
        assertNull(AgentState(providerId = "codex", quotaUnavailable = true).quotaEngine())
        assertEquals("Claude 暂无额度数据", quotaReading(ActiveEngineSpec("claude"), u, now)?.summary)
    }

    @Test fun roleDefaultHonorsExplicitRoutingAndRequiresKnownRoleInAutomaticMode() {
        val s = AppJson.decodeFromString<StateSnapshot>("""{"activeEngine":{"provider":"agy"},"dispatchDefaults":{"provider":"codex"}}""")
        val role = RoleDetailFull(engine = "claude", model = "sonnet")
        assertEquals("agy", s.roleDefault(role)?.provider)
        val auto = s.copy(activeEngine = ActiveEngineSpec())
        val resolved = AppJson.decodeFromString<RoleDetailFull>("""{"engine":"claude","draftEngine":{"provider":"codex","model":"gpt-5"}}""")
        assertEquals("agy", s.roleDefault(resolved)?.provider)
        assertEquals(ActiveEngineSpec("codex", "gpt-5"), auto.roleDefault(resolved))
        assertEquals("claude", auto.roleDefault(role)?.provider)
        assertEquals("codex", auto.roleDefault(RoleDetailFull())?.provider)
        assertNull(auto.roleDefault(null))
        assertNull(StateSnapshot().roleDefault(RoleDetailFull()))
    }

    @Test fun staleOrBrokenResetTimesDropTheParenthesis() {
        assertEquals("", usageEta("not-a-date", now))
        assertEquals("", usageEta("2027-01-15T07:59:00Z", now))
        assertEquals("45m", usageEta("2027-01-15T08:45:00Z", now))
        assertNull(usageLabel(null, now))
        assertNull(usageLabel(usage("""{"claude":{"windows":[]}}""").claude, now))
    }
}
