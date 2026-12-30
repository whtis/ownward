import Foundation
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct ForkAndQuotaTests {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    @Test func forkIgnoresInputQueueAndRunningState() throws {
        let state = try decode(AgentState.self, #"{"providerId":"codex","control":"external","turn":"running","pending":[{"requestId":"r"}],"queued":[{"id":"a"}]}"#)
        #expect(forkUnavailableMessage(state, taskKind: nil) == nil)
        let fresh = try decode(AgentState.self, #"{"backend":"claude","lineage":[{"current":true,"nativeRef":null}]}"#)
        #expect(forkUnavailableMessage(fresh, taskKind: nil) == "请先完成一轮对话")
        for kind in ["role-main", "org-main"] {
            #expect(forkUnavailableMessage(state, taskKind: kind) == "主会话不能分叉")
        }
        for provider in ["claude", "pi", "codex"] {
            let legacy = try decode(AgentState.self, #"{"backend":"\#(provider)"}"#)
            #expect(forkUnavailableMessage(legacy, taskKind: nil) == nil)
        }
        for provider in ["", "codebuddy", "agy"] {
            let legacy = try decode(AgentState.self, #"{"backend":"\#(provider)"}"#)
            #expect(forkUnavailableMessage(legacy, taskKind: nil) != nil)
        }
        for code in ["main", "not_engine", "read_only", "resetting", "no_history", "unsupported", "disabled", "unknown"] {
            let unavailable = try decode(AgentState.self, #"{"backend":"claude","forkUnavailableReason":"\#(code)"}"#)
            #expect(forkUnavailableMessage(unavailable, taskKind: nil) != nil)
        }
    }

    @Test func forkOnlyOpensNewTaskOnSuccess() throws {
        let accepted = try decode(DispatchResult.self, #"{"ok":true,"id":"ignored","task":{"id":"fork"}}"#)
        #expect(try accepted.forkedTaskID(from: "source") == "fork")
        for json in [#"{"ok":true,"id":"ignored"}"#, #"{"ok":false,"msg":"disabled","task":{"id":"child"}}"#,
                     #"{"task":{"id":"child"}}"#, #"{"ok":true,"task":{"id":"  "}}"#, #"{"ok":true,"task":{"id":"source"}}"#] {
            let result = try decode(DispatchResult.self, json)
            #expect(throws: ApiError.self) { try result.forkedTaskID(from: "source") }
        }
        #expect(OwnwardClient.devForkBody(id: "t1") == ["id": .string("t1")])
        #expect(OwnwardClient.devForkBody(id: "t1", inheritCodexServiceTier: "priority") == ["id": .string("t1"), "inheritCodexServiceTier": .string("priority")])
        #expect(OwnwardClient.devForkBody(id: "t1", inheritCodexServiceTier: "default") == ["id": .string("t1"), "inheritCodexServiceTier": .string("default")])
        #expect(OwnwardClient.devForkBody(id: "t1", inheritCodexServiceTier: "fast") == ["id": .string("t1")])
        let fastCodex = try decode(AgentState.self, #"{"providerId":"codex","codexServiceTier":"priority","forkGuidePage":"v1"}"#)
        #expect(fastCodex.inheritableCodexTier == "priority")
        #expect(fastCodex.forkGuidePage == "v1")
        let claudeWithTier = try decode(AgentState.self, #"{"providerId":"claude","codexServiceTier":"priority"}"#)
        #expect(claudeWithTier.inheritableCodexTier == nil)
    }

    @Test func quotaUsesCurrentProviderOnly() throws {
        let state = try decode(AgentState.self, #"{"backend":"claude","providerId":"codex"}"#)
        let missing = try decode(AgentState.self, "{}")
        let alternate = try decode(AgentState.self, #"{"backend":"codex","quotaUnavailable":true}"#)
        let stale = try decode(AgentState.self, #"{"backend":"claude","stale":true}"#)
        #expect(stale.quotaEngine == nil)
        #expect(missing.quotaEngine == nil)
        #expect(alternate.quotaEngine == nil)
        let data = try decode(ProvidersUsage.self, #"{"claude":{"windows":[{"label":"5h","percent":98}]},"codex":{"windows":[{"label":"周","seconds":604800,"percent":0},{"label":"5h","percent":101},{"label":"1h","percent":99,"resetsAt":"2020-01-01T00:00:00Z"},{"label":"","percent":1}]}}"#)
        let actual = QuotaSnapshot(provider: "codex", response: data)
        let old = QuotaSnapshot(provider: "claude", response: data)
        let failed = QuotaSnapshot(provider: "codex", response: nil)
        let rejected = QuotaSnapshot(provider: "codex", response: try decode(ProvidersUsage.self, #"{"ok":false,"codex":{"windows":[{"label":"5h","percent":94}]}}"#))
        #expect(QuotaReport(engine: state.quotaEngine, snapshot: actual)?.summary == "Codex  已用 周 0%")
        #expect(QuotaReport(engine: state.quotaEngine, snapshot: old)?.message == "加载中…")
        for bad in [failed, rejected] {
            #expect(QuotaReport(engine: state.quotaEngine, snapshot: bad)?.message == "额度刷新失败")
        }
        #expect(QuotaReport(engine: .defaultValue, snapshot: old) == nil)
        #expect(QuotaReport(engine: .init(provider: "pi", model: "", effort: ""), snapshot: old) == nil)
        let otherOnly = try decode(ProvidersUsage.self, #"{"claude":{"windows":[{"label":"5h","percent":1}]}}"#)
        let empty = QuotaSnapshot(provider: "codex", response: otherOnly)
        #expect(QuotaReport(engine: state.quotaEngine, snapshot: empty)?.message == "暂无额度数据")
    }

    @Test func nonDefaultCodexAccountRequiresMatchingSessionEvenWhenPreviewHasSameProvider() throws {
        let session = try decode(AgentState.self, #"{"providerId":"codex"}"#)
        let mismatch = try decode(AgentState.self, #"{"providerId":"codex","quotaUnavailable":true}"#)
        let response = try decode(ProvidersUsage.self, #"{"codex":{"nonDefaultAccount":true,"windows":[{"label":"5h","percent":77}]}}"#)
        let snapshot = QuotaSnapshot(provider: "codex", response: response)
        #expect(QuotaReport(engine: session.quotaEngine, snapshot: snapshot, verifiedSession: true)?.summary == "Codex  已用 5h 77%")
        #expect(QuotaReport(engine: session.quotaEngine, snapshot: snapshot) == nil)
        #expect(QuotaReport(engine: mismatch.quotaEngine, snapshot: snapshot, verifiedSession: true) == nil)
    }

    @Test func agyUsesOnlyExplicitModelGroup() throws {
        let data = try decode(ProvidersUsage.self, #"{"agy":{"status":"ok","windows":[{"group":"Gemini","label":"5h","seconds":18000,"percent":0.2},{"group":"Claude/GPT","label":"周","seconds":604800,"percent":99.8},{"group":"other","label":"5h","seconds":18000,"percent":85}]}}"#)
        let snapshot = QuotaSnapshot(provider: "agy", response: data)
        func report(_ model: String) -> QuotaReport? {
            QuotaReport(engine: .init(provider: "agy", model: model, effort: ""), snapshot: snapshot)
        }
        #expect(report("gemini-4-carbon")?.summary == "AGY Gemini  已用 5h <1%")
        #expect(report("claude-opus-5-5")?.summary == "AGY Claude/GPT  已用 周 >99%")
        #expect(report("gpt-oss-120b-medium")?.summary == "AGY Claude/GPT  已用 周 >99%")
        #expect(report("auto")?.summary == "AGY 模型组额度")
        #expect(report("geminix")?.summary == "AGY 模型组额度")
        #expect(report("Gemini 4")?.summary == "AGY Gemini  已用 5h <1%")
        #expect(report("")?.windows.count == 2)
    }

    @Test func defaultsReflectTargetAndDoNotOverrideSelection() throws {
        let state = try decode(StateSnapshot.self, #"{"activeEngine":{"provider":"codex"},"assistantEngine":{"provider":"agy","model":"gemini-4-neon"}}"#)
        let reply = try decode(AssistantState.self, #"{"replyEngine":{"provider":"claude"}}"#)
        let role = try decode(RoleDetailFull.self, #"{"engine":"agy","model":"gemini-4-carbon"}"#)
        #expect(state.assistantEngine?.provider == "agy")
        #expect(reply.replyEngine?.provider == "claude")
        #expect(ActiveEngineSpec.roleDefault(state: state, role: role)?.provider == "codex")
        let auto = try decode(StateSnapshot.self, #"{"dispatchDefaults":{"provider":"codex"}}"#)
        let resolved = try decode(RoleDetailFull.self, #"{"engine":"agy","draftEngine":{"provider":"claude","model":"sonnet"}}"#)
        #expect(ActiveEngineSpec.roleDefault(state: state, role: resolved)?.provider == "codex")
        #expect(ActiveEngineSpec.roleDefault(state: auto, role: resolved)?.model == "sonnet")
        #expect(ActiveEngineSpec.roleDefault(state: auto, role: role)?.provider == "agy")
        #expect(ActiveEngineSpec.roleDefault(state: auto, role: nil) == nil)
    }
}

@Suite(.lang(.en))
struct EnglishQuotaTests {
    @Test func clearsExpiredWindowAndKeepsWeeklyReading() throws {
        let data = try JSONDecoder().decode(ProvidersUsage.self, from: Data(#"{"claude":{"windows":[{"label":"5h","seconds":18000,"percent":95,"resetsAt":"2027-01-15T08:00:00Z"},{"label":"周","seconds":604800,"percent":10}]}}"#.utf8))
        var snapshot = QuotaSnapshot(provider: "claude", response: data)
        let engine = ActiveEngineSpec(provider: "claude", model: "", effort: "")
        let reset = try #require(snapshot.nextReset)
        let now = reset.addingTimeInterval(-1)
        #expect(QuotaReport(engine: engine, snapshot: snapshot, now: now)?.summary == "Claude  Used 5h 95% · Week 10%")
        snapshot.expire(at: reset)
        #expect(snapshot.nextReset == nil)
        #expect(QuotaReport(engine: engine, snapshot: snapshot, now: reset)?.summary == "Claude  Used Week 10%")
    }
}
