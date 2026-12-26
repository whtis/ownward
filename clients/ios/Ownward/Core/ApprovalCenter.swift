import SwiftUI

/// 胶囊条上的一条：Decision + 补全的卡片形状（rememberLimit 等从那个会话的 pending[] 来）+ 这件事叫什么
struct PendingDecision: Identifiable, Equatable, Sendable {
    let decision: Decision
    var perm: PendingPerm
    var title: String
    var id: String { decision.id }
    var taskId: String { decision.taskId }
    var workID: String? { decision.workItemId == .unmapped ? nil : decision.pendingKey }

    var destination: Route? {
        switch decision.workItemId {
        case .unmapped: return nil
        case .item(let id): return id.hasPrefix("room:") ? nil : itemRoute(id, view: .chat)
        case .legacy: return .decision(taskId: taskId.isEmpty ? decision.sessionId : taskId, requestId: decision.requestId)
        }
    }

    var quickApprovable: Bool {
        workID != nil && capsuleQuickApprovable(kind: pendingKind(perm), verdict: decision.policy?.verdict, rememberLimit: perm.rememberLimit, risky: decision.risky)
    }
}

/// Shell 级的统一审批中心：全局「等你」的 Decision（GET /api/decisions?state=pending + SSE `decision`）。
/// - 唯一的「新审批」震动源：pending 新增（轮询或 SSE 都算）震一次；decided / expired 从条上移除；
/// - 一键批准只给 capsuleQuickApprovable 的（策略判 ask 且非高危），其余进 ApprovalSheet 用 DecisionCardView；
/// - rememberLimit 由 Decision 自带（/api/decisions 与 SSE `decision`），缺失时按高危处理（不可一键批）。
@MainActor @Observable
final class ApprovalCenter {
    let client: OwnwardClient
    private(set) var decisions: [Decision] = []
    private(set) var inflight: Set<String> = []
    private(set) var phases: [String: CardPhase] = [:]
    /// 老 daemon 没有 /api/decisions（404）：停用浮层（今日页 M3 起不再摆审批区，这类 daemon 上审批只能回网页处理）
    private(set) var unsupported = false
    private(set) var loadError: String?
    private(set) var loaded = false
    private var revision = 0
    private var seen: Set<String> = []
    private var titles: [String: String] = [:]         // 工作项 → 看板标题
    private let titleOrder = WorkSnapshotOrder(polling: true)

    init(client: OwnwardClient) { self.client = client }

    var items: [PendingDecision] {
        decisions.map { d in
            PendingDecision(decision: d, perm: pendingPerm(d, rememberLimit: d.rememberLimit), title: titles[d.pendingKey] ?? "")
        }
    }
    /// 条上显示的（提交中的先藏起来，失败再放回）
    var pending: [PendingDecision] { items.filter { !inflight.contains($0.id) } }

    /// 一整份 pending（轮询）：新出现的震一次；服务端已经没有的不再挂着
    func ingest(_ list: [Decision]) {
        revision += 1
        let ps = list.filter { $0.state == "pending" && !$0.id.isEmpty }
        let ids = Set(ps.map(\.id))
        if !ids.subtracting(seen).isEmpty { Haptics.warning() }
        seen.formUnion(ids)
        decisions = ps.sorted { $0.requestedAt < $1.requestedAt }
        inflight.formIntersection(ids)
        phases = phases.filter { ids.contains($0.key) }
    }

    /// SSE `decision` 一帧：pending 新增 → 加进来并震一次；decided / expired → 移除（不论是不是当前会话的）
    func apply(_ d: Decision) {
        revision += 1
        if d.state == "pending" {
            guard !decisions.contains(where: { $0.id == d.id }) else { return }
            if !seen.contains(d.id) { Haptics.warning(); seen.insert(d.id) }
            // 按 requestedAt 插到位（与 ingest 同序），条上 first 永远是最早那条
            let idx = decisions.firstIndex { $0.requestedAt > d.requestedAt } ?? decisions.endIndex
            withOWAnimation(.snappy) { decisions.insert(d, at: idx) }
        } else {
            withOWAnimation(.snappy) { decisions.removeAll { $0.id == d.id } }
            inflight.remove(d.id)
        }
    }

