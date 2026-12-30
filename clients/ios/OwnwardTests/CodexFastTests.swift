import Foundation
import Testing
@testable import Ownward

private func fastJSON(_ source: String) throws -> JSONValue { try JSONDecoder().decode(JSONValue.self, from: Data(source.utf8)) }

@MainActor private final class FastTestAPI {
    var preference = "auto"
    var cli: String? = "priority"
    var digest = "one"
    var failWrite = false
    var holdWrite = false
    var writeContinuation: CheckedContinuation<Void, Never>?
    var holdCatalog = false
    var catalogContinuation: CheckedContinuation<Void, Never>?
    var patches: [[String: JSONValue]] = []
    func snapshot() -> JSONValue { .object(["sourceDigest": .string(digest), "effective": .object(["providers": .object(["codex": .object(["serviceTier": .string(preference)])])])]) }
    func catalog() -> JSONValue { .object(["codex": .object([
        "defaultModel": .string("supported"), "serviceTier": .object([
            "preference": .string(preference), "effective": (preference == "auto" ? cli : preference).map(JSONValue.string) ?? .null,
            "cli": cli.map(JSONValue.string) ?? .null, "source": .string(preference == "auto" ? "cli" : "ownward"),
        ]), "models": .array([.object(["slug": .string("supported"), "fast": .object([:])]), .object(["slug": .string("unsupported"), "fast": .null])]),
    ])]) }
    func read(_ path: String) async throws -> JSONValue {
        if path == "/api/settings/effective" { return snapshot() }
        let raw = catalog()
        if holdCatalog { holdCatalog = false; await withCheckedContinuation { catalogContinuation = $0 } }
        return raw
    }
    func write(_ body: [String: JSONValue]) async throws -> JSONValue {
        patches.append(body)
        if holdWrite { await withCheckedContinuation { writeContinuation = $0 } }
        if failWrite { throw ApiError(code: 409, message: "HTTP 409", body: Data(#"{"error":{"code":"STALE_DIGEST","message":"changed elsewhere"}}"#.utf8)) }
        preference = body["patches"]?.arrayValue?.first?["value"]?.stringValue ?? "invalid"
        digest += "-next"
        return .object(["ok": .bool(true), "snapshot": snapshot()])
    }
    func store() -> CodexFastStore { CodexFastStore(read: { try await self.read($0) }, write: { try await self.write($0) }) }
}

@Suite(.lang(.zh)) @MainActor struct CodexFastTests {
    @Test func parsesSourceAndCapabilityWithoutInventingUnknownState() throws {
        let raw = try fastJSON(#"{"codex":{"serviceTier":{"preference":"auto","effective":null,"cli":null,"source":"cli"},"cliDefault":{"model":"cli-model"},"models":[{"slug":"first","fast":null},{"slug":"cli-model","fast":{}},{"slug":"unknown"}]}}"#)
        let catalog = try #require(CodexFastCatalog(raw: raw))
        #expect(catalog.defaultModel == "cli-model")
        #expect(catalog.effective == nil)
        #expect(catalog.canToggle(model: nil))
        #expect(!catalog.canToggle(model: "unknown"))
        #expect(!catalog.canToggle(model: "first"))
        #expect(CodexFastCatalog(raw: try fastJSON(#"{"codex":{}}"#)) == nil)
        let first = try #require(CodexFastCatalog(raw: try fastJSON(#"{"codex":{"serviceTier":{"preference":"auto","effective":null,"source":"cli"},"models":[{"slug":"first","fast":{}}]}}"#)))
        #expect(first.defaultModel == "first")
    }
    @Test func cliFastTurnsOffWithOneExplicitDefaultPatch() async throws {
        let api = FastTestAPI(), store = api.store()
        await store.toggle(model: nil)
        #expect(api.patches.isEmpty)
        await store.refresh()
        #expect(store.catalog?.isOn == true)
        await store.toggle(model: "unsupported")
        #expect(api.patches == [CodexFastCatalog.patch(digest: "one", preference: "default")])
        #expect(store.catalog?.isOn == false)
        await store.toggle(model: "unsupported")
        #expect(api.patches.count == 1)
    }
    @Test func unknownTierCanEnableOnlyWithKnownCapability() async {
        let api = FastTestAPI(); api.cli = nil
        let store = api.store(); await store.refresh()
        #expect(store.catalog?.effective == nil)
        await store.toggle(model: "unknown")
        #expect(api.patches.isEmpty)
        await store.toggle(model: "supported")
        #expect(api.preference == "priority")
        #expect(store.catalog?.isOn == true)
    }
    @Test func conflictReportsReasonAndDoesNotReplayOrPretendSuccess() async {
        let api = FastTestAPI(); api.failWrite = true
        let store = api.store(); await store.refresh(); await store.toggle(model: nil)
        #expect(api.patches.count == 1)
        #expect(store.catalog?.isOn == true)
        #expect(store.error == "changed elsewhere")
        #expect(!store.saving)
        api.failWrite = false; api.preference = "default"
        await store.toggle(model: nil)
        #expect(api.patches.count == 1) // 读到配置与按钮不同：刷新，不自动倒转用户刚改的值。
        #expect(store.catalog?.isOn == false)
    }
    @Test func saveLocksAllCodexEntrypointsAndRepeatedTaps() async {
        let api = FastTestAPI(); api.holdWrite = true
        let store = api.store(); await store.refresh()
        let first = Task { await store.toggle(model: nil) }
        while api.writeContinuation == nil { await Task.yield() }
        #expect(store.saving && store.blocksSend("codex"))
        #expect(!store.blocksSend("claude"))
        #expect(store.blocksSend(nil) && store.blocksSend(""))
        #expect(store.catalog?.isOn == true)
        await store.toggle(model: nil)
        #expect(api.patches.count == 1)
        api.writeContinuation?.resume(); api.writeContinuation = nil
        await first.value
        #expect(!store.saving && !store.blocksSend("codex"))
        #expect(store.catalog?.isOn == false)
    }
    @Test func lateCatalogReadCannotOverwriteConfirmedSave() async {
        let api = FastTestAPI(), store = api.store(); await store.refresh()
        api.holdCatalog = true
        let old = Task { await store.refresh() }
        while api.catalogContinuation == nil { await Task.yield() }
        await store.toggle(model: nil)
        #expect(store.catalog?.isOn == false)
        api.catalogContinuation?.resume(); api.catalogContinuation = nil
        await old.value
        #expect(store.catalog?.isOn == false)
    }
    @Test func connectionsShareWithinClientButNeverAcrossCredentials() throws {
        let first = try #require(OwnwardClient(baseURL: "http://127.0.0.1:1", token: "a"))
        let second = try #require(OwnwardClient(baseURL: "http://127.0.0.1:1", token: "b"))
        #expect(first.codexFast === first.codexFast)
        #expect(first.codexFast !== second.codexFast)
        #expect(first.codexFast.catalog == nil && second.codexFast.catalog == nil)
        first.close(); second.close()
    }
}
