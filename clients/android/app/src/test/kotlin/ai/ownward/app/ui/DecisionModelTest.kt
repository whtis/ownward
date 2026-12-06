package ai.ownward.app.ui

import ai.ownward.app.data.AppJson
import ai.ownward.app.data.AgentState
import ai.ownward.app.data.AskMetaOption
import ai.ownward.app.data.Decision
import ai.ownward.app.data.DecisionOutcome
import ai.ownward.app.data.DecisionSubject
import ai.ownward.app.data.PendingPerm
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

// 共享预期表：与 web/src/work/decision-model.test.ts 一一对应（同一组输入、同一组期望），
// iOS 那份在 ios/OwnwardTests/DecisionModelTests.swift。改任何一端的口径，三份一起改（SELF.md 规则 12）。
private const val AT = "2026-11-04T10:00:00.000Z"
private fun dec(state: String = "pending", outcome: DecisionOutcome? = null, kind: String = "bash", subject: DecisionSubject = DecisionSubject("Bash", "git push origin master", "Bash: git push origin master")) =
    Decision(id = "t:r", taskId = "t", sessionId = "t", requestId = "r", kind = kind, subject = subject, state = state, requestedAt = AT, outcome = outcome)

class DecisionModelTest {
    // ---- 卡片状态机 ----
    @Test fun `pending → submitting → settled（你）：以服务端回来的 outcome 为准`() {
        val s = nextPhase(CardPhase.Idle, CardEvent.Submit("allow"))
        assertEquals(CardPhase.Submitting("allow"), s)
        val done = nextPhase(s, CardEvent.Ok(dec("decided", DecisionOutcome("human", "allow", at = "2026-11-04T10:00:05.000Z", via = "web")), AT))
        assertEquals(CardPhase.Settled("allow", "you", "2026-11-04T10:00:05.000Z"), done)
    }

    @Test fun `提交中再点不重复提交；settled 之后也不再变`() {
        val s = CardPhase.Submitting("allow")
        assertSame(s, nextPhase(s, CardEvent.Submit("deny")))
        val done = CardPhase.Settled("allow", "you", AT)
        assertSame(done, nextPhase(done, CardEvent.Submit("deny")))
        assertSame(done, nextPhase(done, CardEvent.Fail(500, null, "x", null, AT)))
    }

    @Test fun `409 DECISION_ALREADY_SETTLED：不是错误，按那条 decision 显示「已在别处处理」`() {
        val r = nextPhase(CardPhase.Submitting("allow"), CardEvent.Fail(409, "DECISION_ALREADY_SETTLED", "这条审批已经答过了",
            dec("decided", DecisionOutcome("human", "deny", answer = "别推", at = AT, via = "lark")), "x"))
        assertEquals(CardPhase.Settled("deny", "elsewhere", AT, via = "lark", answer = "别推"), r)
        assertEquals("已在别处处理（飞书） · 已拒绝 · 3m 前", settledText(r as CardPhase.Settled, "3m 前"))
    }

    @Test fun `400 503 网络：error，带服务端的 msg；error 可以再提交`() {
        val s = CardPhase.Submitting("allow")
        val e = nextPhase(s, CardEvent.Fail(400, "DECISION_REMEMBER_TOO_BROAD", "「rm -rf」是高危命令，只能记住到本任务", null, AT))
        assertEquals(CardPhase.Error("「rm -rf」是高危命令，只能记住到本任务"), e)
        assertEquals(CardPhase.Error("正在处理"), nextPhase(s, CardEvent.Fail(409, "DECISION_IN_FLIGHT", "正在处理", null, AT)))
        assertEquals(CardPhase.Submitting("allow"), nextPhase(e, CardEvent.Submit("allow")))
    }

