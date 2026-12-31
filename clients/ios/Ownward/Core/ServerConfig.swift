// 多设备列表与独立凭证持久化（对齐 macOS ConnectionManager 与 android data/Settings.kt）：
// - 设备元数据（id / 名称 / URL / 最近连接时间）与当前激活设备指针存 UserDefaults；
// - 每台设备的 API token 独立存入 Keychain（按 `api-token.<profileId>` 隔离，绝不进 UserDefaults）；
// - 升级平滑迁移：首次加载自动将旧版单设备 `ownward.baseURL` + Keychain `api-token` 迁入设备列表并保持连接。
import Foundation
import Observation
import Security

protocol TokenStoring: AnyObject, Sendable {
    func read(_ account: String) throws -> String?
    @discardableResult func write(_ account: String, _ value: String) -> Bool
}

enum Keychain {
    private static let service = "ai.ownward.app"

    static func read(_ account: String) throws -> String? {
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var out: AnyObject?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = out as? Data,
              let token = String(data: data, encoding: .utf8) else { throw ServerProfileError.keychainFailure }
        return token
    }

    static func write(_ account: String, _ value: String) -> Bool {
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if value.isEmpty {
            let status = SecItemDelete(base as CFDictionary)
            return status == errSecSuccess || status == errSecItemNotFound
        }
        // 原地更新，写失败时保留先前成功配对的令牌。
        let data = Data(value.utf8)
        let status = SecItemUpdate(base as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        guard status == errSecItemNotFound else { return status == errSecSuccess }
        var add = base
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
    }
}

final class KeychainTokenStore: TokenStoring, Sendable {
    func read(_ account: String) throws -> String? { try Keychain.read(account) }
    func write(_ account: String, _ value: String) -> Bool { Keychain.write(account, value) }
}

struct ServerProfile: Codable, Hashable, Identifiable, Sendable {
    let id: String
    var name: String
    var baseURL: String
    var lastConnectedAt: TimeInterval?

    var hostDisplay: String {
        guard let u = URL(string: baseURL), let host = u.host, !host.isEmpty else { return baseURL }
        if let port = u.port {
            let isDefault = (u.scheme?.lowercased() == "https" && port == 443) || (u.scheme?.lowercased() == "http" && port == 80)
            if !isDefault { return "\(host):\(port)" }
        }
        return host
    }

    var displayName: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? hostDisplay : trimmed
    }
}

enum ServerProfileError: LocalizedError, Equatable, Sendable {
    case invalidURL
    case duplicateURL(String)
    case notFound
    case requiresPairing
    case keychainFailure

    var errorDescription: String? {
        switch self {
        case .invalidURL:
            return tr("地址格式不对（需要 http:// 或 https:// 开头）", "Invalid URL (must start with http:// or https://)")
        case .duplicateURL(let existingName):
            return tr("列表中已存在相同地址的设备（\(existingName)）", "A device with this address already exists (\(existingName))")
        case .notFound:
            return tr("找不到对应的设备配置", "Device profile not found")
        case .requiresPairing:
            return tr("地址已更改，请输入新主机的令牌，或明确选择无令牌连接。", "The address changed. Enter the new host’s token or choose to connect without a token.")
        case .keychainFailure:
            return tr("无法保存令牌，请解锁设备后重试。", "Could not save the token. Unlock this device and try again.")
        }
    }
}

