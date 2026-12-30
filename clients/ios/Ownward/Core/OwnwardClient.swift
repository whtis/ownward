// ownward daemon 客户端（对齐 android data/OwnwardClient.kt）。认证约定（src/server.ts）：
// - Authorization: Bearer <token>，绝不发 Origin（发了就要过 CSRF 校验；URLSession 默认不发）
// - 空 token 不发头：本地直连免鉴权；远程发空 Bearer 只会吃 401 + 失败限速计数
// - 429 = 密码错误次数过多被封 10 分钟，不能拿旧 token 重试
// - 错误体统一 {ok:false, msg}，msg 是中文、可直接展示
import Foundation
import UniformTypeIdentifiers

struct ApiError: LocalizedError, Sendable, Equatable {
    let code: Int
    let message: String
    /// 服务端失败体可带 errorCode（如 SESSION_HANDOFF_UNKNOWN_CONFIRM_REQUIRED），策略性错误按它分流
    var errorCode: String? = nil
    /// 失败体原文（409 DECISION_ALREADY_SETTLED 带当时那条 decision，调用方按需再解）
    var body: Data? = nil
    var errorDescription: String? { message }
}

/// 路径段编码：Decision id 是 `${taskId}:${requestId}`、work item id 带 `#`，都得编成 %3A / %23（与 android pathSeg 同结果）
func pathSegment(_ s: String) -> String {
    s.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.*")) ?? s
}

/// SSE 行解析（纯逻辑，ProtocolTests 测）。URLSession 的 bytes.lines 会吞掉空行，靠空行分帧的写法一帧都收不到；
/// daemon 的每帧都是 `event: x` + 单行 `data: {json}`（server.ts sse()，JSON.stringify 不含换行），所以读到 data 行就出帧
struct SSELineParser: Sendable {
    private var event = "message"
    mutating func feed(_ raw: String) -> OwnwardClient.SSEEvent? {
        let line = raw.trimmingCharacters(in: .whitespaces)
        if line.isEmpty { event = "message"; return nil }
        if line.hasPrefix("event:") { event = line.dropFirst(6).trimmingCharacters(in: .whitespaces); return nil }
        if line.hasPrefix("data:") {
            let ev = OwnwardClient.SSEEvent(event: event, data: line.dropFirst(5).trimmingCharacters(in: .whitespaces))
            event = "message"
            return ev
        }
        return nil
    }
}

func devHandoffBody(
    id: String, providerId: String, confirmUnknownOutcome: Bool,
    model: String?, effort: String?, reason: String
) -> [String: JSONValue] {
    var body: [String: JSONValue] = [
        "id": .string(id), "providerId": .string(providerId),
        "reason": .string(reason), "confirmUnknownOutcome": .bool(confirmUnknownOutcome),
    ]
    if let model, !model.isEmpty { body["model"] = .string(model) }
    if let effort, !effort.isEmpty { body["effort"] = .string(effort) }
    return body
}

extension Error {
    /// 给 UI 看的一句话：服务端 msg 原样；网络层错误翻成人话
    var userMessage: String {
        if let api = self as? ApiError { return api.message }
        if let u = self as? URLError {
            switch u.code {
            case .notConnectedToInternet, .networkConnectionLost: return "网络不可用"
            case .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed: return "无法连接服务器"
            case .timedOut: return "连接超时"
            case .cancelled: return "已取消"
            default: return u.localizedDescription
            }
        }
        if self is DecodingError { return "响应解析失败" }
        return localizedDescription
    }
}

/// 服务端附件上传约束（src/session-uploads.ts）：单文件 ≤ 25MB、每条消息最多 20 个文件、合计 ≤ 100MB
enum UploadLimits {
    static let maxBytes: Int64 = 25 * 1024 * 1024
    static let maxFiles: Int = 20
    static let maxTotalBytes: Int64 = 100 * 1024 * 1024

    static func newDraftScope() -> String { "draft-\(UUID().uuidString.lowercased())" }

    static func formatBytes(_ bytes: Int64) -> String {
        if bytes >= 1_048_576 {
            return String(format: "%.1fMB", Double(bytes) / 1_048_576.0)
        }
        let kb = max(Int64(1), (bytes + 512) / 1024)
        return "\(kb)KB"
    }
}

/// /api/dev/messages 条件轮询结果：命中 304 跳过解码与状态对比
enum DevMessagesResult: Sendable {
    case notModified
    case updated(AgentState, String?)
}

/// 探测、目录和对比页必须由已选择的地址直接提供。
private final class DirectRequestDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

final class OwnwardClient: Sendable {
    let base: String          // 无尾斜杠
    let token: String
    private let session: URLSession
    private let streamSession: URLSession
    private let draftPageSession: URLSession
    private let lifecycleLock = NSLock()
    private nonisolated(unsafe) var closed = false
    private nonisolated(unsafe) var activeStreamTasks: [UUID: Task<Void, Never>] = [:]

    var isClosed: Bool {
        lifecycleLock.withLock { closed }
    }

    private func ensureOpen() throws {
        if isClosed { throw URLError(.cancelled) }
    }

    private func registerStreamTask(_ id: UUID, task: Task<Void, Never>) -> Bool {
        lifecycleLock.withLock {
            guard !closed else { return false }
            activeStreamTasks[id] = task
            return true
        }
    }

    private func removeStreamTask(_ id: UUID) {
        lifecycleLock.withLock { _ = activeStreamTasks.removeValue(forKey: id) }
    }

    init?(baseURL: String, token: String) {
        let trimmed = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https", url.host() != nil else { return nil }
        base = trimmed
        self.token = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 20
        cfg.timeoutIntervalForResource = 60
        cfg.urlCredentialStorage = nil
        cfg.httpCookieStorage = nil       // 鉴权只走 Bearer，不让服务端 302 下发的 cookie 干扰
        session = URLSession(configuration: cfg)
        // 聊天 NDJSON 流：首 token 可能等很久，单次读超时拉到 10 分钟，整条回复 1 小时
        let scfg = URLSessionConfiguration.default
        scfg.timeoutIntervalForRequest = 600
        scfg.timeoutIntervalForResource = 3600
        scfg.httpCookieStorage = nil
        streamSession = URLSession(configuration: scfg)
        let direct = URLSessionConfiguration.ephemeral
        direct.httpCookieStorage = nil
        direct.urlCredentialStorage = nil
        direct.urlCache = nil
        direct.timeoutIntervalForResource = 12
        draftPageSession = URLSession(configuration: direct, delegate: DirectRequestDelegate(), delegateQueue: nil)
    }