    @Test fun `灰态文案：你答的写「你 · 刚刚」`() {
        assertEquals("已允许 · 你 · 刚刚", settledText(CardPhase.Settled("allow", "you", AT), "刚刚"))
        assertEquals("已回答 · 你 · 刚刚", settledText(CardPhase.Settled("answer", "you", AT), "刚刚"))
        assertEquals("已在别处处理（飞书 / 手机） · 已拒绝", settledText(CardPhase.Settled("deny", "elsewhere", AT), ""))
    }

    // ---- rememberLimit → 「记住…」 ----
    private fun off(l: String?) = rememberOptions(l).filter { it.disabled }.map { it.value }

    @Test fun `any 四项都能选；session 只到本任务（高危）；none 和缺省只能「只这一次」`() {
        assertEquals(emptyList<String>(), off("any"))
        assertEquals(listOf("window", "global"), off("session"))
        assertEquals(listOf("session", "window", "global"), off("none"))
        assertEquals(listOf("session", "window", "global"), off(null))
    }

    @Test fun `禁用的项说明原因`() {
        assertTrue(rememberOptions("session").first { it.value == "global" }.why!!.contains("高危命令只能记到本任务"))
        assertTrue(rememberOptions("none").first { it.value == "session" }.why!!.contains("记不住"))
        assertTrue(rememberOptions("any").all { it.why == null })
    }

    @Test fun `body：allow 带 remember（只这一次 = null）；deny 的理由进 answer；不带空理由`() {
        assertEquals("""{"choice":"allow","remember":"session"}""", decideBody("allow", remember = "session").toString())
        assertEquals("""{"choice":"allow","remember":null}""", decideBody("allow", remember = "", answer = "忽略").toString())
        assertEquals("""{"choice":"deny","answer":"别推"}""", decideBody("deny", answer = "  别推 ").toString())
        assertEquals("""{"choice":"deny"}""", decideBody("deny", answer = "  ").toString())
        assertEquals("""{"choice":"answer","answer":"左"}""", decideBody("answer", answer = "左").toString())
    }

    // ---- 档位 ----
    @Test fun `三档：策略自动 全部问我 全部放行，每档一句解释；只有全部放行是红的`() {
        assertEquals(listOf("ask" to "策略自动", "never" to "全部问我", "all-access" to "全部放行"), APPROVAL_MODES.map { it.mode to it.label })
        assertTrue(APPROVAL_MODES.all { it.explain.length > 10 })
        assertTrue(APPROVAL_MODES.first { it.mode == "all-access" }.explain.contains("正在等的审批也会一并放行"))
        assertEquals("策略自动", modeLabel(null))
        assertEquals("全部问我", modeLabel("never"))
        assertEquals(listOf(false, false, true), listOf("ask", "never", "all-access").map(::modeIsDanger))
    }

    @Test fun `只有 Runner 的 claude codebuddy 能切；全部放行要 allowFullAccess（已经放开的总能切回）`() {
        assertFalse(modeAvailability("codex", "active", false, true).can)
        assertFalse(modeAvailability("claude", "readonly", false, true).can)
        modeAvailability("claude", "active", false, false).let { assertTrue(it.can); assertFalse(it.allAccess) }
        modeAvailability("claude", "active", true, false).let { assertTrue(it.can); assertTrue(it.allAccess) }
        modeAvailability("codebuddy", "active", false, true).let { assertTrue(it.can); assertTrue(it.allAccess) }
        modeAvailability("agy", "active", false, true).let { assertTrue(it.can); assertTrue(it.allAccess) }
    }

