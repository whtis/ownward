import Foundation

// MARK: - Ownward 状态客户端（SSE /api/events 实时推送 + 401/429 熔断 + 45s 心跳看护 + 休眠/切网恢复 + 快捷派发给主助手）

final class OwnwardClient: NSObject, URLSessionDataDelegate {
    var onSnapshot: ((_ snapshot: OwnwardSnapshot, _ ring: Bool) -> Void)?
    var onFeedData: ((Data) -> Void)?
    var onAuthFailure: ((Int) -> Void)?

    private var snapshot = OwnwardSnapshot()
    private var workTracker = PetWorkTracker()
    private let queue = DispatchQueue(label: "ai.ownward.pet.client")

    private var sseEndpoint: ConnectionEndpointSnapshot?
    private var sseSession: URLSession?
    private var sseTask: URLSessionDataTask?
    private var sseBuffer = Data()
    private var currentEventName = "message"
    private var currentDataLines: [String] = []
    private var lastSSEActivityAt = Date()
    private var watchdogTimer: DispatchSourceTimer?

    private var retryDelay: TimeInterval = 1.5
    private var retryWorkItem: DispatchWorkItem?
    private var stopped = false
    private var started = false
    private var authTripped = false
    private var nativeNotifyReady = false
    private var connectionGeneration: UInt64 = 0

    func start() {
        queue.async { [weak self] in
            guard let self else { return }
            self.stopped = false
            self.started = true
            self.authTripped = false
            self.connectSSE()
            self.fetchInitial()
        }
    }

    func setNativeNotifyReady(_ ready: Bool) {
        queue.async { [weak self] in
            guard let self, self.nativeNotifyReady != ready else { return }
            self.nativeNotifyReady = ready
            if self.started && !self.stopped && !self.authTripped {
                self.connectSSE()
            }
        }
    }

    func reconnectForConnectionChange() {
        queue.async { [weak self] in
            guard let self, self.started else { return }
            self.stopped = false
            self.authTripped = false
            self.retryDelay = 1.5
            self.retryWorkItem?.cancel()
            self.retryWorkItem = nil
            self.stopWatchdog()
            self.sseTask?.cancel()
            self.sseTask = nil
            self.sseSession?.invalidateAndCancel()
            self.sseSession = nil
            self.snapshot = OwnwardSnapshot()
            self.emit()
            self.connectSSE()
            self.fetchInitial()
        }
    }

    func pauseForSleep() {
        queue.async { [weak self] in
            guard let self else { return }
            self.connectionGeneration &+= 1
            self.retryWorkItem?.cancel()
            self.retryWorkItem = nil
            self.stopWatchdog()
            self.sseTask?.cancel()
            self.sseTask = nil
            self.sseSession?.invalidateAndCancel()
            self.sseSession = nil
        }
    }

    func resumeAfterRecovery() {
        queue.async { [weak self] in
            guard let self, self.started, !self.stopped, !self.authTripped else { return }
            self.retryDelay = 1.5
            self.retryWorkItem?.cancel()
            self.retryWorkItem = nil
            self.connectSSE()
            self.fetchInitial()
        }
    }

    func stop() {
        queue.async { [weak self] in
            guard let self else { return }
            self.connectionGeneration &+= 1
            self.stopped = true
            self.retryWorkItem?.cancel()
            self.retryWorkItem = nil
            self.stopWatchdog()
            self.sseTask?.cancel()
            self.sseTask = nil
            self.sseSession?.invalidateAndCancel()
            self.sseSession = nil
        }
    }

    func refreshNow() {
        queue.async { [weak self] in
            guard let self, !self.authTripped else { return }
            self.fetchInitial()
        }
    }