    /// 切换设备或断开连接时主动取消全部在途请求与长连接 SSE。
    /// 不在此处立即 invalidateAndCancel()：并发收尾中的 SwiftUI Task 若在失效瞬间创建新任务会触发 CFNetwork ObjC 异常崩溃；
    /// 统一先置 closed 并取消全部在途任务，等 OwnwardClient 引用归零进入 deinit 再释放 URLSession。
    func close() {
        let tasksToCancel = lifecycleLock.withLock { () -> [Task<Void, Never>] in
            closed = true
            let all = Array(activeStreamTasks.values)
            activeStreamTasks.removeAll()
            return all
        }
        tasksToCancel.forEach { $0.cancel() }
        for s in [session, streamSession, draftPageSession] {
            s.getAllTasks { tasks in
                tasks.forEach { $0.cancel() }
            }
        }
    }

    deinit {
        session.invalidateAndCancel()
        streamSession.invalidateAndCancel()
        draftPageSession.invalidateAndCancel()
    }

    // MARK: - 底层

    func url(_ path: String) -> URL { URL(string: base + path)! }

    /// 服务端消息里带的绝对路径（如 /api/agent-image/...）拼成完整 URL
    func absURL(_ path: String) -> URL { url(path.hasPrefix("/") ? path : "/" + path) }

    var authHeader: (String, String)? { token.isEmpty ? nil : ("Authorization", "Bearer \(token)") }

    private func makeRequest(_ path: String, method: String = "GET", body: Data? = nil) -> URLRequest {
        var req = URLRequest(url: url(path))
        req.httpMethod = method
        if let (k, v) = authHeader { req.setValue(v, forHTTPHeaderField: k) }
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return req
    }

    private func failMessage(code: Int, body: Data) -> String {
        if let ok = try? JSONDecoder().decode(OkMsg.self, from: body), !ok.msg.isEmpty { return ok.msg }
        switch code {
        case 401: return "token 无效，请检查设置"
        case 429: return "尝试次数过多，10 分钟后再试"
        default: return "请求失败 HTTP \(code)"
        }
    }

    private func exec(_ req: URLRequest, direct: Bool = false) async throws -> Data {
        try ensureOpen()
        var request = req
        if direct { request.cachePolicy = .reloadIgnoringLocalCacheData }
        let (data, resp) = try await session.data(for: request, delegate: direct ? DirectRequestDelegate() : nil)
        try ensureOpen()
        guard let http = resp as? HTTPURLResponse else { throw ApiError(code: -1, message: "无效响应") }
        guard (200..<300).contains(http.statusCode) else {
            let errorCode = (try? JSONDecoder().decode(ErrorCodeBody.self, from: data))?.errorCode
            throw ApiError(code: http.statusCode, message: failMessage(code: http.statusCode, body: data), errorCode: errorCode, body: data)
        }
        if direct && (http.statusCode != 200 || http.url != req.url) { throw URLError(.badServerResponse) }
        return data
    }