    // ---- 卡片内容 ----
    @Test fun `kind 兜底、提问读 Decision 投影的选项与多选，老形状兜底`() {
        assertEquals("question", pendingKind(PendingPerm("r", toolName = "AskUserQuestion")))
        assertEquals("signoff", pendingKind(PendingPerm("r", toolName = "拍板", kind = "signoff")))
        assertEquals("bash", pendingKind(PendingPerm("r", toolName = "Bash", kind = "tool")))
        assertEquals("tool", pendingKind(PendingPerm("r", toolName = "Edit", kind = "tool")))
        val legacyInput = buildJsonObject {
            put("questions", buildJsonArray { add(buildJsonObject { put("question", "旧"); put("options", buildJsonArray { }) }) })
        }
        assertEquals(
            QuestionView("走哪边？", listOf(AskOption("左", "近")), true),
            questionOf(PendingPerm("r", question = "走哪边？", options = listOf(AskMetaOption("左", "近")), multiSelect = true, input = legacyInput)),
        )
        val old = buildJsonObject {
            put("questions", buildJsonArray { add(buildJsonObject { put("question", "旧问句"); put("options", buildJsonArray { add(buildJsonObject { put("label", "A") }) }) }) })
        }
        assertEquals(QuestionView("旧问句", listOf(AskOption("A", "")), false), questionOf(PendingPerm("r", brief = "x", input = old)))
        assertEquals("A、C", multiAnswer(listOf("A", "C")))
        val so = PendingPerm(
            "action:deliver:t1",
            toolName = "拍板",
            brief = "可交付放行：修 CI",
            decisionId = "t1:action:deliver:t1",
            kind = "signoff",
            rememberLimit = "none",
            question = "分支已就绪\n摘要：全绿",
            options = listOf(AskMetaOption("预发布并上线"), AskMetaOption("仅放预发布")),
            gate = "other",
        )
        assertEquals(
            SignoffView("可交付放行：修 CI", "分支已就绪\n摘要：全绿", listOf(AskOption("预发布并上线", ""), AskOption("仅放预发布", "")), "other"),
            signoffOf(so),
        )
        assertEquals("", signoffOf(PendingPerm("action:a", brief = "同一句", kind = "signoff", question = "同一句")).summary)
        assertTrue(signoffNeedsConfirm("evolve", "上线", listOf(AskOption("上线", ""), AskOption("不上线", ""))))
        assertFalse(signoffNeedsConfirm("evolve", "不上线", listOf(AskOption("上线", ""), AskOption("不上线", ""))))
        assertFalse(signoffNeedsConfirm("other", "预发布并上线", listOf(AskOption("预发布并上线", ""))))
        assertTrue(signoffConfirmMessage("evolve")!!.contains("重启 daemon"))
        assertEquals(null, signoffConfirmMessage("other"))
    }

    // ---- 会话 DTO 的真实形状（对着 bun scripts/dev-web.ts 的 seed 抓的）：at 是 ISO 串，Long 会把整份 AgentState 解挂 ----
    @Test fun `pending 带 decisionId policy rememberLimit，at 是 ISO 串也能解`() {
        val json = """{"turn":"idle","approvalMode":"ask","fullAccess":false,"providerId":"claude","pending":[
            {"requestId":"approval-request","at":"2026-11-04T11:50:11.931Z","kind":"bash","toolName":"Bash","input":{"command":"git push origin master"},
             "brief":"Bash: git push origin master","remember":{"kind":"bash","pattern":"git push","risky":true},
             "decisionId":"20261104-ctap:approval-request","policy":{"verdict":"ask","why":"推到受保护分支 master"},"rememberLimit":"any"},
            {"requestId":"apr-demo-q","at":"2026-11-04T11:47:05.281Z","kind":"question","question":"空号率的分母用哪个？",
             "options":[{"label":"全部外呼","description":"含未接通，和老报表口径一致"},{"label":"已接通","description":"只算接通的，数值会偏高"}],
             "toolName":"AskUserQuestion","brief":"空号率的分母用哪个？","input":{"questions":[{"question":"空号率的分母用哪个？","options":[]}]},
             "decisionId":"20261104-dmqa:apr-demo-q","policy":null,"rememberLimit":"none","multiSelect":false},
            {"requestId":"legacy","at":1700000000000,"toolName":"Edit","brief":"Edit: a.ts"}]}"""
        val s = AppJson.decodeFromString<AgentState>(json)
        assertEquals("ask", s.approvalMode)
        val (bash, q, legacy) = s.pending
        assertEquals("20261104-ctap:approval-request", bash.decisionId)
        assertEquals("推到受保护分支 master", policyWhy(bash))
        assertEquals(1793793011931L, bash.atMs)
        assertEquals("any", bash.rememberLimit)
        assertEquals(QuestionView("空号率的分母用哪个？", listOf(AskOption("全部外呼", "含未接通，和老报表口径一致"), AskOption("已接通", "只算接通的，数值会偏高")), false), questionOf(q))
        assertEquals(off("none"), rememberOptions(q.rememberLimit).filter { it.disabled }.map { it.value })
        assertEquals(null, legacy.decisionId)
        assertEquals(1700000000000L, legacy.atMs)
        assertEquals("", policyWhy(legacy))
    }

