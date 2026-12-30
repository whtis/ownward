package ai.ownward.app.ui

import ai.ownward.app.data.ActiveEngineSpec
import ai.ownward.app.data.AgentState
import ai.ownward.app.data.AppJson
import ai.ownward.app.data.ApiException
import ai.ownward.app.data.PendingPerm
import ai.ownward.app.data.QueuedView
import ai.ownward.app.data.StateSnapshot
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class HandoffTest {
    @Test fun idleOwnedSessionCanHandoff() {
        assertNull(handoffBlockReason(AgentState(backend = "claude")))
    }

    @Test fun busyStatesExplainWhyHandoffIsBlocked() {
        assertEquals("当前轮次运行中，请等待结束或先中断", handoffBlockReason(AgentState(turn = "running")))
        assertEquals("有待处理的审批，请先确认", handoffBlockReason(AgentState(pending = listOf(PendingPerm("p")))))
        assertEquals("有排队消息，请先等待发送或撤回", handoffBlockReason(AgentState(queued = listOf(QueuedView(id = "q")))))
        assertEquals("仅 ownward 持有输入权时可切换", handoffBlockReason(AgentState(control = "external")))
    }

    @Test fun engineLabelPrefersProviderThenBackendAndSupportsOldDaemon() {
        assertEquals("codebuddy", engineLabel("claude-bg", backend = "claude", providerId = "codebuddy"))
        assertEquals("codebuddy", engineLabel("claude-bg", backend = "codebuddy"))
        assertEquals("codebuddy", engineLabel("codebuddy-bg"))
        assertEquals("claude", engineLabel("claude-bg"))
    }

    @Test fun onlyUnknownOutcomePolicyErrorRequestsStrongConfirmation() {
        assertEquals(true, needsUnknownHandoffConfirmation(ApiException(400, "confirm", "SESSION_HANDOFF_UNKNOWN_CONFIRM_REQUIRED")))
        assertEquals(false, needsUnknownHandoffConfirmation(ApiException(400, "other", "SESSION_BUSY")))
        assertEquals(false, needsUnknownHandoffConfirmation(IllegalStateException("SESSION_HANDOFF_UNKNOWN_CONFIRM_REQUIRED")))
    }

    @Test fun sessionCapabilitiesMatchExactModelSpecificContract() {
        assertEquals(
            linkedMapOf(
                "gpt-6-astra" to listOf("low", "medium", "high", "xhigh", "max", "ultra"),
    "gpt-5.6-sol" to listOf("low", "medium", "high", "xhigh", "max", "ultra"),
                "gpt-5.6-terra" to listOf("low", "medium", "high", "xhigh", "max", "ultra"),
                "gpt-5.6-luna" to listOf("low", "medium", "high", "xhigh", "max"),
                "gpt-5.5" to listOf("low", "medium", "high", "xhigh"),
                "gpt-5.3-codex-spark" to listOf("low", "medium", "high", "xhigh"),
            ),
            WORK_CODEX_MODEL_EFFORTS,
        )
        assertEquals(listOf("low", "medium", "high", "xhigh", "max"), workProviderEfforts("claude", "sonnet"))
        assertEquals(listOf("minimal") + workProviderEfforts("claude", "sonnet"), workProviderEfforts("codebuddy", "hy3"))
        assertEquals(emptyList<String>(), workProviderEfforts("codex", "gpt-5.5-pro"))
        assertEquals("gpt-5.6-sol", workProviderDefaultModel("codex"))
        assertEquals("gpt-5.6-sol", workProviderHandoffModel("codex"))
    }

    @Test fun defaultServerModelListStillExposesAllKnownTaskModels() {
        assertEquals(
            listOf("gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.3-codex-spark"),
            workProviderModels("codex", mapOf("codex" to listOf("gpt-5.6-sol"))),
        )
    }

    @Test fun modelChangesChooseSupportedDefaultAndLegacyPairsCannotSubmit() {
        assertEquals("high", workProviderDefaultEffort("codex", "gpt-5.3-codex-spark"))
        assertEquals("low", workProviderDefaultEffort("codex", "gpt-5.6-sol"))
        assertEquals("", workProviderDefaultEffort("claude", "sonnet"))
        assertEquals(true, workProviderSelectionIsValid("codex", "gpt-5.6-sol", "ultra"))
        assertEquals(false, workProviderSelectionIsValid("codex", "gpt-5.6-luna", "ultra"))
        assertEquals(false, workProviderSelectionIsValid("codex", "gpt-5.5-pro", "xhigh"))
    }

    @Test fun dispatchDefaultsPreserveProviderDefaultAndRepairOnlyIllegalExplicitEffort() {
        assertEquals("", normalizedDispatchDefaultEffort("codex", "gpt-5.6-sol", null))
        assertEquals("", normalizedDispatchDefaultEffort("codex", "gpt-5.6-sol", ""))
        assertEquals("ultra", normalizedDispatchDefaultEffort("codex", "gpt-5.6-sol", "ultra"))
        assertEquals("medium", normalizedDispatchDefaultEffort("codex", "gpt-5.6-luna", "ultra"))
    }

    @Test fun dispatchFormPrefersActiveEngineBeforeDispatchDefaults() {
        fun snap(json: String) = AppJson.decodeFromString<StateSnapshot>(json)
        // 1. activeEngine 非空时覆盖 dispatchDefaults
        assertEquals(
            ActiveEngineSpec(provider = "codex", model = "gpt-5.6-sol", effort = "xhigh"),
            resolveDispatchDefaultEngine(snap("""{"activeEngine":{"provider":"codex","model":"gpt-5.6-sol","effort":"xhigh"},"dispatchDefaults":{"provider":"claude","model":"opus","effort":"max"}}""")),
        )
        // 2. activeEngine 留空 effort 时不借用 dispatchDefaults.effort（留空让服务端回落各引擎默认）
        assertEquals(
            ActiveEngineSpec(provider = "codex", model = "gpt-5.6-sol", effort = ""),
            resolveDispatchDefaultEngine(snap("""{"activeEngine":{"provider":"codex","model":"gpt-5.6-sol","effort":""},"dispatchDefaults":{"provider":"codex","model":"gpt-5.6-sol","effort":"ultra"}}""")),
        )
        // 3. activeEngine 留空 model 时回落该引擎默认，不串入 dispatchDefaults.model
        assertEquals(
            ActiveEngineSpec(provider = "codex", model = "gpt-5.6-sol", effort = ""),
            resolveDispatchDefaultEngine(snap("""{"activeEngine":{"provider":"codex","model":"","effort":""},"dispatchDefaults":{"provider":"claude","model":"opus","effort":"high"}}""")),
        )
        // 4. activeEngine 未设时回落 dispatchDefaults（含旧 codex 开关）
        assertEquals(
            ActiveEngineSpec(provider = "codex", model = "gpt-5.6-sol", effort = "ultra"),
            resolveDispatchDefaultEngine(snap("""{"activeEngine":{"provider":"","model":"","effort":""},"dispatchDefaults":{"provider":"codex","model":"gpt-5.6-sol","effort":"ultra"}}""")),
        )
        assertEquals(
            ActiveEngineSpec(provider = "codex", model = "gpt-5.6-sol", effort = ""),
            resolveDispatchDefaultEngine(snap("""{"dispatchDefaults":{"codex":true}}""")),
        )
        // 5. 两者都未设时默认 claude
        assertEquals(
            ActiveEngineSpec(provider = "claude", model = "", effort = ""),
            resolveDispatchDefaultEngine(snap("""{}""")),
        )
    }

    @Test fun sameProviderAllowsOneOmittedSentinelButCrossProviderRequiresConcretePair() {
        assertEquals(true, workProviderSelectionIsValid("codex", "", "ultra", allowOmitted = true))
        assertEquals(true, workProviderSelectionIsValid("codex", "gpt-5.6-luna", "", allowOmitted = true))
        assertEquals(false, workProviderSelectionIsValid("codex", "", "ultra"))
        assertEquals(false, workProviderSelectionIsValid("codex", "gpt-5.6-luna", ""))
        assertEquals(false, workProviderSelectionIsValid("codex", "", "unsupported", allowOmitted = true))
    }

    @Test fun sameProviderNoopIsBlockedButModelOrEffortChangeIsNot() {
        assertEquals(true, sessionConfigIsNoop("codex", "gpt-5.6-sol", "medium", "codex", "gpt-5.6-sol", "medium"))
        assertEquals(false, sessionConfigIsNoop("codex", "gpt-5.6-sol", "medium", "codex", "gpt-5.6-sol", "high"))
        assertEquals(false, sessionConfigIsNoop("codex", "gpt-5.6-sol", "medium", "claude", "sonnet", "medium"))
    }

    @Test fun agentStateDecodesProviderModelAndEffortWithLegacyFallback() {
        val state = AppJson.decodeFromString<AgentState>(
            """{"backend":"claude","providerId":"codex","model":"gpt-5.6-sol","effort":"xhigh"}""",
        )
        assertEquals("codex", agentProvider(state))
        assertEquals("gpt-5.6-sol", state.model)
        assertEquals("xhigh", state.effort)
        assertEquals("codex · gpt-5.6-sol · xhigh", sessionIdentityLabel(state))
        assertEquals("claude", agentProvider(AgentState(backend = "claude")))
        assertEquals("claude · 默认模型", sessionIdentityLabel(AgentState(backend = "claude")))
    }
}
