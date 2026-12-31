import Cocoa
@preconcurrency import UserNotifications

// MARK: - 通知目标解析（纯逻辑，供 UNUserNotificationCenterDelegate、ownward:// 深链与单测共用）

enum NotificationNavigationTarget: Equatable {
    case route(String)
    case external(URL)
}

struct FeedNotificationPayload: Equatable {
    let id: String
    let title: String
    let subtitle: String
    let body: String
    let source: String
    let desktopNotify: Bool
    let notifyTargetClientIds: [String]?
    let route: String?
    let link: String?
    let taskId: String?
    let sessionId: String?
    let threadId: String?
    let roomId: String?
    let decisionId: String?
    let rawText: String

    var userInfo: [String: String] {
        var info: [String: String] = [
            "id": id,
            "source": source,
            "text": rawText,
        ]
        if let route, !route.isEmpty { info["route"] = route }
        if let link, !link.isEmpty { info["link"] = link }
        if let taskId, !taskId.isEmpty { info["taskId"] = taskId }
        if let sessionId, !sessionId.isEmpty { info["sessionId"] = sessionId }
        if let threadId, !threadId.isEmpty { info["threadId"] = threadId }
        if let roomId, !roomId.isEmpty { info["roomId"] = roomId }
        if let decisionId, !decisionId.isEmpty { info["decisionId"] = decisionId }
        return info
    }
}

enum NotificationRouteResolver {
    private static let queryValueAllowed: CharacterSet = {
        var set = CharacterSet.alphanumerics
        set.insert(charactersIn: "-._~")
        return set
    }()

    private static let loopbackHosts: Set<String> = ["127.0.0.1", "localhost", "::1"]
    private static let workbenchQueryKeys: Set<String> = [
        "tab", "item", "session", "draft", "vet", "path", "field", "todayView", "threadId", "roomId",
    ]

