import Foundation

// MARK: - Ownward 本机状态客户端（SSE /api/events 实时推送 + 断线重连 + 快捷派发给主助手）

final class OwnwardClient: NSObject, URLSessionDataDelegate {
    var onSnapshot: ((OwnwardSnapshot) -> Void)?

    private var snapshot = OwnwardSnapshot()
    private let queue = DispatchQueue(label: "ai.ownward.pet.client")

    private var sseSession: URLSession?
    private var sseTask: URLSessionDataTask?
    private var sseBuffer = Data()
    private var currentEventName = "message"
    private var currentDataLines: [String] = []

    private var retryDelay: TimeInterval = 1.5
    private var retryWorkItem: DispatchWorkItem?
    private var stopped = false

    func start() {
        queue.async { [weak self] in
            guard let self else { return }
            self.stopped = false
            self.fetchInitial()
            self.connectSSE()
        }
    }

    func stop() {
        queue.async { [weak self] in
            guard let self else { return }
            self.stopped = true
            self.retryWorkItem?.cancel()
            self.retryWorkItem = nil
            self.sseTask?.cancel()
            self.sseTask = nil
            self.sseSession?.invalidateAndCancel()
            self.sseSession = nil
        }
    }

    func refreshNow() {
        queue.async { [weak self] in
            self?.fetchInitial()
        }
    }

    private func makeRequest(_ path: String, method: String = "GET", timeout: TimeInterval = 10) -> URLRequest {
        var req = URLRequest(url: PetConfig.url(path), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = method
        if let tok = PetConfig.apiToken, !tok.isEmpty {
            req.setValue("Bearer \(tok)", forHTTPHeaderField: "Authorization")
        }
        return req
    }

    // MARK: - 初始快照拉取

    private func fetchInitial() {
        let stateReq = makeRequest("/api/state", timeout: 4)
        URLSession.shared.dataTask(with: stateReq) { [weak self] data, resp, err in
            guard let self else { return }
            self.queue.async {
                if let err {
                    self.snapshot.connected = false
                    self.snapshot.errorMessage = err.localizedDescription
                    self.emit()
                    return
                }
                if let http = resp as? HTTPURLResponse, http.statusCode == 401 {
                    self.snapshot.connected = false
                    self.snapshot.errorMessage = "需要访问令牌（--token 或 OWNWARD_API_TOKEN）"
                    self.emit()
                    return
                }
                if let data {
                    self.applyStateJSON(data)
                    self.snapshot.connected = true
                    self.snapshot.errorMessage = nil
                    self.emit()
                }
            }
        }.resume()

        let workReq = makeRequest("/api/work/items", timeout: 5)
        URLSession.shared.dataTask(with: workReq) { [weak self] data, resp, _ in
            guard let self, let data,
                  let http = resp as? HTTPURLResponse, http.statusCode == 200 else { return }
            self.queue.async {
                self.applyWorkJSON(data)
                self.snapshot.connected = true
                self.snapshot.errorMessage = nil
                self.emit()
            }
        }.resume()
    }

    // MARK: - SSE 实时流

    private func connectSSE() {
        guard !stopped else { return }
        sseTask?.cancel()
        sseSession?.invalidateAndCancel()
        sseBuffer.removeAll()
        currentEventName = "message"
        currentDataLines.removeAll()

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = TimeInterval(Int.max)
        cfg.timeoutIntervalForResource = TimeInterval(Int.max)
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData

        let session = URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
        self.sseSession = session

        var req = makeRequest("/api/events", timeout: TimeInterval(Int.max))
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let task = session.dataTask(with: req)
        self.sseTask = task
        task.resume()
    }

    private func scheduleReconnect() {
        guard !stopped else { return }
        retryWorkItem?.cancel()
        let delay = retryDelay
        retryDelay = min(10.0, retryDelay * 1.6)
        let item = DispatchWorkItem { [weak self] in
            self?.fetchInitial()
            self?.connectSSE()
        }
        retryWorkItem = item
        queue.asyncAfter(deadline: .now() + delay, execute: item)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let http = response as? HTTPURLResponse, http.statusCode == 200 {
            queue.async { [weak self] in
                guard let self else { return }
                self.retryDelay = 1.5
                self.snapshot.connected = true
                self.snapshot.errorMessage = nil
                self.emit()
            }
            completionHandler(.allow)
        } else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            queue.async { [weak self] in
                guard let self else { return }
                self.snapshot.connected = false
                self.snapshot.errorMessage = code == 401 ? "需要访问令牌" : "SSE 状态码 \(code)"
                self.emit()
                self.scheduleReconnect()
            }
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        queue.async { [weak self] in
            guard let self else { return }
            self.sseBuffer.append(data)
            self.drainSSELines()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        queue.async { [weak self] in
            guard let self, !self.stopped else { return }
            if let nsErr = error as NSError?, nsErr.code == NSURLErrorCancelled { return }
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
            applyWorkJSON(data)
            snapshot.connected = true
            emit()
        case "decision":
            // 审批决策刚发生变更，主动补拉一次 work 保持秒级同步
            fetchWorkOnly()
        default:
            break
        }
    }

    private func fetchWorkOnly() {
        let req = makeRequest("/api/work/items", timeout: 5)
        URLSession.shared.dataTask(with: req) { [weak self] data, resp, _ in
            guard let self, let data,
                  let http = resp as? HTTPURLResponse, http.statusCode == 200 else { return }
            self.queue.async {
                self.applyWorkJSON(data)
                self.emit()
            }
        }.resume()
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
    }

    private func applyWorkJSON(_ data: Data) {
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let rawItems = obj["items"] as? [[String: Any]] else { return }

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

            switch summary.petBucket {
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
    }

    private func emit() {
        let snap = snapshot
        DispatchQueue.main.async { [weak self] in
            self?.onSnapshot?(snap)
        }
    }

    // MARK: - 快捷发送一句话给主助手（POST /api/assistant/send）

    func sendToAssistant(_ text: String, completion: @escaping @MainActor (Result<String, Error>) -> Void) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        var req = makeRequest("/api/assistant/send", method: "POST", timeout: 10)
        req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        let payload: [String: Any] = [
            "text": trimmed,
            "clientMutationId": "pet-\(UUID().uuidString.prefix(12))"
        ]
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return }
        req.httpBody = body
        req.setValue("\(body.count)", forHTTPHeaderField: "Content-Length")

        URLSession.shared.dataTask(with: req) { data, resp, err in
            DispatchQueue.main.async {
                if let err {
                    completion(.failure(err))
                    return
                }
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                if code >= 200 && code < 300 {
                    completion(.success("已交给主助手"))
                    self.refreshNow()
                } else {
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
