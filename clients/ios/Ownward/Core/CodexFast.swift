import Foundation
import Observation

/// Ownward 的全局新线程默认值；不用于推断已存在 Codex 线程的实际档位。
struct CodexFastCatalog: Equatable, Sendable {
    let preference: String
    let cli: String?
    let effective: String?
    let source: String
    let defaultModel: String
    let capabilities: [String: Bool]

    init?(raw: JSONValue) {
        guard let codex = raw["codex"], let info = codex["serviceTier"],
              let preference = info["preference"]?.stringValue, ["auto", "default", "priority"].contains(preference),
              let source = info["source"]?.stringValue, ["cli", "ownward"].contains(source) else { return nil }
        self.preference = preference
        self.source = source
        cli = Self.tier(info["cli"]?.stringValue)
        effective = Self.tier(info["effective"]?.stringValue)
        defaultModel = [codex["defaultModel"]?.stringValue, codex["cliDefault"]?["model"]?.stringValue, codex["models"]?.arrayValue?.first?["slug"]?.stringValue].compactMap { $0 }.first { !$0.isEmpty } ?? ""
        var capabilities: [String: Bool] = [:]
        for model in codex["models"]?.arrayValue ?? [] {
            guard let slug = model["slug"]?.stringValue, let fast = model["fast"] else { continue }
            switch fast { case .object: capabilities[slug] = true; case .null, .bool(false): capabilities[slug] = false; default: break }
        }
        self.capabilities = capabilities
    }

    private init(preference: String, previous: Self) {
        self.preference = preference; effective = preference; source = "ownward"
        cli = previous.cli; defaultModel = previous.defaultModel; capabilities = previous.capabilities
    }
    static func tier(_ value: String?) -> String? { value == "priority" || value == "default" ? value : nil }
    var isOn: Bool { effective == "priority" }
    func canToggle(model: String?) -> Bool { isOn || capabilities[model?.isEmpty == false ? model! : defaultModel] == true }
    func confirmed(_ preference: String) -> Self { Self(preference: preference, previous: self) }
    static func preference(in snapshot: JSONValue) -> String? {
        guard let effective = snapshot["effective"], let providers = effective["providers"], let codex = providers["codex"] else { return nil }
        let value = codex["serviceTier"]?.stringValue ?? "auto"
        return ["auto", "default", "priority"].contains(value) ? value : nil
    }
    static func patch(digest: String, preference: String) -> [String: JSONValue] {
        ["sourceDigest": .string(digest), "patches": .array([.object([
            "op": .string("set"), "path": .string("/providers/codex/serviceTier"), "value": .string(preference),
        ])])]
    }
}

@MainActor @Observable
final class CodexFastStore {
    private(set) var catalog: CodexFastCatalog?
    private(set) var saving = false
    private(set) var error: String?
    private var revision = 0
    private let read: @Sendable (String) async throws -> JSONValue
    private let write: @Sendable ([String: JSONValue]) async throws -> JSONValue

    init(read: @escaping @Sendable (String) async throws -> JSONValue,
         write: @escaping @Sendable ([String: JSONValue]) async throws -> JSONValue) {
        self.read = read; self.write = write
    }
    func blocksSend(_ provider: String?) -> Bool { saving && (provider == nil || provider == "" || provider == "codex") }
    func refresh() async {
        guard !saving else { return }
        revision += 1
        let request = revision
        do {
            let raw = try await read("/api/providers/catalog")
            guard request == revision, !saving else { return }
            catalog = CodexFastCatalog(raw: raw)
        } catch { /* 保留最近确认的值；未载入时按钮不可用。 */ }
    }
    func toggle(model: String?) async {
        guard !saving, let current = catalog, current.canToggle(model: model) else { return }
        saving = true; error = nil; revision += 1
        let next = current.isOn ? "default" : "priority"
        do {
            let snapshot = try await read("/api/settings/effective")
            guard let digest = snapshot["sourceDigest"]?.stringValue, !digest.isEmpty else { throw failure(tr("生效配置读不到", "Could not read settings")) }
            guard CodexFastCatalog.preference(in: snapshot) == current.preference else {
                throw failure(tr("Fast 设置已在别处更新，请重试", "Fast changed elsewhere. Please try again."))
            }
            let response = try await write(CodexFastCatalog.patch(digest: digest, preference: next))
            guard response["ok"]?.boolValue != false else { throw failure(response["error"]?["message"]?.stringValue ?? tr("保存失败", "Save failed")) }
            let confirmed: JSONValue
            if let returned = response["snapshot"] { confirmed = returned }
            else { confirmed = try await read("/api/settings/effective") }
            guard confirmed["sourceDigest"]?.stringValue?.isEmpty == false,
                  CodexFastCatalog.preference(in: confirmed) == next else {
                throw failure(tr("无法确认 Fast 设置，请刷新后重试", "Could not confirm Fast. Refresh before retrying."))
            }
            catalog = current.confirmed(next)
        } catch {
            let serverMessage = (error as? ApiError)?.body.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) }?["error"]?["message"]?.stringValue
            self.error = serverMessage ?? error.userMessage
        }
        saving = false
        // 更新 CLI 来源和模型能力；绝不重放失败的写请求。
        await refresh()
    }
    private func failure(_ message: String) -> ApiError { ApiError(code: -1, message: message) }
}

/// 按连接对象而非 URL 缓存，换 token / 换设备都拿到新状态。旧请求只能修改旧连接的 store。
@MainActor private struct CodexFastConnection {
    weak var client: OwnwardClient?
    let store: CodexFastStore
    static var stores: [ObjectIdentifier: CodexFastConnection] = [:]
}
extension OwnwardClient {
    @MainActor var codexFast: CodexFastStore {
        CodexFastConnection.stores = CodexFastConnection.stores.filter { $0.value.client != nil }
        let key = ObjectIdentifier(self)
        if let existing = CodexFastConnection.stores[key] { return existing.store }
        let store = CodexFastStore(read: { [weak self] path in
            guard let self else { throw CancellationError() }
            return try await self.get(path)
        }, write: { [weak self] body in
            guard let self else { throw CancellationError() }
            return try await self.post("/api/config", body)
        })
        CodexFastConnection.stores[key] = CodexFastConnection(client: self, store: store)
        return store
    }
}
