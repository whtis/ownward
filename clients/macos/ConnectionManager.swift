import Cocoa
import Foundation
import Network
import Security
import WebKit

// MARK: - 连接模式与多设备服务器档案（支持多台远程设备列表与单选互斥连接）

enum ConnectionMode: String, Codable, Equatable, Sendable {
    case local
    case remote
}

struct ServerProfile: Codable, Equatable, Identifiable, Sendable {
    let id: String
    var name: String
    var urlString: String
    var lastConnectedAt: TimeInterval?

    var url: URL? { URL(string: urlString) }

    var hostDisplay: String {
        guard let u = url, let host = u.host, !host.isEmpty else { return urlString }
        if let port = u.port {
            let isDefault = (u.scheme == "https" && port == 443) || (u.scheme == "http" && port == 80)
            if !isDefault { return "\(host):\(port)" }
        }
        return host
    }

    var displayLabel: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? hostDisplay : trimmed
    }
}

struct ConnectionEndpointSnapshot: Sendable, Equatable {
    let mode: ConnectionMode
    let baseURL: URL
    let token: String?
    let clientId: String
    let clientLabel: String
    let serverLabel: String
    let profileId: String?

    var isRemote: Bool { mode == .remote }
    func url(_ path: String) -> URL {
        URL(string: baseURL.absoluteString + (path.hasPrefix("/") ? path : "/" + path)) ?? baseURL
    }
}

struct SessionHandshake: Equatable, Sendable {
    let hostName: String
    let version: String
    let build: String
    let assistantName: String
    let authRequired: Bool
    let cookieCount: Int
}

// 握手与原生 API 都只访问用户输入的地址。重定向不携带凭据或请求体继续访问。
final class HostRequestPolicy: NSObject, URLSessionTaskDelegate {
    static let api: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        return URLSession(configuration: config, delegate: HostRequestPolicy(), delegateQueue: nil)
    }()

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private struct HostSession: Decodable {
    let ok: Bool
    let authenticated: Bool
    let authRequired: Bool
    let hostName: String?
    let version: String?
    let build: String?
    let assistantName: String?
}

enum ConnectionError: LocalizedError, Equatable {
    case emptyURL
    case invalidURL(String)
    case localInstallationRequired
    case atsRequiresHTTPS(isTailscaleCGNAT: Bool)
    case unauthorized(String)
    case rateLimited(String)
    case incompatibleServer(String)
    case duplicateURL(String)
    case profileNotFound
    case network(String)

    var errorDescription: String? {
        switch self {
        case .emptyURL:
            return "请输入远程 Ownward 主机地址"
        case .invalidURL(let msg):
            return msg
        case .localInstallationRequired:
            return "请先在本机完成 Ownward 安装并启动，之后再切换连接远程主机。"
        case .atsRequiresHTTPS(let isTailscale):
            if isTailscale {
                return "macOS 安全策略禁止对 Tailscale IP（100.x）使用明文 HTTP。请在主机上开启 Tailscale Serve / HTTPS（例如 https://<主机名>.ts.net），或改用局域网 IP（192.168.x.x）。"
            }
            return "macOS 安全策略（ATS）要求远程地址使用 https://（仅局域网 IP 与 .local 支持 http://）。请通过 Tailscale Serve、Cloudflare Tunnel 或 Nginx 配置 HTTPS。"
        case .unauthorized(let msg):
            return msg
        case .rateLimited(let msg):
            return msg
        case .incompatibleServer(let msg):
            return msg
        case .duplicateURL(let existingLabel):
            return "列表中已存在相同地址的设备（\(existingLabel)），请直接切换或编辑该设备"
        case .profileNotFound:
            return "找不到对应的设备配置"
        case .network(let msg):
            return msg
        }
    }

    var isAuthOrRateLimit: Bool {
        switch self {
        case .unauthorized, .rateLimited: return true
        default: return false
        }
    }
}

// MARK: - 凭证存储协议（Keychain 实现 + 单测可注入内存桩）

protocol TokenStore: AnyObject {
    func loadToken(for account: String) -> String?
    func saveToken(_ token: String, for account: String) throws
    func deleteToken(for account: String)
}

final class KeychainTokenStore: TokenStore {
    private let service: String

    init(service: String = "ai.ownward.desktop.token") {
        self.service = service
    }

    func loadToken(for account: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return nil }
        let value = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return value?.isEmpty == false ? value : nil
    }

    func saveToken(_ token: String, for account: String) throws {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            deleteToken(for: account)
            return
        }
        guard let data = trimmed.data(using: .utf8) else { return }
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let attrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        let updateStatus = SecItemUpdate(baseQuery as CFDictionary, attrs as CFDictionary)
        if updateStatus == errSecSuccess { return }
        if updateStatus == errSecItemNotFound {
            var addQuery = baseQuery
            for (k, v) in attrs { addQuery[k] = v }
            let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            if addStatus != errSecSuccess {
                throw NSError(domain: NSOSStatusErrorDomain, code: Int(addStatus), userInfo: [
                    NSLocalizedDescriptionKey: "写入钥匙串失败（OSStatus \(addStatus)）",
                ])
            }
            return
        }
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(updateStatus), userInfo: [
            NSLocalizedDescriptionKey: "更新钥匙串失败（OSStatus \(updateStatus)）",
        ])
    }

    func deleteToken(for account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}

// MARK: - 纯逻辑校验与路由判断（供 ConnectionLogic 单测直接覆盖）

enum ConnectionLogic {
    private static let loopbackHosts: Set<String> = ["127.0.0.1", "localhost", "::1", "[::1]"]

