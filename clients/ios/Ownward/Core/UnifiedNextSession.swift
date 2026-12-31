// /next 新一代跨端统一工作台（iOS 宿主会话换取与导航边界纯逻辑）：
// - 通过 POST /api/auth/session 换取 HttpOnly Cookie（ownward_token + ownward_ui_session），绝不把令牌放入 URL；
// - 按设备 profileId 派生隔离的 WKWebsiteDataStore UUID，防止跨主机 Cookie 串号；
// - 严格拦截 ownward-shell://exit-next 一键切回旧原生界面，非同源链接交由系统浏览器打开。
import CryptoKit
import Foundation

struct UnifiedExitTarget: Equatable, Sendable {
    let tab: String?
    let item: String?
    let path: String?

    init(tab: String?, item: String? = nil, path: String? = nil) {
        self.tab = tab
        self.item = item
        self.path = path
    }
}

enum UnifiedNavDecision: Equatable, Sendable {
    case allowInWebView
    case exitToLegacy(UnifiedExitTarget)
    case openExternal(URL)
    case cancel
}

enum UnifiedNextError: LocalizedError, Equatable, Sendable {
    case invalidOrigin
    case subpathDeploymentUnsupported(String)
    case unauthorized
    case missingSessionCookies
    case rateLimited
    case nextUnavailableOnHost
    case network(String)

    var errorDescription: String? {
        switch self {
        case .invalidOrigin:
            return tr("服务器地址格式无效，请检查设备配置。", "Invalid server URL. Check your device settings.")
        case .subpathDeploymentUnsupported(let sub):
            return tr("当前设备配对在反向代理子路径（\(sub)）下，新版 /next 暂需根路径域名部署；请先切回旧原生版使用。", "This host is paired under a reverse-proxy subpath (\(sub)). /next currently requires root-path hosting; please switch back to the native UI.")
        case .unauthorized:
            return tr("访问令牌无效或已过期，请在设置中重新配对。", "Invalid or expired token. Re-pair in Settings.")
        case .missingSessionCookies:
            return tr("远程主机未签发有效会话 Cookie（请检查反向代理是否透传 Set-Cookie），请重试或切回旧原生版。", "Remote host did not issue session cookies (check reverse-proxy Set-Cookie forwarding). Retry or switch back to native UI.")
        case .rateLimited:
            return tr("令牌验证失败次数过多，请 10 分钟后再试。", "Too many failed attempts. Try again in 10 minutes.")
        case .nextUnavailableOnHost:
            return tr("当前连接的主机尚未启用新版统一工作台（/next），请先升级主机服务端，或切回旧原生版。", "This host does not serve the /next unified workbench yet. Upgrade the host or switch back to the native UI.")
        case .network(let detail):
            return detail
        }
    }
}

enum UnifiedNextLogic {
    static let allowedCookieNames: Set<String> = ["ownward_token", "ownward_ui_session"]

    static func normalizedOriginURL(_ raw: String) -> URL? {
        guard let clean = ServerProfileLogic.normalizeURL(raw),
              let url = URL(string: clean) else { return nil }
        return url
    }

    static func effectivePort(_ url: URL) -> Int {
        if let port = url.port { return port }
        return url.scheme?.lowercased() == "https" ? 443 : 80
    }

    static func sameOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
        guard let ls = lhs.scheme?.lowercased(), let rs = rhs.scheme?.lowercased(),
              (ls == "http" || ls == "https"), ls == rs,
              let lh = lhs.host?.lowercased(), let rh = rhs.host?.lowercased(),
              !lh.isEmpty, lh == rh else {
            return false
        }
        return effectivePort(lhs) == effectivePort(rhs)
    }

    static func nextEntryURL(baseURL: String, english: Bool, tab: String? = nil, item: String? = nil) -> URL? {
        guard let origin = normalizedOriginURL(baseURL),
              var comps = URLComponents(url: origin, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let basePath = comps.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        comps.path = basePath.isEmpty ? "/next" : "/\(basePath)/next"
        var queryItems = [
            URLQueryItem(name: "shell", value: "ios"),
            URLQueryItem(name: "lang", value: english ? "en" : "zh"),
        ]
        if let tab, !tab.isEmpty { queryItems.append(URLQueryItem(name: "tab", value: tab)) }
        if let item, !item.isEmpty { queryItems.append(URLQueryItem(name: "item", value: item)) }
        comps.queryItems = queryItems
        return comps.url
    }

    static func unsupportedSubpath(_ raw: String) -> String? {
        guard let origin = normalizedOriginURL(raw) else { return nil }
        let trimmed = origin.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return trimmed.isEmpty ? nil : "/\(trimmed)"
    }

    static func classifyNavigation(target: URL, hostOrigin: URL, isMainFrame: Bool = true) -> UnifiedNavDecision {
        let scheme = target.scheme?.lowercased() ?? ""
        if scheme == "ownward-shell" {
            guard isMainFrame else { return .cancel }
            let action = target.host?.lowercased() ?? target.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
            if action == "exit-next" {
                let comps = URLComponents(url: target, resolvingAgainstBaseURL: false)
                let q = { (key: String) -> String? in
                    comps?.queryItems?.first(where: { $0.name == key })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
                }
                return .exitToLegacy(UnifiedExitTarget(
                    tab: q("tab").flatMap { $0.isEmpty ? nil : $0 },
                    item: q("item").flatMap { $0.isEmpty ? nil : $0 },
                    path: q("path").flatMap { $0.isEmpty ? nil : $0 }
                ))
            }
            return .cancel
        }
        if scheme == "about" && target.absoluteString == "about:blank" {
            return .allowInWebView
        }
        guard scheme == "http" || scheme == "https" else {
            return .cancel
        }
        if sameOrigin(target, hostOrigin) {
            if target.path.hasPrefix("/share/") {
                return isMainFrame ? .openExternal(target) : .allowInWebView
            }
            return .allowInWebView
        }
        return isMainFrame ? .openExternal(target) : .allowInWebView
    }

    static func filterSessionCookies(_ cookies: [HTTPCookie], for origin: URL) -> [HTTPCookie] {
        let expectedHost = (origin.host ?? "").lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        guard !expectedHost.isEmpty else { return [] }
        return cookies.filter { cookie in
            guard allowedCookieNames.contains(cookie.name) else { return false }
            let domain = cookie.domain
                .trimmingCharacters(in: CharacterSet(charactersIn: "."))
                .lowercased()
                .trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
            return domain == expectedHost
        }
    }

    /// 按 profileId 确定性生成独立 UUID，使每台已配对主机拥有物理隔离的 WKWebsiteDataStore
    static func dataStoreIdentifier(for profileId: String) -> UUID {
        let seed = "ownward.ios.next.datastore.\(profileId)"
        let digest = Array(SHA256.hash(data: Data(seed.utf8)))
        var bytes: uuid_t = (
            digest[0], digest[1], digest[2], digest[3],
            digest[4], digest[5], digest[6], digest[7],
            digest[8], digest[9], digest[10], digest[11],
            digest[12], digest[13], digest[14], digest[15]
        )
        bytes.6 = (bytes.6 & 0x0F) | 0x50
        bytes.8 = (bytes.8 & 0x3F) | 0x80
        return UUID(uuid: bytes)
    }
}

