// 统一单流会话页（对齐 Web W18 与 Android TaskDetailScreen）：
// - 移除「结论 / 对话 / 过程」三段切换，主对话流只展示每段输入与输出 + 轻量「过程 ›」入口；
// - 单行精简顶栏（点击副标题切引擎三元组）+ 统一底部抽屉（过程 / 改动 / 任务）；
// - 待处理审批常驻底部请求坞（不再混进滚动流）；支持图片与文件附件上传、乐观发送、进程内快照缓存与 ETag 304 轮询。
import SwiftUI
import PhotosUI
import UniformTypeIdentifiers

/// 扁平化对话流行：使用跨分页稳定绝对 ID，避免省略窗口变化或加载更早消息时 SwiftUI 视图身份重建跳屏
enum TaskStreamRow: Identifiable, Equatable {
    case message(absIdx: Int, localIdx: Int, segIdx: Int)
    case processEntry(absStart: Int, segStart: Int)

    var id: String {
        switch self {
        case .message(let absIdx, _, _): return "m-\(absIdx)"
        case .processEntry(let absStart, _): return "p-\(absStart)"
        }
    }
}

private struct TaskFollowKey: Equatable {
    let lastRowId: String
    let rowCount: Int
    let optimisticCount: Int
    let running: Bool
    let partialTick: Int
    let receiptHash: Int
}

@MainActor @Observable
final class TaskSessionStore {
    let client: OwnwardClient
    let taskId: String
    var state: AgentState?
    var error: String?
    /// 一次性提示（撤回失败等），不随轮询清空
    var notice: String?
    /// 每张审批卡的状态（按 requestId）
    var phases: [String: CardPhase] = [:]
    var allowFullAccess = false
    /// 线程卡进来：这一问在会话全量消息里的下标
    var focusOrd: Int?
    var focusId: String?
    /// 加载更早历史后用于锚定原先顶部第一条
    var restoreAnchor: ScrollRestoreAnchor?
    private var restoreAnchorToken = 0
    var sending = false
    static let msgPage = 400
    var msgTail = TaskSessionStore.msgPage
    /// 预计算的分段、扁平可见流与摘要：只在 state 变了时算一次，绝不放在 body 里每次重绘重算
    private(set) var segs: [Segment] = []
    private(set) var streamRows: [TaskStreamRow] = []
    private(set) var summaries: [Int: SegmentSummary] = [:]
    private(set) var alerts: [Int: TurnAlert] = [:]
    private(set) var recentErrors: Int = 0
    private(set) var headerAlert: TurnAlert? = nil
    let partial = TypewriterBuffer()
    /// 乐观发送中的本地消息
    var optimisticSends: [OptimisticSend] = []
    /// 主动滚到底计数（乐观发送时递增）
    var scrollToBottomTrigger = 0
    var quota: QuotaSnapshot?
    private(set) var forking = false
    var forkBlockReason: String? {
        guard let state else { return tr("会话加载中", "Loading session") }
        if sending { return tr("消息发送中", "Sending message") }
        if client.codexFast.blocksSend(state.sessionProvider) { return tr("正在保存 Fast 设置", "Saving Fast settings") }
        return forkUnavailableMessage(state, taskKind: detail?.item?.kind)
    }

    func fork(inheritCodexServiceTier: String? = nil) async -> String? {
        guard !forking, forkBlockReason == nil else { return nil }
        forking = true
        defer { forking = false }
        do {
            let result = try await client.devFork(id: taskId, inheritCodexServiceTier: inheritCodexServiceTier)
            let next = try result.forkedTaskID(from: taskId)
            Haptics.success()
            return next
        } catch {
            if let api = error as? ApiError, api.code > 0 {
                notice = api.userMessage
            } else {
                notice = tr("未确认分叉结果，请先查看会话列表，避免重复分叉", "Result unknown. Check the chat list before retrying.")
            }
            Haptics.error()
            return nil
        }
    }

    /// 一件事的投影（头部标题 / 标已读 / 线程定位）
    var detail: WorkItemDetailResponse?
    var detailError: String?
    var markingSeen = false
    var markingUnread = false
    /// 进入详情页后至多自动消除一次普通未读；若用户在当前页主动点「标为未读」，则保护不再被轮询覆写
    private var autoMarkedSeenForVisit = false
    private var manualUnreadGuarded = false
    var isPinned = false
    var pinning = false
    var isArchived = false
    var archiving = false
    var timezone: String?
    let detailId: String
    private let workOrder = WorkSnapshotOrder()
    /// 深链要优先展示的那张审批卡（requestId）
    var focusRequestId: String?
    /// 任务抽屉「审批」一节
    var rules: [ApprovalRuleView] = []
    var decided: [Decision] = []
    var approvalInfoError: String?
    /// 本任务的 pending 拍板 Decision（kind=signoff 不在会话 DTO pending[] 里，补进底部请求坞）
    var pendingSignoffs: [Decision] = []
    /// ETag 条件轮询（304 跳过传输与解码）
    private var etag: String?

    init(client: OwnwardClient, taskId: String, threadIndex: Int? = nil, focusRequestId: String? = nil) {
        self.client = client
        self.taskId = taskId
        self.detailId = threadIndex.map { "\(taskId)#\($0)" } ?? taskId
        self.focusRequestId = focusRequestId
        if let hit = SessionSnapshotCache.shared.get(taskId) {
            self.state = hit.state
            self.detail = hit.detail
            self.etag = hit.etag
            self.msgTail = hit.tail
            recomputeDerived()
        }
    }

    private func recomputeDerived() {
        guard let s = state else {
            segs = []; streamRows = []; summaries = [:]; alerts = [:]; recentErrors = 0; headerAlert = nil; return
        }
        let running = s.isRunning
        let paused = running && (!s.pending.isEmpty || bgWaiting(s.messages, turn: s.turn))
        let nextSegs = splitConversation(s.messages, running: running, paused: paused)
        let dockHandlingQuestion = running && s.pending.contains { $0.kind == "question" || $0.toolName == "AskUserQuestion" }
        var nextSums: [Int: SegmentSummary] = [:]
        var nextAlerts: [Int: TurnAlert] = [:]
        var nextRows: [TaskStreamRow] = []
        let omitted = s.omitted
        for (segIdx, seg) in nextSegs.enumerated() {
            let visibleMain: [Int] = {
                if dockHandlingQuestion && segIdx == nextSegs.count - 1 {
                    return seg.main.enumerated().compactMap { idx, msgIdx in
                        if idx == seg.main.count - 1, msgIdx < s.messages.count, isAskToolMsg(s.messages[msgIdx]) { return nil }
                        return msgIdx
                    }
                }
                return seg.main
            }()
            let splitMain = splitMainForProc(visibleMain, msgs: s.messages)
            for msgIdx in splitMain.beforeProc where msgIdx < s.messages.count {
                nextRows.append(.message(absIdx: msgIdx + omitted, localIdx: msgIdx, segIdx: segIdx))
            }
            if !seg.process.isEmpty {
                nextSums[seg.start] = segmentSummary(seg, msgs: s.messages)
                let te = matchSegmentTurnEnd(s.messages, segs: nextSegs, k: segIdx, turnEnds: s.turnEnds)
                if let al = segmentAlert(seg, msgs: s.messages, turnEnd: te) { nextAlerts[seg.start] = al }
                if !seg.running {
                    nextRows.append(.processEntry(absStart: seg.start + omitted, segStart: seg.start))
                }
            }
            for msgIdx in splitMain.afterProc where msgIdx < s.messages.count {
                nextRows.append(.message(absIdx: msgIdx + omitted, localIdx: msgIdx, segIdx: segIdx))
            }
        }
        segs = nextSegs
        streamRows = nextRows
        summaries = nextSums
        alerts = nextAlerts
        recentErrors = latestErrors(nextSegs)
        if let last = nextSegs.last {
            let te = matchSegmentTurnEnd(s.messages, segs: nextSegs, k: nextSegs.count - 1, turnEnds: s.turnEnds)
            let taskFailed = detail?.card?.failed == true || (detail?.item?.status == "exited" && (detail?.item?.exitCode ?? 0) != 0)
            headerAlert = segmentAlert(last, msgs: s.messages, turnEnd: te, taskFailed: taskFailed)
        } else {
            headerAlert = nil
        }
    }

    func refreshDetail() async {
        do {
            let next = try await client.workItemDetail(id: detailId)
            if next != detail {
                detail = next
                SessionSnapshotCache.shared.put(taskId, state: state, detail: next, etag: etag, tail: msgTail)
            }
            detailError = nil
            if !autoMarkedSeenForVisit, !manualUnreadGuarded, let card = next.card, canAutoMarkSeen(card) {
                autoMarkedSeenForVisit = true
                await markSeen(silent: true)
            }
        } catch {
            detailError = error.userMessage
        }
    }

    func refreshPinState() async {
        async let pins = try? client.pinnedSessions()
        async let arch = try? client.archivedSessions()
        if let res = await pins {
            isPinned = res.pinned.contains { $0.kind == "task" && $0.ref == taskId }
        }
        if let res = await arch, res.ok {
            isArchived = res.archived[taskId] != nil
        }
    }

    func toggleArchive() async {
        guard !archiving else { return }
        let restore = isArchived
        archiving = true
        defer { archiving = false }
        do {
            _ = try await client.archiveSessions(ids: [taskId], restore: restore)
            isArchived = !restore
            Haptics.success()
            notice = restore ? tr("已恢复到工作中", "Restored to active") : tr("已归档", "Archived")
            await refreshDetail()
        } catch {
            notice = error.userMessage
            Haptics.error()
        }
    }

