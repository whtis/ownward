package ai.ownward.app.ui

import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.QueuedView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// 共享预期表：splitConversation 与 web/src/conversation/split.test.ts、iOS SplitTests.swift 逐条一致（SELF.md 规则 12）
class SplitTest {
    private fun tool(name: String, text: String = "", ts: String = "") = DevMsg("tool", text, name, ts)
    private fun user(text: String, ts: String = "") = DevMsg("user", text, null, ts)
    private fun assistant(text: String, ts: String = "") = DevMsg("assistant", text, null, ts)
    private fun image() = tool("image", "🖼 图片 ×1")
    private fun thinking(text: String = "想一想") = DevMsg("thinking", text)
    private fun sys(text: String, name: String? = null) = DevMsg("system", text, name)

    private fun checkInvariant(msgs: List<DevMsg>, segs: List<Segment>) {
        assertEquals(msgs.indices.toList(), segs.flatMap { it.main + it.process }.sorted())
        for (s in segs) {
            assertEquals(s.main.sorted(), s.main)
            assertEquals(s.process.sorted(), s.process)
        }
    }

    @Test fun `主会话的任务结论和目录变脏留在主对话`() {
        val seg = splitConversation(listOf(user("改"), assistant("开了"), sys("做完了", "role-report"), sys("脏了", "role-dirty")))[0]
        assertEquals(listOf(0, 1, 2, 3), seg.main)
        assertEquals(0, seg.errors)
    }

    @Test fun `纯问答一段全在主对话`() {
        assertEquals(
            listOf(Segment(0, listOf(0, 1), emptyList(), 0, 0, 0, false)),
            splitConversation(listOf(user("几点了"), assistant("三点"))),
        )
    }

    @Test fun `干活的一段`() {
        val msgs = listOf(user("改一下"), assistant("我先看看"), tool("Read", "a.ts"), thinking(), tool("Edit", "a.ts"), assistant("改好了"))
        val segs = splitConversation(msgs)
        assertEquals(1, segs.size)
        assertEquals(listOf(0, 5), segs[0].main)
        assertEquals(listOf(1, 2, 3, 4), segs[0].process)
        assertEquals(listOf(2, 1, 0), listOf(segs[0].tools, segs[0].thinking, segs[0].errors))
        assertEquals(listOf("a.ts"), segmentEdits(msgs, segs[0]))
        checkInvariant(msgs, segs)
    }

    @Test fun `还在跑的一段回复先不认结论`() {
        val msgs = listOf(user("改一下"), tool("Read", "a.ts"), assistant("看完了，接下来改"))
        val live = splitConversation(msgs, running = true)
        assertTrue(live[0].running)
        assertEquals(listOf(0), live[0].main)
        assertEquals(listOf(1, 2), live[0].process)
        checkInvariant(msgs, live)
        val done = splitConversation(msgs, running = false)
        assertEquals(listOf(0, 2), done[0].main)
        assertFalse(done[0].running)
    }

    @Test fun `真错误留在主对话并计数_工具报错进过程但计数`() {
        val msgs = listOf(user("跑测试"), tool("⚠️ 出错", "exit 1"), sys("⚠️ 撞到限流：5h 窗口用完", "error"), sys("⚠️ Codex 警告（本轮照常继续）：x", "warning"))
        val segs = splitConversation(msgs)
        assertEquals(listOf(0, 2, 3), segs[0].main)
        assertEquals(listOf(1), segs[0].process)
        assertEquals(2, segs[0].errors)
        assertEquals(2, latestErrors(segs))
        checkInvariant(msgs, segs)
    }

    @Test fun `截图与结构化提问留在主对话且为分界`() {
        val msgs = listOf(user("出个方案"), assistant("先读代码"), tool("Read", "src/a.ts"), assistant("完整方案"), tool("AskUserQuestion", "1. 选哪个？"), image())
        val segs = splitConversation(msgs)
        assertEquals(listOf(0, 3, 4, 5), segs[0].main)
        assertEquals(listOf(1, 2), segs[0].process)
        checkInvariant(msgs, segs)
    }