    private func makeRequest(_ path: String, method: String = "GET", timeout: TimeInterval = 10, endpoint: ConnectionEndpointSnapshot? = nil) -> URLRequest {
        let ep = endpoint ?? ConnectionEndpointBox.shared.current()
        var req = URLRequest(url: ep.url(path), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = method
        if let tok = ep.token, !tok.isEmpty {
            req.setValue("Bearer \(tok)", forHTTPHeaderField: "Authorization")
        }
        return req
    }

    private func tripAuth(endpoint: ConnectionEndpointSnapshot, statusCode: Int, message: String) {
        guard endpoint == ConnectionEndpointBox.shared.current() else { return }
        authTripped = true
        retryWorkItem?.cancel()
        retryWorkItem = nil
        stopWatchdog()
        sseTask?.cancel()
        sseTask = nil
        sseSession?.invalidateAndCancel()
        sseSession = nil
        snapshot.connected = false
        snapshot.authFailed = (statusCode == 401)
        snapshot.rateLimited = (statusCode == 429)
        snapshot.errorMessage = message
        emit()
        DispatchQueue.main.async { [weak self] in
            guard endpoint == ConnectionEndpointBox.shared.current() else { return }
            self?.onAuthFailure?(statusCode)
        }
    }

    private func startWatchdog() {
        stopWatchdog()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 15, repeating: 15)
        timer.setEventHandler { [weak self] in
            guard let self, !self.stopped, !self.authTripped, self.sseTask != nil else { return }
            // 服务端每 15s 推送一次 state 心跳；超过 45s 无任何字节到达判定为半死 TCP，主动断开重连
            if Date().timeIntervalSince(self.lastSSEActivityAt) > 45 {
                self.snapshot.connected = false
                self.snapshot.errorMessage = "连接超时，正在重新建立实时流…"
                self.emit()
                self.retryDelay = 1.5
                self.connectSSE()
            }
        }
        watchdogTimer = timer
        timer.resume()
    }

    private func stopWatchdog() {
        watchdogTimer?.cancel()
        watchdogTimer = nil
    }

    // MARK: - 初始快照拉取

    private func fetchInitial() {
        guard !stopped, !authTripped else { return }
        let gen = connectionGeneration
        let ep = ConnectionEndpointBox.shared.current()
        let stateReq = makeRequest("/api/state", timeout: 4, endpoint: ep)
        HostRequestPolicy.api.dataTask(with: stateReq) { [weak self] data, resp, err in
            guard let self else { return }
            self.queue.async {
                guard !self.stopped, !self.authTripped, self.connectionGeneration == gen else { return }
                if let err {
                    self.snapshot.connected = false
                    self.snapshot.errorMessage = err.localizedDescription
                    self.emit()
                    return
                }
                if let http = resp as? HTTPURLResponse {
                    if http.statusCode == 401 {
                        self.tripAuth(endpoint: ep, statusCode: 401, message: "访问令牌无效或已过期，请在「连接与服务器」中重新验证")
                        return
                    }
                    if http.statusCode == 429 {
                        self.tripAuth(endpoint: ep, statusCode: 429, message: "验证失败次数过多，主机已限流保护，请 10 分钟后再试")
                        return
                    }
                }
                if (resp as? HTTPURLResponse)?.statusCode == 200, let data {
                    self.applyStateJSON(data)
                    self.snapshot.connected = true
                    self.snapshot.authFailed = false
                    self.snapshot.rateLimited = false
                    self.snapshot.errorMessage = nil
                    self.emit()
                }
            }
        }.resume()

        fetchWorkOnly(endpoint: ep)
    }

    private func fetchWorkOnly(endpoint: ConnectionEndpointSnapshot? = nil) {
        let gen = connectionGeneration
        let workReq = makeRequest("/api/work/items", timeout: 5, endpoint: endpoint)
        HostRequestPolicy.api.dataTask(with: workReq) { [weak self] data, resp, _ in
            guard let self, let data,
                  let http = resp as? HTTPURLResponse, http.statusCode == 200 else { return }
            self.queue.async {
                guard !self.stopped, !self.authTripped, self.connectionGeneration == gen else { return }
                let update = self.workTracker.apply(data, to: &self.snapshot)
                guard update != .ignored else { return }
                self.snapshot.connected = true
                self.snapshot.authFailed = false
                self.snapshot.rateLimited = false
                self.snapshot.errorMessage = nil
                self.emit(ring: update == .ring)
            }
        }.resume()
    }

    // MARK: - SSE 实时流

