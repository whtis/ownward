// 跨引擎接力（对齐 android ui/HandoffTest.kt）：不能切的原因、引擎标签回退链、二次确认的判定。
import Foundation
import Testing
@testable import Ownward

private func state(_ json: String) throws -> AgentState {
    try JSONDecoder().decode(AgentState.self, from: Data(json.utf8))
}

@Suite(.lang(.zh))
struct HandoffTests {
    @Test func 空闲且ownward持有输入权的会话可以切() throws {
        #expect(handoffBlockReason(try state(#"{"control":"ownward","backend":"claude"}"#)) == nil)
    }

    @Test func 忙碌状态逐条说清为什么不能切() throws {
        #expect(handoffBlockReason(try state(#"{"control":"ownward","turn":"running"}"#))
            == "当前轮次运行中，请等待结束或先中断")
        #expect(handoffBlockReason(try state(#"{"control":"ownward","pending":[{"requestId":"p"}]}"#))
            == "有待处理的审批，请先确认")
        #expect(handoffBlockReason(try state(#"{"control":"ownward","queued":[{"id":"q"}]}"#))
            == "有排队消息，请先等待发送或撤回")
        #expect(handoffBlockReason(try state(#"{"control":"external"}"#))
            == "仅 ownward 持有输入权时可切换")
        #expect(handoffBlockReason(try state(#"{"control":"ownward","operability":"read-only"}"#))
            == "会话已归档，不能切换")
    }

    @Test func 引擎标签优先provider其次backend_老daemon回退mode() {
        #expect(engineLabel("claude-bg", backend: "claude", providerId: "codebuddy") == "codebuddy")
        #expect(engineLabel("claude-bg", backend: "codebuddy") == "codebuddy")
        #expect(engineLabel("codebuddy-bg") == "codebuddy")
        #expect(engineLabel("claude-bg") == "claude")
        #expect(engineLabel("codex-bg") == "codex")
    }

    @Test func 只有结果未知这一个策略错误才要求强确认() {
        #expect(needsUnknownHandoffConfirmation(
            ApiError(code: 400, message: "confirm", errorCode: "SESSION_HANDOFF_UNKNOWN_CONFIRM_REQUIRED")))
        #expect(!needsUnknownHandoffConfirmation(
            ApiError(code: 400, message: "other", errorCode: "SESSION_BUSY")))
        #expect(!needsUnknownHandoffConfirmation(URLError(.timedOut)))
    }

    @Test func 会话能力精确匹配模型矩阵() {
        #expect(workCodexModelEfforts == [
            "gpt-6-astra": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "gpt-5.6-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
            "gpt-5.6-terra": ["low", "medium", "high", "xhigh", "max", "ultra"],
            "gpt-5.6-luna": ["low", "medium", "high", "xhigh", "max"],
            "gpt-5.5": ["low", "medium", "high", "xhigh"],
            "gpt-5.3-codex-spark": ["low", "medium", "high", "xhigh"],
        ])
        #expect(workProviderEfforts("claude", model: "sonnet") == ["low", "medium", "high", "xhigh", "max"])
        #expect(workProviderEfforts("codebuddy", model: "hy3") == ["minimal"] + workProviderEfforts("claude", model: "sonnet"))
        #expect(workProviderEfforts("codex", model: "gpt-5.5-pro").isEmpty)
        #expect(workProviderDefaultModel("codex") == "gpt-5.6-sol")
        #expect(workProviderHandoffModel("codex") == "gpt-5.6-sol")
    }

    @Test func 服务端默认模型表只有sol时_仍补齐所有任务模型() {
        #expect(workProviderModels("codex", providers: ["codex": ["gpt-5.6-sol"]]) == [
            "gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.3-codex-spark",
        ])
    }

    @Test func 模型变化选择受支持默认值_旧非法组合不能提交() {
        #expect(workProviderDefaultEffort("codex", model: "gpt-5.3-codex-spark") == "high")
        #expect(workProviderDefaultEffort("codex", model: "gpt-5.6-sol") == "low")
        #expect(workProviderDefaultEffort("claude", model: "sonnet") == "")
        #expect(workProviderSelectionIsValid("codex", model: "gpt-5.6-sol", effort: "ultra"))
        #expect(!workProviderSelectionIsValid("codex", model: "gpt-5.6-luna", effort: "ultra"))
        #expect(!workProviderSelectionIsValid("codex", model: "gpt-5.5-pro", effort: "xhigh"))
    }

    @Test func 派发默认值保留Provider默认_只修复非法显式深度() {
        #expect(normalizedDispatchDefaultEffort("codex", model: "gpt-5.6-sol", configured: nil) == "")
        #expect(normalizedDispatchDefaultEffort("codex", model: "gpt-5.6-sol", configured: "") == "")
        #expect(normalizedDispatchDefaultEffort("codex", model: "gpt-5.6-sol", configured: "ultra") == "ultra")
        #expect(normalizedDispatchDefaultEffort("codex", model: "gpt-5.6-luna", configured: "ultra") == "medium")
    }

    @Test func 派发表单默认引擎优先活跃引擎再回落派发兜底() throws {
        func snap(_ json: String) throws -> StateSnapshot {
            try JSONDecoder().decode(StateSnapshot.self, from: Data(json.utf8))
        }
        // 1. activeEngine 非空时覆盖 dispatchDefaults
        #expect(resolveDispatchDefaultEngine(try snap(
            #"{"activeEngine":{"provider":"codex","model":"gpt-5.6-sol","effort":"xhigh"},"dispatchDefaults":{"provider":"claude","model":"opus","effort":"max"}}"#
        )) == ActiveEngineSpec(provider: "codex", model: "gpt-5.6-sol", effort: "xhigh"))
        // 2. activeEngine 留空 effort 时不借用 dispatchDefaults.effort（留空让服务端回落各引擎默认）
        #expect(resolveDispatchDefaultEngine(try snap(
            #"{"activeEngine":{"provider":"codex","model":"gpt-5.6-sol","effort":""},"dispatchDefaults":{"provider":"codex","model":"gpt-5.6-sol","effort":"ultra"}}"#
        )) == ActiveEngineSpec(provider: "codex", model: "gpt-5.6-sol", effort: ""))
        // 3. activeEngine 留空 model 时回落该引擎默认，不串入 dispatchDefaults.model
        #expect(resolveDispatchDefaultEngine(try snap(
            #"{"activeEngine":{"provider":"codex","model":"","effort":""},"dispatchDefaults":{"provider":"claude","model":"opus","effort":"high"}}"#
        )) == ActiveEngineSpec(provider: "codex", model: "gpt-5.6-sol", effort: ""))
        // 4. activeEngine 未设时回落 dispatchDefaults（含旧 codex 开关）
        #expect(resolveDispatchDefaultEngine(try snap(
            #"{"activeEngine":{"provider":"","model":"","effort":""},"dispatchDefaults":{"provider":"codex","model":"gpt-5.6-sol","effort":"ultra"}}"#
        )) == ActiveEngineSpec(provider: "codex", model: "gpt-5.6-sol", effort: "ultra"))
        #expect(resolveDispatchDefaultEngine(try snap(
            #"{"dispatchDefaults":{"codex":true}}"#
        )) == ActiveEngineSpec(provider: "codex", model: "gpt-5.6-sol", effort: ""))
        // 5. 两者都未设时默认 claude
        #expect(resolveDispatchDefaultEngine(try snap(#"{}"#))
            == ActiveEngineSpec(provider: "claude", model: "", effort: ""))
    }

    @Test func 同Provider允许单个省略哨兵_跨Provider仍要求具体组合() {
        #expect(workProviderSelectionIsValid("codex", model: "", effort: "ultra", allowOmitted: true))
        #expect(workProviderSelectionIsValid("codex", model: "gpt-5.6-luna", effort: "", allowOmitted: true))
        #expect(!workProviderSelectionIsValid("codex", model: "", effort: "ultra"))
        #expect(!workProviderSelectionIsValid("codex", model: "gpt-5.6-luna", effort: ""))
        #expect(!workProviderSelectionIsValid("codex", model: "", effort: "unsupported", allowOmitted: true))
    }

    @Test func 接力请求省略空哨兵字段() {
        let body = devHandoffBody(
            id: "task 1", providerId: "codex", confirmUnknownOutcome: false,
            model: "", effort: "high", reason: "manual-reconfigure")
        #expect(body["model"] == nil)
        #expect(body["effort"] == .string("high"))
    }

    @Test func 同Provider无变化会被拦截_修改模型或深度则允许() {
        #expect(sessionConfigIsNoop(
            currentProvider: "codex", currentModel: "gpt-5.6-sol", currentEffort: "medium",
            provider: "codex", model: "gpt-5.6-sol", effort: "medium"))
        #expect(!sessionConfigIsNoop(
            currentProvider: "codex", currentModel: "gpt-5.6-sol", currentEffort: "medium",
            provider: "codex", model: "gpt-5.6-sol", effort: "high"))
        #expect(!sessionConfigIsNoop(
            currentProvider: "codex", currentModel: "gpt-5.6-sol", currentEffort: "medium",
            provider: "claude", model: "sonnet", effort: "medium"))
    }

    @Test func 状态可解码Provider模型和思考深度_老daemon回退backend() throws {
        let decoded = try state(#"{"backend":"claude","providerId":"codex","model":"gpt-5.6-sol","effort":"xhigh"}"#)
        #expect(agentProvider(decoded) == "codex")
        #expect(decoded.model == "gpt-5.6-sol")
        #expect(decoded.effort == "xhigh")
        #expect(sessionIdentityLabel(decoded) == "codex · gpt-5.6-sol · xhigh")
        let legacy = try state(#"{"backend":"claude"}"#)
        #expect(agentProvider(legacy) == "claude")
        #expect(sessionIdentityLabel(legacy) == "claude · 默认模型")
    }
}

// 额度胶囊（对齐 web/tasks.js usagePillHtml、android ui/UsageLabelTest.kt）：标签格式、距重置时间、变色阈值
@Suite(.lang(.zh))
struct UsageLabelTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)   // 2027-01-15T08:00:00Z
    private func usage(_ json: String) throws -> ProvidersUsage {
        try JSONDecoder().decode(ProvidersUsage.self, from: Data(json.utf8))
    }

    @Test func 按引擎取对应家的窗口并带距重置时间() throws {
        let u = try usage(#"{"ok":true,"claude":{"windows":[{"label":"5h","seconds":18000,"percent":46.4,"resetsAt":"2027-01-15T11:10:00.000Z"},{"label":"周","seconds":604800,"percent":42,"resetsAt":"2027-01-17T10:00:00+00:00"}]},"codex":{"windows":[{"label":"周","seconds":604800,"percent":91}],"plan":"pro"}}"#)
        #expect(usageLabel(u.usage(for: "claude"), now: now) == "额度 5h 46%(3h10m) · 周 42%(2d2h)")
        #expect(usageLabel(u.usage(for: "codex"), now: now) == "额度 周 91%")
        #expect(usageLabel(u.usage(for: "codebuddy"), now: now) == nil)
        #expect(usageSeverity(u.usage(for: "codex")) == 2)
        #expect(usageSeverity(u.usage(for: "claude")) == 0)
    }

    @Test func AGY按组显示已用与真实重置时间() throws {
        let u = try usage(#"{"agy":{"status":"ok","windows":[{"group":"Gemini","label":"5h","seconds":18000},{"group":"Claude/GPT","label":"5h","seconds":18000,"percent":77,"resetsAt":"2020-01-01T01:00:00Z"},{"group":"Gemini","label":"5h","seconds":18000,"percent":46.4,"resetsAt":"2027-01-15T11:10:00.000Z"},{"group":"Claude/GPT","label":"周","seconds":604800,"percent":99.8}]}}"#)
        #expect(agyUsageLabel(u.usage(for: "agy"), now: now) == "已用\nGemini · 5h 46%，3h10m 后重置\nClaude/GPT · 周 >99%")
        #expect(u.usage(for: "claude") == nil)
        #expect(agyUsageLabel(try usage(#"{"agy":{"status":"sign_in"}}"#).agy) == "请检查 agy 登录")
        #expect(agyUsageLabel(nil) == "暂无额度数据")
    }

    @Test func 过期或坏掉的重置时间不画括号() throws {
        #expect(usageEta("not-a-date", now: now) == "")
        #expect(usageEta("2027-01-15T07:59:00Z", now: now) == "")
        #expect(usageEta("2027-01-15T08:45:00Z", now: now) == "45m")
        #expect(usageLabel(nil, now: now) == nil)
        #expect(usageLabel(try usage(#"{"claude":{"windows":[]}}"#).claude, now: now) == nil)
    }
}