    private struct ErrorCodeBody: Decodable { var errorCode: String? }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw ApiError(code: -2, message: "响应解析失败") }
    }

    private func encode(_ body: [String: JSONValue]) throws -> Data { try JSONEncoder().encode(body) }

    func get<T: Decodable>(_ path: String) async throws -> T {
        try decode(await exec(makeRequest(path)))
    }

    func post<T: Decodable>(_ path: String, _ body: [String: JSONValue]) async throws -> T {
        try decode(await exec(makeRequest(path, method: "POST", body: encode(body))))
    }

    func patch<T: Decodable>(_ path: String, _ body: [String: JSONValue]) async throws -> T {
        try decode(await exec(makeRequest(path, method: "PATCH", body: encode(body))))
    }

    func delete<T: Decodable>(_ path: String) async throws -> T {
        try decode(await exec(makeRequest(path, method: "DELETE")))
    }

    static func enc(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+?#"))) ?? s
    }

    private static func imagesJSON(_ images: [OutImage]) -> JSONValue {
        .array(images.map { .object(["media_type": .string($0.media_type), "data": .string($0.data)]) })
    }

    // MARK: - 连接检查

    func state() async throws -> StateSnapshot {
        try decode(await exec(makeRequest("/api/state"), direct: true))
    }

    /// StateSnapshot 允许旧主机缺字段，配对时不能把空对象当作连接成功。
    func probeState() async throws -> StateSnapshot {
        let result = try await state()
        guard result.pid > 0, !result.now.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw URLError(.badServerResponse)
        }
        return result
    }

    func hostPageBytes(url: URL) async throws -> (URL, URLSession.AsyncBytes, URLResponse) {
        try ensureOpen()
        // 历史连接时间不能证明配对仍有效，取页前用当前连接再次确认主机状态。
        _ = try await probeState()
        try Task.checkCancellation()
        try ensureOpen()
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (bytes, response) = try await draftPageSession.bytes(for: request)
        try ensureOpen()
        return (url, bytes, response)
    }

    func draftPageBytes() async throws -> (URL, URLSession.AsyncBytes, URLResponse) {
        guard let url = DraftModelPage.endpoint(self) else { throw URLError(.badURL) }
        return try await hostPageBytes(url: url)
    }

    // MARK: - 今日（与 web today/store.ts 同批接口）

    func actions() async throws -> [ActionItem] { try await get("/api/actions") }
    func actionState(id: String, state: String, snoozeMin: Int? = nil) async throws -> OkMsg {
        var body: [String: JSONValue] = ["id": .string(id), "state": .string(state)]
        if let snoozeMin { body["snoozeMin"] = .number(Double(snoozeMin)) }
        return try await post("/api/actions/state", body)
    }
    func attention() async throws -> [AttentionItem] { try await get("/api/attention") }
    func calendarToday() async throws -> [Meeting] { try await get("/api/calendar/today") }

    // MARK: - 今日（web today/store.ts 同一批接口）

    func goals() async throws -> GoalsSummary { try await get("/api/goals") }
    /// 409 = goals.md 在别处改过（旧 id 对不上）：照常抛 ApiError，调用方按 code 分 conflict / error
    func goalToggle(id: String, done: Bool) async throws -> OkMsg {
        try await post("/api/goals/toggle", ["id": .string(id), "done": .bool(done)])
    }
    func stewards() async throws -> [StewardInfo] { (try await get("/api/roles/stewards") as StewardsResponse).stewards }

    // MARK: - 来源（web sources/api.ts；第一版只读）

    /// 数组接口在源没开 / 出错时回 { ok:false, msg }（200）：折成 ApiError，界面照实说
    func list<T: Decodable>(_ path: String) async throws -> [T] {
        let data = try await exec(makeRequest(path))
        if let arr = try? JSONDecoder().decode([T].self, from: data) { return arr }
        let msg = (try? JSONDecoder().decode(OkMsg.self, from: data))?.msg ?? ""
        throw ApiError(code: -2, message: msg.isEmpty ? tr("接口返回的不是列表", "The API did not return a list") : msg)
    }
    static func feedPath(limit: Int) -> String { "/api/feed?limit=\(limit)" }
    /// /api/feed 是文件顺序（旧的在前），界面要新的在前
    func feed(limit: Int = 50) async throws -> [FeedEntry] { Array((try await list(Self.feedPath(limit: limit)) as [FeedEntry]).reversed()) }
    func larkChats() async throws -> [LarkChat] { try await list("/api/lark/chats") }
    static func larkMessagesPath(_ chatId: String) -> String { "/api/lark/messages?chat_id=" + enc(chatId) }
    /// 不带 peek：打开会话 = 读过（同 web LarkTab），会话的未读随之清零
    func larkMessages(chatId: String) async throws -> [LarkMessage] { try await list(Self.larkMessagesPath(chatId)) }

    // MARK: - 任务 / agent 会话

    func tasks() async throws -> [WorkTask] { try await get("/api/tasks") }
    func recentSessions(archived: Bool = false) async throws -> [RecentSession] {
        try await get(archived ? "/api/dev/recent?archived=1" : "/api/dev/recent")
    }
    func archivedSessions() async throws -> ArchivedSessionsIndex { try await get("/api/sessions/archived") }
    static func archiveSessionsBody(ids: [String], restore: Bool = false) -> [String: JSONValue] {
        var b: [String: JSONValue] = ["ids": .array(ids.map { .string($0) })]
        if restore { b["restore"] = .bool(true) }
        return b
    }
    func archiveSessions(ids: [String], restore: Bool = false) async throws -> SessionArchiveResult {
        try await post("/api/sessions/archive", Self.archiveSessionsBody(ids: ids, restore: restore))
    }

    // 老服务会默默忽略 skipActive 和撤销边界，批量操作必须走新路由。
    static func archiveBatchBody(ids: [String], undo: SessionArchiveResult? = nil) -> [String: JSONValue] {
        var body = archiveSessionsBody(ids: undo?.ids ?? ids, restore: undo != nil)
        if let undo {
            body["threadIds"] = .array(undo.syncedThreadIds.map { .string($0) })
            body["taskIds"] = .array(undo.syncedTaskIds.map { .string($0) })
            body["roomIds"] = .array(undo.syncedRoomIds.map { .string($0) })
        } else {
            body["skipActive"] = .bool(true)
        }
        return body
    }

    func archiveBatch(ids: [String], undo: SessionArchiveResult? = nil) async throws -> SessionArchiveResult {
        do {
            return try await post("/api/sessions/archive-batch", Self.archiveBatchBody(ids: ids, undo: undo))
        } catch let error as ApiError where error.code == 404 {
            throw ApiError(code: 404, message: tr("请升级工作台后重试，或检查所选会话是否仍存在", "Update your workbench or check that the chats still exist."))
        }
    }
    enum SearchScope: String, Sendable { case assistant, roles, archived }

    static func searchPath(query: String, limit: Int = 30, history: Bool = false, scope: SearchScope? = nil) -> String {
        let path = "/api/search?q=" + enc(query) + "&limit=\(limit)" + (history ? "&history=1" : "")
        guard history, let scope, !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return path }
        return path + "&scope=" + scope.rawValue
    }
    func searchSessions(query: String, limit: Int = 30, history: Bool = false, scope: SearchScope? = nil) async throws -> SearchResponse {
        try await get(Self.searchPath(query: query, limit: limit, history: history, scope: scope))
    }
    /// tail = 只要最后几条（服务端回 omitted = 前面省掉的条数）；0 = 只要元数据（审批卡之类）；nil = 全量
    func devMessages(id: String, tail: Int? = nil) async throws -> AgentState {
        let data = try await exec(makeRequest("/api/dev/messages?id=" + Self.enc(id) + (tail.map { "&tail=\($0)" } ?? "")))
        return try await Self.decodeOffMain(data)
    }

    /// 条件轮询：带 If-None-Match，命中 304 免传输与解码
    func devMessagesIfChanged(id: String, tail: Int? = nil, etag: String? = nil) async throws -> DevMessagesResult {
        try ensureOpen()
        var req = makeRequest("/api/dev/messages?id=" + Self.enc(id) + (tail.map { "&tail=\($0)" } ?? ""))
        req.cachePolicy = .reloadIgnoringLocalCacheData
        if let etag, !etag.isEmpty { req.setValue(etag, forHTTPHeaderField: "If-None-Match") }
        let (data, resp) = try await session.data(for: req)
        try ensureOpen()
        guard let http = resp as? HTTPURLResponse else { throw ApiError(code: -1, message: tr("无效响应", "Invalid response")) }
        if http.statusCode == 304 { return .notModified }
        guard (200..<300).contains(http.statusCode) else {
            let errorCode = (try? JSONDecoder().decode(ErrorCodeBody.self, from: data))?.errorCode
            throw ApiError(code: http.statusCode, message: failMessage(code: http.statusCode, body: data), errorCode: errorCode, body: data)
        }
        let state: AgentState = try await Self.decodeOffMain(data)
        return .updated(state, http.value(forHTTPHeaderField: "ETag"))
    }

    /// 长会话的响应有好几 MB：调用方是 @MainActor 的 store，普通 nonisolated async 会在主线程上解码（approachable concurrency），
    /// @concurrent 显式切到后台
    @concurrent private static func decodeOffMain<T: Decodable & Sendable>(_ data: Data) async throws -> T {
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw ApiError(code: -2, message: "响应解析失败") }
    }
    /// 各家订阅额度（服务端 60s 缓存；拿不到的那家为 null）
    func usage() async throws -> ProvidersUsage { try await get("/api/usage") }
    func agyUsage() async throws -> ProvidersUsage { try await get("/api/usage?provider=agy") }
    private static func quoteJSON(_ quote: MessageQuote) -> JSONValue {
        .object(["messageId": .string(quote.messageId), "role": .string(quote.role), "text": .string(quote.text)])
    }

    static func devSendBody(id: String, text: String, images: [OutImage] = [], uploadScope: String? = nil, clientMutationId: String? = nil, quote: MessageQuote? = nil) -> [String: JSONValue] {
        var body: [String: JSONValue] = ["id": .string(id), "text": .string(text)]
        if !images.isEmpty { body["images"] = Self.imagesJSON(images) }
        if let uploadScope, !uploadScope.isEmpty { body["uploadScope"] = .string(uploadScope) }
        if let clientMutationId, !clientMutationId.isEmpty { body["clientMutationId"] = .string(clientMutationId) }
        if let quote { body["quote"] = quoteJSON(quote) }
        return body
    }
    func devSend(id: String, text: String, images: [OutImage] = [], uploadScope: String? = nil, clientMutationId: String? = nil, quote: MessageQuote? = nil) async throws -> OkMsg {
        try await post("/api/dev/send", Self.devSendBody(id: id, text: text, images: images, uploadScope: uploadScope, clientMutationId: clientMutationId, quote: quote))
    }

    // MARK: - 仓库改动（改动抽屉页）
    func repoStatus(id: String) async throws -> RepoStatus { try await get("/api/dev/repo?id=" + Self.enc(id)) }
    func repoDiff(id: String) async throws -> RepoDiffResponse { try await get("/api/dev/repo/diff?id=" + Self.enc(id)) }
    func repoTurns(id: String) async throws -> RepoTurnsResponse { try await get("/api/dev/repo/turns?id=" + Self.enc(id)) }
    func repoTurnDiff(id: String, turn: String) async throws -> RepoDiffResponse {
        try await get("/api/dev/repo/diff?id=" + Self.enc(id) + "&turn=" + Self.enc(turn))
    }
    func devInterrupt(id: String) async throws -> OkMsg { try await post("/api/dev/interrupt", ["id": .string(id)]) }
    static func devForkBody(id: String, inheritCodexServiceTier: String? = nil) -> [String: JSONValue] {
        var body: [String: JSONValue] = ["id": .string(id)]
        if let tier = inheritCodexServiceTier, tier == "priority" || tier == "default" {
            body["inheritCodexServiceTier"] = .string(tier)
        }
        return body
    }
    func devFork(id: String, inheritCodexServiceTier: String? = nil) async throws -> DispatchResult {
        try await post("/api/dev/fork", Self.devForkBody(id: id, inheritCodexServiceTier: inheritCodexServiceTier))
    }

    /// 跨引擎接力或同引擎重配：保留历史，下一轮使用新的 provider/model/effort。
    /// 旧 Run 结果未知时服务端回 errorCode=SESSION_HANDOFF_UNKNOWN_CONFIRM_REQUIRED，
    /// 用户确认后带 confirmUnknownOutcome=true 重发（android data/OwnwardClient.kt 同款）。
    func devHandoff(id: String, providerId: String, confirmUnknownOutcome: Bool = false,
                    model: String? = nil, effort: String? = nil, reason: String = "manual") async throws -> OkMsg {
        try await post("/api/dev/handoff", devHandoffBody(
            id: id, providerId: providerId, confirmUnknownOutcome: confirmUnknownOutcome,
            model: model, effort: effort, reason: reason))
    }

    /// 接管租约：take = 取得输入权（ownward），release = 交还只旁观（observing）。
    /// Run 执行中 take 会被拒（SESSION_CONTROL_BUSY），msg 可直接展示。
    func devControl(id: String, action: String) async throws -> ControlResult {
        try await post("/api/dev/control", ["id": .string(id), "action": .string(action)])
    }

    /// 撤回一条还没发出的排队消息。只能按 queueId 撤、不能按下标——手里的队列是轮询快照，
    /// 下标随时会因为本轮结束、队列合并发出而错位。
    /// 撤不到服务端回 409（"这条已经发出…"）并抛 ApiError 带中文原因——不许当成撤成功。
    func devQueueRemove(id: String, queueId: String) async throws -> OkMsg {
        try await post("/api/dev/queue", ["id": .string(id), "action": .string("remove"), "queueId": .string(queueId)])
    }

    /// 审批唯一的人工入口（src/contract/decisions.ts）：POST /api/decisions/:id。body 由 decideBody 拼（与 web 同一张表），
    /// 这里只补 via=mobile。409 DECISION_ALREADY_SETTLED 照常抛 ApiError，由 nextPhase 判成「已在别处处理」
    func decide(decisionId: String, body: [String: JSONValue]) async throws -> DecideResult {
        let r = Self.decideRequest(decisionId: decisionId, body: body)
        return try await post(r.path, r.body)
    }

    /// decide 发出去的路径与 body（纯函数，ProtocolTests 断言形状）
    static func decideRequest(decisionId: String, body: [String: JSONValue]) -> (path: String, body: [String: JSONValue]) {
        var b = body
        b["via"] = .string("mobile")
        return ("/api/decisions/" + pathSegment(decisionId), b)
    }

    /// GET /api/decisions：state = pending | decided | expired；taskId 只看这个任务；limit 服务端认（1–1000，缺省 200）。
    /// 客户端仍按 limit 再截一次，只是防御（老 daemon 不认 limit）
    static func decisionsPath(state: String, taskId: String? = nil, limit: Int? = nil) -> String {
        var q = "state=" + enc(state)
        if let taskId, !taskId.isEmpty { q += "&taskId=" + enc(taskId) }
        if let limit { q += "&limit=\(limit)" }
        return "/api/decisions?" + q
    }
    func decisions(state: String, taskId: String? = nil, limit: Int? = nil) async throws -> [Decision] {
        let all: [Decision] = try await get(Self.decisionsPath(state: state, taskId: taskId, limit: limit))
        return limit.map { Array(all.prefix($0)) } ?? all
    }

    /// 「记住」过的自动批准规则（全部；按 sessionId 过滤由调用方做）
    func approvalRules() async throws -> [ApprovalRuleView] { try await get("/api/approvals") }

    static func approvalModeBody(id: String, mode: String) -> [String: JSONValue] { ["id": .string(id), "mode": .string(mode)] }
    static func workSeenBody(ids: [String]) -> [String: JSONValue] { ["ids": .array(ids.map { .string($0) })] }
    static func workUnreadBody(ids: [String]) -> [String: JSONValue] { ["ids": .array(ids.map { .string($0) })] }
    static func workSeenAllBody(ids: [String]? = nil, includeAutomated: Bool = false) -> [String: JSONValue] {
        var b: [String: JSONValue] = [:]
        if let ids, !ids.isEmpty { b["ids"] = .array(ids.map { .string($0) }) }
        if includeAutomated { b["includeAutomated"] = .bool(true) }
        return b
    }

    /// 会话审批档位：body 以 src/workbench.ts 为准 {id, mode}；mode = ask | never | all-access
    func setApprovalMode(id: String, mode: String) async throws -> ApprovalModeResult {
        try await post("/api/dev/approval-mode", Self.approvalModeBody(id: id, mode: mode))
    }

    // MARK: - 工作（一件事的服务端投影，src/work-items.ts）

    func workItems() async throws -> WorkItemsPayload { try await get("/api/work/items") }

    /// 一件事的详情：任务 / 线程有 item（任务信息与最终答复），线程另有消息切片；as: / pr: 只有 card
    func workItemDetail(id: String) async throws -> WorkItemDetailResponse { try await get(Self.workItemDetailPath(id)) }
    static func workItemDetailPath(_ id: String) -> String { "/api/work/items/" + pathSegment(id) }

    /// 标看过（多端共享）。一张都没对上服务端回 409 WORK_ITEM_GONE——调用方当「没得标」处理
    func workItemsSeen(ids: [String]) async throws -> OkMsg {
        try await post("/api/work/items/seen", Self.workSeenBody(ids: ids))
    }

    /// 标为未读（多端共享）。一张都没对上服务端回 409 WORK_ITEM_GONE
    func workItemsUnread(ids: [String]) async throws -> OkMsg {
        try await post("/api/work/items/unread", Self.workUnreadBody(ids: ids))
    }

    /// 安全一键全部已读（仅清除普通未读，严格保留 needs-you / 失败 / PR 动作标）
    func workItemsSeenAll(ids: [String]? = nil, includeAutomated: Bool = false) async throws -> WorkSeenAllResult {
        try await post("/api/work/items/seen-all", Self.workSeenAllBody(ids: ids, includeAutomated: includeAutomated))
    }

    func pinnedSessions() async throws -> PinnedSessionsResponse {
        try await get("/api/sessions/pinned")
    }

    func setSessionPinned(
        kind: String,
        ref: String,
        pin: Bool,
        project: String? = nil,
        title: String? = nil,
        cwd: String? = nil
    ) async throws -> OkMsg {
        var b: [String: JSONValue] = [
            "kind": .string(kind),
            "ref": .string(ref),
            "pin": .bool(pin),
        ]
        if let project, !project.isEmpty { b["project"] = .string(project) }
        if let title, !title.isEmpty { b["title"] = .string(title) }
        if let cwd, !cwd.isEmpty { b["cwd"] = .string(cwd) }
        return try await post("/api/sessions/pin", b)
    }

    // MARK: - 主助手（src/assistant.ts；路由 src/workbench.ts）

    static func assistantPath(threadId: String?) -> String {
        guard let threadId, !threadId.isEmpty else { return "/api/assistant" }
        return "/api/assistant?threadId=" + enc(threadId)
    }
    func assistant(threadId: String? = nil) async throws -> AssistantState {
        try await get(Self.assistantPath(threadId: threadId))
    }

    /// POST /api/assistant/send {text, clientMutationId?}：同一个 cid 重试服务端按它去重（不会记两句）
    /// resendOf：「重发」那句的 id——GET /api/assistant 下发的正文超过 4000 字会被截短，服务端按 id 取线程里的原文重发（text 照带作兜底）
    /// answers：ask_user 卡上点「提交」——{askId, picks:[{id, labels}]}；服务端按 picks 重新生成正文（text 照带作兜底），
    /// 同一张卡答过了回 {ok:true, msg:"这张卡已经答过了"}（幂等，不再发给主会话）
    static func assistantSendBody(text: String, clientMutationId: String?, resendOf: String? = nil, threadId: String? = nil, newThread: Bool = false, engine: ActiveEngineSpec? = nil, images: [OutImage] = [], uploadScope: String? = nil, answers: (askId: String, picks: [AskPick])? = nil, quote: MessageQuote? = nil) -> [String: JSONValue] {
        var b: [String: JSONValue] = ["text": .string(text)]
        if let clientMutationId, !clientMutationId.isEmpty { b["clientMutationId"] = .string(clientMutationId) }
        if let resendOf, !resendOf.isEmpty { b["resendOf"] = .string(resendOf) }
        if let threadId, !threadId.isEmpty { b["threadId"] = .string(threadId) }
        if newThread && threadId == nil && resendOf == nil && answers == nil { b["newThread"] = .bool(true) }
        if let quote { b["quote"] = quoteJSON(quote) }
        if let engine {
            b["engine"] = .object(["provider": .string(engine.provider), "model": .string(engine.model), "effort": .string(engine.effort)])
        }
        if !images.isEmpty {
            b["images"] = .array(images.map { .object(["media_type": .string($0.media_type), "data": .string($0.data)]) })
        }
        if let uploadScope, !uploadScope.isEmpty { b["uploadScope"] = .string(uploadScope) }
        if let answers {
            b["answers"] = .object(["askId": .string(answers.askId),
                                    "picks": .array(answers.picks.map { .object(["id": .string($0.id), "labels": .array($0.labels.map { .string($0) })]) })])
        }
        return b
    }
    func assistantSend(text: String, clientMutationId: String? = nil, resendOf: String? = nil, threadId: String? = nil, newThread: Bool = false, engine: ActiveEngineSpec? = nil, images: [OutImage] = [], uploadScope: String? = nil, answers: (askId: String, picks: [AskPick])? = nil, quote: MessageQuote? = nil) async throws -> AssistantSendResult {
        try await post("/api/assistant/send", Self.assistantSendBody(text: text, clientMutationId: clientMutationId, resendOf: resendOf, threadId: threadId, newThread: newThread, engine: engine, images: images, uploadScope: uploadScope, answers: answers, quote: quote))
    }

    static func assistantImagePath(msgId: String, index: Int) -> String {
        "/api/assistant/image?msg=\(pathSegment(msgId))&i=\(index)"
    }

    static func uploadPath(scope: String, name: String) -> String {
        "/api/uploads?scope=\(pathSegment(scope))&name=\(pathSegment(name))"
    }

    static func uploadRemoveBody(scope: String, name: String) -> [String: JSONValue] {
        ["scope": .string(scope), "name": .string(name)]
    }

    /// 附件上传：裸字节 POST /api/uploads?scope=&name=（与 web uploads.ts 同契约）
    func uploadFile(scope: String, name: String, data: Data) async throws -> UploadStageResult {
        var req = URLRequest(url: url(Self.uploadPath(scope: scope, name: name)))
        req.httpMethod = "POST"
        req.timeoutInterval = 90
        if let (k, v) = authHeader { req.setValue(v, forHTTPHeaderField: k) }
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        req.httpBody = data
        let res: UploadStageResult = try decode(await exec(req))
        if !res.ok { throw ApiError(code: 200, message: res.msg.isEmpty ? tr("上传失败", "Upload failed") : res.msg) }
        return res
    }

    /// 移除已暂存的附件：POST /api/uploads/remove {scope, name}
    func removeUpload(scope: String, name: String) async throws -> OkMsg {
        try await post("/api/uploads/remove", Self.uploadRemoveBody(scope: scope, name: name))
    }

    /// POST /api/assistant/dispatch-role {roleId, text, engine?, images?, uploadScope?}：直接派给这个角色（失败 409 + msg）
    static func dispatchRoleBody(roleId: String, text: String, engine: ActiveEngineSpec? = nil, images: [OutImage] = [], uploadScope: String? = nil) -> [String: JSONValue] {
        var b: [String: JSONValue] = ["roleId": .string(roleId), "text": .string(text)]
        if let engine, !engine.provider.isEmpty {
            b["engine"] = .object(["provider": .string(engine.provider), "model": .string(engine.model), "effort": .string(engine.effort)])
        }
        if !images.isEmpty { b["images"] = imagesJSON(images) }
        if let uploadScope, !uploadScope.isEmpty { b["uploadScope"] = .string(uploadScope) }
        return b
    }
    func assistantDispatchRole(roleId: String, text: String, engine: ActiveEngineSpec? = nil, images: [OutImage] = [], uploadScope: String? = nil) async throws -> DispatchRoleResult {
        try await post("/api/assistant/dispatch-role", Self.dispatchRoleBody(roleId: roleId, text: text, engine: engine, images: images, uploadScope: uploadScope))
    }

    /// POST /api/assistant/choose {askId, roleId}：选角色卡点了谁（卡已处理 / 角色不可用 409 + msg）
    static func assistantChooseBody(askId: String, roleId: String) -> [String: JSONValue] { ["askId": .string(askId), "roleId": .string(roleId)] }
    func assistantChoose(askId: String, roleId: String) async throws -> OkMsg {
        try await post("/api/assistant/choose", Self.assistantChooseBody(askId: askId, roleId: roleId))
    }

    /// POST /api/assistant/archive {threadId, archived}：手动归档或恢复到工作中
    static func assistantArchiveBody(threadId: String, archived: Bool, undo: SessionArchiveResult? = nil) -> [String: JSONValue] {
        var body: [String: JSONValue] = ["threadId": .string(threadId), "archived": .bool(archived)]
        // 撤销只恢复刚刚一同归档的子任务；空数组不可省略，省略意味着全部恢复。
        if !archived, let undo {
            body["taskIds"] = .array(undo.syncedTaskIds.map(JSONValue.string))
            body["roomIds"] = .array(undo.syncedRoomIds.map(JSONValue.string))
        }
        return body
    }
    func assistantArchive(threadId: String, archived: Bool = true, undo: SessionArchiveResult? = nil) async throws -> SessionArchiveResult {
        try await post("/api/assistant/archive", Self.assistantArchiveBody(threadId: threadId, archived: archived, undo: undo))
    }

    /// POST /api/assistant/control {action, target, confirm?}：停止本轮 / 撤回排队 / 结束卡死等待
    static func assistantControlBody(action: String, target: String, confirm: String? = nil) -> [String: JSONValue] {
        var b: [String: JSONValue] = ["action": .string(action), "target": .string(target)]
        if let confirm, !confirm.isEmpty { b["confirm"] = .string(confirm) }
        return b
    }
    func assistantControl(action: String, target: String, confirm: String? = nil) async throws -> OkMsg {
        try await post("/api/assistant/control", Self.assistantControlBody(action: action, target: target, confirm: confirm))
    }

    // MARK: - 资料库 · HTML 分享管理（/api/shares）

    func shares(includeExpired: Bool = true) async throws -> SharesListResponse {
        try await get("/api/shares?includeArchived=1" + (includeExpired ? "&includeExpired=1" : ""))
    }

    func organizeShares(_ action: ShareOperation, items: [ShareAdminItem]) async throws -> ShareOrganizationResult {
        let body = try action.body(items)
        let result: ShareOrganizationResult = try await post("/api/shares/organize", body)
        guard result.ok, result.count == items.count else {
            throw ApiError(code: 409, message: tr("分享已变化，请刷新后核对", "Shares changed. Refresh and review."))
        }
        return result
    }
    func updateShare(id: String, body: [String: JSONValue]) async throws -> ShareUpdateResponse {
        try await patch("/api/shares/" + pathSegment(id), body)
    }
    func rollbackShare(id: String, revision: Int) async throws -> ShareRollbackResponse {
        try await post("/api/shares/" + pathSegment(id) + "/rollback", ["revision": .number(Double(revision))])
    }
    func deleteShare(id: String) async throws -> OkMsg {
        try await delete("/api/shares/" + pathSegment(id))
    }
    func batchDeleteShares(ids: [String]) async throws -> ShareBatchDeleteResponse {
        try await post("/api/shares/batch-delete", ["ids": .array(ids.map { .string($0) })])
    }

    // MARK: - 外部会话：旁观 + 接管（对齐 web/tasks.js 的 CC 旁观区）

    func ccSessions() async throws -> [ObservedSession] { try await get("/api/cc/sessions") }

    /// 增量读：after 传上次 offset；首帧传 0。长会话首帧会截断前文（truncated）
    func ccSession(id: String, after: Int64) async throws -> CcPage {
        try await get("/api/cc/session?id=" + Self.enc(id) + "&after=\(after)")
    }

    /// terminal 任务 → 底层 Claude 会话 id（还没落盘时 ok=false，稍后重试）
    func taskCcSession(taskId: String) async throws -> TaskCcSession {
        try await get("/api/tasks/" + Self.enc(taskId) + "/cc-session")
    }

    /// 接管外部会话两步走：先签一次性凭证（会话空闲、cwd 还在才签得出），再拿凭证接管成 ownward 任务。
    /// 成功体同 /api/work：{ok, msg, task}，task.id 即新会话，可直接进详情续聊。
    func ccAdoptCapability(id: String) async throws -> AdoptCapability {
        try await post("/api/cc/adopt-capability", ["id": .string(id)])
    }
    func ccAdopt(id: String, adoptToken: String) async throws -> DispatchResult {
        try await post("/api/cc/adopt", ["id": .string(id), "adoptToken": .string(adoptToken)])
    }

    // MARK: - 派新任务

    /// POST /api/work（契约 src/verticals.ts scopedTasks.startWork：键白名单严格，多一个未知键整包 400）。
    /// 固定 bg=true：手机端没有 terminal 通道。provider 只认 claude/codex/codebuddy；
    /// 成功体 {ok, msg, task}，task 形状随服务端演进，只取 id（taskId）。
    func dispatchWork(dir: String, task: String, provider: String, worktree: Bool,
                      model: String?, effort: String? = nil, permission: String?, images: [OutImage] = [],
                      role: String? = nil, extraDirs: [String] = [], uploadScope: String? = nil) async throws -> DispatchResult {
        try await post("/api/work", Self.dispatchBody(dir: dir, task: task, provider: provider, worktree: worktree,
                                                      model: model, effort: effort, permission: permission, images: images,
                                                      role: role, extraDirs: extraDirs, uploadScope: uploadScope))
    }

    /// /api/work 的请求体（单独成函数好单测）。role 只在点名（角色 id / none）时才发：缺省 = 服务端自动匹配；
    /// 老 daemon 的键白名单不认这个键（见 dispatchRoleParam）
    static func dispatchBody(dir: String, task: String, provider: String, worktree: Bool,
                             model: String?, effort: String?, permission: String?, images: [OutImage],
                             role: String?, extraDirs: [String], uploadScope: String? = nil) -> [String: JSONValue] {
        var body: [String: JSONValue] = [
            "dir": .string(dir), "task": .string(task), "bg": .bool(true),
            "provider": .string(provider), "worktree": .bool(worktree),
        ]
        if let model, !model.isEmpty { body["model"] = .string(model) }
        if let effort, !effort.isEmpty { body["effort"] = .string(effort) }
        if let permission, !permission.isEmpty { body["permission"] = .string(permission) }
        if !images.isEmpty { body["images"] = imagesJSON(images) }
        if let role, !role.isEmpty { body["role"] = .string(role) }
        if !extraDirs.isEmpty { body["extraDirs"] = .array(extraDirs.map { .string($0) }) }
        if let uploadScope, !uploadScope.isEmpty { body["uploadScope"] = .string(uploadScope) }
        return body
    }

    // MARK: - 角色（src/role-auto.ts）：派任务由角色接，项目 Owner 自动生成，跨项目时问要不要建跨项目角色；
    // 主目录不是仓库时按任务描述匹配领域角色

    func roles() async throws -> RolesResponse { try await get("/api/roles") }

    /// 「自动」会落到谁、是不是跨项目：只读预览，服务端不建任何东西。目录要在 allowedRoots 里，不然 403
    func resolveRoles(dir: String, extraDirs: [String] = [], task: String = "") async throws -> RolePreview {
        try await post("/api/roles/resolve", Self.resolveRolesBody(dir: dir, extraDirs: extraDirs, task: task))
    }

    /// /api/roles/resolve 的请求体（单独成函数好单测）。task 总是带上、空串也发：主目录不是仓库时服务端按它匹配领域角色；
    /// 老 daemon 的这个接口忽略不认识的键，不会像 /api/work 那样整包 400
    static func resolveRolesBody(dir: String, extraDirs: [String], task: String) -> [String: JSONValue] {
        ["dir": .string(dir), "extraDirs": .array(extraDirs.map { .string($0) }), "task": .string(task)]
    }

    /// 人点了「建」才调：几个项目已有角色同时管就直接返回它（created=false）
    func createCrossRole(dirs: [String]) async throws -> RoleMutation {
        try await post("/api/roles/cross", ["dirs": .array(dirs.map { .string($0) })])
    }

    func roleSuggestions() async throws -> RoleSuggestions { try await get("/api/roles/suggestions") }

    func dismissRoleSuggestion(key: String) async throws -> OkMsg {
        try await post("/api/roles/suggestions/dismiss", ["key": .string(key)])
    }

    func projects() async throws -> [ProjectDir] { try await get("/api/projects") }

    /// /api/fs/dirs 的 query 拼接（android fsDirsPath 同款，可单测）：空/空白路径 = 授权根视图
    static func fsDirsPath(_ path: String?) -> String {
        guard let p = path, !p.trimmingCharacters(in: .whitespaces).isEmpty else { return "/api/fs/dirs" }
        return "/api/fs/dirs?path=" + enc(p)
    }
    func fsDirs(path: String? = nil) async throws -> FsDirListing { try await get(Self.fsDirsPath(path)) }

    // MARK: - 应用自更新（并发查公开 Pages 与 daemon /api/app/ios，按更高 versionCode 择优）

    private static let publicIOSReleaseURL = URL(string: "https://whtis.github.io/ownward/ios.json")!

    func appRelease() async throws -> AppRelease {
        async let daemonTask: Result<AppRelease, Error> = {
            do { return .success(try await self.get("/api/app/ios")) }
            catch { return .failure(error) }
        }()
        async let publicTask: AppRelease? = {
            guard !self.isClosed else { return nil }
            var req = URLRequest(url: Self.publicIOSReleaseURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            guard let (data, resp) = try? await self.session.data(for: req), !self.isClosed,
                  let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let parsed = try? JSONDecoder().decode(AppRelease.self, from: data),
                  parsed.ok, parsed.versionCode > 0, !parsed.versionName.isEmpty else {
                return nil
            }
            return parsed
        }()

        let (daemonRes, pub) = await (daemonTask, publicTask)
        let srv = try? daemonRes.get()
        let validSrv = (srv?.ok == true && (srv?.versionCode ?? 0) > 0 && !(srv?.versionName.isEmpty ?? true)) ? srv : nil

        if let pub, let validSrv {
            if validSrv.versionCode > pub.versionCode { return validSrv }
            if pub.versionCode > validSrv.versionCode { return pub }
            return AppRelease(
                ok: true,
                versionName: pub.versionName,
                versionCode: pub.versionCode,
                notes: pub.notes.isEmpty ? validSrv.notes : pub.notes,
                url: (pub.url?.isEmpty == false) ? pub.url : validSrv.url,
                forceUpdate: pub.forceUpdate || validSrv.forceUpdate,
                force_update: pub.force_update || validSrv.force_update,
                minRequiredBuild: max(pub.minRequiredBuild, validSrv.minRequiredBuild)
            )
        }
        if let validSrv { return validSrv }
        if let pub { return pub }
        return try daemonRes.get()
    }

    // MARK: - 带鉴权的图片

    nonisolated(unsafe) private static let imageCache = NSCache<NSURL, NSData>()

    func imageData(_ url: URL) async throws -> Data {
        try ensureOpen()
        if let hit = Self.imageCache.object(forKey: url as NSURL) { return hit as Data }
        var req = URLRequest(url: url)
        if let (k, v) = authHeader { req.setValue(v, forHTTPHeaderField: k) }
        let (data, resp) = try await session.data(for: req)
        try ensureOpen()
        guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw ApiError(code: (resp as? HTTPURLResponse)?.statusCode ?? -1, message: "图片加载失败")
        }
        Self.imageCache.setObject(data as NSData, forKey: url as NSURL, cost: data.count)
        return data
    }

    // MARK: - SSE /api/events

    struct SSEEvent: Sendable, Equatable {
        var event: String
        var data: String
    }

    func events() -> AsyncThrowingStream<SSEEvent, Error> {
        let req = makeRequest("/api/events", method: "GET")
        return AsyncThrowingStream { continuation in
            let tokenId = UUID()
            let task = Task { [weak self] in
                defer { self?.removeStreamTask(tokenId) }
                do {
                    guard let self else { throw URLError(.cancelled) }
                    try self.ensureOpen()
                    let (bytes, resp) = try await self.streamSession.bytes(for: req)
                    try self.ensureOpen()
                    guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                        throw ApiError(code: (resp as? HTTPURLResponse)?.statusCode ?? -1, message: "SSE 连接失败")
                    }
                    var parser = SSELineParser()
                    for try await line in bytes.lines {
                        if Task.isCancelled || self.isClosed { break }
                        if let ev = parser.feed(line) { continuation.yield(ev) }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            if !registerStreamTask(tokenId, task: task) {
                task.cancel()
                continuation.finish(throwing: URLError(.cancelled))
                return
            }
            continuation.onTermination = { [weak self] _ in
                task.cancel()
                self?.removeStreamTask(tokenId)
            }
        }
    }

    // MARK: - V4 角色主页 / 笔记库 / 引擎切换 / Shift 排班

    func roleDetail(id: String) async throws -> RoleDetailResponse {
        try await get("/api/roles/" + Self.enc(id))
    }

    func roleSessions(role: String, limit: Int = 25) async throws -> RoleSessionsResponse {
        try await get("/api/work/role-sessions?role=" + Self.enc(role) + "&includeArchived=1&limit=" + String(limit))
    }

    func vaultList() async throws -> [VaultNoteFile] {
        let raw: JSONValue = try await get("/api/vault/list")
        guard case .object(let obj) = raw else { return [] }
        let rootStr = obj["root"]?.stringValue ?? ""
        let base = rootStr == "/" ? "" : rootStr
        let dirs = (obj["dirs"]?.arrayValue ?? []).map { $0.stringValue ?? "" }
        let rows = obj["files"]?.arrayValue ?? []
        var out: [VaultNoteFile] = []
        out.reserveCapacity(rows.count)
        for r in rows {
            guard case .array(let tuple) = r, tuple.count >= 3 else { continue }
            let dIdx: Int = {
                if case .number(let n) = tuple[0] { return Int(n) }
                return -1
            }()
            let name = tuple[1].stringValue ?? ""
            let sec: Int64 = {
                if case .number(let n) = tuple[2] { return Int64(n) }
                return 0
            }()
            guard !name.isEmpty else { continue }
            let dir = (dIdx >= 0 && dIdx < dirs.count) ? dirs[dIdx] : ""
            let path = "\(base)/\(dir.isEmpty ? "" : "\(dir)/")\(name).md"
            out.append(VaultNoteFile(path: path, name: name, dir: dir, mtime: sec * 1000))
        }
        return out
    }

    func vaultPrefs() async throws -> VaultPrefsResponse {
        try await get("/api/vault/prefs")
    }

    func vaultTogglePin(path: String, pin: Bool) async throws -> VaultPrefsResponse {
        try await post("/api/vault/prefs", ["op": .string(pin ? "pin" : "unpin"), "path": .string(path)])
    }

    func vaultSaveTabs(_ tabs: [String]) async throws -> VaultPrefsResponse {
        try await post("/api/vault/prefs", ["op": .string("tabs"), "tabs": .array(tabs.map(JSONValue.string))])
    }

    func vaultFile(path: String) async throws -> VaultFileResponse {
        try await get("/api/vault/file?path=" + Self.enc(path))
    }

    func vaultSearch(query: String) async throws -> VaultSearchResponse {
        try await get("/api/vault/search?q=" + Self.enc(query))
    }

    static func vaultSaveBody(path: String, text: String, baseMtime: Int64) -> [String: JSONValue] {
        ["path": .string(path), "content": .string(text), "baseMtime": .number(Double(baseMtime))]
    }

    func vaultSave(path: String, text: String, baseMtime: Int64) async throws -> VaultSaveResponse {
        try await post("/api/vault/save", Self.vaultSaveBody(path: path, text: text, baseMtime: baseMtime))
    }

    func activeEngine() async throws -> ActiveEngineResponse {
        try await get("/api/engine/active")
    }

    func providerCatalogRaw() async throws -> JSONValue {
        try decode(await exec(makeRequest("/api/providers/catalog"), direct: true))
    }

    func providerCatalogModels() async throws -> [String: [String]] {
        let raw = try await providerCatalogRaw()
        guard case .object(let root) = raw else { return [:] }
        var out: [String: [String]] = [:]
        for p in ["claude", "codebuddy", "agy", "pi"] {
            if case .object(let sec) = root[p], case .array(let arr) = sec["models"] {
                let list = arr.compactMap { $0.stringValue }.filter { !$0.isEmpty }
                if !list.isEmpty { out[p] = list }
            }
        }
        if case .object(let cdx) = root["codex"], case .array(let arr) = cdx["models"] {
            let slugs = arr.compactMap { item -> String? in
                guard case .object(let obj) = item else { return nil }
                return obj["slug"]?.stringValue
            }.filter { !$0.isEmpty }
            if !slugs.isEmpty { out["codex"] = slugs }
        }
        return out
    }

    func shifts() async throws -> ShiftsListResponse {
        try await get("/api/shifts")
    }

    func runShift(id: String) async throws -> ShiftMutationResponse {
        try await post("/api/shifts/" + Self.enc(id) + "/run", [:])
    }

    func reportDrafts() async throws -> ReportDraftsListResponse {
        try await get("/api/report-drafts")
    }

    func reportDraft(jobId: String, date: String) async throws -> ReportDraftDetailResponse {
        try await get("/api/report-drafts/" + Self.enc(jobId) + "/" + Self.enc(date))
    }

    func saveReportDraft(jobId: String, date: String, content: String) async throws -> ReportDraftDetailResponse {
        try await post("/api/report-drafts/" + Self.enc(jobId) + "/" + Self.enc(date), ["content": .string(content)])
    }

    func approveReportDraft(jobId: String, date: String) async throws -> ReportDraftActionResponse {
        try await post("/api/report-drafts/" + Self.enc(jobId) + "/" + Self.enc(date) + "/approve", [:])
    }

    func skipReportDraft(jobId: String, date: String) async throws -> ReportDraftActionResponse {
        try await post("/api/report-drafts/" + Self.enc(jobId) + "/" + Self.enc(date) + "/skip", [:])
    }
}

extension OwnwardClient {
    private static let libraryPath = "/api/library/files"

    func libraryFiles() async throws -> [LibraryFile] {
        struct Listing: Decodable { let ok: Bool; let files: [LibraryFile] }
        let listing: Listing = try await get(Self.libraryPath)
        guard listing.ok else { throw URLError(.badServerResponse) }
        return listing.files
    }

    func uploadLibraryFile(_ copy: LibraryCopy, from start: Int64,
                           progress: @MainActor @Sendable (Int64, Int64) -> Void) async throws -> LibraryFile {
        try await copy.upload(from: start, send: { [self] offset, size, bytes in
            try ensureOpen()
            var req = makeRequest("\(Self.libraryPath)/\(copy.id)?offset=\(offset)", method: "POST", body: bytes)
            req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
            req.setValue(pathSegment(copy.name), forHTTPHeaderField: "X-File-Name")
            req.setValue(String(size), forHTTPHeaderField: "X-File-Size")
            let (data, response) = try await streamSession.data(for: req, delegate: LibraryRequestDelegate())
            try ensureOpen()
            let code = (response as? HTTPURLResponse)?.statusCode ?? -1
            guard (200..<300).contains(code) else { throw ApiError(code: code, message: failMessage(code: code, body: data)) }
            return try decode(data)
        }, progress: progress)
    }

    func downloadLibraryFile(_ file: LibraryFile, preview: Bool) async throws -> LibraryCopy {
        try ensureOpen()
        guard UUID(uuidString: file.id) != nil else { throw URLError(.badServerResponse) }
        let action = preview ? "preview" : "download"
        var req = makeRequest("\(Self.libraryPath)/\(file.id)/\(action)")
        req.setValue("*/*", forHTTPHeaderField: "Accept")
        let (location, response) = try await streamSession.download(for: req, delegate: LibraryRequestDelegate())
        try ensureOpen()
        defer { try? FileManager.default.removeItem(at: location) }
        let code = (response as? HTTPURLResponse)?.statusCode ?? -1
        guard code == 200 else {
            let body = try FileHandle(forReadingFrom: location)
            defer { try? body.close() }
            throw ApiError(code: code, message: failMessage(code: code, body: try body.read(upToCount: 4096) ?? Data()))
        }
        guard try LibraryCopy.checkedSize(location) == file.size else { throw URLError(.badServerResponse) }
        var name = file.name
        if preview {
            guard response.mimeType == file.preview, let ext = UTType(mimeType: file.preview)?.preferredFilenameExtension else {
                throw URLError(.cannotDecodeContentData)
            }
            name = "preview.\(ext)"
        }
        let copy = try LibraryCopy(name: name)
        try FileManager.default.moveItem(at: location, to: copy.url)
        return copy
    }
}