    @Test fun `SSE decision：只认这个会话的；坏帧不算`() {
        val d = """{"id":"t1:r","taskId":"t1","sessionId":"t1","requestId":"r","kind":"bash","subject":{"toolName":"Bash","brief":""},"state":"decided","requestedAt":"$AT"}"""
        assertTrue(decisionConcerns(d, "t1"))
        assertFalse(decisionConcerns(d, "t2"))
        assertFalse(decisionConcerns("not json", "t1"))
        assertEquals("deny", decisionFromErrorBody("""{"ok":false,"errorCode":"DECISION_ALREADY_SETTLED","msg":"x","decision":{"id":"a","outcome":{"by":"human","choice":"deny","at":"$AT"}}}""")?.outcome?.choice)
        assertEquals(null, decisionFromErrorBody(""))
    }

    // ---- 胶囊条一键批准（移动端加的一列；iOS DecisionModelTests 同一张表）----
    // 列：state · kind · policy.verdict · rememberLimit · risky → 能不能一键批准（risky=null：老 daemon 没下发，退回只看 rememberLimit）
    @Test fun `胶囊条一键批准：只给策略判 ask 的非高危工具 Bash`() {
        data class Row(val state: String, val kind: String, val verdict: String?, val limit: String?, val risky: Boolean?, val ok: Boolean)
        val table = listOf(
            Row("pending", "bash", "ask", "any", null, true),       // 老 daemon：策略问人、能记三档
            Row("pending", "bash", "ask", "any", false, true),      // 服务端说不高危
            Row("pending", "bash", "ask", "any", true, false),      // git push origin HEAD:master：rememberLimit=any 但命中风险键表 → 必须进卡
            Row("pending", "bash", "ask", "session", false, false), // rememberLimit=session 仍按高危
            Row("pending", "tool", "ask", "any", null, true),       // WebFetch 之类
            Row("pending", "bash", "ask", "none", null, false),     // 策略人工门：必须进卡逐次确认
            Row("pending", "bash", "ask", "none", false, false),    // 凭据请求没有高危键，仍不能一键批
            Row("pending", "bash", "ask", "unknown", false, false), // 不认识的限制不放宽
            Row("pending", "bash", "ask", "session", null, false),  // 高危（rm -rf / force-push）：必须打开卡看「为什么问你」
            Row("pending", "bash", "ask", null, null, false),       // 会话没读到、rememberLimit 不知道：按高危处理
            Row("pending", "bash", "allow", "any", null, false),    // 策略本来放行（全部问我档才会停在这）：不是 ask
            Row("pending", "bash", "deny", "any", false, false),    // 策略说别做：打开看
            Row("pending", "bash", null, "any", false, false),      // 策略没开：没人替你看过
            Row("pending", "question", "ask", "none", null, false), // 提问要答案，不能一键「批准」
            Row("pending", "question", "ask", "any", false, false),
            Row("pending", "signoff", "ask", "any", false, false),  // 拍板永远不能一键批准，必须打开选选项
            Row("pending", "signoff", null, "none", false, false),
            Row("decided", "bash", "ask", "any", null, false),      // 已经答过
            Row("expired", "bash", "ask", "any", null, false),
        )
        for (r in table) {
            val d = dec(state = r.state, kind = r.kind).copy(policy = r.verdict?.let { ai.ownward.app.data.DecisionPolicy(it, "why") }, risky = r.risky)
            assertEquals(r.toString(), r.ok, quickApprovable(d, r.limit))
        }
        // Decision 自带 rememberLimit（服务端 srv3）优先于会话 DTO 那条；字段缺失（老 daemon）才用会话的
        val risky = dec().copy(policy = ai.ownward.app.data.DecisionPolicy("ask", "why"), rememberLimit = "session")
        assertEquals("session", effectiveRememberLimit(risky, "any"))
        assertFalse(quickApprovable(risky, effectiveRememberLimit(risky, "any")))
        val safe = dec().copy(policy = ai.ownward.app.data.DecisionPolicy("ask", "why"), rememberLimit = "any")
        assertTrue(quickApprovable(safe, effectiveRememberLimit(safe, null)))   // 会话没读也能一键批准
        assertEquals("none", effectiveRememberLimit(dec(), "none"))             // 老 daemon：回退会话 DTO
        assertEquals(null, effectiveRememberLimit(dec(), null))
        assertEquals("any", decisionToPerm(safe).rememberLimit)                // 自己拼的卡也带上它
        // 解码：缺 risky 字段（老 daemon）= null，照旧按 rememberLimit 判；带 risky=true 的 git push 推受保护分支不给一键
        val base = """"id":"t:r","taskId":"t","sessionId":"t","requestId":"r","kind":"bash","subject":{"toolName":"Bash","command":"git push origin HEAD:master","brief":"Bash: git push origin HEAD:master"},"policy":{"verdict":"ask","why":"推到受保护分支"},"state":"pending","requestedAt":"$AT","rememberLimit":"any""""
        val old = AppJson.decodeFromString<Decision>("{$base}")
        assertEquals(null, old.risky)
        assertTrue(quickApprovable(old, effectiveRememberLimit(old, null)))
        val flagged = AppJson.decodeFromString<Decision>("{$base,\"risky\":true}")
        assertEquals(true, flagged.risky)
        assertFalse(quickApprovable(flagged, effectiveRememberLimit(flagged, null)))
        assertEquals(false, AppJson.decodeFromString<Decision>("{$base,\"risky\":false}").risky)
        // toolName 是 AskUserQuestion 的老形状（kind 缺省）也当提问
        assertFalse(quickApprovable(dec(kind = "tool", subject = DecisionSubject("AskUserQuestion", brief = "q")).copy(policy = ai.ownward.app.data.DecisionPolicy("ask", "")), "any"))
    }