    static func encodeQueryValue(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: queryValueAllowed) ?? value
    }

    static func sourceLabel(_ source: String) -> String {
        switch source.lowercased() {
        case "dispatch": return "任务"
        case "assistant": return "主助手"
        case "room": return "协作室"
        case "shift": return "定时任务"
        case "calendar": return "日程"
        case "lark": return "飞书"
        case "github": return "GitHub"
        case "heartbeat": return "心跳"
        case "stock": return "行情"
        case "git-hygiene": return "Git 巡检"
        case "system", "": return "系统"
        default: return source
        }
    }

    static let allowedRoutePaths: Set<String> = [
        "/", "/index.html", "/library", "/notes", "/next", "/next/library", "/next/notes"
    ]

    /// 校验并规范化站内相对路径（允许 `/?...`、`?tab=...`、`/library?...`、`/next?...`、`/next/library?...`；拒绝协议相对 `//`、换行与外部域名）
    static func normalizeInternalRoute(_ raw: String?) -> String? {
        guard let raw else { return nil }
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return nil }
        if s.hasPrefix("?") { s = "/" + s }
        guard s.hasPrefix("/"), !s.hasPrefix("//") else { return nil }
        if s.contains("\n") || s.contains("\r") || s.contains("\0") { return nil }
        guard let comps = URLComponents(string: "http://ownward.local" + s),
              comps.host == "ownward.local" else { return nil }
        let normPath = comps.path == "/index.html" ? "/" : (comps.path.count > 1 && comps.path.hasSuffix("/") ? String(comps.path.dropLast()) : comps.path)
        guard allowedRoutePaths.contains(normPath) else { return nil }
        let isBareLibrary = normPath == "/library" || normPath == "/notes" || normPath == "/next/library" || normPath == "/next/notes"
        if let q = comps.percentEncodedQuery, !q.isEmpty {
            return "\(normPath)?\(q)"
        }
        return isBareLibrary ? normPath : nil
    }

    static func taskRoute(_ id: String) -> String {
        "/?tab=work&item=\(encodeQueryValue(id))"
    }

    static func assistantCardRoute(_ threadId: String) -> String {
        "/?tab=work&item=\(encodeQueryValue("as:\(threadId)"))"
    }

    static func roomRoute(_ roomId: String) -> String {
        "/?tab=work&item=\(encodeQueryValue("room:\(roomId)"))"
    }

    /// 解析 ownward:// 深链（完整兼容 item / decision / assistant / room / today / 各 tab 与 open?path=）
    static func routeFromAppLink(_ url: URL) -> String? {
        guard url.scheme?.lowercased() == "ownward" else { return nil }
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let host = (url.host ?? "").lowercased()
        if (host.isEmpty || host == "open"),
           let pathItem = comps?.queryItems?.first(where: { $0.name == "path" }) {
            return normalizeInternalRoute(pathItem.value)
        }

        let rawEncodedPath = (comps?.percentEncodedPath ?? url.path).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let decodedPath = (rawEncodedPath.removingPercentEncoding ?? rawEncodedPath).trimmingCharacters(in: .whitespacesAndNewlines)
        func queryParam(_ name: String) -> String? {
            comps?.queryItems?.first(where: { $0.name == name })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        switch host {
        case "today":
            if let draft = queryParam("draft"), !draft.isEmpty {
                return "/?tab=today&draft=\(encodeQueryValue(draft))"
            }
            return "/?tab=today"
        case "assistant":
            let tid = queryParam("threadId") ?? (decodedPath.isEmpty ? nil : decodedPath)
            if let tid, !tid.isEmpty { return assistantCardRoute(tid) }
            return "/?tab=work&item=assistant"
        case "room":
            guard !decodedPath.isEmpty else { return nil }
            return roomRoute(decodedPath)
        case "item":
            guard !decodedPath.isEmpty else { return nil }
            let view = queryParam("view")
            let extra = view == "process" ? "&drawer=process" : ""
            return "/?tab=work&item=\(encodeQueryValue(decodedPath))\(extra)"
        case "decision":
            guard let colon = decodedPath.firstIndex(of: ":") else { return nil }
            let taskId = String(decodedPath[..<colon]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !taskId.isEmpty else { return nil }
            return taskRoute(taskId)
        case "library", "shares":
            var items = comps?.queryItems ?? []
            if host == "shares" {
                items.removeAll { $0.name == "tab" }
                items.insert(URLQueryItem(name: "tab", value: "shares"), at: 0)
            } else if !items.contains(where: { $0.name == "tab" }) {
                items.insert(URLQueryItem(name: "tab", value: "notes"), at: 0)
            }
            let encoded = items.map { "\(encodeQueryValue($0.name))=\(encodeQueryValue($0.value ?? ""))" }.joined(separator: "&")
            return "/library?\(encoded)"
        case "work", "roles", "notes", "plugins", "settings":
            var items = [URLQueryItem(name: "tab", value: host)]
            for q in comps?.queryItems ?? [] where q.name != "tab" {
                items.append(q)
            }
            let encoded = items.map { "\(encodeQueryValue($0.name))=\(encodeQueryValue($0.value ?? ""))" }.joined(separator: "&")
            return "/?\(encoded.isEmpty ? "tab=\(host)" : encoded)"
        default:
            if (host.isEmpty || host == "open"),
               let items = comps?.queryItems, !items.isEmpty,
               !Set(items.map(\.name)).isDisjoint(with: workbenchQueryKeys),
               let q = comps?.percentEncodedQuery, !q.isEmpty {
                return normalizeInternalRoute("/?\(q)")
            }
            return nil
        }
    }

    /// 从工作台 http(s) URL 提取站内相对路由（含同源、localhost/127.0.0.1/::1 与旧 session= 兼容）
    static func extractWorkbenchRoute(from url: URL, baseURL: URL = Config.base) -> String? {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return nil }
        let normPath = url.path.isEmpty || url.path == "/index.html" ? "/" : (url.path.count > 1 && url.path.hasSuffix("/") ? String(url.path.dropLast()) : url.path)
        guard allowedRoutePaths.contains(normPath) else { return nil }
        guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = comps.queryItems, !items.isEmpty else { return nil }
        let keys = Set(items.map(\.name))
        guard !keys.isDisjoint(with: workbenchQueryKeys) else { return nil }

        let host = (url.host ?? "").lowercased()
        let baseHost = (baseURL.host ?? "").lowercased()
        let port = url.port ?? (scheme == "https" ? 443 : 80)
        let basePort = baseURL.port ?? (baseURL.scheme?.lowercased() == "https" ? 443 : 80)
        let sameOrigin = scheme == baseURL.scheme?.lowercased() && port == basePort && (host == baseHost || (loopbackHosts.contains(host) && loopbackHosts.contains(baseHost)))
        guard sameOrigin || loopbackHosts.contains(host) else { return nil }

        var nextItems: [URLQueryItem] = []
        var hasTab = false
        var hasItem = false
        var sessionVal: String?
        var threadVal: String?
        var roomVal: String?
        for q in items {
            let val = q.value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            switch q.name {
            case "session":
                if !val.isEmpty { sessionVal = val }
            case "threadId":
                if !val.isEmpty { threadVal = val }
            case "roomId":
                if !val.isEmpty { roomVal = val }
            case "tab":
                hasTab = true
                nextItems.append(URLQueryItem(name: "tab", value: val == "tasks" ? "work" : val))
            case "item":
                if !val.isEmpty { hasItem = true }
                nextItems.append(q)
            default:
                nextItems.append(q)
            }
        }
        if !hasItem {
            if let roomVal {
                nextItems.append(URLQueryItem(name: "item", value: "room:\(roomVal)"))
                hasItem = true
            } else if let threadVal {
                nextItems.append(URLQueryItem(name: "item", value: "as:\(threadVal)"))
                hasItem = true
            } else if let sessionVal {
                nextItems.append(URLQueryItem(name: "item", value: sessionVal))
                hasItem = true
            }
        } else if let threadVal,
                  let idx = nextItems.firstIndex(where: { $0.name == "item" && $0.value == "assistant" }) {
            nextItems[idx] = URLQueryItem(name: "item", value: "as:\(threadVal)")
        }
        if !hasTab && hasItem {
            nextItems.insert(URLQueryItem(name: "tab", value: "work"), at: 0)
        }
        let encoded = nextItems.map { "\(encodeQueryValue($0.name))=\(encodeQueryValue($0.value ?? ""))" }.joined(separator: "&")
        guard !encoded.isEmpty else { return nil }
        return "/?\(encoded)"
    }

    static func parseFeedJSON(_ data: Data) -> FeedNotificationPayload? {
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        guard (obj["kind"] as? String) == "notify" else { return nil }
        let rawText = (obj["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawText.isEmpty else { return nil }
        let source = (obj["source"] as? String ?? "system").trimmingCharacters(in: .whitespacesAndNewlines)
        let ts = obj["ts"] as? String ?? ""
        let idRaw = (obj["id"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let id = idRaw.isEmpty ? "\(ts)|\(source)|\(rawText.prefix(80))" : idRaw
        let desktopNotify = obj["desktopNotify"] as? Bool ?? false
        let notifyTargetClientIds = (obj["notifyTargetClientIds"] as? [String])?.filter { !$0.isEmpty }

        let lines = rawText.split(separator: "\n", omittingEmptySubsequences: true).map { String($0).trimmingCharacters(in: .whitespaces) }
        let title = String((lines.first ?? "Ownward").prefix(120))
        let body = lines.count > 1 ? String(lines.dropFirst().joined(separator: "\n").prefix(260)) : String(rawText.prefix(260))

        func opt(_ key: String) -> String? {
            guard let v = obj[key] as? String else { return nil }
            let t = v.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : t
        }

        return FeedNotificationPayload(
            id: id,
            title: title,
            subtitle: sourceLabel(source),
            body: body,
            source: source.isEmpty ? "system" : source,
            desktopNotify: desktopNotify,
            notifyTargetClientIds: (notifyTargetClientIds?.isEmpty == false) ? notifyTargetClientIds : nil,
            route: opt("route"),
            link: opt("link"),
            taskId: opt("taskId"),
            sessionId: opt("sessionId"),
            threadId: opt("threadId"),
            roomId: opt("roomId"),
            decisionId: opt("decisionId"),
            rawText: rawText
        )
    }

    static func resolve(payload: FeedNotificationPayload, baseURL: URL = Config.base) -> NotificationNavigationTarget? {
        resolve(userInfo: payload.userInfo, baseURL: baseURL)
    }

    static func resolve(userInfo: [AnyHashable: Any], baseURL: URL = Config.base) -> NotificationNavigationTarget? {
        func str(_ key: String) -> String? {
            guard let v = userInfo[key] as? String else { return nil }
            let t = v.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : t
        }

        if let route = normalizeInternalRoute(str("route")) {
            return .route(route)
        }
        if let roomId = str("roomId") {
            return .route(roomRoute(roomId))
        }
        if let threadId = str("threadId") {
            return .route(assistantCardRoute(threadId))
        }
        if let taskId = str("taskId") {
            return .route(taskRoute(taskId))
        }
        if let sessionId = str("sessionId") {
            return .route(taskRoute(sessionId))
        }
        if let decisionId = str("decisionId"), let colon = decisionId.firstIndex(of: ":") {
            let taskId = String(decisionId[..<colon]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !taskId.isEmpty { return .route(taskRoute(taskId)) }
        }
        if let link = str("link") {
            if let rel = normalizeInternalRoute(link) {
                return .route(rel)
            }
            if let u = URL(string: link) {
                if u.scheme?.lowercased() == "ownward", let r = routeFromAppLink(u) {
                    return .route(r)
                }
                if let r = extractWorkbenchRoute(from: u, baseURL: baseURL) {
                    return .route(r)
                }
                if let scheme = u.scheme?.lowercased(), scheme == "http" || scheme == "https" {
                    return .external(u)
                }
            }
        }
        if let text = str("text"),
           let re = try? NSRegularExpression(pattern: "^🔐\\s*任务\\s*\\[([A-Za-z0-9._:#-]{4,80})\\]"),
           let m = re.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
           let r = Range(m.range(at: 1), in: text) {
            return .route(taskRoute(String(text[r])))
        }
        return nil
    }
}

// MARK: - macOS UNUserNotificationCenter 桥接

@MainActor
final class DesktopNotificationManager: NSObject, UNUserNotificationCenterDelegate {
    var onOpenTarget: ((NotificationNavigationTarget) -> Void)?
    var onAuthorizationChanged: ((Bool) -> Void)?

    private var isAuthorized = false
    private var lastReportedEffective = false
    private var deliveredOrder: [String] = []
    private var deliveredSet = Set<String>()
    private var pendingTarget: NotificationNavigationTarget?

    private var isAppBundle: Bool {
        Bundle.main.bundleURL.pathExtension.lowercased() == "app"
            && !(Bundle.main.bundleIdentifier ?? "").isEmpty
    }

    func start() {
        guard isAppBundle else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.getNotificationSettings { [weak self] settings in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self else { return }
                    switch settings.authorizationStatus {
                    case .authorized, .provisional:
                        self.setAuthorized(true)
                    case .notDetermined:
                        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { [weak self] granted, _ in
                            DispatchQueue.main.async {
                                MainActor.assumeIsolated { self?.setAuthorized(granted) }
                            }
                        }
                    default:
                        self.setAuthorized(false)
                    }
                }
            }
        }
    }

    func refreshAuthorization() {
        guard isAppBundle else { return }
        UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
            let ok = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self?.setAuthorized(ok) }
            }
        }
    }

    func flushPendingTargetIfAny() {
        guard let target = pendingTarget else { return }
        pendingTarget = nil
        onOpenTarget?(target)
    }

    /// 切换连接设备时清理旧主机的去重窗口与待跳转目标，避免跨主机 feed id 冲突或误跳
    func resetForConnectionChange() {
        deliveredSet.removeAll()
        deliveredOrder.removeAll()
        pendingTarget = nil
    }

    private func setAuthorized(_ value: Bool) {
        isAuthorized = value
        syncEffectiveAuthorization(force: value)
    }

    func syncEffectiveAuthorization(force: Bool = false) {
        let effective = isAuthorized && ConnectionManager.shared.localNotificationsEnabled
        if force || effective != lastReportedEffective {
            lastReportedEffective = effective
            onAuthorizationChanged?(effective)
        }
    }

    /// 消费来自 daemon SSE `feed` 的事件；仅对策略放行的 `desktopNotify == true` 且命中本机路由的发出系统通知
    func handleFeedEvent(_ data: Data) {
        guard isAppBundle, isAuthorized else { return }
        guard let payload = NotificationRouteResolver.parseFeedJSON(data), payload.desktopNotify else { return }
        guard ConnectionLogic.shouldDisplayDesktopNotification(
            payloadTargetIds: payload.notifyTargetClientIds,
            localClientId: ConnectionManager.shared.clientId,
            localNotificationsEnabled: ConnectionManager.shared.localNotificationsEnabled
        ) else { return }
        guard !deliveredSet.contains(payload.id) else { return }
        deliveredSet.insert(payload.id)
        deliveredOrder.append(payload.id)
        if deliveredOrder.count > 200 {
            let oldest = deliveredOrder.removeFirst()
            deliveredSet.remove(oldest)
        }

        let content = UNMutableNotificationContent()
        content.title = payload.title
        content.subtitle = payload.subtitle
        content.body = payload.body
        content.sound = .default
        content.userInfo = payload.userInfo
        content.threadIdentifier = payload.roomId ?? payload.threadId ?? payload.taskId ?? payload.source

        let req = UNNotificationRequest(identifier: "ownward-\(payload.id)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req) { _ in }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .list])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        guard response.actionIdentifier != UNNotificationDismissActionIdentifier else {
            completionHandler()
            return
        }
        let rawInfo = response.notification.request.content.userInfo
        var stringInfo: [String: String] = [:]
        for (k, v) in rawInfo {
            if let ks = k as? String, let vs = v as? String {
                stringInfo[ks] = vs
            }
        }
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                let target = NotificationRouteResolver.resolve(userInfo: stringInfo, baseURL: Config.base)
                    ?? .route("/?tab=work&item=assistant")
                if let open = self.onOpenTarget {
                    open(target)
                } else {
                    self.pendingTarget = target
                }
                completionHandler()
            }
        }
    }
}