private struct HostSessionHandshakeReply: Decodable {
    let ok: Bool
    let authenticated: Bool
    let authRequired: Bool?
    let nextWorkbench: Bool?
}

private final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

struct UnifiedHandshakeSession: Sendable {
    let origin: URL
    let entryURL: URL
    let cookies: [HTTPCookie]
}

enum UnifiedNextHandshake {
    static func authenticate(baseURL: String, token: String, english: Bool) async throws -> UnifiedHandshakeSession {
        if let sub = UnifiedNextLogic.unsupportedSubpath(baseURL) {
            throw UnifiedNextError.subpathDeploymentUnsupported(sub)
        }
        guard let origin = UnifiedNextLogic.normalizedOriginURL(baseURL),
              let entryURL = UnifiedNextLogic.nextEntryURL(baseURL: baseURL, english: english) else {
            throw UnifiedNextError.invalidOrigin
        }
        let endpoint = origin.appendingPathComponent("api/auth/session")
        let cfg = URLSessionConfiguration.ephemeral
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.timeoutIntervalForRequest = 10
        cfg.timeoutIntervalForResource = 15
        cfg.urlCredentialStorage = nil
        cfg.httpCookieAcceptPolicy = .always
        cfg.httpShouldSetCookies = true

        let session = URLSession(configuration: cfg, delegate: NoRedirectSessionDelegate(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        var req = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        req.httpMethod = "POST"
        let body = Data("{}".utf8)
        req.httpBody = body
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("OwnwardIOS/\(AppVersion.name)", forHTTPHeaderField: "User-Agent")
        let cleanToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanToken.isEmpty {
            req.setValue("Bearer \(cleanToken)", forHTTPHeaderField: "Authorization")
        }

        let data: Data
        let resp: URLResponse
        do {
            (data, resp) = try await session.data(for: req)
        } catch {
            throw UnifiedNextError.network(error.userMessage)
        }

        guard let http = resp as? HTTPURLResponse, http.url == endpoint else {
            throw UnifiedNextError.network(tr("服务器未返回有效响应", "Invalid response from host"))
        }

        switch http.statusCode {
        case 200:
            break
        case 401:
            throw UnifiedNextError.unauthorized
        case 429:
            throw UnifiedNextError.rateLimited
        case 404:
            throw UnifiedNextError.nextUnavailableOnHost
        default:
            throw UnifiedNextError.network(tr("连接失败（HTTP \(String(http.statusCode))）", "Connection failed (HTTP \(String(http.statusCode)))"))
        }

        guard let reply = try? JSONDecoder().decode(HostSessionHandshakeReply.self, from: data),
              reply.ok, reply.authenticated else {
            throw UnifiedNextError.unauthorized
        }
        guard reply.nextWorkbench == true else {
            throw UnifiedNextError.nextUnavailableOnHost
        }

        var rawCookies = cfg.httpCookieStorage?.cookies(for: endpoint) ?? []
        if rawCookies.isEmpty {
            var headers: [String: String] = [:]
            for (k, v) in http.allHeaderFields {
                if let ks = k as? String, let vs = v as? String {
                    headers[ks] = vs
                }
            }
            rawCookies = HTTPCookie.cookies(withResponseHeaderFields: headers, for: endpoint)
        }
        let filtered = UnifiedNextLogic.filterSessionCookies(rawCookies, for: origin)
        if reply.authRequired == true && filtered.isEmpty {
            throw UnifiedNextError.missingSessionCookies
        }
        return UnifiedHandshakeSession(origin: origin, entryURL: entryURL, cookies: filtered)
    }
}