    func togglePin() async {
        guard !pinning else { return }
        let next = !isPinned
        pinning = true
        defer { pinning = false }
        do {
            _ = try await client.setSessionPinned(
                kind: "task",
                ref: taskId,
                pin: next,
                project: detail?.card?.who.project.isEmpty == false ? detail?.card?.who.project : nil,
                title: detail?.card?.title.isEmpty == false ? detail?.card?.title : detail?.item?.title
            )
            isPinned = next
            Haptics.success()
            notice = next ? tr("已置顶到顶部", "Pinned to top") : tr("已取消置顶", "Unpinned")
        } catch {
            notice = error.userMessage
            Haptics.error()
        }
    }

    private func applyOptimisticCardSeen(_ seen: Bool) {
        guard var d = detail, var card = d.card else { return }
        card.seen = seen
        card.fresh = !seen
        card.manualUnread = seen ? nil : true
        card.unreadCount = nil
        d.card = card
        detail = d
        SessionSnapshotCache.shared.put(taskId, state: state, detail: d, etag: etag, tail: msgTail)
    }

    func markSeen(silent: Bool = false) async {
        guard let card = detail?.card, (!card.seen || card.manualUnread == true), !markingSeen else { return }
        markingSeen = true
        manualUnreadGuarded = false
        autoMarkedSeenForVisit = true
        applyOptimisticCardSeen(true)
        defer { markingSeen = false }
        do {
            _ = try await client.workItemsSeen(ids: [card.id])
            if !silent {
                Haptics.success()
                notice = tr("已标为已读", "Marked as read")
            }
        } catch let e as ApiError where e.errorCode == "WORK_ITEM_GONE" {
            if !silent { notice = tr("已标为已读", "Marked as read") }
        } catch {
            if !silent {
                notice = error.userMessage
                Haptics.error()
            }
        }
        await refreshDetail()
    }

    func markUnread() async {
        guard let card = detail?.card, canMarkUnread(card), !markingUnread else { return }
        markingUnread = true
        manualUnreadGuarded = true
        autoMarkedSeenForVisit = true
        applyOptimisticCardSeen(false)
        defer { markingUnread = false }
        do {
            _ = try await client.workItemsUnread(ids: [card.id])
            Haptics.success()
            notice = tr("已标为未读", "Marked as unread")
        } catch let e as ApiError where e.errorCode == "WORK_ITEM_GONE" {
            notice = tr("已标为未读", "Marked as unread")
        } catch {
            manualUnreadGuarded = false
            notice = error.userMessage
            Haptics.error()
        }
        await refreshDetail()
    }

    func loadApprovalInfo() async {
        do {
            decided = try await client.decisions(state: "decided", taskId: taskId, limit: 10)
            let sessions = Set([taskId] + decided.map(\.sessionId).filter { !$0.isEmpty })
            rules = try await client.approvalRules().filter { $0.scope == "session" && $0.sessionId.map(sessions.contains) == true }
            approvalInfoError = nil
        } catch { approvalInfoError = error.userMessage }
    }

    func refresh(force: Bool = false) async {
        do {
            let res = try await client.devMessagesIfChanged(id: taskId, tail: msgTail, etag: force ? nil : etag)
            switch res {
            case .notModified:
                error = nil
            case .updated(let next, let nextEtag):
                let prev = state
                etag = nextEtag
                if next != prev {
                    state = next
                    if next.messages != prev?.messages || next.omitted != prev?.omitted || next.turn != prev?.turn || next.pending.count != prev?.pending.count {
                        recomputeDerived()
                    }
                    optimisticSends = reconcileOptimistic(optimisticSends, serverMsgs: next.messages, queued: next.queued, omitted: next.omitted)
                    partial.set(next.partial)
                    if !next.isRunning { partial.flush() }
                    if let prev {
                        if prev.isRunning, !next.isRunning { Haptics.success() }
                        if next.pending.count > prev.pending.count { Haptics.warning() }
                    }
                }
                SessionSnapshotCache.shared.put(taskId, state: next, detail: detail, etag: nextEtag, tail: msgTail)
                error = nil
            }
        } catch {
            self.error = error.userMessage
        }
    }

    func loadEarlier() async {
        let prevOmitted = state?.omitted ?? 0
        let anchorId = streamRows.first?.id
        msgTail += Self.msgPage
        etag = nil
        await refresh(force: true)
        if let anchorId, (state?.omitted ?? prevOmitted) < prevOmitted {
            restoreAnchorToken += 1
            restoreAnchor = ScrollRestoreAnchor(id: anchorId, token: restoreAnchorToken)
        }
    }

    var pollInterval: Duration { (state?.isRunning == true || state?.hasActiveDeliveryReceipt == true) ? .milliseconds(2500) : .seconds(8) }

    func send(text: String, images: [OutImage], uploadScope: String? = nil, fileNames: [String] = [], retryOptId: String? = nil, quote: MessageQuote? = nil) async -> Bool {
        guard !client.codexFast.blocksSend(state?.sessionProvider) else { return false }
        let cmid = retryOptId ?? "m-\(UUID().uuidString.lowercased())"
        // 引用发送期间保留输入框中的原文、选区和附件，避免失败后的重试行丢失引用。
        if quote == nil {
            let baseUsers = (state?.omitted ?? 0) + (state?.messages.filter { $0.role == "user" }.count ?? 0)
            let opt = OptimisticSend(id: cmid, text: text, imageCount: images.count, fileNames: fileNames, baseUserCount: baseUsers)
            optimisticSends.removeAll { $0.id == cmid }
            optimisticSends.append(opt)
        }
        scrollToBottomTrigger += 1
        sending = true
        defer { sending = false }
        do {
            _ = try await client.devSend(id: taskId, text: text, images: images, uploadScope: uploadScope, clientMutationId: cmid, quote: quote).requireOk()
            manualUnreadGuarded = false
            etag = nil
            await refresh(force: true)
            return true
        } catch {
            let msg = error.userMessage
            if let idx = optimisticSends.firstIndex(where: { $0.id == cmid }) {
                optimisticSends[idx].failedError = msg
            }
            notice = msg
            Haptics.error()
            return false
        }
    }

    func sendAskAnswer(_ text: String) async -> Bool {
        guard !client.codexFast.blocksSend(state?.sessionProvider) else { return false }
        do {
            _ = try await client.devSend(id: taskId, text: text, images: [])
            manualUnreadGuarded = false
            etag = nil
            await refresh(force: true)
            return true
        } catch {
            notice = error.userMessage
            Haptics.error()
            return false
        }
    }

    func uploadFile(scope: String, url: URL, existingCount: Int, existingTotalBytes: Int64) async -> AssistantUpload? {
        if existingCount >= UploadLimits.maxFiles {
            notice = tr("一次最多附带 \(String(UploadLimits.maxFiles)) 个文件", "Up to \(String(UploadLimits.maxFiles)) files per message")
            Haptics.error()
            return nil
        }
        switch await readFileForUpload(url: url, existingTotalBytes: existingTotalBytes) {
        case .fail(let msg):
            notice = msg
            Haptics.error()
            return nil
        case .ok(let name, let data):
            do {
                let res = try await client.uploadFile(scope: scope, name: name, data: data)
                return AssistantUpload(name: res.name, bytes: res.bytes)
            } catch {
                notice = error.userMessage
                Haptics.error()
                return nil
            }
        }
    }

    func removeUpload(scope: String, name: String) async -> Bool {
        do {
            let r = try await client.removeUpload(scope: scope, name: name)
            if !r.ok {
                notice = r.msg.isEmpty ? tr("移除失败", "Failed to remove") : r.msg
                Haptics.error()
                return false
            }
            return true
        } catch {
            notice = error.userMessage
            Haptics.error()
            return false
        }
    }

    func interrupt() async {
        do { _ = try await client.devInterrupt(id: taskId) } catch { notice = error.userMessage }
        etag = nil
        await refresh(force: true)
    }

    func cancelQueued(_ q: QueuedView) async {
        var failure: String?
        do { _ = try await client.devQueueRemove(id: taskId, queueId: q.id) }
        catch { failure = error.userMessage; Haptics.error() }
        etag = nil
        await refresh(force: true)
        if let failure { notice = failure }
    }

    enum HandoffOutcome: Equatable { case ok, needsConfirm, failed(String) }

    func handoff(to providerId: String, model: String, effort: String,
                 reason: String, confirmUnknownOutcome: Bool) async -> HandoffOutcome {
        do {
            _ = try await client.devHandoff(
                id: taskId, providerId: providerId, confirmUnknownOutcome: confirmUnknownOutcome,
                model: model, effort: effort, reason: reason)
            Haptics.success()
            etag = nil
            await refresh(force: true)
            return .ok
        } catch {
            if needsUnknownHandoffConfirmation(error) { return .needsConfirm }
            Haptics.error()
            etag = nil
            await refresh(force: true)
            return .failed(error.userMessage)
        }
    }

    func setControl(_ action: String) async {
        do {
            let r = try await client.devControl(id: taskId, action: action)
            if !r.ok { notice = r.msg } else { Haptics.success() }
        } catch { notice = error.userMessage; Haptics.error() }
        etag = nil
        await refresh(force: true)
    }

