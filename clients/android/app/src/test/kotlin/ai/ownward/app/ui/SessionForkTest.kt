package ai.ownward.app.ui

import ai.ownward.app.data.AgentState
import ai.ownward.app.data.AppJson
import ai.ownward.app.data.PendingPerm
import ai.ownward.app.data.QueuedView
import ai.ownward.app.data.SessionLineageEntry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SessionForkTest {
    @Test fun serverExplainsAllRestrictionsIncludingOlderUnknownClients() {
        mapOf(
            "main" to "主会话无法分叉", "not_engine" to "仅后台引擎会话可分叉",
            "read_only" to "只读会话无法分叉", "resetting" to "会话正在切换",
            "no_history" to "请先完成一轮对话", "unsupported" to "此引擎不支持分叉",
            "disabled" to "尚未启用 Codex 分叉", "future" to "暂时无法分叉",
        ).forEach { (code, label) ->
            val state = AppJson.decodeFromString<AgentState>("""{"providerId":"codex","forkUnavailableReason":"$code"}""")
            assertEquals(label, forkBlockReason(state, null))
        }
    }

    @Test fun forkingDoesNotRequireInputControlOrAnIdleOrigin() {
        val state = AgentState(backend = "claude", control = "observing", turn = "running",
            pending = listOf(PendingPerm("p")), queued = listOf(QueuedView(id = "q")))
        for (provider in listOf("codex", "claude", "pi")) {
            assertNull(forkBlockReason(state.copy(providerId = provider), "forked"))
        }
        assertEquals("主会话无法分叉", forkBlockReason(state, "role-main"))
        assertEquals("主会话无法分叉", forkBlockReason(state, "org-main"))
        assertEquals("只读会话无法分叉", forkBlockReason(state.copy(operability = "read-only"), null))
        assertEquals("此引擎不支持分叉", forkBlockReason(state.copy(providerId = "agy"), null))
        assertEquals("请先完成一轮对话", forkBlockReason(state.copy(lineage = listOf(SessionLineageEntry(current = true))), null))
    }

    @Test fun inheritableCodexTierRequiresCodexProviderAndValidTier() {
        val fast = AppJson.decodeFromString<AgentState>("""{"providerId":"codex","codexServiceTier":"priority","forkGuidePage":"v1"}""")
        assertEquals("priority", fast.inheritableCodexTier)
        assertEquals("v1", fast.forkGuidePage)
        val std = AppJson.decodeFromString<AgentState>("""{"backend":"codex","codexServiceTier":"default"}""")
        assertEquals("default", std.inheritableCodexTier)
        val claude = AppJson.decodeFromString<AgentState>("""{"providerId":"claude","codexServiceTier":"priority"}""")
        assertNull(claude.inheritableCodexTier)
        val bad = AppJson.decodeFromString<AgentState>("""{"providerId":"codex","codexServiceTier":"fast"}""")
        assertNull(bad.inheritableCodexTier)
    }
}