    @Test fun `后台任务通知与legacy失败按同口径切分`() {
        val msgs = listOf(
            user("跑"), tool("Bash", "nohup"), assistant("已在后台跑"),
            sys("⚠️ 后台任务 b1 → completed：ok", "error"),
            sys("后台任务 b2 → failed：x", "background"),
            tool("Read", "out.log"), assistant("跑完了"),
            sys("⚠️ 上一轮的后台任务 b3 → stopped：x", "warning"),
        )
        val segs = splitConversation(msgs)
        assertEquals(listOf(0, 2, 6, 7), segs[0].main)
        assertEquals(listOf(1, 3, 4, 5), segs[0].process)
        assertEquals(0, segs[0].errors)
        checkInvariant(msgs, segs)
    }

    @Test fun `停下来等人时agent刚说的那句留在主对话`() {
        val msgs = listOf(user("跑全量"), tool("Bash", "verify &"), assistant("在后台跑"), sys("⏳ 还有 1 个后台任务在跑，跑完会自动汇报"))
        assertTrue(bgWaiting(msgs, "running"))
        assertEquals(listOf(0), splitConversation(msgs, running = true, paused = false)[0].main)
        val paused = splitConversation(msgs, running = true, paused = true)
        assertEquals(listOf(0, 2), paused[0].main)
        assertEquals(listOf(1, 3), paused[0].process)
        checkInvariant(msgs, paused)
    }

    @Test fun `随机序列守住不变量`() {
        val pool = listOf(
            { user("u") }, { assistant("a") }, { tool("Read") }, { tool("⚠️ 出错") }, ::image,
            { thinking() }, { sys("s") }, { sys("e", "error") }, { sys("w", "warning") },
            { sys("进程退出 (code 1)") }, { sys("h", "handoff") }, { sys("⚠️ 后台任务 b → completed：ok", "error") },
        )
        var seed = 7L
        fun rnd(): Double { seed = (seed * 1103515245L + 12345L) % 2147483648L; return seed.toDouble() / 2147483648.0 }
        repeat(100) {
            val n = (rnd() * 30).toInt()
            val msgs = List(n) { pool[(rnd() * pool.size).toInt()]() }
            for (r in listOf(false, true)) for (p in listOf(false, true)) checkInvariant(msgs, splitConversation(msgs, r, p))
        }
    }

    @Test fun `轮次选择、用时汇总与乐观消息收敛`() {
        val msgs = listOf(
            user("一", "2026-12-05T01:00:00.000Z"),
            tool("Edit", "src/a.ts", "2026-12-05T01:00:10.000Z"),
            assistant("好", "2026-12-05T01:00:45.000Z"),
            user("二", "2026-12-05T01:01:00.000Z"),
            tool("✎ 文件", "update src/b.ts\nadd src/c.ts"),
            assistant("改好", "2026-12-05T01:01:12.000Z"),
        )
        val segs = splitConversation(msgs)
        assertEquals(1, pickSegment(segs, 0, null))
        assertEquals(0, pickSegment(segs, 0, 0))
        assertEquals(1, pickSegment(segs, 100, 103))
        assertEquals("二", segmentTitle(segs[1], msgs, 0, 1))
        val sum0 = segmentSummary(segs[0], msgs)
        assertEquals(1, sum0.tools)
        assertEquals(1, sum0.edits)
        assertEquals(45_000L, sum0.durationMs)
        assertEquals(listOf("src/b.ts", "src/c.ts"), segmentEdits(msgs, segs[1]))

        val compactMsgs = listOf(
            user("继续", "2026-12-08T02:52:44.000Z"),
            sys("⏳ 正在压缩上下文（/compact）…"),
            sys("已切换引擎", "handoff"),
            sys("已从原会话分叉", "fork"),
            assistant("好了", "2026-12-08T03:00:44.000Z"),
            DevMsg(role = "system", name = "compact", text = "系统已自动压缩上下文", ts = "2026-12-08T05:00:44.000Z"),
        )
        val compactSegs = splitConversation(compactMsgs)
        assertEquals(1, compactSegs.size)
        assertEquals(listOf(0, 2, 3, 4, 5), compactSegs[0].main)
        assertEquals(listOf(1), compactSegs[0].process)
        assertEquals(0, compactSegs[0].errors)
        assertEquals(8 * 60_000L, segmentSummary(compactSegs[0], compactMsgs).durationMs)
        checkInvariant(compactMsgs, compactSegs)

        val opts = listOf(
            OptimisticSend("1", "二", baseUserCount = 1),
            OptimisticSend("2", "还在路上", baseUserCount = 2),
            OptimisticSend("3", "排队那条", baseUserCount = 2),
            OptimisticSend("4", "失败保留", baseUserCount = 2, failedError = "timeout"),
        )
        val left = reconcileOptimistic(opts, msgs, listOf(QueuedView("q1", "排队那条")))
        assertEquals(listOf("2", "4"), left.map { it.id })
    }

