import SwiftUI

/// 胶囊条上的一条：Decision + 补全的卡片形状（rememberLimit 等从那个会话的 pending[] 来）+ 这件事叫什么
struct PendingDecision: Identifiable, Equatable, Sendable {
    let decision: Decision
    var perm: PendingPerm
    var title: String
    var id: String { decision.id }
    var taskId: String { decision.taskId }
    var quickApprovable: Bool {
        capsuleQuickApprovable(kind: pendingKind(perm), verdict: decision.policy?.verdict, rememberLimit: perm.rememberLimit, risky: decision.risky)
    }
}

/// Shell 级的统一审批中心：全局「等你」的 Decision（GET /api/decisions?state=pending + SSE `decision`）。
/// - 唯一的「新审批」震动源：pending 新增（轮询或 SSE 都算）震一次；decided / expired 从条上移除；
/// - 一键批准只给 capsuleQuickApprovable 的（策略判 ask 且非高危），其余进 ApprovalSheet 用 DecisionCardView；
/// - rememberLimit：Decision 自带（/api/decisions 与 SSE `decision`，2026-11 起）就直接用，SSE 新 pending 到了当场判能否一键批、不补拉；
///   只有老 daemon 缺这个字段时，才按任务拉一次 /api/dev/messages?tail=0 的 pending[] 补（拿不到 = 不能一键批）。
@MainActor @Observable
final class ApprovalCenter {
    let client: OwnwardClient
    private(set) var decisions: [Decision] = []
    private(set) var inflight: Set<String> = []
    private(set) var phases: [String: CardPhase] = [:]
    /// 老 daemon 没有 /api/decisions（404）：停用浮层（今日页 M3 起不再摆审批区，这类 daemon 上审批只能回网页处理）
    private(set) var unsupported = false
    private var seen: Set<String> = []
    private var perms: [String: PendingPerm] = [:]     // decisionId → 会话 pending[] 那一条
    private var titles: [String: String] = [:]         // taskId → 看板标题
    private var enriched: Set<String> = []             // 已补过的 decisionId

    init(client: OwnwardClient) { self.client = client }

    var items: [PendingDecision] {
        decisions.map { d in
            var perm = perms[d.id] ?? pendingPerm(d, rememberLimit: nil)
            perm.rememberLimit = effectiveRememberLimit(decision: d.rememberLimit, session: perms[d.id]?.rememberLimit)
            return PendingDecision(decision: d, perm: perm, title: titles[d.taskId] ?? "")
        }
    }
    /// 条上显示的（提交中的先藏起来，失败再放回）
    var pending: [PendingDecision] { items.filter { !inflight.contains($0.id) } }

    /// 一整份 pending（轮询）：新出现的震一次；服务端已经没有的不再挂着
    func ingest(_ list: [Decision]) {
        let ps = list.filter { $0.state == "pending" }
        let ids = Set(ps.map(\.id))
        if !ids.subtracting(seen).isEmpty { Haptics.warning() }
        seen.formUnion(ids)
        decisions = ps.sorted { $0.requestedAt < $1.requestedAt }
        inflight.formIntersection(ids)
        phases = phases.filter { ids.contains($0.key) }
        enriched.formIntersection(ids)          // 已收敛的不再占着（seen 留着：防同一条迟到的 pending 再震一次）
    }

    /// SSE `decision` 一帧：pending 新增 → 加进来并震一次；decided / expired → 移除（不论是不是当前会话的）
    func apply(_ d: Decision) {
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
        do {
            ingest(try await client.decisions(state: "pending"))
            await enrich()
        } catch let e as ApiError where e.code == 404 {
            unsupported = true
        } catch {
            // 离线：保留旧数据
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
                    if let d = try? JSONDecoder().decode(Decision.self, from: Data(ev.data.utf8)), !d.id.isEmpty {
                        apply(d)
                        await enrich()
                    } else {
                        _ = await tick()
                    }
                }
            } catch {}
            try? await Task.sleep(nanoseconds: 3_000_000_000)
        }
    }

    /// 给还没补过的 Decision 补标题；rememberLimit 只给字段缺失的（老 daemon）按任务拉一次会话元数据（tail=0 不带消息）补
    private func enrich() async {
        let todo = decisions.filter { !enriched.contains($0.id) }
        guard !todo.isEmpty else { return }
        for d in todo where d.rememberLimit != nil || d.kind == "signoff" { enriched.insert(d.id) }
        for taskId in Set(todo.filter { $0.rememberLimit == nil && $0.kind != "signoff" }.map(\.taskId)) {
            guard let st = try? await client.devMessages(id: taskId, tail: 0) else { continue }
            for p in st.pending { if let id = p.decisionId { perms[id] = p } }
            for d in todo where d.taskId == taskId { enriched.insert(d.id) }
        }
        if todo.contains(where: { titles[$0.taskId] == nil }), let w = try? await client.workItems() {
            for it in w.items where it.kind == "task" { titles[it.id] = it.title }
            for d in todo where titles[d.taskId] == nil { titles[d.taskId] = "" }
        }
    }

    /// 会话页直接完成作答后同步移除（不等下一次轮询/SSE）
    func markSettled(id: String, decision: Decision? = nil) {
        if let decision, decision.state != "pending" {
            apply(decision)
            return
        }
        withOWAnimation(.snappy) { decisions.removeAll { $0.id == id } }
        inflight.remove(id)
    }

    /// 作答：POST /api/decisions/:id（via=mobile）；409 已收敛 = 「已在别处处理」，不当错误。返回 nil = 成功，否则给 toast 的错误文案
    @discardableResult
    func decide(_ item: PendingDecision, choice: String, answer: String = "", remember: String = "", hideWhileInflight: Bool = true) async -> String? {
        let key = item.id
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
        Haptics.success()
        withOWAnimation(.snappy) {
            decisions.removeAll { $0.id == key }
            _ = inflight.remove(key)
        }
        return nil
    }
}