    func refreshSignoffs() async {
        if let list = try? await client.decisions(state: "pending", taskId: taskId) {
            pendingSignoffs = list.filter { $0.state == "pending" && $0.kind == "signoff" }
        }
    }

    func applyDecisionEvent(_ data: String) {
        guard let d = try? JSONDecoder().decode(Decision.self, from: Data(data.utf8)), !d.id.isEmpty else { return }
        if d.state == "pending" && d.kind == "signoff" && (d.taskId == taskId || d.sessionId == taskId) {
            if let idx = pendingSignoffs.firstIndex(where: { $0.id == d.id }) { pendingSignoffs[idx] = d }
            else { pendingSignoffs.append(d) }
        } else {
            pendingSignoffs.removeAll { $0.id == d.id }
        }
    }

    func decide(_ perm: PendingPerm, choice: String, answer: String, remember: String, approvalCenter: ApprovalCenter? = nil) async {
        guard let id = perm.decisionId, !id.isEmpty else { return }
        let key = perm.requestId
        let cur = phases[key] ?? .idle
        let started = nextPhase(cur, .submit(choice))
        if started == cur { return }
        phases[key] = started
        let now = ISO8601DateFormatter().string(from: Date())
        let ev: CardEvent
        var settledDecision: Decision?
        do {
            let d = try await client.decide(decisionId: id, body: decideBody(choice, answer: answer, remember: remember)).decision
            settledDecision = d
            ev = .ok(decision: d, at: now)
        } catch let e as ApiError {
            let d = decisionFromErrorBody(e.body)
            if e.code == 409 && e.errorCode == "DECISION_ALREADY_SETTLED" { settledDecision = d }
            ev = .fail(status: e.code, errorCode: e.errorCode, msg: e.message, decision: d, at: now)
        } catch {
            ev = .fail(status: 0, errorCode: nil, msg: error.userMessage, decision: nil, at: now)
        }
        let next = nextPhase(phases[key] ?? started, ev)
        phases[key] = next
        if case .error = next {
            Haptics.error()
        } else {
            Haptics.success()
            pendingSignoffs.removeAll { $0.id == id }
            approvalCenter?.markSettled(id: id, decision: settledDecision)
        }
        etag = nil
        await refresh(force: true)
        await refreshSignoffs()
    }

    func setMode(_ mode: String) async {
        do {
            let r = try await client.setApprovalMode(id: taskId, mode: mode)
            notice = r.msg.isEmpty ? tr("已切到「\(modeLabel(mode))」", "Switched to “\(modeLabel(mode))”") : r.msg
            Haptics.success()
        } catch { notice = error.userMessage; Haptics.error() }
        etag = nil
        await refresh(force: true)
    }

    func loadAux(threadIndex: Int?) async {
        if let s = try? await client.state() { allowFullAccess = s.allowFullAccess; timezone = s.timezone }
        await refreshSignoffs()
        if detail == nil { await refreshDetail() }
        guard threadIndex != nil else { return }
        focusOrd = detail?.thread?.fromOrd
        for _ in 0..<50 where state == nil && !Task.isCancelled { try? await Task.sleep(nanoseconds: 200_000_000) }
        await settleFocus()
    }

    func settleFocus() async {
        guard let ord = focusOrd, let s = state else { return }
        if ord < s.omitted {
            msgTail = s.omitted + s.messages.count - ord + 20
            etag = nil
            await refresh(force: true)
            guard let s2 = state, ord >= s2.omitted else { focusOrd = nil; return }
        }
        if let targetSeg = segs.first(where: { seg in seg.main.contains { $0 + s.omitted >= ord } }),
           let firstIdx = targetSeg.main.first {
            focusId = "m-\(firstIdx + s.omitted)"
        }
        focusOrd = nil
    }

    func listenDecisions() async {
        while !Task.isCancelled {
            do {
                var source: WorkSnapshotOrder.Stream?
                for try await ev in client.events() {
                    if Task.isCancelled { break }
                    if source == nil { source = workOrder.beginStream() }
                    if ev.event == "decision", decisionConcerns(ev.data, taskId: taskId) {
                        applyDecisionEvent(ev.data)
                        await refresh(force: true)
                    }
                    if ev.event == "work" {
                        guard let payload = try? JSONDecoder().decode(WorkItemsPayload.self, from: Data(ev.data.utf8)),
                              workOrder.receive(payload, stream: source) == .apply else { continue }
                        if state?.hasActiveDeliveryReceipt == true {
                            await refresh(force: true)
                        }
                        if let card = payload.items.first(where: { $0.id == detailId }) {
                            let cur = detail?.card
                            if cur == nil || card.lastAt != cur?.lastAt || card.column != cur?.column || card.pending != cur?.pending || card.collaboration != cur?.collaboration || card.seen != cur?.seen || card.manualUnread != cur?.manualUnread {
                                await refreshDetail()
                            }
                        }
                    }
                }
            } catch {}
            try? await Task.sleep(nanoseconds: 3_000_000_000)
        }
    }
}

struct TaskDetailView: View {
    let client: OwnwardClient
    let taskId: String
    var threadIndex: Int? = nil
    var openTask: (String) -> Void = { _ in }
    @State private var store: TaskSessionStore
    @State private var input = ""
    @State private var quote: QuoteDraft?
    @State private var retry = AssistantDraftRetry()
    @State private var pendingImages: [PendingImage] = []
    @State private var pickerItems: [PhotosPickerItem] = []
    @State private var pendingUploads: [AssistantUpload] = []
    @State private var uploadScope: String?
    @State private var uploadingCount = 0
    @State private var fileImporterPresented = false

    @State private var sheetTab: SessionSheetTab?
    @State private var sheetTurnStart: Int?
    @State private var showEngineSheet = false
    @State private var showForkGuide = false
    @State private var confirmFork = false
    @State private var visit = 0
    @State private var forkNotice: ActionToast?
    @Environment(\.scenePhase) private var phase
    @Environment(AppSettings.self) private var settings
    @State private var activePendingId: String?
    @FocusState private var focused: Bool
    @Environment(ApprovalCenter.self) private var approvalCenter

    init(client: OwnwardClient, taskId: String, threadIndex: Int? = nil, initialView: ItemView = .chat, focusRequestId: String? = nil, openTask: @escaping (String) -> Void = { _ in }) {
        self.client = client
        self.taskId = taskId
        self.threadIndex = threadIndex
        self.openTask = openTask
        _store = State(initialValue: TaskSessionStore(client: client, taskId: taskId, threadIndex: threadIndex, focusRequestId: focusRequestId))
        _sheetTab = State(initialValue: initialView == .process ? .process : nil)
        _activePendingId = State(initialValue: focusRequestId)
    }

    private var state: AgentState? { store.state }
    private var running: Bool { state?.isRunning ?? false }
    private var forkBlockReason: String? {
        uploadingCount > 0 ? tr("附件上传中", "Uploading attachments") : store.forkBlockReason
    }
    private var forkGuideProvider: String? {
        guard let p = state?.sessionProvider, HostInfoKind.forkGuide.allows(provider: p) else { return nil }
        return p
    }
    private func performFork(inheritTier: String? = nil) {
        let current = visit
        Task {
            guard let id = await store.fork(inheritCodexServiceTier: inheritTier) else { return }
            if current == visit, phase == .active, !Task.isCancelled {
                openTask(id)
            } else {
                forkNotice = ActionToast(message: tr("已分叉", "Chat forked"), actionLabel: tr("打开新会话", "Open new chat")) {
                    openTask(id)
                }
            }
        }
    }
    private var pendingList: [PendingPerm] {
        mergeTaskPending(sessionPending: state?.pending ?? [], decisions: approvalCenter.decisions + store.pendingSignoffs, taskId: taskId)
    }
    private var dockPerm: PendingPerm? {
        guard !pendingList.isEmpty else { return nil }
        if let activePendingId, let hit = pendingList.first(where: { $0.requestId == activePendingId }) { return hit }
        return pendingList.first
    }