    @Test fun `交付回执留主对话不拉长用时且解码完整`() {
        val json = """
            {
              "messages": [
                { "role": "user", "text": "修弹窗", "ts": "2026-12-07T08:00:00.000Z" },
                { "role": "tool", "name": "Edit", "text": "a.tsx", "ts": "2026-12-07T08:00:30.000Z" },
                { "role": "assistant", "text": "请点请求坞", "ts": "2026-12-07T08:01:00.000Z" },
                {
                  "role": "system",
                  "name": "delivery-receipt",
                  "text": "已上线生产",
                  "ts": "2026-12-07T11:30:00.000Z",
                  "receipt": {
                    "id": "dlv-1",
                    "kind": "delivery",
                    "taskId": "20261207-wt4n",
                    "title": "可交付放行",
                    "choiceLabel": "预发布并上线",
                    "actedAt": "2026-12-07T11:30:00.000Z",
                    "endedAt": "2026-12-07T11:36:00.000Z",
                    "via": "web",
                    "action": "stage-ship",
                    "status": "shipped",
                    "branch": "ownward/20261207-wt4n",
                    "targetBranch": "master",
                    "commitSha": "7eda0fa3",
                    "pushed": true,
                    "deployed": true
                  }
                }
              ],
              "turn": "idle"
            }
        """.trimIndent()
        val st = ai.ownward.app.data.AppJson.decodeFromString<ai.ownward.app.data.AgentState>(json)
        assertEquals(false, st.hasActiveDeliveryReceipt)
        val r = st.messages.last().receipt!!
        assertEquals("shipped", r.status)
        assertEquals("7eda0fa3", r.commitSha)
        assertEquals("master", r.targetBranch)
        assertEquals(true, r.pushed)
        assertEquals(true, r.deployed)

        val segs = splitConversation(st.messages)
        checkInvariant(st.messages, segs)
        assertEquals(1, segs.size)
        assertEquals(listOf(0, 2, 3), segs[0].main)
        assertEquals(60_000L, segmentDurationMs(segs[0], st.messages))
        val (beforeProc, afterProc) = splitMainForProc(segs[0].main, st.messages)
        assertEquals(listOf(0, 2), beforeProc)
        assertEquals(listOf(3), afterProc)

        val activeJson = """
            {
              "messages": [
                {
                  "role": "system",
                  "name": "delivery-receipt",
                  "text": "等待空闲",
                  "ts": "2026-12-08T03:00:00.000Z",
                  "receipt": {
                    "id": "dlv-2",
                    "kind": "delivery",
                    "taskId": "t2",
                    "title": "交付放行",
                    "choiceLabel": "预发布并上线",
                    "actedAt": "2026-12-08T03:00:00.000Z",
                    "status": "waiting_idle",
                    "phase": "等待生产 Runner 空闲升级生产"
                  }
                }
              ],
              "turn": "idle"
            }
        """.trimIndent()
        val activeSt = ai.ownward.app.data.AppJson.decodeFromString<ai.ownward.app.data.AgentState>(activeJson)
        assertEquals(true, activeSt.hasActiveDeliveryReceipt)
    }