    static func parseIPv4Octets(_ host: String) -> [Int]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var octets: [Int] = []
        for p in parts {
            guard !p.isEmpty, p.allSatisfy(\.isNumber), let n = Int(p), (0...255).contains(n) else { return nil }
            octets.append(n)
        }
        return octets
    }

    static func isLoopbackHost(_ host: String) -> Bool {
        let h = host.lowercased()
        if loopbackHosts.contains(h) { return true }
        if let octets = parseIPv4Octets(h), octets[0] == 127 { return true }
        return false
    }

    static func isPrivateLANHost(_ host: String) -> Bool {
        let h = host.lowercased()
        if isLoopbackHost(h) { return true }
        if h.hasSuffix(".local") { return true }
        if let o = parseIPv4Octets(h) {
            if o[0] == 10 { return true }
            if o[0] == 172 && (16...31).contains(o[1]) { return true }
            if o[0] == 192 && o[1] == 168 { return true }
            if o[0] == 169 && o[1] == 254 { return true }
        }
        return false
    }

    /// Tailscale CGNAT 网段 100.64.0.0/10（NSAllowsLocalNetworking 不放行该网段的明文 HTTP）
    static func isTailscaleCGNATIPv4(_ host: String) -> Bool {
        guard let o = parseIPv4Octets(host) else { return false }
        return o[0] == 100 && (64...127).contains(o[1])
    }

    /// 遵循推荐策略（ATS 严格模式：仅本机/局域网/.local 放行 HTTP，其余远程地址必须 HTTPS）
    static func isATSBlockedPlainHTTP(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "http" else { return false }
        guard let host = url.host, !host.isEmpty else { return true }
        return !isPrivateLANHost(host)
    }

    static func isLoopbackURL(_ url: URL) -> Bool {
        guard let host = url.host else { return false }
        return isLoopbackHost(host)
    }

    static func isLocalDaemonURL(_ url: URL, servicePort: Int) -> Bool {
        guard url.scheme?.lowercased() == "http", isLoopbackURL(url) else { return false }
        return (url.port ?? 80) == servicePort
    }

    static func normalizeServerURL(_ raw: String, enforceATS: Bool = true) -> Result<URL, ConnectionError> {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .failure(.emptyURL) }

        let candidate: String
        if trimmed.contains("://") {
            candidate = trimmed
        } else {
            // 未写协议时：明显属于本机/局域网/.local 默认 http://，其余远程域名/公网地址默认 https://
            let hostProbe = trimmed.split(separator: "/", maxSplits: 1).first.map(String.init) ?? trimmed
            let hostOnly: String
            if hostProbe.hasPrefix("["), let end = hostProbe.firstIndex(of: "]") {
                hostOnly = String(hostProbe[hostProbe.index(after: hostProbe.startIndex)..<end])
            } else {
                hostOnly = hostProbe.split(separator: ":", maxSplits: 1).first.map(String.init) ?? hostProbe
            }
            candidate = (isPrivateLANHost(hostOnly) ? "http://" : "https://") + trimmed
        }

        guard var comps = URLComponents(string: candidate),
              let scheme = comps.scheme?.lowercased(),
              let host = comps.host, !host.isEmpty else {
            return .failure(.invalidURL("服务器地址格式无效，请输入完整地址（例如 https://ownward.example.ts.net）"))
        }
        guard scheme == "http" || scheme == "https" else {
            return .failure(.invalidURL("仅支持 https:// 或局域网 http:// 地址"))
        }
        guard (1...65535).contains(comps.port ?? 443) else {
            return .failure(.invalidURL("服务器端口无效"))
        }
        if comps.user != nil || comps.password != nil {
            return .failure(.invalidURL("请不要在 URL 中嵌入账号或令牌，令牌请填写在下方独立输入框"))
        }
        if let q = comps.query, !q.isEmpty {
            return .failure(.invalidURL("服务器地址不能包含查询参数（不要把 ?token= 拼在地址里）"))
        }
        comps.scheme = scheme
        comps.fragment = nil
        comps.query = nil
        // 仅保留根地址（去掉末尾 /）
        let cleanPath = comps.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if !cleanPath.isEmpty {
            return .failure(.invalidURL("请填写 Ownward 根地址（不要附加子路径 /\(cleanPath)）"))
        }
        comps.path = ""
        guard let normalized = comps.url else {
            return .failure(.invalidURL("无法解析服务器地址"))
        }
        if enforceATS && isATSBlockedPlainHTTP(normalized) {
            return .failure(.atsRequiresHTTPS(isTailscaleCGNAT: isTailscaleCGNATIPv4(host)))
        }
        return .success(normalized)
    }

    static func sameOrigin(_ u: URL, _ base: URL) -> Bool {
        func port(_ x: URL) -> Int { x.port ?? (x.scheme?.lowercased() == "https" ? 443 : 80) }
        guard u.scheme?.lowercased() == base.scheme?.lowercased(), port(u) == port(base) else { return false }
        let a = (u.host ?? "").lowercased(), b = (base.host ?? "").lowercased()
        return !a.isEmpty && a == b && u.user == nil && u.password == nil && base.user == nil && base.password == nil
    }

    /// 远程模式门禁：至少在本机已安装 Ownward（且未处于安装/启动进行中）之后，才允许连接远程主机；
    /// 仅 CLI 显式传 --url（调试或自动化验证）直接放行。
    static func canAllowRemoteConnection(
        hasCLIURL: Bool,
        hasLocalInstallation: Bool,
        isLocalSetupInProgress: Bool
    ) -> Bool {
        if hasCLIURL { return true }
        return hasLocalInstallation && !isLocalSetupInProgress
    }

    /// 多台 Mac 在线时按 notifyTargetClientIds 与本机通知开关决定是否弹窗
    static func shouldDisplayDesktopNotification(
        payloadTargetIds: [String]?,
        localClientId: String,
        localNotificationsEnabled: Bool
    ) -> Bool {
        guard localNotificationsEnabled else { return false }
        guard let targets = payloadTargetIds, !targets.isEmpty else { return true }
        return !localClientId.isEmpty && targets.contains(localClientId)
    }
}

// MARK: - 线程安全全局端点快照（供非 MainActor 后台 SSE 与 Config.base 读取）

final class ConnectionEndpointBox: @unchecked Sendable {
    static let shared = ConnectionEndpointBox()
    private let lock = NSLock()
    private var snapshot: ConnectionEndpointSnapshot?

    func current() -> ConnectionEndpointSnapshot {
        lock.lock()
        let existing = snapshot
        lock.unlock()
        if let existing { return existing }
        return ConnectionEndpointSnapshot(
            mode: .local,
            baseURL: URL(string: "http://127.0.0.1:\(Config.servicePort)") ?? URL(string: "http://127.0.0.1:4517")!,
            token: nil,
            clientId: "",
            clientLabel: ProcessInfo.processInfo.hostName,
            serverLabel: "本机",
            profileId: nil
        )
    }

    func update(_ next: ConnectionEndpointSnapshot) {
        lock.lock()
        snapshot = next
        lock.unlock()
    }
}

// MARK: - 本机 LaunchAgent 生命周期控制（切远程自动停服务不删数据，切回本机取消待停并由 bootstrap 自动拉起）

protocol LocalServiceControlling: AnyObject, Sendable {
    func stopLocalServicesIfInstalled()
    func cancelPendingStop()
    func waitUntilIdle()
}

final class LocalServiceController: LocalServiceControlling, @unchecked Sendable {
    static let shared = LocalServiceController()

    struct LaunchdConfig: Sendable {
        let domain: String
        let daemonLabel: String
        let runnerLabel: String
        let daemonPlist: String
        let runnerPlist: String
    }

    private let queue = DispatchQueue(label: "ai.ownward.desktop.local-service")
    private let lock = NSLock()
    private var generation: UInt64 = 0