    private func connectSSE() {
        guard !stopped, !authTripped else { return }
        // 首次连接和每次重连都重新建立基线，旧连接的 REST 补拉不能回写。
        connectionGeneration &+= 1
        workTracker = PetWorkTracker()
        stopWatchdog()
        sseTask?.cancel()
        sseTask = nil
        sseSession?.invalidateAndCancel()
        sseSession = nil
        sseBuffer.removeAll()
        currentEventName = "message"
        currentDataLines.removeAll()

        let ep = ConnectionEndpointBox.shared.current()
        sseEndpoint = ep
        let cfg = URLSessionConfiguration.ephemeral
        cfg.urlCredentialStorage = nil
        cfg.httpCookieStorage = nil
        cfg.timeoutIntervalForRequest = TimeInterval(Int.max)
        cfg.timeoutIntervalForResource = TimeInterval(Int.max)
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData

        let session = URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
        self.sseSession = session

        var query = [
            "client=macos-desktop",
            "mode=\(ep.mode.rawValue)",
        ]
        if !ep.clientId.isEmpty {
            query.append("clientId=\(NotificationRouteResolver.encodeQueryValue(ep.clientId))")
        }
        if !ep.clientLabel.isEmpty {
            query.append("label=\(NotificationRouteResolver.encodeQueryValue(ep.clientLabel))")
        }
        if nativeNotifyReady {
            query.append("nativeNotify=1")
        }
        let ssePath = "/api/events?\(query.joined(separator: "&"))"
        var req = makeRequest(ssePath, timeout: TimeInterval(Int.max), endpoint: ep)
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let task = session.dataTask(with: req)
        self.sseTask = task
        self.lastSSEActivityAt = Date()
        startWatchdog()
        task.resume()
    }