    var body: some View {
        chatBody
            .safeAreaBar(edge: .top) { alertStrips }
            .safeAreaBar(edge: .bottom) { bottomDockOrComposer }
            .toast($store.notice)
            .actionToast($forkNotice)
            .onChange(of: phase) { _, next in if next != .active { visit += 1 } }
            .toolbar(.hidden, for: .tabBar)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Button {
                        guard state != nil else { return }
                        Haptics.tap()
                        showEngineSheet = true
                    } label: {
                        HStack(spacing: 7) {
                            StatusDot(color: statusDotColor)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(headerTitle).font(.owBodyM.weight(.semibold)).foregroundStyle(OW.text).lineLimit(1)
                                Text(state != nil ? "\(headerSubtitle) ▾" : headerSubtitle)
                                    .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                            }
                        }
                        .frame(maxWidth: 220, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Haptics.tap()
                        sheetTurnStart = nil
                        sheetTab = .process
                    } label: {
                        ZStack(alignment: .topTrailing) {
                            Image(systemName: "square.stack.3d.up")
                            if let al = store.headerAlert, al.tone != "muted" {
                                Circle().fill(al.tone == "warn" ? OW.warn : OW.danger).frame(width: 7, height: 7).offset(x: 3, y: -2)
                            }
                        }
                    }
                    .disabled(state == nil)
                    .accessibilityLabel(tr("过程与改动", "Process & Changes"))
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        if let origin = store.detail?.assistantThread, !origin.threadId.isEmpty {
                            NavigationLink(value: Route.assistant(focus: origin.threadId)) {
                                Label(tr("查看原话题", "View original chat"), systemImage: "arrow.turn.up.left")
                            }
                        }
                        Button(tr("任务详情", "Task details"), systemImage: "info.circle") {
                            sheetTab = .task
                        }
                        .disabled(state == nil)
                        if let reason = forkBlockReason {
                            Button(tr("分叉 · \(reason)", "Fork · \(reason)"), systemImage: "arrow.triangle.branch") {}
                                .disabled(true)
                        } else {
                            Button(store.forking ? tr("分叉中…", "Forking…") : tr("分叉", "Fork"),
                                   systemImage: "arrow.triangle.branch") { confirmFork = true }
                                .disabled(store.forking)
                        }
                        if state?.forkGuidePage == "v1", settings.canUseDraftPage(client) {
                            Button(tr("分叉说明", "Fork guide"), systemImage: "doc.text.magnifyingglass") {
                                showForkGuide = true
                            }
                        }
                        if let card = store.detail?.card {
                            if canQuickMarkSeen(card) {
                                Button(tr("标为已读", "Mark as read"), systemImage: "envelope.open") {
                                    Task { await store.markSeen() }
                                }.disabled(store.markingSeen)
                            } else if canMarkUnread(card) {
                                Button(tr("标为未读", "Mark as unread"), systemImage: "envelope.badge") {
                                    Task { await store.markUnread() }
                                }.disabled(store.markingUnread)
                            }
                        }
                        Button(store.isPinned ? tr("取消置顶", "Unpin") : tr("置顶", "Pin"),
                               systemImage: store.isPinned ? "pin.slash" : "pin") {
                            Task { await store.togglePin() }
                        }.disabled(store.pinning)
                        if store.isArchived || (state != nil && !running && pendingList.isEmpty && (store.detail?.card.map(canArchiveMobileItem) ?? true)) {
                            Button(store.isArchived ? tr("恢复会话", "Restore chat") : tr("归档会话", "Archive chat"),
                                   systemImage: store.isArchived ? "tray.and.arrow.up" : "archivebox") {
                                Task { await store.toggleArchive() }
                            }.disabled(store.archiving)
                        }
                    } label: { Image(systemName: "ellipsis") }
                    .accessibilityLabel(tr("会话操作", "Chat actions"))
                }
            }
            .alert(tr("分叉到新会话？", "Fork into a new chat?"), isPresented: $confirmFork) {
                Button(tr("取消", "Cancel"), role: .cancel) {}
                if let tier = state?.inheritableCodexTier {
                    Button(tr("按默认设置分叉", "Fork with default tier")) {
                        performFork(inheritTier: nil)
                    }
                    .disabled(store.forking || forkBlockReason != nil)
                    Button(tier == "priority" ? tr("沿用 Fast 档位分叉", "Fork & keep Fast tier") : tr("沿用标准档位分叉", "Fork & keep Standard tier")) {
                        performFork(inheritTier: tier)
                    }
                    .disabled(store.forking || forkBlockReason != nil)
                } else {
                    Button(tr("分叉", "Fork")) {
                        performFork(inheritTier: nil)
                    }
                    .disabled(store.forking || forkBlockReason != nil)
                }
            } message: {
                if state?.inheritableCodexTier == "priority" {
                    Text(tr("新会话保留上下文，与原会话共用工作目录。两边的文件改动会互相影响。草稿留在这里，分叉不会自动发送消息。沿用 Fast 可能增加用量。",
                            "The new chat keeps the context and shares the working directory. File changes affect both chats. Your draft stays here. No message will be sent. Keeping Fast may use more quota."))
                } else {
                    Text(tr("新会话保留上下文，与原会话共用工作目录。两边的文件改动会互相影响。草稿留在这里，分叉不会自动发送消息。",
                            "The new chat keeps the context and shares the working directory. File changes affect both chats. Your draft stays here. No message will be sent."))
                }
            }
            .sheet(isPresented: $showForkGuide) {
                HostInfoSheet(
                    client: client,
                    kind: .forkGuide,
                    provider: forkGuideProvider,
                    tier: state?.inheritableCodexTier,
                    title: tr("会话分叉说明", "Session Fork Guide")
                )
                .presentationDetents([.medium, .large])
            }
            .sheet(item: Binding(
                get: { sheetTab.map { SheetToken(tab: $0) } },
                set: { sheetTab = $0?.tab }
            )) { token in
                SessionDrawerSheet(
                    client: client,
                    taskId: taskId,
                    store: store,
                    tab: token.tab,
                    turnStart: sheetTurnStart,
                    onDismiss: { sheetTab = nil },
                    onOpenEngineSheet: { showEngineSheet = true },
                    onQuoteIntoComposer: { quote in
                        input = input.isEmpty || input.hasSuffix("\n") ? input + quote : "\(input)\n\(quote)"
                    }
                )
            }
            .sheet(isPresented: $showEngineSheet) {
                if let s = state {
                    EngineTupleSheet(client: client, mode: .session(state: s, store: store))
                        .presentationDetents([.medium, .large])
                }
            }
            .fileImporter(
                isPresented: $fileImporterPresented,
                allowedContentTypes: [.item],
                allowsMultipleSelection: true
            ) { result in
                switch result {
                case .success(let urls): handlePickedFiles(urls)
                case .failure(let err):
                    store.notice = err.userMessage
                    Haptics.error()
                }
            }
            .watchQuota(client: client, engine: state?.quotaEngine, snapshot: $store.quota)
            .poll(id: "task-\(taskId)") { await store.refresh(); return store.pollInterval }
            .poll(id: "detail-\(store.detailId)") { await store.refreshDetail(); return running ? .seconds(10) : .seconds(30) }
            .task { await store.loadAux(threadIndex: threadIndex) }
            .task { await store.refreshPinState() }
            .task { await store.listenDecisions() }
            .task {
                #if DEBUG
                if let s = UserDefaults.standard.string(forKey: "ownward.debugInput"), !s.isEmpty { input = s }
                #endif
            }
            .onChange(of: pickerItems) { _, items in
                guard !items.isEmpty else { return }
                Task {
                    let (imgs, failed) = await PendingImage.load(items)
                    pendingImages = Array((pendingImages + imgs).prefix(ImageEncoder.maxImages))
                    if failed > 0 { store.notice = tr("部分图片读取失败或超过 5MB", "Some images could not be read or exceed 5 MB") }
                    pickerItems = []
                }
            }
            .onDisappear { visit += 1; store.partial.flush() }
    }

    private struct SheetToken: Identifiable {
        let tab: SessionSheetTab
        var id: String { tab.rawValue }
    }

    private var statusDotColor: Color {
        guard let state else { return OW.textDim }
        if !pendingList.isEmpty { return OW.warn }
        if running { return OW.accent }
        return state.alive ? OW.accent : OW.textDim
    }

    private var headerTitle: String {
        let card = store.detail?.card
        let item = store.detail?.item
        if let t = [card?.headline, card?.title, store.detail?.thread?.ask, item?.title].compactMap({ $0 }).first(where: { !$0.isEmpty }) {
            return t
        }
        if running { return tr("运行中", "Running") }
        if let s = state, s.control != "ownward" { return tr("只旁观", "Observing only") }
        return tr("会话", "Session")
    }

    private var headerSubtitle: String {
        let who = store.detail?.card.map(whoName) ?? store.detail?.item.map { !$0.roleName.isEmpty ? $0.roleName : $0.project } ?? ""
        let eng = state.map { s in
            [agentProvider(s), s.model ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
        } ?? ""
        let joined = [who, eng].filter { !$0.isEmpty }.joined(separator: " · ")
        return joined.isEmpty ? taskId : joined
    }

    /// 仅在存在真正需要用户注意的状态时渲染顶部告警/计划条；平时 0 占用
    @ViewBuilder
    private var alertStrips: some View {
        let showArchived = store.isArchived
        let showDangerMode = state?.approvalMode == "all-access"
        let showPlan = running && !(state?.plan.isEmpty ?? true)
        let collab = store.detail?.collaboration
        let showStale = state?.stale == true
        let showErr = store.error != nil
        if showArchived || showDangerMode || showPlan || collab != nil || showStale || showErr {
            VStack(alignment: .leading, spacing: 2) {
                if showArchived {
                    HStack(spacing: 8) {
                        Image(systemName: "archivebox").font(.system(size: 12)).foregroundStyle(OW.textDim)
                        Text(tr("这个会话已归档：对话保留，有新活动会自动回到工作中", "Archived session: history preserved, new activity restores it."))
                            .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(2)
                        Spacer(minLength: 4)
                        Button(tr("恢复", "Restore")) {
                            Haptics.tap()
                            Task { await store.toggleArchive() }
                        }
                        .font(.owLabelS.weight(.semibold))
                        .foregroundStyle(OW.accent)
                        .buttonStyle(.plain)
                        .disabled(store.archiving)
                    }
                    .padding(.horizontal, 14).padding(.vertical, 6)
                    .background(OW.surface2.opacity(0.85))
                }
                if showDangerMode {
                    Button {
                        Haptics.tap()
                        sheetTab = .task
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 11)).foregroundStyle(OW.danger)
                            Text(tr("当前为「全部放行」模式 · 点击调整", "Mode: Allow everything · Tap to change"))
                                .font(.owLabelS).foregroundStyle(OW.danger)
                            Spacer()
                        }
                        .padding(.horizontal, 14).padding(.vertical, 5)
                        .background(OW.danger.opacity(0.12))
                    }
                    .buttonStyle(.plain)
                }
                if showPlan, let plan = state?.plan {
                    PlanStrip(plan: plan)
                }
                if let collab {
                    CollaborationBarView(view: collab, currentTaskId: taskId, openTask: openTask)
                }
                if showStale {
                    StaleBanner(errorCode: state?.errorCode)
                }
                if let err = store.error {
                    ErrorBanner(message: err)
                }
            }
            .glassEffect(.regular, in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
            .padding(.horizontal, 8).padding(.top, 2)
        }
    }

    @ViewBuilder
    private var bottomDockOrComposer: some View {
        if let perm = dockPerm {
            VStack(alignment: .leading, spacing: 4) {
                if pendingList.count > 1 {
                    let curIdx = pendingList.firstIndex(where: { $0.requestId == perm.requestId }) ?? 0
                    HStack {
                        Text(tr("待处理请求 \(String(curIdx + 1)) / \(String(pendingList.count))", "Pending request \(String(curIdx + 1)) / \(String(pendingList.count))"))
                            .font(.owLabelS.weight(.semibold)).foregroundStyle(OW.warn)
                        Spacer()
                        Button(tr("下一条 ›", "Next ›")) {
                            Haptics.selection()
                            let nextIdx = (curIdx + 1) % pendingList.count
                            activePendingId = pendingList[nextIdx].requestId
                        }
                        .font(.owLabelS).buttonStyle(.borderless)
                    }
                    .padding(.horizontal, 16).padding(.top, 6)
                }
                ScrollView {
                    DecisionCardView(perm: perm, phase: store.phases[perm.requestId] ?? .idle) { choice, answer, remember in
                        Task { await store.decide(perm, choice: choice, answer: answer, remember: remember, approvalCenter: approvalCenter) }
                    }
                    .id(perm.decisionId ?? perm.requestId)
                }
                .frame(maxHeight: 340)
            }
            .padding(.bottom, 4)
            .glassEffect(.regular, in: RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous))
            .padding(.horizontal, 8).padding(.bottom, 4)
        } else {
            VStack(spacing: 0) {
                if state?.sessionProvider == "codex" {
                    HStack(spacing: 6) {
                        Button { showEngineSheet = true } label: {
                            Label(state?.quotaEngine?.pickerLabel ?? "Codex", systemImage: "cpu")
                                .font(.owLabelS).lineLimit(1)
                        }.buttonStyle(.borderless).frame(minWidth: 44, minHeight: 44)
                        CodexFastButton(client: client, engine: state?.quotaEngine)
                        Spacer(minLength: 0)
                    }.padding(.horizontal, 16)
                    CodexFastMessage(client: client)
                }
                QuotaButton(engine: state?.quotaEngine, snapshot: store.quota, timezone: store.timezone, verifiedSession: true)
                    .padding(.horizontal, 16)
                ComposerBar(
                    text: $input,
                    pendingImages: $pendingImages,
                    pickerItems: $pickerItems,
                    canSend: !store.sending && (state?.canInput ?? false),
                    busy: store.sending,
                    sendBlocked: client.codexFast.blocksSend(state?.sessionProvider),
                    running: running,
                    queued: state?.queued ?? [],
                    onCancelQueued: { q in Task { await store.cancelQueued(q) } },
                    controlHint: controlHint,
                    controlAction: controlAction,
                    commands: state?.backend == "claude" ? (state?.commands ?? []) : nil,
                    quote: quote, onCancelQuote: { quote = nil },
                    onSend: { Task { await send() } },
                    onInterrupt: { Task { await store.interrupt() } },
                    pendingUploads: pendingUploads,
                    uploadingCount: uploadingCount,
                    onRemoveUpload: { name in removeUpload(name) },
                    onPickFiles: { fileImporterPresented = true },
                    focused: $focused
                )
            }
        }
    }

    /// 干净的单流对话主体：扁平绝对 ID 列表 + 隔离流式打字机刷新，隐藏工具消息不触发跳屏
    private var chatBody: some View {
        let msgs = state?.messages ?? []
        let omitted = state?.omitted ?? 0
        let segs = store.segs
        let rows = store.streamRows
        let dockHandlingQuestion = running && pendingList.contains { $0.kind == "question" || $0.toolName == "AskUserQuestion" }
        let readOnlyAsk = !(state?.canInput ?? false) || dockHandlingQuestion
        let receiptHash = msgs.filter(isDeliveryReceiptMsg).reduce(0) { acc, m in
            acc &+ (m.receipt?.status.hashValue ?? 0) &+ (m.receipt?.phase?.hashValue ?? 0)
        }
        let followKey = TaskFollowKey(
            lastRowId: rows.last?.id ?? "",
            rowCount: rows.count,
            optimisticCount: store.optimisticSends.count,
            running: running,
            partialTick: running ? store.partial.followTick : 0,
            receiptHash: receiptHash
        )

        return ConversationScroll(
            followKey: followKey,
            focusId: store.focusId,
            scrollToBottomTrigger: store.scrollToBottomTrigger,
            restoreAnchor: store.restoreAnchor
        ) {
            if let origin = store.detail?.assistantThread, !origin.threadId.isEmpty, !origin.history.isEmpty {
                AssistantOriginHistory(origin: origin).id("origin-" + origin.threadId)
            }
            if omitted > 0 {
                Button { Task { await store.loadEarlier() } } label: {
                    Text(tr("加载更早的 \(String(omitted)) 条", "Load \(String(omitted)) earlier")).caption()
                }
                .buttonStyle(.borderless).frame(maxWidth: .infinity).padding(.vertical, 8)
            } else if state == nil {
                ProgressView().frame(maxWidth: .infinity).padding(40)
            } else if segs.isEmpty && store.optimisticSends.isEmpty && !running {
                EmptyHint(text: tr("这件事还没有对话", "No messages yet"))
            }

            ForEach(rows) { row in
                switch row {
                case .message(_, let localIdx, let segIdx):
                    if localIdx < msgs.count, segIdx < segs.count {
                        mainMsgRow(msgs[localIdx], localIdx: localIdx, msgs: msgs, seg: segs[segIdx], readOnlyAsk: readOnlyAsk)
                    }
                case .processEntry(let absStart, let segStart):
                    if let sum = store.summaries[segStart] {
                        ProcEntryRow(summary: sum, alert: store.alerts[segStart]) {
                            Haptics.selection()
                            sheetTurnStart = absStart
                            sheetTab = .process
                        }
                    }
                }
            }

            if running {
                let lastSeg = segs.last
                let lastProc = lastSeg?.process.last.flatMap { $0 < msgs.count ? msgs[$0] : nil }
                let nowText = liveNowDoing(plan: state?.plan ?? [], lastProcessMsg: lastProc)
                LiveEntryCard(
                    tools: lastSeg.map { $0.hasCallIds ? $0.toolCalls : $0.tools } ?? 0,
                    hasCallIds: lastSeg?.hasCallIds ?? false,
                    errors: lastSeg?.errors ?? 0,
                    waiting: !pendingList.isEmpty,
                    bgWaiting: bgWaiting(msgs, turn: state?.turn),
                    nowDoing: nowText,
                    partialBuffer: store.partial,
                    running: running
                ) {
                    Haptics.selection()
                    sheetTurnStart = nil
                    sheetTab = .process
                }
            }

            ForEach(store.optimisticSends) { opt in
                OptimisticUserRow(
                    opt: opt,
                    onRetry: {
                        Task { _ = await store.send(text: opt.text, images: [], fileNames: opt.fileNames, retryOptId: opt.id) }
                    },
                    onDiscard: {
                        withOWAnimation(.snappy) { store.optimisticSends.removeAll { $0.id == opt.id } }
                    }
                )
            }
            Spacer(minLength: 10)
        }
        .environment(\.quoteMessage, canReply ? beginQuote : nil)
        .conversationSharing {
            var lines = rows.compactMap { row -> ShareLine? in
                guard case .message(_, let index, _) = row, msgs.indices.contains(index) else { return nil }
                return ShareLine.message(msgs[index], index: index)
            }
            if running && !store.partial.displayed.isEmpty {
                lines.append(ShareLine(id: "partial", user: false, text: store.partial.displayed))
            }
            return lines
        }
        .background(OW.bg)
    }

    private var canReply: Bool {
        taskId == store.taskId && !store.sending && pendingList.isEmpty && state?.canInput == true
    }

    private func beginQuote(_ id: String, _ role: String, _ text: String) {
        guard canReply, let draft = QuoteDraft(scope: taskId, messageId: id, role: role, text: text) else { return }
        quote = draft
        focused = true
    }

    private func mainMsgRow(_ m: DevMsg, localIdx: Int, msgs: [DevMsg], seg: Segment, readOnlyAsk: Bool) -> some View {
        MainMsgRowView(
            msg: m,
            localIdx: localIdx,
            msgs: msgs,
            client: client,
            timezone: store.timezone,
            readOnlyAsk: readOnlyAsk,
            onSubmitAsk: submitAskAction(readOnly: readOnlyAsk),
            onRetryFailure: retryAction(for: seg, msgs: msgs)
        )
    }

    private func submitAskAction(readOnly: Bool) -> ((String) async -> Bool)? {
        guard !readOnly else { return nil }
        let s = store
        return { text in await s.sendAskAnswer(text) }
    }

    private func retryAction(for seg: Segment, msgs: [DevMsg]) -> (() -> Void)? {
        guard canReply, let user = seg.main.compactMap({ msgs.indices.contains($0) ? msgs[$0] : nil })
            .first(where: { $0.role == "user" }) else { return nil }
        let userAsk = user.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !userAsk.isEmpty else { return nil }
        return { Task { _ = await store.send(text: userAsk, images: [], quote: user.quote) } }
    }

    private var controlHint: String? {
        guard let s = state else { return nil }
        if s.operability == "read-only" { return tr("会话已归档（只读）", "Session archived (read-only)") }
        if s.control == "observing" { return tr("只旁观：输入权已释放", "Observing only: input released") }
        if s.control == "external" { return tr("输入权在桌面终端（由其他端驱动）", "Input is held by the desktop terminal (driven elsewhere)") }
        return nil
    }

    private var controlAction: (label: String, action: () -> Void)? {
        guard let s = state, s.control == "observing", s.operability != "read-only" else { return nil }
        return (tr("接管输入", "Take over input"), { Task { await store.setControl("take") } })
    }

    private func handlePickedFiles(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        let sc = uploadScope ?? UploadLimits.newDraftScope()
        uploadScope = sc
        uploadingCount += urls.count
        Task {
            for url in urls {
                let existingBytes = pendingUploads.reduce(Int64(0)) { $0 + $1.bytes }
                let uploaded = await store.uploadFile(scope: sc, url: url, existingCount: pendingUploads.count, existingTotalBytes: existingBytes)
                withOWAnimation(.snappy) {
                    if let uploaded {
                        pendingUploads.removeAll { $0.name == uploaded.name }
                        pendingUploads.append(uploaded)
                    }
                    uploadingCount = max(0, uploadingCount - 1)
                }
            }
        }
    }

    private func removeUpload(_ name: String) {
        guard let sc = uploadScope else { return }
        Task {
            if await store.removeUpload(scope: sc, name: name) {
                withOWAnimation(.snappy) { pendingUploads.removeAll { $0.name == name } }
            }
        }
    }

    private func send() async {
        guard !client.codexFast.blocksSend(state?.sessionProvider) else { return }
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let images = pendingImages
        let files = pendingUploads.map(\.name)
        let sc = files.isEmpty ? nil : uploadScope
        guard canReply, uploadingCount == 0, !text.isEmpty || !images.isEmpty || !files.isEmpty else { return }
        let sentQuote = quote != nil
        if let quote {
            guard quote.allowsReply(text, in: taskId) else { return }
            let cid = retry.key(text: text, images: images.map(\.id), uploadScope: sc, uploads: pendingUploads, engine: nil, quote: quote.quote)
            guard await store.send(text: text, images: images.map(\.payload), uploadScope: sc, fileNames: files, retryOptId: cid, quote: quote.quote) else { return }
            self.quote = nil
        }
        // 普通消息乐观清空输入框，引用等服务端确认后再清空。
        retry = AssistantDraftRetry()
        input = ""
        pendingImages = []
        pendingUploads = []
        uploadScope = nil
        if !sentQuote { _ = await store.send(text: text, images: images.map(\.payload), uploadScope: sc, fileNames: files) }
    }
}