enum ServerProfileLogic {
    /// 统一归一化服务地址：去首尾空白与尾斜杠、scheme/host 小写化，校验 http/https 与有效主机名
    static func normalizeURL(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !trimmed.isEmpty,
              var comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = comps.host?.lowercased(), !host.isEmpty,
              comps.user == nil, comps.password == nil, comps.query == nil, comps.fragment == nil,
              (1...65535).contains(comps.port ?? 443) else {
            return nil
        }
        comps.scheme = scheme
        comps.host = host
        if comps.port == (scheme == "https" ? 443 : 80) { comps.port = nil }
        return comps.url?.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    static func sameURL(_ lhs: String, _ rhs: String) -> Bool {
        guard let a = normalizeURL(lhs), let b = normalizeURL(rhs) else { return false }
        // 反代的路径也可能区分后端，不能折叠大小写或把转义的斜线当成路径分隔符。
        return a == b
    }

    /// 仅显式选择无令牌时传空串。探测和保存使用同一规则，不向新地址传入旧钥匙串内容。
    static func editedToken(from old: String, to new: String, replacement: String?) throws -> String? {
        if replacement == "" { return "" }
        if let value = replacement?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty { return value }
        guard sameURL(old, new) else { throw ServerProfileError.requiresPairing }
        return nil
    }

    static func relativeConnectedTime(_ ts: TimeInterval, now: TimeInterval = Date().timeIntervalSince1970) -> String {
        let diff = max(0, Int(now - ts))
        if diff < 60 { return tr("刚刚", "Just now") }
        if diff < 3600 {
            let m = diff / 60
            return tr("\(m) 分钟前", "\(m)m ago")
        }
        if diff < 86400 {
            let h = diff / 3600
            return tr("\(h) 小时前", "\(h)h ago")
        }
        let d = diff / 86400
        return tr("\(d) 天前", "\(d)d ago")
    }
}

/// 连接身份快照（供 RootView `.id(settings.config)` 与 client 连接池复用判等；不含 name，改名不重建主壳）
struct ServerConfig: Hashable, Sendable {
    var profileId: String = ""
    var baseURL: String = ""
    var token: String = ""
    var configured: Bool { !baseURL.isEmpty }
}

@MainActor @Observable
final class AppSettings {
    static let legacyURLKey = "ownward.baseURL"
    static let legacyTokenAccount = "api-token"
    static let profilesKey = "ownward.serverProfiles"
    static let activeProfileIdKey = "ownward.activeServerProfileId"
    static let migratedKey = "ownward.serverProfilesMigrated"
    static let unifiedNextKey = "ownward.useUnifiedNextWorkbench"

    private let defaults: UserDefaults
    private let tokenStore: any TokenStoring

    private(set) var profiles: [ServerProfile] = []
    private(set) var activeProfileId: String?
    private(set) var config = ServerConfig()
    private(set) var useUnifiedNextWorkbench = false
    private var cachedClient: (ServerConfig, OwnwardClient)?

    /// 设置页发现新版本但用户按了「以后再说」：设置入口亮红点，直到装上新版或再查确认已是最新
    var updateAvailable = false
    /// 设置页换了界面语言就 +1：RootView 按它重建 MainShell（tr() 是画的时候取值，旧树上的字不会自己变）
    var langRevision = 0
    /// 重建完 MainShell 要落到哪一页（换语言或切换设备时 = 设置页）。只由新树的 onAppear 消费：不走 LinkInbox，
    /// 那个旧树也在监听，可能抢先把它清掉
    var routeAfterRebuild: Route?

    init(defaults: UserDefaults = .standard, tokenStore: any TokenStoring = KeychainTokenStore()) {
        self.defaults = defaults
        self.tokenStore = tokenStore
        self.useUnifiedNextWorkbench = defaults.bool(forKey: Self.unifiedNextKey)
        loadAndMigrate()
    }

    func setUnifiedNextWorkbench(_ enabled: Bool) {
        guard useUnifiedNextWorkbench != enabled else { return }
        useUnifiedNextWorkbench = enabled
        defaults.set(enabled, forKey: Self.unifiedNextKey)
    }

    static func tokenAccount(for profileId: String) -> String {
        "\(legacyTokenAccount).\(profileId)"
    }

    var activeProfile: ServerProfile? {
        guard let id = activeProfileId else { return nil }
        return profiles.first(where: { $0.id == id })
    }

    func profile(id: String) -> ServerProfile? {
        profiles.first(where: { $0.id == id })
    }