    @Test fun `结构化调用计数、文件归因、顶栏状态与验证摘要与三端同表`() {
        val msgs = listOf(
            user("修复", "2026-12-09T02:35:00.000Z"),
            DevMsg(role = "tool", name = "Edit", toolName = "Edit", callId = "e-fail", text = "src/bad.ts", ts = "2026-12-09T02:35:05.000Z"),
            DevMsg(role = "tool", name = "⚠️ Edit", toolName = "Edit", callId = "e-fail", outcome = "error", text = "not found", ts = "2026-12-09T02:35:06.000Z"),
            DevMsg(role = "tool", name = "mcp_agy-fast_fast_apply_edits", toolName = "mcp_agy-fast_fast_apply_edits", callId = "ae-1", text = "apply", ts = "2026-12-09T02:35:10.000Z"),
            DevMsg(role = "tool", name = "⚠️ mcp_agy-fast_fast_apply_edits", toolName = "mcp_agy-fast_fast_apply_edits", callId = "ae-1", outcome = "partial", editedPaths = listOf("src/a.ts", "src/b.ts"), text = "Partial", ts = "2026-12-09T02:35:11.000Z"),
            DevMsg(role = "tool", name = "Bash", toolName = "Bash", callId = "v-1", text = "./verify.sh", ts = "2026-12-09T02:35:15.000Z"),
            DevMsg(role = "tool", name = "↳ Bash", toolName = "Bash", callId = "v-1", outcome = "ok", text = "6/6 pass", ts = "2026-12-09T02:35:20.000Z"),
            DevMsg(role = "tool", name = "验证", callId = "v-1", text = "./verify.sh", verify = ai.ownward.app.data.ToolVerify("verify.sh", "./verify.sh", true), ts = "2026-12-09T02:35:20.000Z"),
            assistant("全部完成", "2026-12-09T02:35:25.000Z"),
        )
        val segs = splitConversation(msgs)
        assertTrue(segs[0].hasCallIds)
        assertEquals(3, segs[0].toolCalls)
        assertEquals(7, segs[0].tools)
        assertEquals(2, segs[0].toolErrors)
        assertEquals(0, segs[0].systemErrors)
        assertEquals(SegmentEditsResult(listOf("src/a.ts", "src/b.ts"), true), segmentEditsDetail(msgs, segs[0]))
        val teOk = matchSegmentTurnEnd(msgs, segs, 0, listOf(ai.ownward.app.data.TurnEnd("completed", "2026-12-09T02:35:26.000Z", "c1")))
        assertEquals(null, segmentAlert(segs[0], msgs, teOk))
        assertEquals(VerifySummary("✓ verify.sh", "ok"), formatVerifySummary(segmentVerifications(msgs, segs[0])))

        // 认证失效、零工具错误 → 顶栏明确「本轮失败」
        val authFail = listOf(user("查一下", "2026-12-09T02:10:00.000Z"), sys("⚠️ 登录过期", "error"))
        val authSegs = splitConversation(authFail)
        assertEquals(0, authSegs[0].toolErrors)
        assertEquals(1, authSegs[0].systemErrors)
        assertEquals("failed", segmentAlert(authSegs[0], authFail, ai.ownward.app.data.TurnEnd("failed", "2026-12-09T02:10:02.000Z"))?.kind)

        // 多范围验证一败一过 → 验证未通过 + 摘要
        val multiVer = listOf(
            user("测试", "2026-12-09T02:30:00.000Z"),
            DevMsg(role = "tool", name = "验证", text = "bun test", verify = ai.ownward.app.data.ToolVerify("bun test", "bun test", false)),
            DevMsg(role = "tool", name = "验证", text = "tsc", verify = ai.ownward.app.data.ToolVerify("tsc", "tsc", true)),
            assistant("单测挂", "2026-12-09T02:30:07.000Z"),
        )
        val multiSegs = splitConversation(multiVer)
        assertEquals("verify_failed", segmentAlert(multiSegs[0], multiVer, ai.ownward.app.data.TurnEnd("completed", "2026-12-09T02:30:08.000Z"))?.kind)
        assertEquals("bad", formatVerifySummary(segmentVerifications(multiVer, multiSegs[0]))?.tone)
    }
}