    private func scheduleReconnect() {
        guard !stopped, !authTripped else { return }
        connectionGeneration &+= 1
        retryWorkItem?.cancel()
        let delay = retryDelay
        retryDelay = min(15.0, retryDelay * 1.6)
        let item = DispatchWorkItem { [weak self] in
            self?.connectSSE()
            self?.fetchInitial()
        }
        retryWorkItem = item
        queue.asyncAfter(deadline: .now() + delay, execute: item)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let http = response as? HTTPURLResponse, http.statusCode == 200 {
            queue.async { [weak self] in
                guard let self, self.sseTask === dataTask else { return }
                self.retryDelay = 1.5
                self.lastSSEActivityAt = Date()
                self.snapshot.connected = true
                self.snapshot.authFailed = false
                self.snapshot.rateLimited = false
                self.snapshot.errorMessage = nil
                self.emit()
            }
            completionHandler(.allow)
        } else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            queue.async { [weak self] in
                guard let self, self.sseTask === dataTask, let ep = self.sseEndpoint else { return }
                if code == 401 {
                    self.tripAuth(endpoint: ep, statusCode: 401, message: "远程访问令牌无效或已失效，请在「连接与服务器」中重新验证")
                } else if code == 429 {
                    self.tripAuth(endpoint: ep, statusCode: 429, message: "验证失败次数过多，主机已限流保护，请 10 分钟后再试")
                } else {
                    self.snapshot.connected = false
                    self.snapshot.errorMessage = "SSE 状态码 \(code)"
                    self.emit()
                    self.scheduleReconnect()
                }
            }
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        queue.async { [weak self] in
            guard let self, self.sseTask === dataTask else { return }
            self.lastSSEActivityAt = Date()
            self.sseBuffer.append(data)
            self.drainSSELines()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        queue.async { [weak self] in
            guard let self, !self.stopped, !self.authTripped, self.sseTask === task else { return }
            if let nsErr = error as NSError?, nsErr.code == NSURLErrorCancelled { return }
            self.stopWatchdog()
            self.snapshot.connected = false
            self.snapshot.errorMessage = error?.localizedDescription ?? "连接已断开"
            self.emit()
            self.scheduleReconnect()
        }
    }

    private func drainSSELines() {
        let newline = Data([0x0A])
        while let range = sseBuffer.range(of: newline) {
            let lineData = sseBuffer.subdata(in: 0..<range.lowerBound)
            sseBuffer.removeSubrange(0..<range.upperBound)
            guard var line = String(data: lineData, encoding: .utf8) else { continue }
            if line.hasSuffix("\r") { line.removeLast() }

            if line.isEmpty {
                dispatchSSEEvent()
            } else if line.hasPrefix(":") {
                continue
            } else if line.hasPrefix("event:") {
                currentEventName = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("data:") {
                var val = String(line.dropFirst(5))
                if val.hasPrefix(" ") { val.removeFirst() }
                currentDataLines.append(val)
            }
        }
    }

    private func dispatchSSEEvent() {
        defer {
            currentEventName = "message"
            currentDataLines.removeAll()
        }
        guard !currentDataLines.isEmpty else { return }
        let payload = currentDataLines.joined(separator: "\n")
        guard let data = payload.data(using: .utf8) else { return }

        switch currentEventName {
        case "state":
            applyStateJSON(data)
            snapshot.connected = true
            emit()
        case "work":
            let update = workTracker.apply(data, to: &snapshot, fromStream: true)
            guard update != .ignored else { return }
            snapshot.connected = true
            emit(ring: update == .ring)
        case "decision":
            // 审批决策刚发生变更，主动补拉一次 work 保持秒级同步
            fetchWorkOnly()
        case "feed":
            let feedData = data
            DispatchQueue.main.async { [weak self] in
                self?.onFeedData?(feedData)
            }
        default:
            break
        }
    }

    // MARK: - JSON 解析

    private func applyStateJSON(_ data: Data) {
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
        if let name = obj["assistantName"] as? String, !name.isEmpty {
            snapshot.assistantName = name
        }
        if let ver = obj["version"] as? String {
            snapshot.version = ver
        }
        if let h = obj["hostName"] as? String, !h.isEmpty {
            snapshot.hostName = h
        }
    }
}

// REST 与 SSE 都携带完整看板。按事项比较，避免总数没变或优先级被覆盖时漏掉新提醒。
struct PetWorkTracker {
    enum Update { case ignored, refreshed, ring }

    private var instanceID: String?
    private var revision = 0
    private var generatedAt: String?
    private var attention: [String: PetState]?
    private var receivedStreamFrame = false

    mutating func apply(_ data: Data, to snapshot: inout OwnwardSnapshot, fromStream: Bool = false) -> Update {
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let rawItems = obj["items"] as? [[String: Any]] else { return .ignored }

        // 重连时 REST 可能先返回较旧的缓存。SSE 首份全量也只对齐角标。
        // 即使它与 REST 同版被忽略，也要记下首帧，之后的首次广播也可能 since=null。
        let initialStream = fromStream && !receivedStreamFrame && (obj["since"] == nil || obj["since"] is NSNull)
        if fromStream { receivedStreamFrame = true }

        if let instance = obj["instanceId"] as? String, !instance.isEmpty,
           let version = obj["revision"] as? Int, version > 0 {
            if instanceID == instance {
                guard version > revision else { return .ignored }
            } else {
                // 实时流确认新实例后，晚到的旧主机响应不能让基线回退。
                guard instanceID == nil || fromStream else { return .ignored }
                instanceID = instance
                attention = nil
            }
            revision = version
        } else {
            // 旧版主机只返回标准 ISO 时间戳。
            guard obj["instanceId"] == nil, obj["revision"] == nil, instanceID == nil,
                  let timestamp = obj["generatedAt"] as? String, timestamp > (generatedAt ?? "") else { return .ignored }
            generatedAt = timestamp
        }

        var next: [String: PetState] = [:]
        var ring = false
        var parsed: [WorkItemSummary] = []
        var waiting = 0
        var failed = 0
        var running = 0
        var review = 0

        for it in rawItems {
            // 家族归并的旧成员跳过，只数代表条（同 web 侧栏口径）
            if let fam = it["family"] as? [String: Any], let latest = fam["latest"] as? Bool, !latest {
                continue
            }
            let id = it["id"] as? String ?? ""
            guard !id.isEmpty else { continue }
            let kind = it["kind"] as? String ?? "task"
            let headline = (it["headline"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let title = (it["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let who = it["who"] as? [String: Any] ?? [:]
            let roleName = who["roleName"] as? String ?? ""
            let project = who["project"] as? String ?? ""
            let column = it["column"] as? String ?? "done"
            let reason = it["reason"] as? String ?? ""
            let pending = it["pending"] as? Int ?? 0
            let seen = it["seen"] as? Bool ?? false
            let isFailed = it["failed"] as? Bool ?? false
            let aged = it["aged"] as? String
            let lastAt = (it["lastAt"] as? NSNumber)?.doubleValue ?? 0

            let summary = WorkItemSummary(
                id: id,
                kind: kind,
                headline: headline.isEmpty ? (title.isEmpty ? id : title) : headline,
                title: title,
                roleName: roleName,
                project: project,
                column: column,
                reason: reason,
                pending: pending,
                seen: seen,
                failed: isFailed,
                aged: aged,
                lastAt: lastAt
            )

            let bucket = summary.petBucket
            if bucket == .waiting || bucket == .review {
                next[id] = bucket
                if let attention, attention[id] != bucket, it["manualUnread"] as? Bool != true {
                    ring = true
                }
            }
            switch bucket {
            case .waiting: waiting += 1
            case .failed: failed += 1
            case .running: running += 1
            case .review: review += 1
            case .idle: break
            }
            parsed.append(summary)
        }

        // 排序优先级：waiting > failed > running > review > idle，同优先级按最近活跃倒序
        func rank(_ s: PetState) -> Int {
            switch s {
            case .waiting: return 0
            case .failed: return 1
            case .running: return 2
            case .review: return 3
            case .idle: return 4
            }
        }
        parsed.sort { a, b in
            let ra = rank(a.petBucket), rb = rank(b.petBucket)
            if ra != rb { return ra < rb }
            return a.lastAt > b.lastAt
        }

        snapshot.waitingCount = waiting
        snapshot.failedCount = failed
        snapshot.runningCount = running
        snapshot.reviewCount = review
        snapshot.items = parsed
        snapshot.lastUpdatedAt = Date()
        attention = next
        return ring && !initialStream ? .ring : .refreshed
    }
}

extension OwnwardClient {
    private func emit(ring: Bool = false) {
        let snap = snapshot
        DispatchQueue.main.async { [weak self] in
            self?.onSnapshot?(snap, ring)
        }
    }

    // MARK: - 快捷发送一句话给主助手（POST /api/assistant/send）

    func sendToAssistant(_ text: String, completion: @escaping @MainActor (Result<String, Error>) -> Void) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        let ep = ConnectionEndpointBox.shared.current()
        var req = makeRequest("/api/assistant/send", method: "POST", timeout: 10, endpoint: ep)
        req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        let payload: [String: Any] = [
            "text": trimmed,
            "clientMutationId": "pet-\(UUID().uuidString.prefix(12))"
        ]
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return }
        req.httpBody = body
        req.setValue("\(body.count)", forHTTPHeaderField: "Content-Length")

        HostRequestPolicy.api.dataTask(with: req) { data, resp, err in
            DispatchQueue.main.async {
                guard ep == ConnectionEndpointBox.shared.current() else {
                    completion(.failure(NSError(domain: "OwnwardPet", code: -1,
                        userInfo: [NSLocalizedDescriptionKey: "主机已切换，发送结果未知，请先在原主机核对"])))
                    return
                }
                if let err {
                    completion(.failure(err))
                    return
                }
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                if code >= 200 && code < 300 {
                    completion(.success("已交给主助手"))
                    self.refreshNow()
                } else {
                    if code == 401 || code == 429 {
                        self.queue.async {
                            self.tripAuth(
                                endpoint: ep, statusCode: code,
                                message: code == 429 ? "验证失败次数过多，请稍后再试" : "远程访问令牌无效或已过期"
                            )
                        }
                    }
                    var msg = "发送失败（HTTP \(code)）"
                    if let data,
                       let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                       let m = obj["msg"] as? String, !m.isEmpty {
                        msg = m
                    }
                    completion(.failure(NSError(domain: "OwnwardPet", code: code, userInfo: [NSLocalizedDescriptionKey: msg])))
                }
            }
        }.resume()
    }
}