    func token(for profileId: String) -> String {
        (try? tokenStore.read(Self.tokenAccount(for: profileId)))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    func hasSavedToken(for profileId: String) -> Bool {
        !token(for: profileId).isEmpty
    }

    /// 兼容旧调用点：按地址追加或更新设备并立即激活
    func save(baseURL: String, token: String) {
        _ = try? addOrUpdateDevice(baseURL: baseURL, token: token, name: "", activate: true)
    }

    /// 新增设备（同地址时原地更新不产生脏重复；新地址追加进列表不覆盖原有设备）
    @discardableResult
    func addOrUpdateDevice(
        baseURL: String,
        token: String,
        name: String = "",
        activate: Bool = true,
        now: TimeInterval = Date().timeIntervalSince1970
    ) throws -> ServerProfile {
        guard let normalized = ServerProfileLogic.normalizeURL(baseURL) else {
            throw ServerProfileError.invalidURL
        }
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)

        let saved: ServerProfile
        if let idx = profiles.firstIndex(where: { ServerProfileLogic.sameURL($0.baseURL, normalized) }) {
            if !trimmedToken.isEmpty, !tokenStore.write(Self.tokenAccount(for: profiles[idx].id), trimmedToken) {
                throw ServerProfileError.keychainFailure
            }
            profiles[idx].baseURL = normalized
            if !trimmedName.isEmpty {
                profiles[idx].name = trimmedName
            }
            if activate {
                profiles[idx].lastConnectedAt = now
            }
            saved = profiles[idx]
        } else {
            let profile = ServerProfile(
                id: UUID().uuidString,
                name: trimmedName,
                baseURL: normalized,
                lastConnectedAt: activate ? now : nil
            )
            if !trimmedToken.isEmpty, !tokenStore.write(Self.tokenAccount(for: profile.id), trimmedToken) {
                throw ServerProfileError.keychainFailure
            }
            profiles.insert(profile, at: 0)
            saved = profile
        }

        persistProfiles()
        if activate {
            activeProfileId = saved.id
            defaults.set(saved.id, forKey: Self.activeProfileIdKey)
        }
        syncConfig()
        return saved
    }

    /// 同一地址编辑时 nil 表示沿用原令牌。换地址必须重新配对，并使用独立的钥匙串账号。
    @discardableResult
    func updateDevice(
        id: String,
        baseURL: String,
        token: String?,
        name: String,
        activate: Bool = false,
        now: TimeInterval = Date().timeIntervalSince1970
    ) throws -> ServerProfile {
        guard let idx = profiles.firstIndex(where: { $0.id == id }) else {
            throw ServerProfileError.notFound
        }
        guard let normalized = ServerProfileLogic.normalizeURL(baseURL) else {
            throw ServerProfileError.invalidURL
        }
        if let conflict = profiles.first(where: { $0.id != id && ServerProfileLogic.sameURL($0.baseURL, normalized) }) {
            throw ServerProfileError.duplicateURL(conflict.displayName)
        }

        let old = profiles[idx]
        let replacement = try ServerProfileLogic.editedToken(from: old.baseURL, to: normalized, replacement: token)
        let changed = !ServerProfileLogic.sameURL(old.baseURL, normalized)
        let updated = ServerProfile(
            id: changed ? UUID().uuidString : old.id,
            name: name.trimmingCharacters(in: .whitespacesAndNewlines),
            baseURL: normalized,
            lastConnectedAt: activate ? now : (changed ? nil : old.lastConnectedAt)
        )
        if let replacement, !tokenStore.write(Self.tokenAccount(for: updated.id), replacement) {
            throw ServerProfileError.keychainFailure
        }
        profiles[idx] = updated
        persistProfiles()
        if activate || activeProfileId == id {
            activeProfileId = updated.id
            defaults.set(updated.id, forKey: Self.activeProfileIdKey)
        }
        syncConfig()
        if changed { tokenStore.write(Self.tokenAccount(for: id), "") }
        return updated
    }

    /// 仅重命名设备（不改连接标识，不打断当前活跃连接）
    @discardableResult
    func renameDevice(id: String, name: String) -> ServerProfile? {
        guard let idx = profiles.firstIndex(where: { $0.id == id }) else { return nil }
        profiles[idx].name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let updated = profiles[idx]
        persistProfiles()
        return updated
    }

    /// 切换当前激活设备（严格单连接互斥：切走时关闭旧连接池）
    @discardableResult
    func activateDevice(
        id: String,
        fallbackHostName: String? = nil,
        now: TimeInterval = Date().timeIntervalSince1970
    ) throws -> ServerProfile {
        guard let idx = profiles.firstIndex(where: { $0.id == id }) else {
            throw ServerProfileError.notFound
        }
        if profiles[idx].name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           let host = fallbackHostName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !host.isEmpty {
            profiles[idx].name = host
        }
        profiles[idx].lastConnectedAt = now
        let updated = profiles[idx]
        persistProfiles()
        activeProfileId = id
        defaults.set(id, forKey: Self.activeProfileIdKey)
        syncConfig()
        return updated
    }