    @Test fun `列表一句话与谁答的（web pendingSentence outcomeText 同表）`() {
        assertEquals("需要你批准 Bash: git push origin master", pendingSentence(dec()))
        assertEquals("需要你批准 Bash: find data/releases -maxdepth 2 -type…", pendingSentence(dec(subject = DecisionSubject("Bash", "find data/releases -maxdepth 2 -type l -name node_modules -delete", ""))))
        assertEquals("需要你批准 WebFetch: https://x.invalid", pendingSentence(dec(kind = "tool", subject = DecisionSubject("WebFetch", brief = "WebFetch: https://x.invalid"))))
        assertEquals("等你回答：空号率的分母用哪个？", pendingSentence(dec(kind = "question", subject = DecisionSubject("AskUserQuestion", brief = "", question = "空号率的分母用哪个？"))))
        assertEquals("等你拍板：可交付放行：修复公开仓持续集成故障", pendingSentence(dec(kind = "signoff", subject = DecisionSubject("拍板", brief = "可交付放行：修复公开仓持续集成故障", question = "分支已就绪"))))
        assertEquals("", pendingSentence(null))
        assertEquals("1 个等你拍板", capsuleHeadline(1, "signoff"))
        assertEquals("agent 在等你回答", capsuleHeadline(1, "question"))
        assertEquals("1 个等你审批", capsuleHeadline(1, "bash"))
        assertEquals("3 个等你处理", capsuleHeadline(3, "signoff"))
        assertEquals(OutcomeText("策略", "允许"), outcomeText(dec("decided", DecisionOutcome("policy", "allow", at = AT))))
        assertEquals(OutcomeText("你（飞书）", "拒绝：别推"), outcomeText(dec("decided", DecisionOutcome("human", "deny", answer = "别推", at = AT, via = "lark"))))
        assertEquals("超时", outcomeText(dec("expired", DecisionOutcome("timeout", "deny", at = AT))).by)
        assertEquals(OutcomeText("你", "允许（记住：本任务）"), outcomeText(dec("decided", DecisionOutcome("human", "allow", remember = "session", at = AT, via = "web"))))
        assertEquals(listOf("policy", "rule", "human", "timeout", "all-access"), BY_LABEL.keys.toList())
    }