// MARK: - 主流专用组件

private struct AssistantOriginHistory: View {
    let origin: AssistantThreadOrigin

    var body: some View {
        let count = origin.history.count
        DisclosureGroup {
            ForEach(Array(origin.history.enumerated()), id: \.offset) { _, message in
                VStack(alignment: .leading, spacing: 3) {
                    Text(message.role == "user" ? tr("我", "Me") : tr("主助手", "Assistant"))
                        .font(.owLabelS).foregroundStyle(OW.textDim)
                    Text(verbatim: message.text).font(.owBodyS).textSelection(.enabled)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 6)
            }
        } label: {
            Text(tr("派发前的对话（\(count) 条）", "Before dispatch (\(count))")).font(.owLabel)
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
    }
}

private struct MainMsgRowView: View {
    let msg: DevMsg
    let localIdx: Int
    let msgs: [DevMsg]
    let client: OwnwardClient
    let timezone: String?
    let readOnlyAsk: Bool
    let onSubmitAsk: ((String) async -> Bool)?
    let onRetryFailure: (() -> Void)?

    private var dividerText: String {
        if !msg.text.isEmpty { return msg.text }
        if msg.name == "fork" { return tr("已从原会话分叉", "Forked from previous session") }
        if msg.name == "compact" { return tr("系统自动压缩上下文", "System auto-compacted context") }
        return tr("已切换引擎，旧会话历史保留", "Engine switched, history preserved")
    }