    static func currentLaunchdConfig(
        env: [String: String] = ProcessInfo.processInfo.environment,
        uid: uid_t = getuid()
    ) -> LaunchdConfig {
        let home = env["HOME"] ?? NSHomeDirectory()
        let daemonLabel = env["OWNWARD_DAEMON_LABEL"] ?? "ai.ownward.v4.daemon"
        let runnerLabel = env["OWNWARD_RUNNER_LABEL"] ?? "ai.ownward.v4.runner"
        let agents = URL(fileURLWithPath: home).appendingPathComponent("Library/LaunchAgents")
        return LaunchdConfig(
            domain: "gui/\(uid)",
            daemonLabel: daemonLabel,
            runnerLabel: runnerLabel,
            daemonPlist: agents.appendingPathComponent("\(daemonLabel).plist").path,
            runnerPlist: agents.appendingPathComponent("\(runnerLabel).plist").path
        )
    }

    @discardableResult
    private func bumpGeneration() -> UInt64 {
        lock.lock()
        generation &+= 1
        let next = generation
        lock.unlock()
        return next
    }

    private func isCurrent(_ g: UInt64) -> Bool {
        lock.lock()
        let cur = generation
        lock.unlock()
        return cur == g
    }

    /// 切到远程模式后：禁用并停止本机 daemon 与 runner（保留 plist 与所有数据，重启 Mac 后也不会后台空转）
    func stopLocalServicesIfInstalled() {
        let gen = bumpGeneration()
        queue.async { [weak self] in
            guard let self, self.isCurrent(gen) else { return }
            let cfg = Self.currentLaunchdConfig()
            let fm = FileManager.default
            // 先停 daemon 再停 runner，避免 daemon 在 runner 退出瞬间误判降级
            for (label, plist) in [(cfg.daemonLabel, cfg.daemonPlist), (cfg.runnerLabel, cfg.runnerPlist)] {
                guard self.isCurrent(gen) else { return }
                guard fm.fileExists(atPath: plist) else { continue }
                let target = "\(cfg.domain)/\(label)"
                Self.runLaunchctl(["disable", target])
                Self.runLaunchctl(["bootout", target])
            }
        }
    }

    /// 切回本机模式时立即取消尚未执行的停止动作
    func cancelPendingStop() {
        _ = bumpGeneration()
    }

    /// 等待当前串行队列中的停止动作收尾，避免与 bootstrap.sh 并发竞争 launchd
    func waitUntilIdle() {
        queue.sync {}
    }

    @discardableResult
    private static func runLaunchctl(_ arguments: [String]) -> Int32 {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        proc.arguments = arguments
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            proc.waitUntilExit()
            return proc.terminationStatus
        } catch {
            return -1
        }
    }
}

// MARK: - 连接状态总控（主线程管理配置与 Cookie，锁保护只读快照供后台 SSE 线程读取）

@MainActor
final class ConnectionManager {
    static let shared = ConnectionManager(publishGlobal: true)

    static let stateChanged = Notification.Name("OwnwardConnectionStateChanged")
    static let authStateChanged = Notification.Name("OwnwardConnectionAuthStateChanged")
    static let networkRecovered = Notification.Name("OwnwardConnectionNetworkRecovered")

    enum AuthState: Equatable {
        case ok
        case expired(String)
        case rateLimited(String)
    }

    private enum Keys {
        static let mode = "connectionMode"
        static let profiles = "remoteProfilesJSON"
        static let activeProfileId = "activeRemoteProfileId"
        static let clientId = "clientInstanceId"
        static let localNotifyEnabled = "localNotificationsEnabled"
        static let legacyURL = "url"
        static let legacyToken = "token"
    }

    private let defaults: UserDefaults
    private let tokenStore: TokenStore
    private let localInstallationCheck: @MainActor () -> Bool
    private let localSetupInProgressCheck: @MainActor () -> Bool
    private let localServiceController: LocalServiceControlling
    private let servicePort: Int
    private let cliURL: URL?
    private let cliToken: String?
    private let isSnapshot: Bool
    private let publishGlobal: Bool

    private(set) var persistedMode: ConnectionMode?
    private(set) var profiles: [ServerProfile] = []
    private(set) var activeProfileId: String?
    private(set) var authState: AuthState = .ok {
        didSet {
            if oldValue != authState {
                NotificationCenter.default.post(name: Self.authStateChanged, object: self)
            }
        }
    }
    /// 当前远程会话 Cookie 是否已同步进对应的 WKWebsiteDataStore
    private var syncedCookieOrigins = Set<String>()
    // 切换、清除或删除后，迟到的握手不能再改变当前连接。
    private var connectionRevision: UInt64 = 0
    private lazy var cliDataStore = WKWebsiteDataStore.nonPersistent()

    private let pathMonitor = NWPathMonitor()
    private let pathQueue = DispatchQueue(label: "ai.ownward.desktop.netpath")
    private var monitorStarted = false
    private var lastPathSignature = ""
    private var recoveryWorkItem: DispatchWorkItem?
    private var workspaceObserversRegistered = false

    let clientId: String
    let clientLabel: String

    init(
        defaults: UserDefaults = .standard,
        tokenStore: TokenStore = KeychainTokenStore(),
        servicePort: Int = Config.servicePort,
        cliURLString: String? = Config.arg("--url"),
        cliToken: String? = Config.arg("--token") ?? ProcessInfo.processInfo.environment["OWNWARD_API_TOKEN"],
        isSnapshot: Bool = Config.arg("--snapshot") != nil,
        publishGlobal: Bool = false,
        localInstallationCheck: (@MainActor () -> Bool)? = nil,
        localSetupInProgressCheck: (@MainActor () -> Bool)? = nil,
        localServiceController: LocalServiceControlling = LocalServiceController.shared
    ) {
        self.defaults = defaults
        self.tokenStore = tokenStore
        self.localInstallationCheck = localInstallationCheck ?? { ConnectionManager.hasLocalInstallationOnDisk() }
        self.localSetupInProgressCheck = localSetupInProgressCheck ?? { DesktopSetup.shared.holdsWorkbench }
        self.localServiceController = localServiceController
        self.servicePort = servicePort
        self.isSnapshot = isSnapshot
        self.publishGlobal = publishGlobal
        self.cliToken = cliToken?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            ? cliToken?.trimmingCharacters(in: .whitespacesAndNewlines)
            : nil
        if let rawCLI = cliURLString?.trimmingCharacters(in: .whitespacesAndNewlines), !rawCLI.isEmpty {
            let clean = rawCLI.hasSuffix("/") ? String(rawCLI.dropLast()) : rawCLI
            self.cliURL = URL(string: clean)
        } else {
            self.cliURL = nil
        }

        if let existingId = defaults.string(forKey: Keys.clientId), !existingId.isEmpty {
            self.clientId = existingId
        } else {
            let generated = "mac-\(UUID().uuidString.lowercased().prefix(12))"
            defaults.set(generated, forKey: Keys.clientId)
            self.clientId = generated
        }
        let host = Host.current().localizedName?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.clientLabel = (host?.isEmpty == false ? host! : ProcessInfo.processInfo.hostName)

        loadAndMigrateState()
        refreshCachedSnapshot()
    }