    /// 删除设备：清理独立钥匙串令牌；若删除的是当前已连接设备，安全断开并回落未连接引导态
    func deleteDevice(id: String) {
        guard let idx = profiles.firstIndex(where: { $0.id == id }) else { return }
        profiles.remove(at: idx)
        tokenStore.write(Self.tokenAccount(for: id), "")
        persistProfiles()
        if activeProfileId == id {
            activeProfileId = nil
            defaults.removeObject(forKey: Self.activeProfileIdKey)
        }
        syncConfig()
    }

    /// 配置不变就复用同一个 client（无状态，但 URLSession 连接池值得共享）
    var client: OwnwardClient? {
        guard config.configured else { return nil }
        if let (c, client) = cachedClient, c == config { return client }
        cachedClient?.1.close()
        cachedClient = nil
        guard let client = OwnwardClient(baseURL: config.baseURL, token: config.token) else { return nil }
        cachedClient = (config, client)
        return client
    }

    /// 连接对象随档案、令牌或地址变化而替换，即使切出又切回也不能消费旧连接的迟到回包。
    func canUseDraftPage(_ source: OwnwardClient) -> Bool {
        activeProfile?.lastConnectedAt != nil && client === source && !source.isClosed && DraftModelPage.endpoint(source) != nil
    }

    // MARK: - 持久化加载与老配置迁移

    private func loadAndMigrate() {
        if let data = defaults.data(forKey: Self.profilesKey),
           let decoded = try? JSONDecoder().decode([ServerProfile].self, from: data) {
            profiles = decoded
        }
        activeProfileId = defaults.string(forKey: Self.activeProfileIdKey)

        // 去重潜在脏数据（优先保留当前 activeProfileId）
        if profiles.count > 1 {
            var seen = Set<String>()
            var deduped: [ServerProfile] = []
            let activeId = activeProfileId
            let ordered = profiles.sorted { a, b in
                if a.id == activeId && b.id != activeId { return true }
                if b.id == activeId && a.id != activeId { return false }
                return false
            }
            for p in ordered {
                let key = ServerProfileLogic.normalizeURL(p.baseURL) ?? p.baseURL
                if seen.insert(key).inserted {
                    deduped.append(p)
                }
            }
            if deduped.count != profiles.count {
                profiles = deduped
                persistProfiles()
            }
        }

        // 平滑迁移旧版单设备配置（ownward.baseURL + Keychain "api-token"）→ 设备列表 + 独立 Keychain 账号
        if !defaults.bool(forKey: Self.migratedKey) {
            if profiles.isEmpty {
                let legacyURL = defaults.string(forKey: Self.legacyURLKey)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if !legacyURL.isEmpty {
                    let cleanURL = ServerProfileLogic.normalizeURL(legacyURL)
                        ?? legacyURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                    // 未解锁或写入失败时保留完整旧档案，下次启动重试。
                    let legacyToken: String
                    do {
                        legacyToken = try tokenStore.read(Self.legacyTokenAccount)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    } catch { return }
                    let migrated = ServerProfile(
                        id: UUID().uuidString,
                        name: "",
                        baseURL: cleanURL,
                        lastConnectedAt: Date().timeIntervalSince1970
                    )
                    if !legacyToken.isEmpty, !tokenStore.write(Self.tokenAccount(for: migrated.id), legacyToken) {
                        return
                    }
                    profiles = [migrated]
                    activeProfileId = migrated.id
                    persistProfiles()
                    defaults.set(migrated.id, forKey: Self.activeProfileIdKey)
                    defaults.removeObject(forKey: Self.legacyURLKey)
                    tokenStore.write(Self.legacyTokenAccount, "")
                }
            }
            defaults.set(true, forKey: Self.migratedKey)
        }

        // 校验激活指针：指向不存在的设备时安全清空
        if let id = activeProfileId, !profiles.contains(where: { $0.id == id }) {
            activeProfileId = nil
            defaults.removeObject(forKey: Self.activeProfileIdKey)
        }

        syncConfig()
    }

    private func persistProfiles() {
        if let data = try? JSONEncoder().encode(profiles) {
            defaults.set(data, forKey: Self.profilesKey)
        }
    }

    private func syncConfig() {
        let next: ServerConfig
        if let active = activeProfile {
            next = ServerConfig(
                profileId: active.id,
                baseURL: active.baseURL,
                token: token(for: active.id)
            )
        } else {
            next = ServerConfig()
        }
        if next != config {
            cachedClient?.1.close()
            cachedClient = nil
            config = next
        }
    }
}