    func tick() async -> Duration {
        guard !unsupported else { return .seconds(300) }
        revision += 1
        let token = revision
        do {
            let list = try await client.decisions(state: "pending", limit: 1000)
            guard token == revision, !Task.isCancelled else { return .seconds(5) }
            ingest(list)
            loadError = nil
            loaded = true
            await enrich()
        } catch let e as ApiError where e.code == 404 {
            if token == revision { unsupported = true }
        } catch {
            if token == revision, !Task.isCancelled { loadError = error.userMessage }
        }
        return pending.isEmpty ? .seconds(20) : .seconds(5)
    }

    /// SSE 循环：断线 3s 重连；解不出的帧当「变了」整拉一次
    func stream() async {
        while !Task.isCancelled {
            do {
                for try await ev in client.events() {
                    if Task.isCancelled { break }
                    guard ev.event == "decision", !unsupported else { continue }
                    if var d = try? JSONDecoder().decode(Decision.self, from: Data(ev.data.utf8)), !d.id.isEmpty {
                        // SSE 不携带工作项归属。轮询确认前仅允许原地答复，不按共享 Runner 跳转。
                        if d.state == "pending" && d.workItemId == .legacy { d.workItemId = .unmapped }
                        apply(d)
                        if d.state == "pending" { _ = await tick() }
                    } else {
                        _ = await tick()
                    }
                }
            } catch {}
            try? await Task.sleep(nanoseconds: 3_000_000_000)
        }
    }

    /// 给还没补过标题的 Decision 补任务标题
    private func enrich() async {
        guard decisions.contains(where: { titles[$0.pendingKey] == nil }) else { return }
        let request = titleOrder.beginRequest()
        guard let w = try? await client.workItems(), !Task.isCancelled else { return }
        switch titleOrder.receive(w, request: request) {
        case .apply:
            for it in w.items { titles[it.id] = it.title }
        case .unchanged, .confirmed: break
        case .ignore: return
        }
        for d in decisions where titles[d.pendingKey] == nil { titles[d.pendingKey] = "" }
    }

    /// 会话页直接完成作答后同步移除（不等下一次轮询/SSE）
    func markSettled(id: String, decision: Decision? = nil) {
        if let decision, decision.state != "pending" {
            apply(decision)
            return
        }
        revision += 1
        withOWAnimation(.snappy) { decisions.removeAll { $0.id == id } }
        inflight.remove(id)
    }

    /// 作答：POST /api/decisions/:id（via=mobile）；409 已收敛 = 「已在别处处理」，不当错误。返回 nil = 成功，否则给 toast 的错误文案
    @discardableResult
    func decide(_ item: PendingDecision, choice: String, answer: String = "", remember: String = "", hideWhileInflight: Bool = true) async -> String? {
        let key = item.id
        guard decisions.contains(item.decision) else {
            return tr("请求已更新或已处理，请重新核对。", "This request changed or was resolved. Review it again.")
        }
        let cur = phases[key] ?? .idle
        let started = nextPhase(cur, .submit(choice))
        if started == cur { return nil }    // 提交中 / 已答过：不重复提交
        phases[key] = started
        if hideWhileInflight { withOWAnimation(.snappy) { _ = inflight.insert(key) } }
        let now = ISO8601DateFormatter().string(from: Date())
        let ev: CardEvent
        do {
            ev = .ok(decision: try await client.decide(decisionId: key, body: decideBody(choice, answer: answer, remember: remember)).decision, at: now)
        } catch let e as ApiError {
            ev = .fail(status: e.code, errorCode: e.errorCode, msg: e.message, decision: decisionFromErrorBody(e.body), at: now)
        } catch {
            ev = .fail(status: 0, errorCode: nil, msg: error.userMessage, decision: nil, at: now)
        }
        let next = nextPhase(phases[key] ?? started, ev)
        phases[key] = next
        if case let .error(msg) = next {
            withOWAnimation(.snappy) { _ = inflight.remove(key) }
            Haptics.error()
            return msg
        }
        revision += 1
        Haptics.success()
        withOWAnimation(.snappy) {
            decisions.removeAll { $0.id == key }
            _ = inflight.remove(key)
        }
        return nil
    }
}