    var body: some View {
        if msg.role == "tool", isAskToolMsg(msg) {
            askRow
        } else if msg.role == "system", isFailureSystemMsgSplit(msg) {
            FailureMessageCard(text: msg.text, onRetry: onRetryFailure)
        } else if msg.role == "system", msg.name == "handoff" || msg.name == "fork" || msg.name == "compact" {
            RoleNoticeDivider(text: dividerText)
        } else if msg.role == "system", msg.name == "warning" || msg.name == "role-dirty" {
            warningRow
        } else if msg.role == "system", msg.name == "role-report" {
            reportRow
        } else if msg.role == "system", msg.name == "delivery-receipt" {
            DeliveryReceiptCardView(receipt: msg.receipt, fallbackText: msg.text, ts: msg.ts, timezone: timezone)
        } else {
            DevMessageRow(msg: msg, client: client, index: localIdx)
        }
    }

    @ViewBuilder
    private var askRow: some View {
        if let card = msg.askUser, !card.questions.isEmpty {
            SessionAskCard(
                card: card,
                msgs: msgs,
                askIndex: localIdx,
                readOnly: readOnlyAsk,
                onSubmit: onSubmitAsk
            )
            .padding(.horizontal, 16).padding(.vertical, 6)
        } else {
            MarkdownText(text: msg.text)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m))
                .padding(.horizontal, 16).padding(.vertical, 6)
                .messageActions(msg.text)
        }
    }

    private var warningRow: some View {
        SelectableText(msg.text, style: .footnote, color: OW.warn, plain: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(OW.warn.opacity(0.12), in: RoundedRectangle(cornerRadius: OWRadius.s))
            .overlay(RoundedRectangle(cornerRadius: OWRadius.s).strokeBorder(OW.warn.opacity(0.35), lineWidth: 1))
            .padding(.horizontal, 16).padding(.vertical, 4)
            .messageActions(msg.text)
    }

    private var reportRow: some View {
        MarkdownText(text: msg.text)
            .messageActions(msg.text, line: .message(msg, index: localIdx))
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m))
            .overlay(RoundedRectangle(cornerRadius: OWRadius.m).strokeBorder(OW.outlineFaint, lineWidth: 1))
            .padding(.horizontal, 16).padding(.vertical, 6)
    }
}

/// 会话内交付 / 拍板回执卡（对齐 Web DeliveryReceiptCard 与 Android DeliveryReceiptCard）。
struct DeliveryReceiptCardView: View {
    let receipt: SessionReceipt?
    let fallbackText: String
    let ts: String
    let timezone: String?

    private var statusColor: Color {
        switch receipt?.status {
        case "running", "waiting_idle": return OW.accent
        case "shipped", "staged", "pr_opened", "pushed": return OW.success
        case "failed": return OW.danger
        default: return OW.textDim
        }
    }

    private var borderColor: Color {
        switch receipt?.status {
        case "running", "waiting_idle": return OW.accent.opacity(0.38)
        case "shipped", "staged", "pr_opened", "pushed": return OW.success.opacity(0.35)
        case "failed": return OW.danger.opacity(0.45)
        default: return OW.outlineFaint
        }
    }

    private var cardBg: Color {
        receipt?.status == "failed" ? OW.danger.opacity(0.08) : OW.surface2
    }

    private var statusLabel: String {
        guard let r = receipt else { return tr("交付回执", "Delivery receipt") }
        switch r.status {
        case "running": return tr("交付执行中", "Delivery in progress")
        case "waiting_idle": return tr("等待 Runner 空闲升级生产", "Waiting for Runner idle to upgrade prod")
        case "shipped": return tr("已上线生产", "Shipped to production")
        case "staged": return tr("已放预发布", "Staged on preview")
        case "pr_opened": return tr("已开 PR", "PR opened")
        case "pushed": return tr("已推送分支", "Branch pushed")
        case "skipped": return tr("已暂不发布", "Release skipped")
        case "shelved": return r.kind == "delivery" ? tr("已暂不交付", "Delivery shelved") : tr("已搁置", "Shelved")
        case "decided": return tr("已拍板", "Decided")
        case "failed": return tr("交付失败", "Delivery failed")
        default: return tr("交付回执", "Delivery receipt")
        }
    }

    private var localizedChoice: String {
        guard let r = receipt else { return "" }
        switch r.action {
        case "stage-ship": return tr("预发布并上线", "Stage & Ship")
        case "stage": return tr("仅放预发布", "Stage only")
        case "pr": return tr("提交并开 PR", "Commit & Open PR")
        case "push": return tr("仅推送分支", "Push branch only")
        case "skip": return r.status == "shelved" ? tr("暂不交付", "Skip delivery") : tr("暂不发布", "Skip release")
        default: return r.choiceLabel
        }
    }