    // MARK: - 持久化加载与旧 UserDefaults 迁移

    private func loadAndMigrateState() {
        if let data = defaults.data(forKey: Keys.profiles),
           let decoded = try? JSONDecoder().decode([ServerProfile].self, from: data) {
            profiles = decoded
        }
        activeProfileId = defaults.string(forKey: Keys.activeProfileId)
        if let rawMode = defaults.string(forKey: Keys.mode), let m = ConnectionMode(rawValue: rawMode) {
            persistedMode = m
        }

        // 去重损坏或重复 URL 条目（优先保留当前 activeProfileId）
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
                let key = p.urlString.lowercased()
                if seen.insert(key).inserted {
                    deduped.append(p)
                }
            }
            if deduped.count != profiles.count {
                profiles = deduped
                saveProfiles()
            }
        }

        // 旧配置平滑迁移：明文 UserDefaults("url"/"token") → ServerProfile + Keychain，并清除明文 token
        let legacyURL = defaults.string(forKey: Keys.legacyURL)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let legacyToken = defaults.string(forKey: Keys.legacyToken)?.trimmingCharacters(in: .whitespacesAndNewlines)

        if persistedMode == nil, let rawURL = legacyURL, !rawURL.isEmpty {
            if case .success(let u) = ConnectionLogic.normalizeServerURL(rawURL) {
                if ConnectionLogic.isLocalDaemonURL(u, servicePort: servicePort) {
                    persistedMode = .local
                    defaults.set(ConnectionMode.local.rawValue, forKey: Keys.mode)
                } else {
                    let profile = upsertProfileInMemory(url: u, name: nil)
                    activeProfileId = profile.id
                    persistedMode = .remote
                    saveProfiles()
                    defaults.set(profile.id, forKey: Keys.activeProfileId)
                    defaults.set(ConnectionMode.remote.rawValue, forKey: Keys.mode)
                }
            }
        }

        // 老版令牌只属于老版地址，不能猜测为当前设备或列表第一台的令牌。
        if let tok = legacyToken, !tok.isEmpty,
           let raw = legacyURL, case .success(let origin) = ConnectionLogic.normalizeServerURL(raw),
           let account = profiles.first(where: { $0.url.map { ConnectionLogic.sameOrigin($0, origin) } == true })?.id {
            if tokenStore.loadToken(for: account) == nil {
                try? tokenStore.saveToken(tok, for: account)
            }
            if tokenStore.loadToken(for: account) != nil { defaults.removeObject(forKey: Keys.legacyToken) }
        }

        // 校验 activeProfileId 一致性：远程模式下缺失指针时回补首项；指向已删除项时安全回落本机
        if let activeId = activeProfileId, !profiles.contains(where: { $0.id == activeId }) {
            activeProfileId = nil
            defaults.removeObject(forKey: Keys.activeProfileId)
            if persistedMode == .remote {
                persistedMode = .local
                defaults.set(ConnectionMode.local.rawValue, forKey: Keys.mode)
            }
        } else if persistedMode == .remote, activeProfileId == nil, let first = profiles.first {
            activeProfileId = first.id
            defaults.set(first.id, forKey: Keys.activeProfileId)
        }

        // 若本机尚未完成 Ownward 安装，启动期统一收敛为本机模式以先完成安装（保留已迁移的远程档案与钥匙串凭证）
        if cliURL == nil, persistedMode == .remote, !self.localInstallationCheck() {
            persistedMode = .local
            defaults.set(ConnectionMode.local.rawValue, forKey: Keys.mode)
        }
    }

    private func saveProfiles() {
        if let data = try? JSONEncoder().encode(profiles) {
            defaults.set(data, forKey: Keys.profiles)
        }
    }

    @discardableResult
    private func upsertProfileInMemory(url: URL, name: String?) -> ServerProfile {
        let normalized = url.absoluteString.hasSuffix("/") ? String(url.absoluteString.dropLast()) : url.absoluteString
        let trimmedName = name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let idx = profiles.firstIndex(where: { $0.urlString.caseInsensitiveCompare(normalized) == .orderedSame }) {
            if !trimmedName.isEmpty { profiles[idx].name = trimmedName }
            profiles[idx].lastConnectedAt = Date().timeIntervalSince1970
            return profiles[idx]
        }
        let profile = ServerProfile(
            id: UUID().uuidString,
            name: trimmedName,
            urlString: normalized,
            lastConnectedAt: Date().timeIntervalSince1970
        )
        profiles.insert(profile, at: 0)
        return profile
    }

    // MARK: - 计算属性

    var localBaseURL: URL {
        URL(string: "http://127.0.0.1:\(servicePort)") ?? URL(string: "http://127.0.0.1:4517")!
    }

    var activeProfile: ServerProfile? {
        guard let id = activeProfileId else { return nil }
        return profiles.first(where: { $0.id == id })
    }

    func profile(id: String) -> ServerProfile? {
        profiles.first(where: { $0.id == id })
    }

    /// 给 Web 设置页桥接使用的安全元数据列表（绝不包含令牌）
    func bridgeProfilesPayload() -> [[String: Any]] {
        let activeId = isRemote ? activeProfile?.id : nil
        return profiles.map { p in
            var item: [String: Any] = [
                "id": p.id,
                "name": p.name,
                "displayLabel": p.displayLabel,
                "url": p.urlString,
                "hostDisplay": p.hostDisplay,
                "hasToken": savedToken(for: p.id) != nil,
                "active": activeId == p.id,
            ]
            if let ts = p.lastConnectedAt {
                item["lastConnectedAt"] = ts
            }
            return item
        }
    }

    var mode: ConnectionMode {
        if let cliURL {
            return ConnectionLogic.isLocalDaemonURL(cliURL, servicePort: servicePort) ? .local : .remote
        }
        if persistedMode == .remote, activeProfile?.url != nil, hasLocalInstallation {
            return .remote
        }
        return .local
    }

    var isRemote: Bool { mode == .remote }
    var isLocal: Bool { mode == .local }

    var baseURL: URL {
        if let cliURL { return cliURL }
        if mode == .remote, let u = activeProfile?.url { return u }
        return localBaseURL
    }

    var serverLabel: String {
        if let cliURL {
            if ConnectionLogic.isLocalDaemonURL(cliURL, servicePort: servicePort) { return "本机" }
            let port = cliURL.port.map { ":\($0)" } ?? ""
            return (cliURL.host ?? cliURL.absoluteString) + port
        }
        if mode == .remote, let p = activeProfile { return p.displayLabel }
        return "本机"
    }

    var localNotificationsEnabled: Bool {
        get {
            if defaults.object(forKey: Keys.localNotifyEnabled) == nil { return true }
            return defaults.bool(forKey: Keys.localNotifyEnabled)
        }
        set {
            guard localNotificationsEnabled != newValue else { return }
            defaults.set(newValue, forKey: Keys.localNotifyEnabled)
            NotificationCenter.default.post(name: Self.stateChanged, object: self)
        }
    }

    nonisolated static func hasLocalInstallationOnDisk(
        home: String? = nil,
        daemonLabel: String? = nil,
        runnerLabel: String? = nil
    ) -> Bool {
        let env = ProcessInfo.processInfo.environment
        let resolvedHome = home ?? env["HOME"] ?? NSHomeDirectory()
        let dLabel = daemonLabel ?? env["OWNWARD_DAEMON_LABEL"] ?? "ai.ownward.v4.daemon"
        let rLabel = runnerLabel ?? env["OWNWARD_RUNNER_LABEL"] ?? "ai.ownward.v4.runner"
        let fm = FileManager.default
        let agents = URL(fileURLWithPath: resolvedHome).appendingPathComponent("Library/LaunchAgents")
        let daemonPlist = agents.appendingPathComponent("\(dLabel).plist").path
        let runnerPlist = agents.appendingPathComponent("\(rLabel).plist").path
        return fm.fileExists(atPath: daemonPlist) && fm.fileExists(atPath: runnerPlist)
    }

    var hasLocalInstallation: Bool {
        localInstallationCheck()
    }

    var canConnectRemote: Bool {
        ConnectionLogic.canAllowRemoteConnection(
            hasCLIURL: cliURL != nil,
            hasLocalInstallation: hasLocalInstallation,
            isLocalSetupInProgress: localSetupInProgressCheck()
        )
    }

    func currentToken() -> String? {
        // CLI 指定的测试主机与用户选中的档案独立，不互借令牌。
        if cliURL != nil { return cliToken }
        guard mode == .remote else { return nil }
        if let id = activeProfile?.id {
            return tokenStore.loadToken(for: id)
        }
        return nil
    }

    func savedToken(for profileId: String) -> String? {
        tokenStore.loadToken(for: profileId)
    }

    private func refreshCachedSnapshot() {
        guard publishGlobal else { return }
        ConnectionEndpointBox.shared.update(ConnectionEndpointSnapshot(
            mode: mode,
            baseURL: baseURL,
            token: currentToken(),
            clientId: clientId,
            clientLabel: clientLabel,
            serverLabel: serverLabel,
            profileId: mode == .remote ? activeProfile?.id : nil
        ))
    }

    // MARK: - 按 Profile 隔离的 WKWebsiteDataStore（macOS 14+ 原生支持）

    func websiteDataStore(for profileId: String?) -> WKWebsiteDataStore {
        guard let profileId, let uuid = UUID(uuidString: profileId) else {
            return .default()
        }
        return WKWebsiteDataStore(forIdentifier: uuid)
    }

    private func discardLoginStore(_ id: String) {
        guard let uuid = UUID(uuidString: id) else { return }
        // 先清登录信息。旧窗口关闭后 WebKit 才能释放档案目录。
        let store = WKWebsiteDataStore(forIdentifier: uuid)
        store.removeData(ofTypes: [WKWebsiteDataTypeCookies], modifiedSince: .distantPast) {
            WKWebsiteDataStore.remove(forIdentifier: uuid) { _ in }
        }
    }

    func currentWebsiteDataStore() -> WKWebsiteDataStore {
        guard isRemote else { return .default() }
        if cliURL != nil { return cliDataStore }
        return websiteDataStore(for: activeProfile?.id)
    }

    var needsCookieSyncForCurrentOrigin: Bool {
        guard isRemote else { return false }
        return !syncedCookieOrigins.contains(baseURL.absoluteString)
    }

    func invalidateCookieSync(for origin: String? = nil) {
        if let origin {
            syncedCookieOrigins.remove(origin)
        } else {
            syncedCookieOrigins.removeAll()
        }
    }

    // MARK: - 统一会话换取（POST /api/auth/session → HttpOnly Cookie 注入 WKWebView）

    private func authenticateAndSyncCookies(
        url: URL,
        token: String?,
        targetDataStore: WKWebsiteDataStore,
        changingProfile: Bool = true,
        completion: @escaping @MainActor (Result<SessionHandshake, ConnectionError>) -> Void
    ) {
        guard case .success(let origin) = ConnectionLogic.normalizeServerURL(url.absoluteString),
              ConnectionLogic.sameOrigin(origin, url) else {
            completion(.failure(.invalidURL("请核对远程主机地址")))
            return
        }
        if changingProfile { connectionRevision &+= 1 }
        let revision = connectionRevision
        let endpoint = origin.appendingPathComponent("api/auth/session")
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        config.urlCredentialStorage = nil
        config.httpCookieAcceptPolicy = .always
        config.httpShouldSetCookies = true

        var req = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        req.httpMethod = "POST"
        let body = Data("{}".utf8)
        req.httpBody = body
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("\(body.count)", forHTTPHeaderField: "Content-Length")
        req.setValue("OwnwardDesktop/\(Config.version)", forHTTPHeaderField: "User-Agent")
        if let token, !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        let session = URLSession(configuration: config, delegate: HostRequestPolicy(), delegateQueue: nil)
        session.dataTask(with: req) { [weak self] data, resp, err in
            defer { session.finishTasksAndInvalidate() }
            let storedCookies = config.httpCookieStorage?.cookies(for: endpoint) ?? []
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard self?.connectionRevision == revision else {
                        completion(.failure(.network("连接已切换，请重试")))
                        return
                    }
                    if let err = err as NSError? {
                        if err.domain == NSURLErrorDomain && err.code == NSURLErrorAppTransportSecurityRequiresSecureConnection {
                            let isTs = ConnectionLogic.isTailscaleCGNATIPv4(url.host ?? "")
                            completion(.failure(.atsRequiresHTTPS(isTailscaleCGNAT: isTs)))
                            return
                        }
                        completion(.failure(.network("无法连接服务器：\(err.localizedDescription)")))
                        return
                    }
                    guard let http = resp as? HTTPURLResponse, http.url == endpoint else {
                        completion(.failure(.network("服务器未返回有效 HTTP 响应")))
                        return
                    }
                    switch http.statusCode {
                    case 200..<300:
                        break
                    case 401:
                        completion(.failure(.unauthorized("访问令牌无效或未授权，请核对主机 data/secrets/api-token.txt")))
                        return
                    case 429:
                        completion(.failure(.rateLimited("令牌验证失败次数过多，主机已限流保护，请 10 分钟后再试")))
                        return
                    case 404:
                        completion(.failure(.incompatibleServer("远端 Ownward 服务端版本较旧（缺少 /api/auth/session），请先升级主机服务端")))
                        return
                    default:
                        completion(.failure(.network("服务器返回异常状态码（HTTP \(http.statusCode)）")))
                        return
                    }

                    guard http.statusCode == 200, http.mimeType == "application/json", let data,
                          let reply = try? JSONDecoder().decode(HostSession.self, from: data),
                          reply.ok, reply.authenticated else {
                        completion(.failure(.incompatibleServer("主机未确认身份，请检查地址和服务版本")))
                        return
                    }

                    // 优先取 CFNetwork 解析出的 Cookie；为空时回退按响应头解析
                    var cookies = storedCookies
                    if cookies.isEmpty {
                        var headerFields: [String: String] = [:]
                        for (k, v) in http.allHeaderFields {
                            if let ks = k as? String, let vs = v as? String {
                                headerFields[ks] = vs
                            }
                        }
                        cookies = HTTPCookie.cookies(withResponseHeaderFields: headerFields, for: endpoint)
                    }

                    // 仅向该设备的 WKWebView 导入主机自己签发的 HttpOnly 登录 Cookie。
                    let host = (origin.host ?? "").lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
                    let loginNames: Set<String> = ["ownward_token", "ownward_ui_session"]
                    cookies = reply.authRequired ? cookies.compactMap { cookie in
                        guard loginNames.contains(cookie.name), cookie.isHTTPOnly,
                              cookie.sameSitePolicy?.rawValue.lowercased() == "strict",
                              cookie.domain.lowercased() == host, cookie.path == "/", !cookie.value.isEmpty,
                              cookie.name != "ownward_token" || cookie.value == token else { return nil }
                        // TLS 在反代终止时主机可能漏发 Secure。原生侧按配对地址收紧。
                        if origin.scheme == "https", !cookie.isSecure, var props = cookie.properties {
                            props[.secure] = "TRUE"
                            return HTTPCookie(properties: props)
                        }
                        return cookie
                    } : []
                    if reply.authRequired && (cookies.count != 2 || Set(cookies.map(\.name)) != loginNames) {
                        completion(.failure(.unauthorized("主机未签发完整的登录凭据，请重新配对")))
                        return
                    }
                    let handshake = SessionHandshake(
                        hostName: reply.hostName.flatMap { $0.isEmpty ? nil : $0 } ?? origin.host ?? "",
                        version: reply.version ?? "",
                        build: reply.build ?? "",
                        assistantName: reply.assistantName ?? "Ownward",
                        authRequired: reply.authRequired,
                        cookieCount: cookies.count
                    )

                    let cookieStore = targetDataStore.httpCookieStore
                    let group = DispatchGroup()
                    if !reply.authRequired {
                        group.enter()
                        cookieStore.getAllCookies { [weak self] old in
                            defer { group.leave() }
                            guard self?.connectionRevision == revision else { return }
                            for cookie in old where loginNames.contains(cookie.name) {
                                group.enter()
                                cookieStore.delete(cookie) { group.leave() }
                            }
                        }
                    }
                    for cookie in cookies {
                        group.enter()
                        cookieStore.setCookie(cookie) { group.leave() }
                    }
                    group.notify(queue: .main) {
                        MainActor.assumeIsolated {
                            guard self?.connectionRevision == revision else {
                                completion(.failure(.network("连接已切换，请重试")))
                                return
                            }
                            completion(.success(handshake))
                        }
                    }
                }
            }
        }.resume()
    }

    func ensureWebSessionSynced(
        into dataStore: WKWebsiteDataStore,
        force: Bool = false,
        completion: @escaping @MainActor (Result<Void, ConnectionError>) -> Void
    ) {
        guard isRemote else {
            completion(.success(()))
            return
        }
        let targetURL = baseURL
        if !force && syncedCookieOrigins.contains(targetURL.absoluteString) {
            completion(.success(()))
            return
        }
        let token = currentToken()
        authenticateAndSyncCookies(url: targetURL, token: token, targetDataStore: dataStore, changingProfile: false) { [weak self] result in
            switch result {
            case .success:
                self?.syncedCookieOrigins.insert(targetURL.absoluteString)
                self?.authState = .ok
                completion(.success(()))
            case .failure(let err):
                switch err {
                case .unauthorized(let msg):
                    self?.authState = .expired(msg)
                case .rateLimited(let msg):
                    self?.authState = .rateLimited(msg)
                default:
                    break
                }
                completion(.failure(err))
            }
        }
    }

    // MARK: - 模式切换与凭据管理

    func chooseLocalMode() {
        connectionRevision &+= 1
        localServiceController.cancelPendingStop()
        if publishGlobal {
            DesktopSetup.shared.resetForModeSwitch()
        }
        persistedMode = .local
        defaults.set(ConnectionMode.local.rawValue, forKey: Keys.mode)
        authState = .ok
        refreshCachedSnapshot()
        NotificationCenter.default.post(name: Self.stateChanged, object: self)
    }

    func connectRemote(
        rawURL: String,
        tokenInput: String,
        label: String?,
        completion: @escaping @MainActor (Result<ServerProfile, ConnectionError>) -> Void
    ) {
        guard canConnectRemote else {
            completion(.failure(.localInstallationRequired))
            return
        }
        let normalizedURL: URL
        switch ConnectionLogic.normalizeServerURL(rawURL, enforceATS: true) {
        case .success(let u):
            normalizedURL = u
        case .failure(let err):
            completion(.failure(err))
            return
        }

        // 查找是否已有同地址 Profile：同地址重复添加时更新而非产生脏重复，留空时沿用钥匙串中已保存的令牌
        let existing = profiles.first(where: { $0.urlString.caseInsensitiveCompare(normalizedURL.absoluteString) == .orderedSame })
        let trimmedToken = tokenInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if let existing, !trimmedToken.isEmpty, trimmedToken != tokenStore.loadToken(for: existing.id) {
            let newName = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            updateProfile(id: existing.id, rawURL: rawURL, tokenInput: trimmedToken,
                          name: newName.isEmpty ? existing.name : newName, activateAfterSave: true, completion: completion)
            return
        }
        let effectiveToken: String? = !trimmedToken.isEmpty ? trimmedToken : existing.flatMap { tokenStore.loadToken(for: $0.id) }
        let targetId = existing?.id ?? UUID().uuidString
        let store = websiteDataStore(for: targetId)

        authenticateAndSyncCookies(url: normalizedURL, token: effectiveToken, targetDataStore: store) { [weak self] result in
            guard let self else { return }
            switch result {
            case .failure(let err):
                if existing == nil { self.discardLoginStore(targetId) }
                completion(.failure(err))
            case .success(let handshake):
                let wasRemote = (self.mode == .remote)
                let chosenName: String = {
                    let custom = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    if !custom.isEmpty { return custom }
                    if let old = existing?.name, !old.isEmpty { return old }
                    return handshake.hostName
                }()

                if let tok = effectiveToken, !tok.isEmpty {
                    do { try self.tokenStore.saveToken(tok, for: targetId) }
                    catch {
                        if existing == nil { self.discardLoginStore(targetId) }
                        completion(.failure(.network(error.localizedDescription)))
                        return
                    }
                }
                let profile: ServerProfile
                if let idx = self.profiles.firstIndex(where: { $0.id == targetId }) {
                    self.profiles[idx].name = chosenName
                    self.profiles[idx].urlString = normalizedURL.absoluteString
                    self.profiles[idx].lastConnectedAt = Date().timeIntervalSince1970
                    profile = self.profiles[idx]
                } else {
                    profile = ServerProfile(
                        id: targetId,
                        name: chosenName,
                        urlString: normalizedURL.absoluteString,
                        lastConnectedAt: Date().timeIntervalSince1970
                    )
                    self.profiles.insert(profile, at: 0)
                }

                self.syncedCookieOrigins.insert(normalizedURL.absoluteString)
                self.defaults.removeObject(forKey: Keys.legacyToken)
                self.saveProfiles()
                self.activeProfileId = profile.id
                self.persistedMode = .remote
                self.defaults.set(profile.id, forKey: Keys.activeProfileId)
                self.defaults.set(ConnectionMode.remote.rawValue, forKey: Keys.mode)
                self.authState = .ok
                // 仅在「本机 → 远端」切换时停止本机服务；「远端 A → 远端 B」保持远端模式，不重复操作 launchd
                if !wasRemote {
                    self.localServiceController.stopLocalServicesIfInstalled()
                }
                if self.publishGlobal {
                    DesktopSetup.shared.resetForModeSwitch()
                }
                self.refreshCachedSnapshot()
                NotificationCenter.default.post(name: Self.stateChanged, object: self)
                completion(.success(profile))
            }
        }
    }

    /// 一键切换到已保存的某台远程设备（严格单连接互斥；验证失败时保持原连接不动）
    func switchToProfile(
        id: String,
        completion: @escaping @MainActor (Result<ServerProfile, ConnectionError>) -> Void
    ) {
        guard canConnectRemote else {
            completion(.failure(.localInstallationRequired))
            return
        }
        guard let target = profile(id: id) else {
            completion(.failure(.profileNotFound))
            return
        }
        if mode == .remote && activeProfileId == id && authState == .ok {
            connectionRevision &+= 1
            completion(.success(target))
            return
        }
        let normalizedURL: URL
        switch ConnectionLogic.normalizeServerURL(target.urlString, enforceATS: true) {
        case .success(let u):
            normalizedURL = u
        case .failure(let err):
            completion(.failure(err))
            return
        }
        let savedToken = tokenStore.loadToken(for: target.id)
        let store = websiteDataStore(for: target.id)

        authenticateAndSyncCookies(url: normalizedURL, token: savedToken, targetDataStore: store) { [weak self] result in
            guard let self else { return }
            switch result {
            case .failure(let err):
                completion(.failure(err))
            case .success(let handshake):
                guard let idx = self.profiles.firstIndex(where: { $0.id == id }) else {
                    completion(.failure(.profileNotFound))
                    return
                }
                let wasRemote = (self.mode == .remote)
                if self.profiles[idx].name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !handshake.hostName.isEmpty {
                    self.profiles[idx].name = handshake.hostName
                }
                self.profiles[idx].urlString = normalizedURL.absoluteString
                self.profiles[idx].lastConnectedAt = Date().timeIntervalSince1970
                let updated = self.profiles[idx]

                self.syncedCookieOrigins.insert(normalizedURL.absoluteString)
                self.saveProfiles()
                self.activeProfileId = updated.id
                self.persistedMode = .remote
                self.defaults.set(updated.id, forKey: Keys.activeProfileId)
                self.defaults.set(ConnectionMode.remote.rawValue, forKey: Keys.mode)
                self.authState = .ok
                if !wasRemote {
                    self.localServiceController.stopLocalServicesIfInstalled()
                }
                if self.publishGlobal {
                    DesktopSetup.shared.resetForModeSwitch()
                }
                self.refreshCachedSnapshot()
                NotificationCenter.default.post(name: Self.stateChanged, object: self)
                completion(.success(updated))
            }
        }
    }

    /// 仅重命名已保存设备（不发网络请求、不断开当前会话）
    @discardableResult
    func renameProfile(id: String, name: String) -> ServerProfile? {
        guard let idx = profiles.firstIndex(where: { $0.id == id }) else { return nil }
        profiles[idx].name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let updated = profiles[idx]
        saveProfiles()
        if mode == .remote && activeProfileId == id {
            refreshCachedSnapshot()
        }
        NotificationCenter.default.post(name: Self.stateChanged, object: self)
        return updated
    }

    /// 编辑已保存设备（仅改名立即落盘；改地址或令牌时验证连通性与权限，阻止与其他条目地址冲突）
    func updateProfile(
        id: String,
        rawURL: String,
        tokenInput: String,
        name: String?,
        activateAfterSave: Bool = false,
        completion: @escaping @MainActor (Result<ServerProfile, ConnectionError>) -> Void
    ) {
        guard let existingIndex = profiles.firstIndex(where: { $0.id == id }) else {
            completion(.failure(.profileNotFound))
            return
        }
        let existing = profiles[existingIndex]
        let normalizedURL: URL
        switch ConnectionLogic.normalizeServerURL(rawURL, enforceATS: true) {
        case .success(let u):
            normalizedURL = u
        case .failure(let err):
            completion(.failure(err))
            return
        }

        if let conflict = profiles.first(where: { $0.id != id && $0.urlString.caseInsensitiveCompare(normalizedURL.absoluteString) == .orderedSame }) {
            completion(.failure(.duplicateURL(conflict.displayLabel)))
            return
        }

        let trimmedToken = tokenInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedName = name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let urlUnchanged = existing.urlString.caseInsensitiveCompare(normalizedURL.absoluteString) == .orderedSame
        let isCurrentlyActive = (mode == .remote && activeProfileId == id)

        // 仅修改备注且无需验证/切换时，直接本地保存
        if urlUnchanged && trimmedToken.isEmpty && !activateAfterSave && !(isCurrentlyActive && authState != .ok) {
            profiles[existingIndex].name = trimmedName
            let updated = profiles[existingIndex]
            saveProfiles()
            if isCurrentlyActive {
                refreshCachedSnapshot()
            }
            NotificationCenter.default.post(name: Self.stateChanged, object: self)
            completion(.success(updated))
            return
        }

        guard canConnectRemote else {
            completion(.failure(.localInstallationRequired))
            return
        }

        // Cookie 不按端口隔离。换源要验证新令牌，且新建钥匙串账号和浏览器存储。
        let sameHost = existing.url.map { ConnectionLogic.sameOrigin($0, normalizedURL) } == true
        guard sameHost || !trimmedToken.isEmpty else {
            completion(.failure(.invalidURL("更换主机地址需输入新主机令牌。免认证主机请作为新设备添加。")))
            return
        }
        let saved = tokenStore.loadToken(for: id)
        let effectiveToken = trimmedToken.isEmpty ? saved : trimmedToken
        let targetId = sameHost && saved == effectiveToken ? id : UUID().uuidString
        let store = websiteDataStore(for: targetId)

        authenticateAndSyncCookies(url: normalizedURL, token: effectiveToken, targetDataStore: store) { [weak self] result in
            guard let self else { return }
            switch result {
            case .failure(let err):
                if targetId != id { self.discardLoginStore(targetId) }
                completion(.failure(err))
            case .success(let handshake):
                guard let idx = self.profiles.firstIndex(where: { $0.id == id }) else {
                    completion(.failure(.profileNotFound))
                    return
                }
                let wasRemote = (self.mode == .remote)
                if let tok = effectiveToken, !tok.isEmpty {
                    do { try self.tokenStore.saveToken(tok, for: targetId) }
                    catch {
                        if targetId != id { self.discardLoginStore(targetId) }
                        completion(.failure(.network(error.localizedDescription)))
                        return
                    }
                }
                let activate = activateAfterSave || (wasRemote && self.activeProfileId == id)
                let updated = ServerProfile(
                    id: targetId,
                    name: !trimmedName.isEmpty ? trimmedName : handshake.hostName,
                    urlString: normalizedURL.absoluteString,
                    lastConnectedAt: activate ? Date().timeIntervalSince1970 : (sameHost ? existing.lastConnectedAt : nil)
                )
                self.profiles[idx] = updated
                self.saveProfiles()
                self.syncedCookieOrigins.remove(existing.urlString)
                self.syncedCookieOrigins.insert(updated.urlString)
                if activate || self.activeProfileId == id {
                    self.activeProfileId = targetId
                    self.defaults.set(targetId, forKey: Keys.activeProfileId)
                }
                if targetId != id {
                    self.tokenStore.deleteToken(for: id)
                    self.discardLoginStore(id)
                }
                if activate {
                    self.persistedMode = .remote
                    self.defaults.set(ConnectionMode.remote.rawValue, forKey: Keys.mode)
                    self.authState = .ok
                    if !wasRemote {
                        self.localServiceController.stopLocalServicesIfInstalled()
                    }
                    if self.publishGlobal {
                        DesktopSetup.shared.resetForModeSwitch()
                    }
                }
                self.refreshCachedSnapshot()
                NotificationCenter.default.post(name: Self.stateChanged, object: self)
                completion(.success(updated))
            }
        }
    }

    /// 删除已保存设备：清理钥匙串与隔离存储；若删除的是当前已连接设备，安全断开并回落本机模式
    func deleteProfile(id: String, completion: (@MainActor () -> Void)? = nil) {
        guard let idx = profiles.firstIndex(where: { $0.id == id }) else {
            completion?()
            return
        }
        let wasActiveRemote = (mode == .remote && activeProfileId == id)
        connectionRevision &+= 1
        let removed = profiles.remove(at: idx)
        tokenStore.deleteToken(for: id)
        syncedCookieOrigins.remove(removed.urlString)
        saveProfiles()

        if activeProfileId == id {
            activeProfileId = nil
            defaults.removeObject(forKey: Keys.activeProfileId)
        }

        if publishGlobal, let targetURL = removed.url, let logoutURL = URL(string: targetURL.absoluteString + "/api/auth/logout") {
            var req = URLRequest(url: logoutURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4)
            req.httpMethod = "POST"
            let body = Data("{}".utf8)
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("\(body.count)", forHTTPHeaderField: "Content-Length")
            HostRequestPolicy.api.dataTask(with: req) { _, _, _ in }.resume()
        }

        if let uuid = UUID(uuidString: id) {
            WKWebsiteDataStore.remove(forIdentifier: uuid) { _ in }
        }

        if wasActiveRemote {
            chooseLocalMode()
        } else {
            refreshCachedSnapshot()
            NotificationCenter.default.post(name: Self.stateChanged, object: self)
        }
        completion?()
    }

    func clearCredentials(for profileId: String, completion: (@MainActor () -> Void)? = nil) {
        guard let profile = profile(id: profileId) else {
            completion?()
            return
        }
        connectionRevision &+= 1
        let revision = connectionRevision
        let isActiveRemote = (mode == .remote && activeProfileId == profileId)
        let targetURL = profile.url
        let store = websiteDataStore(for: profile.id)
        tokenStore.deleteToken(for: profile.id)
        syncedCookieOrigins.remove(profile.urlString)

        if publishGlobal, let targetURL, let logoutURL = URL(string: targetURL.absoluteString + "/api/auth/logout") {
            var req = URLRequest(url: logoutURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4)
            req.httpMethod = "POST"
            let body = Data("{}".utf8)
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("\(body.count)", forHTTPHeaderField: "Content-Length")
            HostRequestPolicy.api.dataTask(with: req) { _, _, _ in }.resume()
        }

        store.httpCookieStore.getAllCookies { [weak self] cookies in
            let group = DispatchGroup()
            for c in cookies {
                group.enter()
                store.httpCookieStore.delete(c) { group.leave() }
            }
            group.notify(queue: .main) {
                MainActor.assumeIsolated {
                    self?.refreshCachedSnapshot()
                    if isActiveRemote && self?.connectionRevision == revision {
                        self?.authState = .expired("已清除远程凭证，请重新输入访问令牌或切换至本机模式")
                    }
                    NotificationCenter.default.post(name: Self.stateChanged, object: self)
                    completion?()
                }
            }
        }
    }

    func reportAuthFailure(statusCode: Int, detail: String? = nil) {
        invalidateCookieSync(for: baseURL.absoluteString)
        if statusCode == 429 {
            authState = .rateLimited(detail ?? "验证失败次数过多，主机已限流保护（约 10 分钟），请稍后重新验证")
        } else {
            authState = .expired(detail ?? "远程访问令牌已失效或已更换，请重新输入访问令牌")
        }
    }

    func clearAuthError() {
        authState = .ok
    }

    // MARK: - 网络切换 & 休眠唤醒监听

    func startNetworkMonitoring() {
        guard !monitorStarted else { return }
        monitorStarted = true

        pathMonitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let ifaces = path.availableInterfaces.map { "\($0.type):\($0.name)" }.sorted().joined(separator: ",")
            let sig = "\(path.status)|\(ifaces)"
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    let prev = self.lastPathSignature
                    self.lastPathSignature = sig
                    guard !prev.isEmpty, prev != sig, path.status == .satisfied else { return }
                    self.scheduleNetworkRecovered(delay: 0.8)
                }
            }
        }
        pathMonitor.start(queue: pathQueue)

        if !workspaceObserversRegistered {
            workspaceObserversRegistered = true
            NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didWakeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.scheduleNetworkRecovered(delay: 1.2)
                }
            }
        }
    }

    private func scheduleNetworkRecovered(delay: TimeInterval) {
        recoveryWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                NotificationCenter.default.post(name: Self.networkRecovered, object: self)
            }
        }
        recoveryWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }
}