    @Test fun `SSE decision 对胶囊条：pending 新增进条且只提醒一次，decided expired 出条`() {
        val p = dec()
        assertEquals(BarChange.Added(p, true), barChange(emptyList(), emptySet(), p))
        assertEquals(BarChange.Added(p, false), barChange(emptyList(), setOf("t:r"), p))   // 提醒过的（轮询先拉到 / 重连重放）不再震
        assertEquals(BarChange.None, barChange(listOf(p), emptySet(), p))
        assertEquals(BarChange.Removed("t:r"), barChange(listOf(p), emptySet(), dec("decided", DecisionOutcome("human", "allow", at = AT))))
        assertEquals(BarChange.Removed("t:r"), barChange(listOf(p), emptySet(), dec("expired")))
        assertEquals(BarChange.None, barChange(emptyList(), emptySet(), dec("decided")))
        // Decision 自己拼的卡：rememberLimit 不知道 = 只能「只这一次」
        val perm = decisionToPerm(dec())
        assertEquals("t:r", perm.decisionId)
        assertEquals(listOf("session", "window", "global"), rememberOptions(perm.rememberLimit).filter { it.disabled }.map { it.value })
        assertEquals("bash", pendingKind(perm))

        // 会话底部队列合并拍板并按时间去重排序
        val runnerPerm = PendingPerm("r1", toolName = "Bash", at = kotlinx.serialization.json.JsonPrimitive("2026-11-04T10:00:05.000Z"), brief = "Bash: ls", decisionId = "t1:r1", kind = "bash")
        val s1 = Decision(
            id = "t1:action:deliver:t1", taskId = "t1", sessionId = "t1", requestId = "action:deliver:t1", kind = "signoff",
            origin = "action", actionId = "deliver:t1", gate = "evolve",
            subject = DecisionSubject("拍板", brief = "可交付放行", question = "分支已就绪", options = listOf(AskMetaOption("预发布并上线"), AskMetaOption("暂不发布"))),
            state = "pending", requestedAt = "2026-11-04T10:00:00.000Z", rememberLimit = "none", risky = false,
        )
        val otherTask = s1.copy(id = "t2:action:deliver:t2", taskId = "t2", sessionId = "t2", requestId = "action:deliver:t2", requestedAt = "2026-11-04T09:59:00.000Z")
        val settled = s1.copy(id = "t1:action:old", requestId = "action:old", state = "decided", requestedAt = "2026-11-04T09:58:00.000Z")
        val merged = mergeTaskPending(listOf(runnerPerm), listOf(s1, s1, otherTask, settled), "t1")
        assertEquals(listOf("action:deliver:t1", "r1"), merged.map { it.requestId })
        assertEquals("signoff", pendingKind(merged[0]))
        assertEquals("evolve", merged[0].gate)
        assertEquals("none", merged[0].rememberLimit)
        assertEquals(listOf("预发布并上线", "暂不发布"), signoffOf(merged[0]).options.map { it.label })
    }
}