    private var showChoice: Bool {
        guard let r = receipt, !localizedChoice.isEmpty else { return false }
        if r.status == "skipped" || (r.status == "shelved" && r.kind == "delivery") { return false }
        return true
    }

    private var viaLabel: String {
        switch receipt?.via {
        case "web": return "Web"
        case "mobile": return tr("手机", "Mobile")
        case "lark": return tr("飞书", "Lark")
        default: return ""
        }
    }

    private func formatStamp(_ iso: String) -> String {
        guard let d = TimeFormat.parse(iso) else { return "" }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeFormat.zone(timezone)
        f.dateFormat = "MM-dd HH:mm"
        return f.string(from: d)
    }

    private var whenLabel: String {
        let start = formatStamp(receipt?.actedAt.isEmpty == false ? receipt!.actedAt : ts)
        guard !start.isEmpty else { return "" }
        guard let endIso = receipt?.endedAt, !endIso.isEmpty else { return start }
        let end = formatStamp(endIso)
        if end.isEmpty || end == start { return start }
        if start.prefix(5) == end.prefix(5) {
            return "\(start) → \(end.dropFirst(6))"
        }
        return "\(start) → \(end)"
    }

    private func safeHTTPUrl(_ raw: String?) -> URL? {
        guard let raw, let url = URL(string: raw), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return nil }
        return url
    }

    private func prLinkText(_ raw: String) -> String {
        if let range = raw.range(of: #"/(?:pull|merge_requests)/(\d+)\b"#, options: .regularExpression) {
            let digits = raw[range].split(separator: "/").last.map(String.init) ?? ""
            if !digits.isEmpty { return "PR #\(digits)" }
        }
        return tr("打开 PR", "Open PR")
    }

    private var factItems: [String] {
        guard let r = receipt else { return [] }
        var out: [String] = []
        if r.kind == "signoff", !r.title.isEmpty { out.append(r.title) }
        if r.pushed == true {
            out.append(r.targetBranch == "master" ? tr("已推送 origin/master", "Pushed to origin/master") : tr("已推送远端", "Pushed to remote"))
        } else if r.pushed == false, r.targetBranch == "master" {
            out.append(tr("仅本地合入", "Merged locally only"))
        }
        if r.status == "shipped", r.deployed != false {
            out.append(tr("生产服务已升级", "Production service upgraded"))
        } else if r.status == "staged" {
            out.append(tr("未合入主干（仅预发布）", "Not merged to master (preview only)"))
        } else if r.status == "failed", r.targetBranch == "master", r.deployed == false {
            out.append(tr("尚未升级生产", "Production not upgraded yet"))
        } else if r.status == "skipped" || (r.status == "shelved" && r.kind == "delivery") {
            out.append(tr("分支与工作区保留", "Branch and worktree kept"))
        } else if r.status == "decided", r.kind == "delivery", let sum = r.summary, !sum.isEmpty {
            out.append(sum)
        }
        return out
    }

    @ViewBuilder
    private var statusGlyph: some View {
        switch receipt?.status {
        case "running", "waiting_idle":
            StatusDot(color: OW.accent)
        case "shipped", "staged", "pr_opened", "pushed", "decided":
            Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(statusColor)
        case "failed":
            Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(statusColor)
        default:
            Image(systemName: "minus.circle").font(.system(size: 12)).foregroundStyle(statusColor)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                HStack(spacing: 5) {
                    statusGlyph
                    Text(statusLabel)
                        .font(.owBodyS.weight(.semibold))
                        .foregroundStyle(statusColor)
                }
                if showChoice {
                    Text("·").font(.owBodyS).foregroundStyle(OW.textDim)
                    Text(tr("点选「\(localizedChoice)」", "Selected \"\(localizedChoice)\""))
                        .font(.owBodyS.weight(.medium))
                        .foregroundStyle(OW.text)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                let right = [viaLabel, whenLabel].filter { !$0.isEmpty }.joined(separator: " · ")
                if !right.isEmpty {
                    Text(right)
                        .font(.owMonoS)
                        .foregroundStyle(OW.textDim)
                        .lineLimit(1)
                }
            }

            if let r = receipt {
                let branchFlow: String = {
                    if let b = r.branch, !b.isEmpty, let tb = r.targetBranch, !tb.isEmpty, tb != b { return "\(b) → \(tb)" }
                    return r.branch ?? r.targetBranch ?? ""
                }()
                let prUrl = safeHTTPUrl(r.prUrl)
                let previewUrl = safeHTTPUrl(r.previewUrl)

                if !branchFlow.isEmpty || (r.commitSha?.isEmpty == false) {
                    HStack(spacing: 6) {
                        if !branchFlow.isEmpty {
                            Text(branchFlow)
                                .font(.owMonoS)
                                .foregroundStyle(OW.text)
                                .padding(.horizontal, 6).padding(.vertical, 2)
                                .background(OW.surface3, in: RoundedRectangle(cornerRadius: OWRadius.xs))
                                .lineLimit(1)
                        }
                        if let sha = r.commitSha, !sha.isEmpty {
                            Text(sha)
                                .font(.owMonoS)
                                .foregroundStyle(OW.text)
                                .padding(.horizontal, 6).padding(.vertical, 2)
                                .background(OW.surface3, in: RoundedRectangle(cornerRadius: OWRadius.xs))
                        }
                    }
                }

                if !factItems.isEmpty || prUrl != nil || previewUrl != nil {
                    HStack(spacing: 8) {
                        if !factItems.isEmpty {
                            Text(factItems.joined(separator: " · "))
                                .font(.owBodyS)
                                .foregroundStyle(OW.textDim)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if let prUrl {
                            Link("\(prLinkText(prUrl.absoluteString)) ↗", destination: prUrl)
                                .font(.owBodyS.weight(.medium))
                                .foregroundStyle(OW.accent)
                        }
                        if let previewUrl {
                            Link(tr("打开预发布 ↗", "Open preview ↗"), destination: previewUrl)
                                .font(.owBodyS.weight(.medium))
                                .foregroundStyle(OW.accent)
                        }
                    }
                }

                if r.isActive, let phase = r.phase, !phase.isEmpty {
                    Text(phase)
                        .font(.owBodyS)
                        .foregroundStyle(OW.textDim)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if r.status == "failed", (r.failureStage?.isEmpty == false || r.errorSummary?.isEmpty == false) {
                    VStack(alignment: .leading, spacing: 3) {
                        if let stage = r.failureStage, !stage.isEmpty {
                            Text(tr("失败阶段：\(stage)", "Failed stage: \(stage)"))
                                .font(.owLabelS.weight(.semibold))
                                .foregroundStyle(OW.danger)
                        }
                        if let err = r.errorSummary, !err.isEmpty {
                            Text(err)
                                .font(.owBodyS)
                                .foregroundStyle(OW.danger)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10).padding(.vertical, 7)
                    .background(OW.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: OWRadius.s))
                }

                if r.status == "shelved", let reason = r.reason, !reason.isEmpty {
                    Text(tr("理由：\(reason)", "Reason: \(reason)"))
                        .font(.owBodyS)
                        .foregroundStyle(OW.textDim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else if !fallbackText.isEmpty {
                SelectableText(fallbackText, style: .footnote, color: OW.textDim, plain: true)
                    .font(.owBodyS)
                    .foregroundStyle(OW.textDim)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(cardBg, in: RoundedRectangle(cornerRadius: OWRadius.m))
        .overlay(RoundedRectangle(cornerRadius: OWRadius.m).strokeBorder(borderColor, lineWidth: 1))
        .padding(.horizontal, 16).padding(.vertical, 5)
        .messageActions(fallbackText)
    }
}

private struct ProcEntryRow: View {
    let summary: SegmentSummary
    var alert: TurnAlert? = nil
    let onTap: () -> Void

    var body: some View {
        let countPart: String = {
            if summary.tools > 0 {
                return summary.hasCallIds
                    ? tr("\(String(summary.toolCalls)) 次调用", "\(String(summary.toolCalls)) calls")
                    : tr("工具记录 \(String(summary.tools)) 条", "\(String(summary.tools)) tool logs")
            }
            return summary.thinking > 0 ? tr("思考 \(String(summary.thinking)) 次", "\(String(summary.thinking)) thoughts") : ""
        }()
        let editPart: String = summary.edits > 0
            ? (summary.editsProven
                ? tr("改 \(String(summary.edits)) 个文件", "\(String(summary.edits)) files")
                : tr("涉及 \(String(summary.edits)) 个文件", "\(String(summary.edits)) files touched"))
            : ""
        let parts: [String] = [countPart, editPart, durationText(ms: summary.durationMs)].filter { !$0.isEmpty }
        let label = parts.isEmpty ? tr("过程 \(String(summary.processCount)) 条", "\(String(summary.processCount)) events") : parts.joined(separator: " · ")
        let ver = formatVerifySummary(summary.verifications)
        let borderColor: Color = alert?.tone == "bad" ? OW.danger.opacity(0.35) : (alert?.tone == "warn" ? OW.warn.opacity(0.35) : OW.outlineFaint)

        Button(action: onTap) {
            HStack(spacing: 8) {
                Text(label).font(.owMonoS).foregroundStyle(OW.textDim).lineLimit(1)
                Spacer(minLength: 4)
                if let ver {
                    Text(ver.text)
                        .font(.owLabelS.weight(.medium))
                        .foregroundStyle(ver.tone == "ok" ? OW.success : (ver.tone == "bad" ? OW.danger : OW.textDim))
                        .lineLimit(1)
                }
                if summary.errors > 0 {
                    Text(tr("⚠ \(String(summary.errors)) 出错", "⚠ \(String(summary.errors)) errors"))
                        .font(.owLabelS.weight(.semibold)).foregroundStyle(OW.danger)
                }
                Text(tr("过程 ›", "Process ›")).font(.owLabelS.weight(.medium)).foregroundStyle(OW.accent)
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(OW.surface2.opacity(0.75), in: RoundedRectangle(cornerRadius: OWRadius.s, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: OWRadius.s, style: .continuous).strokeBorder(borderColor, lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 16).padding(.vertical, 4)
    }
}

private struct LiveEntryCard: View {
    let tools: Int
    var hasCallIds: Bool = false
    let errors: Int
    let waiting: Bool
    let bgWaiting: Bool
    let nowDoing: String
    let partialBuffer: TypewriterBuffer
    let running: Bool
    let onOpenProcess: () -> Void

    var body: some View {
        let countText = tools > 0
            ? (hasCallIds ? tr("第 \(String(tools)) 次调用", "Call \(String(tools))") : tr("工具记录 \(String(tools)) 条", "\(String(tools)) tool logs"))
            : ""
        let head = [
            countText,
            waiting ? tr("已暂停，等你处理", "Paused, waiting for you")
                : (bgWaiting ? tr("等后台任务汇报", "Waiting for background task") : tr("进行中", "Working")),
            nowDoing,
        ].filter { !$0.isEmpty }.joined(separator: " · ")

        VStack(alignment: .leading, spacing: 8) {
            Button(action: onOpenProcess) {
                HStack(spacing: 8) {
                    if waiting { StatusDot(color: OW.warn) } else { ThinkingDots() }
                    Text(head).font(.owLabelS).foregroundStyle(OW.text).lineLimit(1)
                    Spacer(minLength: 4)
                    if errors > 0 {
                        Text("⚠ \(String(errors))").font(.owLabelS.weight(.semibold)).foregroundStyle(OW.danger)
                    }
                    Text(tr("过程 ›", "Process ›")).font(.owLabelS).foregroundStyle(OW.accent)
                }
                .padding(.horizontal, 12).padding(.vertical, 9)
                .background(waiting ? OW.warn.opacity(0.12) : OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous).strokeBorder(waiting ? OW.warn.opacity(0.35) : OW.outlineFaint, lineWidth: 1))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            LivePartialMarkdown(buffer: partialBuffer, running: running)
        }
        .padding(.horizontal, 16).padding(.vertical, 6)
    }
}

/// 隔离 TypewriterBuffer.displayed 的 60fps 观察边界：流式吐字只重绘本行，不触发整页 TaskDetailView 重算
private struct LivePartialMarkdown: View {
    let buffer: TypewriterBuffer
    let running: Bool

    var body: some View {
        let partial = buffer.displayed
        if !partial.isEmpty {
            StreamingMarkdown(text: partial, showCursor: running)
                .messageActions(partial, line: ShareLine(id: "partial", user: false, text: partial))
        }
    }
}

private struct OptimisticUserRow: View {
    let opt: OptimisticSend
    let onRetry: () -> Void
    let onDiscard: () -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            HStack {
                Spacer(minLength: 56)
                VStack(alignment: .leading, spacing: 4) {
                    if !opt.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        SelectableText(opt.text, plain: true).messageActions(opt.text)
                    }
                    let extras: [String] = [
                        opt.imageCount > 0 ? tr("\(String(opt.imageCount)) 张图片", "\(String(opt.imageCount)) photo(s)") : "",
                        opt.fileNames.isEmpty ? "" : opt.fileNames.joined(separator: ", "),
                    ].filter { !$0.isEmpty }
                    if !extras.isEmpty {
                        Text(extras.joined(separator: " · ")).font(.owLabelS).foregroundStyle(OW.textDim)
                    }
                }
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(OW.userBubble.opacity(opt.failedError != nil ? 0.9 : 0.72), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(opt.failedError != nil ? OW.danger : Color.clear, lineWidth: 1))
            }
            if let err = opt.failedError {
                HStack(spacing: 10) {
                    Text(err).font(.owLabelS).foregroundStyle(OW.danger).lineLimit(1)
                    Button(tr("重试", "Retry"), action: onRetry).font(.owLabelS).buttonStyle(.borderless)
                    Button(tr("取消", "Dismiss"), action: onDiscard).font(.owLabelS).foregroundStyle(OW.textDim).buttonStyle(.borderless)
                }
            } else {
                Text(tr("发送中…", "Sending…")).font(.owLabelS).foregroundStyle(OW.textDim).padding(.trailing, 4)
            }
        }
        .padding(.trailing, 16).padding(.vertical, 6)
    }
}

private struct FailureMessageCard: View {
    let text: String
    let onRetry: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            SelectableText(text, style: .footnote, color: OW.danger, plain: true)
            if let onRetry {
                Button(tr("重试这一轮", "Retry this turn"), action: onRetry)
                    .font(.owLabelS).buttonStyle(.bordered)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(OW.danger.opacity(0.12), in: RoundedRectangle(cornerRadius: OWRadius.m))
        .overlay(RoundedRectangle(cornerRadius: OWRadius.m).strokeBorder(OW.danger.opacity(0.4), lineWidth: 1))
        .padding(.horizontal, 16).padding(.vertical, 6)
        .messageActions(text)
    }
}

// MARK: - 纯逻辑辅助（保留供 HandoffTests / EngineTupleSheet 复用）

func agentProvider(_ state: AgentState) -> String {
    if let providerId = state.providerId, !providerId.isEmpty { return providerId }
    return state.backend.isEmpty ? "claude" : state.backend
}

func sessionIdentityLabel(_ state: AgentState) -> String {
    let m = state.model?.isEmpty == false ? state.model! : tr("默认模型", "default model")
    if let e = state.effort, !e.isEmpty {
        return "\(agentProvider(state)) · \(m) · \(e)"
    }
    return "\(agentProvider(state)) · \(m)"
}

func usageLabel(_ usage: ProviderUsage?, now: Date = Date(), prefix: String = tr("额度 ", "Quota ")) -> String? {
    guard let windows = usage?.windows, !windows.isEmpty, windows.allSatisfy({ (0...100).contains($0.percent ?? -1) }) else { return nil }
    return prefix + windows.map { w in
        let eta = usageEta(w.resetsAt, now: now)
        return "\(w.quotaLabel) \(w.quotaPercent)" + (eta.isEmpty ? "" : "(\(eta))")
    }.joined(separator: " · ")
}

func usageEta(_ iso: String?, now: Date = Date()) -> String {
    guard let iso, let at = parseISODate(iso) else { return "" }
    let mins = Int((at.timeIntervalSince(now) / 60).rounded())
    guard mins > 0 else { return "" }
    let d = mins / 1440, h = (mins % 1440) / 60, m = mins % 60
    if d > 0 { return "\(d)d" + (h > 0 ? "\(h)h" : "") }
    if h > 0 { return "\(h)h" + (m > 0 ? "\(m)m" : "") }
    return "\(m)m"
}

func usageSeverity(_ usage: ProviderUsage?) -> Int {
    let worst = usage?.windows.compactMap(\.percent).max() ?? 0
    return worst >= 90 ? 2 : worst >= 70 ? 1 : 0
}

func usageColor(_ severity: Int) -> Color { severity >= 2 ? OW.danger : severity == 1 ? OW.warn : OW.textDim }

func parseISODate(_ s: String) -> Date? {
    let withFraction = ISO8601DateFormatter(); withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = withFraction.date(from: s) { return d }
    let plain = ISO8601DateFormatter(); plain.formatOptions = [.withInternetDateTime]
    return plain.date(from: s)
}

func lineageRows(_ entry: SessionLineageEntry) -> [(label: String, cmd: String?)] {
    entry.previousRefs.map { (tr("已被 /new 换掉", "Replaced by /new"), $0.resume?.cmd) }
        + [(entry.current ? tr("当前", "Current") : tr("已接力", "Handed off") + (entry.reason.map { ": \($0)" } ?? ""), entry.resume?.cmd)]
}

func sessionConfigIsNoop(currentProvider: String, currentModel: String, currentEffort: String,
                         provider: String, model: String, effort: String) -> Bool {
    currentProvider == provider && currentModel == model && currentEffort == effort
}

func needsUnknownHandoffConfirmation(_ error: Error) -> Bool {
    (error as? ApiError)?.errorCode == "SESSION_HANDOFF_UNKNOWN_CONFIRM_REQUIRED"
}

func handoffBlockReason(_ s: AgentState) -> String? {
    if s.control != "ownward" { return tr("仅 ownward 持有输入权时可切换", "Only possible while ownward holds input") }
    if s.turn == "running" { return tr("当前轮次运行中，请等待结束或先中断", "A turn is running; wait for it or interrupt first") }
    if !s.pending.isEmpty { return tr("有待处理的审批，请先确认", "There are pending approvals; answer them first") }
    if !s.queued.isEmpty { return tr("有排队消息，请先等待发送或撤回", "There are queued messages; wait for them to send or withdraw them") }
    if s.operability == "read-only" { return tr("会话已归档，不能切换", "The session is archived and can't switch") }
    return nil
}
