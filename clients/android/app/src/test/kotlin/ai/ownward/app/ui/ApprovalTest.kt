package ai.ownward.app.ui

import ai.ownward.app.data.*
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ApprovalTest {
    @Test
    fun rememberHintScopeText() {
        val h1 = RememberHint(kind = "bash", pattern = "git push", risky = false)
        assertEquals("「git push」这类命令", h1.scopeText())

        val h2 = RememberHint(kind = "tool", pattern = "Edit", risky = false)
        assertEquals("Edit 工具", h2.scopeText())
    }

    @Test
    fun approvalCenterIngestAndFilter() {
        // 胶囊条读 /api/decisions?state=pending：只留 pending，最早等的排前面；rememberLimit 没读到时不许一键批准
        val center = ApprovalCenter(OwnwardClient("http://127.0.0.1:4517", "token"))
        fun d(id: String, at: String, state: String = "pending") = ai.ownward.app.data.Decision(
            id = id, taskId = id.substringBefore(":"), requestId = id.substringAfter(":"), kind = "bash", state = state, requestedAt = at,
            policy = ai.ownward.app.data.DecisionPolicy("ask", "推 master"),
        )
        center.ingest(listOf(d("t2:r2", "2026-11-04T10:00:02.000Z"), d("t1:r1", "2026-11-04T10:00:01.000Z"), d("t3:r3", "2026-11-04T10:00:00.000Z", "decided")))
        assertEquals(listOf("t1:r1", "t2:r2"), center.items.map { it.id })
        assertEquals(2, center.pending.size)
        assertEquals(false, center.canQuickApprove(center.items[0]))
        assertEquals("t1:r1", center.permOf(center.items[0]).decisionId)

        // 拍板（交付放行卡）不触发会话 pending 补拉、不可一键批、markSettled 立刻移出
        val signoff = Decision(
            id = "20261205-cyet:action:deliver:20261205-cyet",
            taskId = "20261205-cyet",
            sessionId = "20261205-cyet",
            requestId = "action:deliver:20261205-cyet",
            kind = "signoff",
            origin = "action",
            actionId = "deliver:20261205-cyet",
            gate = "other",
            subject = DecisionSubject("拍板", brief = "可交付放行：修复故障", question = "分支已就绪", options = listOf(AskMetaOption("预发布并上线"), AskMetaOption("暂不发布"))),
            state = "pending",
            requestedAt = "2026-11-04T10:00:00.000Z",
            rememberLimit = "none",
            risky = false,
        )
        center.ingest(listOf(signoff))
        assertFalse(center.canQuickApprove(signoff))
        assertFalse(center.needsSessionPerm(signoff))
        val perm = center.permOf(signoff)
        assertEquals("signoff", pendingKind(perm))
        assertEquals(listOf("预发布并上线", "暂不发布"), signoffOf(perm).options.map { it.label })
        center.markSettled(signoff.id)
        assertTrue(center.items.isEmpty())
    }
}
