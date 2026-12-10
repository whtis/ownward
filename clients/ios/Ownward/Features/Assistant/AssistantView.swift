// 主助手页（方案 B 掌柜案头 · 移动端卡片流，对应 web/src/assistant/AssistantView.tsx）：
// 取消底部常驻聊天输入框，页顶置「掌柜迎宾头牌」（阿柴徽章 + 今日状态台筛选 + ＋ 新开事卡按钮）；
// 按钮触发首格内联开卡框；下方按「待拍板 > 异常 > 进行中 > 未读新结论」置顶与最近活跃倒序排列事卡，
// 已收口委托折入可展开分组；点任意卡片展开看完整多轮记录，点「接着说」在卡内原地展开回复框。
import SwiftUI
import PhotosUI
import UniformTypeIdentifiers

private let pickTargetNew = "__new__"

private struct AssistantDraftAttachments {
    var images: [PendingImage] = []
    var uploadScope: String? = nil
    var uploads: [AssistantUpload] = []
    var uploadingCount: Int = 0

    var hasAny: Bool { !images.isEmpty || !uploads.isEmpty }
    var totalUploadBytes: Int64 { uploads.reduce(0) { $0 + $1.bytes } }
}

enum FileReadOutcome: Sendable {
    case ok(name: String, data: Data)
    case fail(String)
}

func readFileForUpload(url: URL, existingTotalBytes: Int64) async -> FileReadOutcome {
    await Task.detached(priority: .userInitiated) {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        let name = url.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "upload" : url.lastPathComponent
        if let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize {
            if Int64(size) > UploadLimits.maxBytes {
                return .fail(tr("「\(name)」超过 25MB 上限", "\"\(name)\" exceeds the 25MB limit"))
            }
            if existingTotalBytes + Int64(size) > UploadLimits.maxTotalBytes {
                return .fail(tr("附件合计不能超过 100MB", "Total attachments cannot exceed 100MB"))
            }
        }
        guard let data = try? Data(contentsOf: url) else {
            return .fail(tr("无法读取「\(name)」", "Couldn't read \"\(name)\""))
        }
        if data.isEmpty {
            return .fail(tr("「\(name)」是空文件", "\"\(name)\" is empty"))
        }
        if Int64(data.count) > UploadLimits.maxBytes {
            return .fail(tr("「\(name)」超过 25MB 上限", "\"\(name)\" exceeds the 25MB limit"))
        }
        if existingTotalBytes + Int64(data.count) > UploadLimits.maxTotalBytes {
            return .fail(tr("附件合计不能超过 100MB", "Total attachments cannot exceed 100MB"))
        }
        return .ok(name: name, data: data)
    }.value
}

@MainActor @Observable
final class AssistantStore {
    let client: OwnwardClient
    var state: AssistantState?
    var work: [WorkItem] = []
    var archivedSessions: [String: Int64] = [:]
    var topics: [TopicView] = []
    var assistantName: String = "Ownward"
    var error: String?
    var notice: String?
    var actionToast: ActionToast?
    var sending = false
    var controlBusy = false
    var stoppingCommandId: String? = nil
    /// ask_user 卡：每张卡本地选了什么（没动过 = 推荐项）、正在提交的、已提交还没轮询到 answer 的
    var askPicks: [String: [String: [String]]] = [:]
    var askSending: Set<String> = []
    var askSent: Set<String> = []
    /// 「提交」按卡 id 记住 clientMutationId：没回包再点一次复用，成功才删（跨页面进出也留着，web answerIds 同口径）
    static var answerIds: [String: String] = [:]

    init(client: OwnwardClient) { self.client = client }

    func picks(for card: AssistantAskUser) -> [String: [String]] { askPicks[card.id] ?? askInitialPicks(card) }

    func togglePick(_ card: AssistantAskUser, _ q: AskUserQuestion, _ label: String) {
        var p = picks(for: card)
        p[q.id] = askToggle(q, p[q.id] ?? [], label)
        askPicks[card.id] = p
    }

    func answer(_ card: AssistantAskUser) async {
        let p = picks(for: card)
        guard card.answer == nil, !askSending.contains(card.id), !askSent.contains(card.id), askComplete(card, p) else { return }
        askSending.insert(card.id)
        defer { askSending.remove(card.id) }
        let list = askPickList(card, p)
        let cid = Self.answerIds[card.id] ?? mutationId()
        Self.answerIds[card.id] = cid
        do {
            let r = try await client.assistantSend(text: askAnswerText(card, list), clientMutationId: cid, answers: (askId: card.id, picks: list))
            if !r.ok { throw ApiError(code: 200, message: r.msg.isEmpty ? tr("没发出去", "Not sent") : r.msg) }
            Self.answerIds[card.id] = nil
            askSent.insert(card.id)
            notice = askAlreadyAnswered(r.msg) ? tr("这张卡已经答过了", "This card was already answered") : tr("已提交", "Submitted")
            Haptics.success()
        } catch { notice = error.userMessage; Haptics.error() }
        await refresh()
    }

    func refresh() async {
        async let assistantTask: Result<AssistantState, Error> = {
            do { return .success(try await client.assistant()) }
            catch { return .failure(error) }
        }()
        async let workTask = try? client.workItems()
        async let archivedTask = try? client.archivedSessions()
        async let topicsTask = try? client.topics()
        async let stateTask = try? client.state()

        let (assistantRes, workRes, archivedRes, topicsRes, stateRes) = await (assistantTask, workTask, archivedTask, topicsTask, stateTask)
        switch assistantRes {
        case .success(let next):
            if next != state { state = next }
            if let sid = stoppingCommandId, !visibleTurnControls(next).contains(where: { $0.active?.commandId == sid }) {
                stoppingCommandId = nil
            }
            error = nil
        case .failure(let err):
            self.error = err.userMessage
        }
        if let w = workRes, w.items != work { work = w.items }
        if let arch = archivedRes, arch.ok, arch.archived != archivedSessions { archivedSessions = arch.archived }
        if let tp = topicsRes, tp.topics != topics { topics = tp.topics }
        if let snap = stateRes,
           let name = snap.assistantName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !name.isEmpty,
           name != assistantName {
            assistantName = name
        }
    }

    /// 正在安排、有实时轮次控制、或有角色在答（了解情况在跑）时 1.5s，平时 10s（和 web / Android 一致）
    var pollInterval: Duration {
        let busy = !(state?.busy.isEmpty ?? true)
            || !visibleTurnControls(state).isEmpty
            || (state?.activity.contains { $0.state == "running" } ?? false)
            || topics.contains { $0.status == "open" || $0.status == "verifying" }
        return busy ? .milliseconds(1500) : .seconds(10)
    }

    func controlTurn(action: String, target: String, confirm: String? = nil) async {
        guard !controlBusy else { return }
        controlBusy = true
        defer { controlBusy = false }
        do {
            let r = try await client.assistantControl(action: action, target: target, confirm: confirm)
            if r.ok && action == "stop" { stoppingCommandId = target }
            notice = r.msg.isEmpty ? (r.ok ? tr("已处理", "Done") : tr("没办成", "Failed")) : r.msg
            if r.ok { Haptics.success() } else { Haptics.error() }
        } catch {
            notice = error.userMessage
            Haptics.error()
        }
        await refresh()
    }

    func send(_ text: String, cid: String, resendOf: String? = nil, threadId: String? = nil, engine: ActiveEngineSpec? = nil, images: [OutImage] = [], uploadScope: String? = nil) async -> Bool {
        sending = true
        defer { sending = false }
        do {
            let r = try await client.assistantSend(text: text, clientMutationId: cid, resendOf: resendOf, threadId: threadId, engine: engine, images: images, uploadScope: uploadScope)
            if !r.ok { throw ApiError(code: 200, message: r.msg.isEmpty ? tr("没发出去", "Not sent") : r.msg) }
            Haptics.success()
            await refresh()
            return true
        } catch { notice = error.userMessage; Haptics.error(); return false }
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

    func choose(askId: String, roleId: String) async {
        do {
            let r = try await client.assistantChoose(askId: askId, roleId: roleId)
            notice = r.msg.isEmpty ? tr("已派出", "Dispatched") : r.msg
            Haptics.success()
        } catch { notice = error.userMessage; Haptics.error() }
        await refresh()
    }

    /// 按 id 重发：原文由服务端从线程里取
    func resend(_ m: AssistantMsg) async {
        _ = await send(m.text, cid: mutationId(), resendOf: m.id)
        if notice == nil { notice = tr("已重发", "Resent") }
    }

    func archive(threadId: String, title: String = "", archived: Bool, unreadIds: [String] = []) async {
        if archived && !unreadIds.isEmpty {
            _ = try? await client.workItemsSeen(ids: unreadIds)
        }
        do {
            let r = try await client.assistantArchive(threadId: threadId, archived: archived)
            if !r.ok {
                notice = r.msg.isEmpty ? tr("操作失败", "Action failed") : r.msg
                Haptics.error()
            } else {
                Haptics.success()
                let label = String((title.isEmpty ? threadId : title).prefix(16))
                if archived {
                    actionToast = ActionToast(
                        message: tr("已归档「\(label)」", "Archived “\(label)”"),
                        actionLabel: tr("撤销", "Undo")
                    ) { [weak self] in
                        Task { await self?.archive(threadId: threadId, title: title, archived: false) }
                    }
                } else {
                    notice = tr("已恢复到工作中", "Restored to working")
                }
            }
        } catch {
            notice = error.userMessage
            Haptics.error()
        }
        await refresh()
    }

    func markRoleCardSeen(_ it: WorkItem) async {
        do {
            _ = try await client.workItemsSeen(ids: [it.id])
            Haptics.success()
        } catch {
            notice = error.userMessage
            Haptics.error()
        }
        await refresh()
    }

    func archiveRoleCard(_ it: WorkItem) async {
        let targetId = mobileArchiveTargetId(it)
        let label = String(workHeadline(it).prefix(16))
        do {
            let r = try await client.archiveSessions(ids: [targetId], restore: false)
            if !r.ok {
                notice = r.msg.isEmpty ? tr("没归档成", "Archive failed") : r.msg
                Haptics.error()
            } else {
                Haptics.success()
                actionToast = ActionToast(
                    message: tr("已归档「\(label)」", "Archived “\(label)”"),
                    actionLabel: tr("撤销", "Undo")
                ) { [weak self] in
                    Task {
                        _ = try? await self?.client.archiveSessions(ids: [targetId], restore: true)
                        await self?.refresh()
                    }
                }
            }
        } catch {
            notice = error.userMessage
            Haptics.error()
        }
        await refresh()
    }
}

struct AssistantView: View {
    let client: OwnwardClient
    var focusKey: String = ""
    var isRootTab: Bool = false
    let openItem: (String) -> Void
    var openDispatch: () -> Void = {}
    var openNew: (() -> Void)? = nil

    @State private var store: AssistantStore
    @AppStorage("ownward.v4DeskScope") private var deskScopeRaw: String = DeskScope.all.rawValue
    @State private var filter: AssistantFilter = .all
    @State private var showNewCard = false
    @State private var showSettled = false
    @State private var newText = ""
    @State private var newCid = mutationId()
    @State private var continuingKey: String? = nil
    @State private var replyText = ""
    @State private var replyCid = mutationId()
    @State private var expandedKeys: [String: Bool] = [:]
    @State private var roleExpandedKeys: [String: Bool] = [:]
    /// 停留期间锁定卡片顺序与每张卡的初始展开态，避免后台轮询/标已读把正在读的卡原地踢走或自动折起
    @State private var lockedActiveOrder: [String] = []
    @State private var lockedSettledOrder: [String] = []
    @State private var orderFilter: AssistantFilter = .all
    @State private var seededExpanded: [String: Bool] = [:]
    @State private var scrolledToFocus = false
    @State private var newEngine: ActiveEngineSpec?
    @State private var replyEngines: [String: ActiveEngineSpec] = [:]
    @State private var newAttachments = AssistantDraftAttachments()
    @State private var replyAttachments: [String: AssistantDraftAttachments] = [:]
    @State private var fileImporterPresented = false
    @State private var fileImporterTarget: String? = nil
    @FocusState private var newFocused: Bool
    @FocusState private var replyFocused: Bool

    private var deskScope: DeskScope { DeskScope(rawValue: deskScopeRaw) ?? .all }

    init(client: OwnwardClient, focusKey: String = "", isRootTab: Bool = false, openItem: @escaping (String) -> Void, openDispatch: @escaping () -> Void = {}, openNew: (() -> Void)? = nil) {
        self.client = client; self.focusKey = focusKey; self.isRootTab = isRootTab; self.openItem = openItem; self.openDispatch = openDispatch; self.openNew = openNew
        _store = State(initialValue: AssistantStore(client: client))
    }

    private func draft(for target: String) -> AssistantDraftAttachments {
        target == pickTargetNew ? newAttachments : (replyAttachments[target] ?? AssistantDraftAttachments())
    }

    private func updateDraft(_ target: String, _ mutate: (inout AssistantDraftAttachments) -> Void) {
        if target == pickTargetNew {
            mutate(&newAttachments)
        } else {
            var next = replyAttachments[target] ?? AssistantDraftAttachments()
            mutate(&next)
            if !next.hasAny && next.uploadingCount == 0 && next.uploadScope == nil {
                replyAttachments.removeValue(forKey: target)
            } else {
                replyAttachments[target] = next
            }
        }
    }

    private func handlePickedImages(_ target: String, items: [PhotosPickerItem]) {
        guard !items.isEmpty else { return }
        Task {
            let room = max(0, ImageEncoder.maxImages - draft(for: target).images.count)
            guard room > 0 else {
                store.notice = tr("一条消息最多 \(String(ImageEncoder.maxImages)) 张图", "Up to \(String(ImageEncoder.maxImages)) images per message")
                Haptics.error()
                return
            }
            let chosen = Array(items.prefix(room))
            let (loaded, failed) = await PendingImage.load(chosen)
            if !loaded.isEmpty {
                withOWAnimation(.snappy) {
                    updateDraft(target) { d in
                        d.images = Array((d.images + loaded).prefix(ImageEncoder.maxImages))
                    }
                }
            }
            if items.count > room {
                store.notice = tr("最多附带 \(String(ImageEncoder.maxImages)) 张图，已取前 \(String(room)) 张", "Up to \(String(ImageEncoder.maxImages)) images; kept the first \(String(room))")
            } else if failed > 0 {
                store.notice = tr("有 \(String(failed)) 张图片读取或压缩失败（单张上限 5MB）", "\(String(failed)) image(s) couldn't be encoded (5MB max each)")
                Haptics.error()
            }
        }
    }

    private func handlePickedFiles(_ target: String, urls: [URL]) {
        guard !urls.isEmpty else { return }
        let scope = draft(for: target).uploadScope ?? UploadLimits.newDraftScope()
        updateDraft(target) { d in
            d.uploadScope = scope
            d.uploadingCount += urls.count
        }
        Task {
            for url in urls {
                let cur = draft(for: target)
                let uploaded = await store.uploadFile(scope: scope, url: url, existingCount: cur.uploads.count, existingTotalBytes: cur.totalUploadBytes)
                withOWAnimation(.snappy) {
                    updateDraft(target) { d in
                        if let uploaded {
                            d.uploadScope = scope
                            d.uploads.removeAll { $0.name == uploaded.name }
                            d.uploads.append(uploaded)
                        }
                        d.uploadingCount = max(0, d.uploadingCount - 1)
                    }
                }
            }
        }
    }

    private func removeDraftImage(_ target: String, id: UUID) {
        withOWAnimation(.snappy) {
            updateDraft(target) { d in d.images.removeAll { $0.id == id } }
        }
    }

    private func removeDraftUpload(_ target: String, name: String) {
        guard let scope = draft(for: target).uploadScope else { return }
        Task {
            if await store.removeUpload(scope: scope, name: name) {
                withOWAnimation(.snappy) {
                    updateDraft(target) { d in d.uploads.removeAll { $0.name == name } }
                }
            }
        }
    }

    var body: some View {
        let st = store.state
        let threads = asThreads(st)
        let lookup = taskLookup(from: store.work)
        let consults = activityByThread(st)
        let asking = runningRoles(st)
        let unreadTaskMap: [String: String] = Dictionary(
            store.work.filter { canQuickMarkSeen($0) }.flatMap { it -> [(String, String)] in
                var pairs = [(it.id, it.id)]
                if !it.links.sessionId.isEmpty { pairs.append((it.links.sessionId, it.id)) }
                return pairs
            },
            uniquingKeysWith: { a, _ in a }
        )
        let unreadKeys = Set(unreadTaskMap.keys)
        let asCounts = st.map { asHeroCounts(threads, $0, task: lookup, unreadTaskIds: unreadKeys) } ?? AssistantHeroCounts(all: 0, ask: 0, run: 0, newCount: 0)
        let directRoleItems = directRoleWorkItems(work: store.work, threads: threads, archivedSessions: store.archivedSessions)
        let filteredRoleItems = deskScope == .all ? filteredDirectRoleItems(directRoleItems, filter: filter) : []
        let counts: AssistantHeroCounts = deskScope == .all
            ? AssistantHeroCounts(
                all: asCounts.all + directRoleItems.count,
                ask: asCounts.ask + directRoleItems.filter(roleCardIsPending).count,
                run: asCounts.run + directRoleItems.filter(roleCardIsRunning).count,
                newCount: asCounts.newCount + directRoleItems.filter(roleCardIsUnread).count
            )
            : asCounts
        let shown = st.map { asFilteredThreads(threads, $0, filter: filter, task: lookup, unreadTaskIds: unreadKeys) } ?? []
        let freshBento = st.map { splitBentoThreads(shown, $0, task: lookup, unreadTaskIds: unreadKeys) } ?? AssistantBentoGroups(active: [], settled: [])
        let activeLock = orderFilter == filter ? lockedActiveOrder : []
        let settledLock = orderFilter == filter ? lockedSettledOrder : []
        let stabilized = stabilizeBentoOrder(freshBento, prevActiveOrder: activeLock, prevSettledOrder: settledLock)
        let bento = AssistantBentoGroups(active: stabilized.active, settled: stabilized.settled)
        let allWorkingScopeCount = bento.active.count + directRoleItems.count
        let hasAnyDeskCards = !threads.isEmpty || (deskScope == .all && !directRoleItems.isEmpty)
        let hasAnyFilteredCards = !shown.isEmpty || !filteredRoleItems.isEmpty
        let controls = visibleTurnControls(st)
        let hasTurnControl = !controls.isEmpty
        let orderDrifted = filter == .all && stabilized.orderDrifted
        let orderSyncKey = "\(filter.rawValue)|\(freshBento.active.map(\.key).joined(separator: ","))|\(freshBento.settled.map(\.key).joined(separator: ","))"
        let focusInSettled = !focusKey.isEmpty && bento.settled.contains { $0.key == focusKey }
        let continuingInSettled = continuingKey.map { ck in bento.settled.contains { $0.key == ck } } ?? false
        let settledVisible = filter != .all || showSettled || focusInSettled || continuingInSettled
        let showNewEditor = showNewCard || (st != nil && !hasAnyDeskCards)
        let scopeBinding = Binding<DeskScope>(
            get: { deskScope },
            set: { deskScopeRaw = $0.rawValue }
        )

        func defaultExpanded(_ g: AssistantThread) -> Bool {
            if (consults.byThread[g.key] ?? []).contains(where: { $0.state == "running" }) { return true }
            guard let st else { return false }
            let k = asThreadState(g, st, task: lookup).key
            return k == .ask || k == .bad || k == .warn
        }

        func isExpanded(_ g: AssistantThread) -> Bool {
            if g.key == focusKey || g.key == continuingKey { return true }
            if let manual = expandedKeys[g.key] { return manual }
            if let seeded = seededExpanded[g.key] { return seeded }
            return defaultExpanded(g)
        }

        func syncOrderAndSeeds() {
            if orderFilter != filter {
                orderFilter = filter
            }
            if lockedActiveOrder != stabilized.activeOrder {
                lockedActiveOrder = stabilized.activeOrder
            }
            if lockedSettledOrder != stabilized.settledOrder {
                lockedSettledOrder = stabilized.settledOrder
            }
            for g in threads where seededExpanded[g.key] == nil {
                seededExpanded[g.key] = defaultExpanded(g)
            }
        }

        func resetCardOrder() {
            lockedActiveOrder = []
            lockedSettledOrder = []
            orderFilter = filter
        }

        func unreadBoardIds(for g: AssistantThread) -> [String] {
            var seen = Set<String>(), out: [String] = []
            for tid in threadTaskIds(g) {
                if let bid = unreadTaskMap[tid], seen.insert(bid).inserted { out.append(bid) }
            }
            return out
        }

        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    ShopkeeperHeroCard(
                        name: store.assistantName,
                        simpleMode: st?.mode == "simple",
                        counts: counts,
                        hasThreads: hasAnyDeskCards,
                        allWorkingCount: allWorkingScopeCount,
                        mainChatCount: bento.active.count,
                        orderDrifted: orderDrifted,
                        deskScope: scopeBinding,
                        filter: $filter,
                        onReorder: {
                            Haptics.selection()
                            withOWAnimation(.snappy) { resetCardOrder() }
                        },
                        onNewCard: {
                            Haptics.tap()
                            continuingKey = nil
                            withOWAnimation(.snappy) { showNewCard = true }
                            Task { @MainActor in
                                try? await Task.sleep(for: .milliseconds(80))
                                newFocused = true
                            }
                        }
                    )
                    .id("top")

                    if let brk = st?.breaker {
                        AssistantBreakerBanner(incident: brk)
                    }

                    if let st, hasTurnControl {
                        ForEach(Array(controls.enumerated()), id: \.offset) { _, ctrl in
                            AssistantTurnControlsCard(
                                state: st,
                                control: ctrl,
                                busy: store.controlBusy,
                                stoppingCommandId: store.stoppingCommandId,
                                onStop: { cid in Task { await store.controlTurn(action: "stop", target: cid) } },
                                onWithdraw: { qid in Task { await store.controlTurn(action: "withdraw", target: qid) } },
                                onResolve: { cid in Task { await store.controlTurn(action: "resolve", target: cid, confirm: "MARK_UNKNOWN_OUTCOME") } }
                            )
                        }
                    }

                    if showNewEditor {
                        InlineNewCardComposer(
                            assistantName: store.assistantName,
                            enginePicker: DraftEnginePicker(client: client, selection: $newEngine),
                            text: $newText,
                            attachments: newAttachments,
                            busy: store.sending,
                            canCollapse: hasAnyDeskCards,
                            focused: $newFocused,
                            onAddImages: { items in handlePickedImages(pickTargetNew, items: items) },
                            onPickFiles: {
                                fileImporterTarget = pickTargetNew
                                fileImporterPresented = true
                            },
                            onRemoveImage: { id in removeDraftImage(pickTargetNew, id: id) },
                            onRemoveUpload: { name in removeDraftUpload(pickTargetNew, name: name) },
                            onClose: {
                                withOWAnimation(.snappy) { showNewCard = false }
                                newFocused = false
                            },
                            onSend: {
                                let t = newText.trimmingCharacters(in: .whitespacesAndNewlines)
                                let att = newAttachments
                                guard !t.isEmpty, att.uploadingCount == 0 else { return }
                                Task {
                                    if await store.send(
                                        t,
                                        cid: newCid,
                                        engine: newEngine,
                                        images: att.images.map(\.payload),
                                        uploadScope: att.uploads.isEmpty ? nil : att.uploadScope
                                    ) {
                                        newEngine = nil
                                        newText = ""
                                        newAttachments = AssistantDraftAttachments()
                                        newCid = mutationId()
                                        withOWAnimation(.snappy) {
                                            showNewCard = false
                                            filter = .all
                                        }
                                        newFocused = false
                                    }
                                }
                            }
                        )
                    }

                    ErrorBanner(message: st == nil ? store.error.map { tr("主对话暂时无法载入：", "Main chat couldn't load: ") + $0 } : store.error.map { tr("刷新失败，下面是上一次拿到的内容：", "Refresh failed. Showing the last loaded content: ") + $0 })

                    if !asking.isEmpty {
                        HStack(spacing: 8) {
                            ThinkingDots()
                            Text(tr("正在问 \(joinNames(asking))…", "Asking \(joinNames(asking))…"))
                                .font(.owLabelS).foregroundStyle(OW.textDim)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 14).padding(.vertical, 8)
                        .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                        .padding(.horizontal, 12)
                    }

                    if st == nil && store.error == nil {
                        HStack(spacing: 8) { ProgressView(); Text(tr("正在载入…", "Loading…")).caption() }
                            .padding(.horizontal, 16)
                    } else if let st, !hasAnyDeskCards {
                        Text(st.breaker != nil
                            ? (st.breaker?.status == "paused"
                                ? tr("后台 AI 恢复前暂无法派发新任务，请先处理上方提示的暂停原因。", "New tasks can't be dispatched while background AI is paused. Resolve the pause reason above first.")
                                : tr("后台 AI 暂时不可用，恢复后即可继续由主对话派发任务。", "Background AI is temporarily unavailable and will recover shortly."))
                            : tr("无需预先配置复杂角色：直接告诉主对话你要做什么，支持附带图片和文件；它会交给合适的角色，拿不准找谁才问你。", "No upfront role setup needed: tell Main chat what you need, with images or files attached. It delegates to the right role and only asks when unsure."))
                            .caption().padding(.horizontal, 16)
                        let _ = st
                    } else if let st, !hasAnyFilteredCards {
                        Text(tr("这一类现在没有", "Nothing in this category right now"))
                            .caption().padding(.horizontal, 16)
                        let _ = st
                    }

                    if let st {
                        let threadDispatchedIds: [String: Set<String>] = Dictionary(uniqueKeysWithValues: threads.map { g in
                            (g.key, Set(g.items.compactMap { $0.dispatch?.taskId }.filter { !$0.isEmpty }))
                        })
                        let matchedTopicIds = Set(threads.flatMap { g in
                            let ids = threadDispatchedIds[g.key] ?? []
                            return store.topics.filter { ids.contains($0.masterTaskId) }.map(\.id)
                        })
                        let orphanTopics = store.topics.filter { $0.status != "done" && !matchedTopicIds.contains($0.id) }

                        if !st.busy.isEmpty && !hasTurnControl && st.breaker == nil {
                            HStack(spacing: 10) {
                                ThinkingDots()
                                Text(tr("正在安排 · 看看交给谁", "Arranging · deciding who takes it")).caption()
                            }
                            .padding(.horizontal, 16)
                        }

                        ForEach(bento.active) { g in
                            let ids = threadDispatchedIds[g.key] ?? []
                            let blockTopics = store.topics.filter { ids.contains($0.masterTaskId) }
                            AssistantCardShell(
                                client: client,
                                g: g, st: st, state: asThreadState(g, st, task: lookup),
                                work: store.work,
                                expanded: isExpanded(g),
                                focused: g.key == focusKey || g.key == continuingKey,
                                continuing: g.key == continuingKey,
                                unreadIds: unreadBoardIds(for: g),
                                consults: consults.byThread[g.key] ?? [],
                                topics: blockTopics,
                                store: store,
                                enginePicker: DraftEnginePicker(client: client, selection: $replyEngines[g.key]),
                                replyText: $replyText,
                                replyAttachments: replyAttachments[g.key] ?? AssistantDraftAttachments(),
                                replyFocused: $replyFocused,
                                onAddReplyImages: { items in handlePickedImages(g.key, items: items) },
                                onPickReplyFiles: {
                                    fileImporterTarget = g.key
                                    fileImporterPresented = true
                                },
                                onRemoveReplyImage: { id in removeDraftImage(g.key, id: id) },
                                onRemoveReplyUpload: { name in removeDraftUpload(g.key, name: name) },
                                onToggleExpand: { pinOpen in
                                    let cur = isExpanded(g)
                                    let next = pinOpen ? true : !cur
                                    withOWAnimation(.snappy) {
                                        expandedKeys[g.key] = next
                                        if !next && continuingKey == g.key { continuingKey = nil }
                                    }
                                },
                                onStartContinue: {
                                    Haptics.tap()
                                    showNewCard = false
                                    withOWAnimation(.snappy) {
                                        expandedKeys[g.key] = true
                                        continuingKey = g.key
                                    }
                                    Task { @MainActor in
                                        try? await Task.sleep(for: .milliseconds(80))
                                        replyFocused = true
                                    }
                                },
                                onCancelContinue: {
                                    withOWAnimation(.snappy) { continuingKey = nil }
                                    replyFocused = false
                                },
                                onSendReply: {
                                    let t = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
                                    let att = replyAttachments[g.key] ?? AssistantDraftAttachments()
                                    guard (!t.isEmpty || att.hasAny), att.uploadingCount == 0 else { return }
                                    Task {
                                        if await store.send(
                                            t,
                                            cid: replyCid,
                                            threadId: g.key,
                                            engine: replyEngines[g.key],
                                            images: att.images.map(\.payload),
                                            uploadScope: att.uploads.isEmpty ? nil : att.uploadScope
                                        ) {
                                            replyEngines[g.key] = nil
                                            replyAttachments.removeValue(forKey: g.key)
                                            replyText = ""
                                            replyCid = mutationId()
                                            withOWAnimation(.snappy) {
                                                expandedKeys[g.key] = true
                                                continuingKey = nil
                                                filter = .all
                                            }
                                            replyFocused = false
                                        }
                                    }
                                },
                                onArchive: { archived in
                                    if archived {
                                        withOWAnimation(.snappy) {
                                            expandedKeys[g.key] = false
                                            if continuingKey == g.key { continuingKey = nil }
                                        }
                                    }
                                    let ids = archived ? unreadBoardIds(for: g) : []
                                    Task { await store.archive(threadId: g.key, title: threadBriefTitle(g), archived: archived, unreadIds: ids) }
                                },
                                openItem: { id in
                                    openItem(id)
                                },
                                openDispatch: openDispatch,
                                choose: { a, r in Task { await store.choose(askId: a, roleId: r) } },
                                resend: { m in Task { await store.resend(m) } }
                            )
                            .id(g.key)
                        }

                        if !filteredRoleItems.isEmpty {
                            ForEach(filteredRoleItems) { item in
                                let isExp = roleExpandedKeys[item.id] ?? roleCardIsPending(item)
                                DirectRoleWorkCard(
                                    item: item,
                                    expanded: isExp,
                                    onToggleExpand: {
                                        Haptics.tap()
                                        withOWAnimation(.snappy) { roleExpandedKeys[item.id] = !isExp }
                                    },
                                    onOpen: {
                                        Haptics.tap()
                                        openItem(item.id)
                                    },
                                    onMarkSeen: {
                                        Haptics.tap()
                                        Task { await store.markRoleCardSeen(item) }
                                    },
                                    onArchive: {
                                        Haptics.tap()
                                        Task { await store.archiveRoleCard(item) }
                                    }
                                )
                            }
                        }

                        if bento.active.isEmpty && filteredRoleItems.isEmpty && !bento.settled.isEmpty && filter == .all {
                            Text(tr("主对话已清空，需要时点「新开事卡」或展开下方已归档记录", "Main chat is clear — tap New card or expand archived cards below"))
                                .caption()
                                .padding(.horizontal, 16).padding(.vertical, 10)
                        }

                        if !bento.settled.isEmpty && filter == .all {
                            Button {
                                Haptics.tap()
                                withOWAnimation(.snappy) { showSettled.toggle() }
                            } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 11, weight: .semibold))
                                        .rotationEffect(.degrees(settledVisible ? 90 : 0))
                                    Text(tr("已归档事卡（\(String(bento.settled.count))）", "Archived cards (\(String(bento.settled.count)))"))
                                        .font(.owLabelS)
                                    Rectangle().fill(OW.outlineFaint).frame(height: 1)
                                }
                                .foregroundStyle(OW.textDim)
                                .padding(.horizontal, 16).padding(.vertical, 6)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }

                        if settledVisible {
                            ForEach(bento.settled) { g in
                                let ids = threadDispatchedIds[g.key] ?? []
                                let blockTopics = store.topics.filter { ids.contains($0.masterTaskId) }
                                AssistantCardShell(
                                    client: client,
                                    g: g, st: st, state: asThreadState(g, st, task: lookup),
                                    work: store.work,
                                    expanded: isExpanded(g),
                                    focused: g.key == focusKey || g.key == continuingKey,
                                    continuing: g.key == continuingKey,
                                    unreadIds: unreadBoardIds(for: g),
                                    consults: consults.byThread[g.key] ?? [],
                                    topics: blockTopics,
                                    store: store,
                                    enginePicker: DraftEnginePicker(client: client, selection: $replyEngines[g.key]),
                                    replyText: $replyText,
                                    replyAttachments: replyAttachments[g.key] ?? AssistantDraftAttachments(),
                                    replyFocused: $replyFocused,
                                    onAddReplyImages: { items in handlePickedImages(g.key, items: items) },
                                    onPickReplyFiles: {
                                        fileImporterTarget = g.key
                                        fileImporterPresented = true
                                    },
                                    onRemoveReplyImage: { id in removeDraftImage(g.key, id: id) },
                                    onRemoveReplyUpload: { name in removeDraftUpload(g.key, name: name) },
                                    onToggleExpand: { pinOpen in
                                        let cur = isExpanded(g)
                                        let next = pinOpen ? true : !cur
                                        withOWAnimation(.snappy) {
                                            expandedKeys[g.key] = next
                                            if !next && continuingKey == g.key { continuingKey = nil }
                                        }
                                    },
                                    onStartContinue: {
                                        Haptics.tap()
                                        showNewCard = false
                                        withOWAnimation(.snappy) {
                                            expandedKeys[g.key] = true
                                            continuingKey = g.key
                                        }
                                        Task { @MainActor in
                                            try? await Task.sleep(for: .milliseconds(80))
                                            replyFocused = true
                                        }
                                    },
                                    onCancelContinue: {
                                        withOWAnimation(.snappy) { continuingKey = nil }
                                        replyFocused = false
                                    },
                                    onSendReply: {
                                        let t = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
                                        let att = replyAttachments[g.key] ?? AssistantDraftAttachments()
                                        guard (!t.isEmpty || att.hasAny), att.uploadingCount == 0 else { return }
                                        Task {
                                            if await store.send(
                                                t,
                                                cid: replyCid,
                                                threadId: g.key,
                                                engine: replyEngines[g.key],
                                                images: att.images.map(\.payload),
                                                uploadScope: att.uploads.isEmpty ? nil : att.uploadScope
                                            ) {
                                                replyEngines[g.key] = nil
                                                replyAttachments.removeValue(forKey: g.key)
                                                replyText = ""
                                                replyCid = mutationId()
                                                withOWAnimation(.snappy) {
                                                    expandedKeys[g.key] = true
                                                    continuingKey = nil
                                                    filter = .all
                                                }
                                                replyFocused = false
                                            }
                                        }
                                    },
                                    onArchive: { archived in
                                        Task { await store.archive(threadId: g.key, title: threadBriefTitle(g), archived: archived) }
                                    },
                                    openItem: openItem,
                                    openDispatch: openDispatch,
                                    choose: { a, r in Task { await store.choose(askId: a, roleId: r) } },
                                    resend: { m in Task { await store.resend(m) } }
                                )
                                .id(g.key)
                            }
                        }

                        if !consults.other.isEmpty {
                            ConsultCard(list: consults.other, other: true).padding(.horizontal, 12)
                        }
                        if !orphanTopics.isEmpty {
                            ForEach(orphanTopics) { tp in
                                TopicCardView(topic: tp, work: store.work, openItem: openItem).padding(.horizontal, 12)
                            }
                        }
                    }
                    Spacer(minLength: 20)
                }
                .padding(.vertical, 10)
            }
            .scrollDismissesKeyboard(.interactively)
            .onAppear { syncOrderAndSeeds() }
            .onChange(of: orderSyncKey) { syncOrderAndSeeds() }
            .onChange(of: filter) { resetCardOrder() }
            .onChange(of: threads.count) {
                if !focusKey.isEmpty, !scrolledToFocus, threads.contains(where: { $0.key == focusKey }) {
                    scrolledToFocus = true
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(150))
                        withOWAnimation(.snappy) { proxy.scrollTo(focusKey, anchor: .top) }
                    }
                }
            }
        }
        .background(OW.bg)
        .toast($store.notice)
        .actionToast($store.actionToast)
        .fileImporter(
            isPresented: $fileImporterPresented,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            guard let target = fileImporterTarget else { return }
            fileImporterTarget = nil
            switch result {
            case .success(let urls):
                handlePickedFiles(target, urls: urls)
            case .failure(let err):
                store.notice = err.userMessage
                Haptics.error()
            }
        }
        .toolbar(isRootTab ? .visible : .hidden, for: .tabBar)
        .navigationTitle(isRootTab ? store.assistantName : "Ownward").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let openNew {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { Haptics.tap(); openNew() } label: { Image(systemName: "plus") }
                        .accessibilityLabel(tr("新建", "New"))
                }
            }
        }
        .refreshable {
            resetCardOrder()
            await store.refresh()
        }
        .poll(id: "assistant") { await store.refresh(); return store.pollInterval }
    }
}

/// 主对话头牌与「全部工作中 | 仅主对话」双视图切换 +「新开事卡」入口
private struct ShopkeeperHeroCard: View {
    let name: String
    let simpleMode: Bool
    let counts: AssistantHeroCounts
    let hasThreads: Bool
    let allWorkingCount: Int
    let mainChatCount: Int
    var orderDrifted: Bool = false
    @Binding var deskScope: DeskScope
    @Binding var filter: AssistantFilter
    var onReorder: () -> Void = {}
    let onNewCard: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 12) {
                ZStack(alignment: .topTrailing) {
                    Image("ShibaAvatar")
                        .resizable()
                        .scaledToFill()
                        .frame(width: 44, height: 44)
                        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(OW.outline, lineWidth: 1))
                    if counts.ask > 0 {
                        Text(String(counts.ask))
                            .font(.system(size: 10, weight: .bold, design: .monospaced))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 5).padding(.vertical, 1)
                            .background(OW.warn, in: Capsule())
                            .offset(x: 5, y: -5)
                    }
                }
                .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(tr("\(name) 主对话", "\(name) Main chat")).font(.owTitleS).foregroundStyle(OW.text).lineLimit(1)
                        if simpleMode { SimpleModeChip() }
                    }
                    Text(deskScope == .all ? tr("全部工作中总览", "All working") : tr("仅主对话事卡", "Main chat only"))
                        .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                }
                Spacer(minLength: 4)
            }

            HStack(spacing: 6) {
                scopePill(
                    title: tr("全部工作中 (\(String(allWorkingCount)))", "All working (\(String(allWorkingCount)))"),
                    active: deskScope == .all
                ) {
                    Haptics.selection()
                    withOWAnimation(.snappy) { deskScope = .all }
                }
                scopePill(
                    title: tr("仅主对话 (\(String(mainChatCount)))", "Main chat (\(String(mainChatCount)))"),
                    active: deskScope == .assistant
                ) {
                    Haptics.selection()
                    withOWAnimation(.snappy) { deskScope = .assistant }
                }
                Spacer(minLength: 0)
            }

            if hasThreads {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        HeroStatPill(label: tr("\(String(counts.ask)) 件待处理", "\(String(counts.ask)) pending"), tone: counts.ask > 0 ? OW.warn : OW.textDim, active: filter == .ask, disabled: counts.ask == 0 && filter != .ask) {
                            Haptics.selection()
                            withOWAnimation(.snappy) { filter = filter == .ask ? .all : .ask }
                        }
                        HeroStatPill(label: tr("\(String(counts.run)) 件进行中", "\(String(counts.run)) running"), tone: counts.run > 0 ? OW.success : OW.textDim, active: filter == .run, disabled: counts.run == 0 && filter != .run) {
                            Haptics.selection()
                            withOWAnimation(.snappy) { filter = filter == .run ? .all : .run }
                        }
                        HeroStatPill(label: tr("\(String(counts.newCount)) 件未读新结论", "\(String(counts.newCount)) unread"), tone: counts.newCount > 0 ? OW.accent : OW.textDim, active: filter == .new, disabled: counts.newCount == 0 && filter != .new) {
                            Haptics.selection()
                            withOWAnimation(.snappy) { filter = filter == .new ? .all : .new }
                        }
                        if filter != .all {
                            Button(tr("看全部", "Show all")) {
                                Haptics.selection()
                                withOWAnimation(.snappy) { filter = .all }
                            }
                            .font(.owLabelS).buttonStyle(.borderless).padding(.horizontal, 4)
                        }
                        if orderDrifted {
                            Button(tr("按状态重排", "Sort by status")) {
                                onReorder()
                            }
                            .font(.owLabelS).foregroundStyle(OW.accent).buttonStyle(.borderless).padding(.horizontal, 4)
                        }
                    }
                }
            }

            Button(action: onNewCard) {
                HStack(spacing: 6) {
                    Image(systemName: "plus").font(.system(size: 13, weight: .bold))
                    Text(tr("新开事卡", "New card")).font(.owLabel)
                }
                .foregroundStyle(OW.bg)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 9)
                .background(OW.text, in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
            }
            .buttonStyle(.plain)
        }
        .padding(14)
        .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous).strokeBorder(OW.outlineFaint, lineWidth: 1))
        .padding(.horizontal, 12)
    }

    private func scopePill(title: String, active: Bool, tap: @escaping () -> Void) -> some View {
        Button(action: tap) {
            Text(title)
                .font(.owLabelS.weight(active ? .semibold : .regular))
                .foregroundStyle(active ? OW.accent : OW.textDim)
                .padding(.horizontal, 10).padding(.vertical, 5)
                .background(active ? OW.accent.opacity(0.14) : OW.surface2, in: Capsule())
        }
        .buttonStyle(.plain)
    }
}

/// 主对话实时轮次控制卡（对应 web/src/assistant/TurnControls.tsx）：活跃进度 + 1s 计时 + 可展开步骤轨迹 + 停止 / 撤回 / 结束卡死等待
private struct AssistantTurnControlsCard: View {
    let state: AssistantState
    let control: AssistantTurnControl
    let busy: Bool
    let stoppingCommandId: String?
    let onStop: (String) -> Void
    let onWithdraw: (String) -> Void
    let onResolve: (String) -> Void
    @State private var stepsOpen = false
    @State private var confirmStalledId: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let active = control.active {
                let stopping = stoppingCommandId == active.commandId
                let head = activeTurnHeadline(active, stopping: stopping)
                TimelineView(.periodic(from: .now, by: 1.0)) { context in
                    let nowMs = context.date.timeIntervalSince1970 * 1000
                    let meta = activeTurnMeta(active, nowMs: nowMs)
                    let metaParts = [meta.elapsed, meta.steps, meta.heartbeat].filter { !$0.isEmpty }
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(alignment: .center, spacing: 8) {
                            StatusDot(color: active.waiting ? OW.warn : OW.success, size: 7)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(head.title).font(.owLabel).foregroundStyle(OW.text).lineLimit(1)
                                    if let d = head.detail, !d.isEmpty {
                                        Text(d).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                                    }
                                }
                                if !metaParts.isEmpty || !meta.errors.isEmpty || !meta.context.isEmpty {
                                    HStack(spacing: 4) {
                                        Text(metaParts.joined(separator: " · "))
                                            .font(.owLabelS)
                                            .foregroundStyle(meta.heartbeatQuiet ? OW.warn : OW.textDim)
                                            .lineLimit(1)
                                        if !meta.errors.isEmpty {
                                            Text("· " + meta.errors).font(.owLabelS).foregroundStyle(OW.danger)
                                        }
                                    }
                                    if !meta.context.isEmpty {
                                        Text(meta.context).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                                    }
                                }
                            }
                            Spacer(minLength: 4)
                            Button {
                                Haptics.action()
                                onStop(active.commandId)
                            } label: {
                                Text(tr("停止本轮", "Stop turn"))
                                    .font(.owLabelS.weight(.semibold))
                                    .foregroundStyle(OW.danger)
                                    .padding(.horizontal, 9).padding(.vertical, 5)
                                    .background(OW.danger.opacity(0.12), in: RoundedRectangle(cornerRadius: OWRadius.s, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .disabled(busy || stopping)
                        }

                        if let partial = active.partial?.trimmingCharacters(in: .whitespacesAndNewlines), !partial.isEmpty {
                            Text(partial)
                                .font(.owBodyS)
                                .foregroundStyle(OW.text)
                                .lineLimit(4)
                                .padding(8)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(OW.bg, in: RoundedRectangle(cornerRadius: OWRadius.s, style: .continuous))
                        }

                        if !active.recentSteps.isEmpty {
                            let stepTotal = active.stepCount ?? active.recentSteps.count
                            Button {
                                Haptics.selection()
                                withOWAnimation(.snappy) { stepsOpen.toggle() }
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 10, weight: .semibold))
                                        .rotationEffect(.degrees(stepsOpen ? 90 : 0))
                                    Text(stepsOpen ? tr("收起过程", "Hide steps") : tr("查看本轮过程（\(String(stepTotal)) 步）", "Show steps (\(String(stepTotal)))"))
                                        .font(.owLabelS)
                                    if !stepsOpen && !meta.errors.isEmpty {
                                        Text("· " + meta.errors).font(.owLabelS).foregroundStyle(OW.danger)
                                    }
                                    Spacer()
                                }
                                .foregroundStyle(OW.textDim)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            if stepsOpen {
                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(Array(active.recentSteps.enumerated()), id: \.offset) { _, step in
                                        HStack(spacing: 6) {
                                            Text(stepRowVerb(step))
                                                .font(.owLabelS.weight(.medium))
                                                .foregroundStyle(step.error == true ? OW.danger : OW.text)
                                            Text(step.detail?.isEmpty == false ? step.detail! : step.tool)
                                                .font(.owLabelS)
                                                .foregroundStyle(OW.textDim)
                                                .lineLimit(1)
                                            Spacer(minLength: 4)
                                            if step.error == true {
                                                Text(tr("出错", "Error")).font(.owLabelS).foregroundStyle(OW.danger)
                                            }
                                        }
                                    }
                                }
                                .padding(.top, 2)
                            }
                        }
                    }
                    .padding(12)
                    .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous).strokeBorder((active.waiting ? OW.warn : OW.success).opacity(0.45), lineWidth: 1))
                }
            }

            ForEach(control.queued) { q in
                let preview = state.messages.first(where: { $0.id == q.messageId })?.text.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(tr("消息排队中", "Message queued")).font(.owLabel).foregroundStyle(OW.text)
                        if !preview.isEmpty {
                            Text(String(preview.prefix(80))).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    Button(tr("撤回排队消息", "Withdraw")) {
                        Haptics.tap()
                        onWithdraw(q.queueId)
                    }
                    .font(.owLabelS)
                    .buttonStyle(.bordered)
                    .disabled(busy)
                }
                .padding(10)
                .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous).strokeBorder(OW.outlineFaint, lineWidth: 1))
            }

            if let stalled = control.stalled {
                let confirming = confirmStalledId == stalled.commandId
                VStack(alignment: .leading, spacing: 6) {
                    Text(tr("有一轮卡在等待结果", "A turn is stalled waiting for a result"))
                        .font(.owLabel).foregroundStyle(OW.warn)
                    if confirming {
                        Text(tr("结束等待会保留会话记录，但这轮可能执行过。请先核对结果再重发。", "Ending the wait keeps history, though the turn may have run. Check results before resending."))
                            .font(.owLabelS).foregroundStyle(OW.textDim)
                    }
                    HStack(spacing: 8) {
                        Spacer()
                        if confirming {
                            Button(tr("取消", "Cancel")) { confirmStalledId = nil }
                                .font(.owLabelS).buttonStyle(.borderless).disabled(busy)
                            Button(tr("确认结束等待", "Confirm end wait")) {
                                Haptics.action()
                                confirmStalledId = nil
                                onResolve(stalled.commandId)
                            }
                            .font(.owLabelS).buttonStyle(.borderedProminent).disabled(busy)
                        } else {
                            Button(tr("结束等待", "End wait")) {
                                Haptics.tap()
                                confirmStalledId = stalled.commandId
                            }
                            .font(.owLabelS).buttonStyle(.bordered).disabled(busy)
                        }
                    }
                }
                .padding(10)
                .background(OW.warn.opacity(0.08), in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous).strokeBorder(OW.warn.opacity(0.4), lineWidth: 1))
            }
        }
        .padding(.horizontal, 12)
    }
}

/// 方案 B+ 「全部工作中」视图中的直派角色会话卡片（对应 web WorkBentoCard）
private struct DirectRoleWorkCard: View {
    let item: WorkItem
    let expanded: Bool
    let onToggleExpand: () -> Void
    let onOpen: () -> Void
    let onMarkSeen: () -> Void
    let onArchive: () -> Void

    var body: some View {
        let st = dispatchCardStatus(item)
        let tone: Color = switch st.tone { case "run": OW.success; case "wait": OW.warn; case "bad": OW.danger; default: OW.textDim }
        let unread = roleCardIsUnread(item)
        let archivable = canArchiveMobileItem(item)
        let title = workHeadline(item)
        let roleLabel = item.who.roleName.isEmpty ? (item.who.project.isEmpty ? tr("角色会话", "Role session") : item.who.project) : item.who.roleName
        let color = Color(hexString: itemColor(item))

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                StatusDot(color: tone)
                Text(st.text).font(.owLabelS).foregroundStyle(tone)
                if unread {
                    Text(tr("新结论", "New")).font(.owLabelS).foregroundStyle(OW.accent)
                        .padding(.horizontal, 6).padding(.vertical, 1)
                        .background(OW.accent.opacity(0.12), in: Capsule())
                }
                Spacer(minLength: 4)
                if item.lastAt > 0 {
                    Text(TimeFormat.ago(epochMs: item.lastAt)).font(.owLabelS).foregroundStyle(OW.textDim)
                }
            }

            Button(action: onToggleExpand) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).font(.owBodyM.weight(.semibold)).foregroundStyle(OW.text).lineLimit(expanded ? 4 : 2)
                    if !item.conclusion.isEmpty {
                        Text(item.conclusion).font(.owBodyS).foregroundStyle(OW.textDim).lineLimit(expanded ? 12 : 2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            HStack(spacing: 6) {
                Text(tr("角色直派", "Direct"))
                    .font(.owLabelS).foregroundStyle(OW.textDim)
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .background(OW.surface2, in: Capsule())
                HStack(spacing: 4) {
                    Circle().fill(color).frame(width: 6, height: 6)
                    Text(roleLabel).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                }
                .padding(.horizontal, 7).padding(.vertical, 2)
                .background(OW.surface2, in: Capsule())
                Spacer(minLength: 4)
            }

            HStack(spacing: 12) {
                Button(expanded ? tr("收起", "Collapse") : tr("展开详情", "Expand"), action: onToggleExpand)
                    .font(.owLabelS).buttonStyle(.borderless)
                Button(tr("进入会话 ›", "Open session ›"), action: onOpen)
                    .font(.owLabelS).foregroundStyle(OW.accent).buttonStyle(.borderless)
                Spacer()
                if unread {
                    Button(tr("标为已读", "Mark read"), action: onMarkSeen)
                        .font(.owLabelS).buttonStyle(.borderless)
                }
                if archivable {
                    Button(action: onArchive) {
                        Label(tr("归档", "Archive"), systemImage: "archivebox")
                            .font(.owLabelS).foregroundStyle(OW.textDim)
                    }
                    .buttonStyle(.borderless)
                }
            }
        }
        .padding(12)
        .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous).strokeBorder(st.tone == "wait" ? OW.warn.opacity(0.55) : (st.tone == "bad" ? OW.danger.opacity(0.5) : OW.outlineFaint), lineWidth: 1))
        .padding(.horizontal, 12)
    }
}

private struct HeroStatPill: View {
    let label: String
    let tone: Color
    let active: Bool
    let disabled: Bool
    let tap: () -> Void

    var body: some View {
        Button(action: tap) {
            Text(label)
                .font(.owLabelS)
                .foregroundStyle(active ? OW.bg : tone)
                .padding(.horizontal, 9).padding(.vertical, 4)
                .background(active ? OW.text : OW.surface2, in: Capsule())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.55 : 1)
    }
}

/// 待发送图片与文件附件预览条（主会话新卡与卡内追问共用）
private struct AssistantDraftAttachmentsStrip: View {
    let attachments: AssistantDraftAttachments
    let onRemoveImage: (UUID) -> Void
    let onRemoveUpload: (String) -> Void
    @State private var viewer: ImageViewerRequest?

    var body: some View {
        if attachments.hasAny || attachments.uploadingCount > 0 {
            VStack(alignment: .leading, spacing: 6) {
                if !attachments.images.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(Array(attachments.images.enumerated()), id: \.element.id) { i, img in
                                Button {
                                    presentOW { viewer = ImageViewerRequest(items: attachments.images.map(ImageViewerItem.pending), start: i) }
                                } label: {
                                    Image(uiImage: img.thumbnail)
                                        .resizable().scaledToFill()
                                        .frame(width: 56, height: 56)
                                        .clipShape(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(imageThumbLabel(index: i, count: attachments.images.count))
                                .overlay(alignment: .topTrailing) {
                                    Button {
                                        Haptics.selection()
                                        onRemoveImage(img.id)
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .font(.system(size: 16))
                                            .symbolRenderingMode(.palette)
                                            .foregroundStyle(.white, .black.opacity(0.65))
                                    }
                                    .buttonStyle(.plain)
                                    .offset(x: 4, y: -4)
                                    .accessibilityLabel(tr("移除图片", "Remove image"))
                                }
                            }
                        }
                        .padding(.top, 4)
                    }
                    .imageViewer($viewer, client: nil)
                }

                if !attachments.uploads.isEmpty || attachments.uploadingCount > 0 {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(attachments.uploads) { file in
                                HStack(spacing: 4) {
                                    Image(systemName: "paperclip")
                                        .font(.system(size: 11, weight: .medium))
                                        .foregroundStyle(OW.textDim)
                                    Text(file.name)
                                        .font(.owLabelS)
                                        .foregroundStyle(OW.text)
                                        .lineLimit(1)
                                        .frame(maxWidth: 160, alignment: .leading)
                                    Text(UploadLimits.formatBytes(file.bytes))
                                        .font(.owLabelS)
                                        .foregroundStyle(OW.textDim)
                                    Button {
                                        Haptics.selection()
                                        onRemoveUpload(file.name)
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .font(.system(size: 13))
                                            .foregroundStyle(OW.textDim)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(tr("移除附件", "Remove attachment"))
                                }
                                .padding(.horizontal, 8).padding(.vertical, 5)
                                .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.s, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: OWRadius.s, style: .continuous).strokeBorder(OW.outlineFaint, lineWidth: 1))
                            }
                            if attachments.uploadingCount > 0 {
                                HStack(spacing: 5) {
                                    ProgressView().controlSize(.mini)
                                    Text(tr("正在上传（\(String(attachments.uploadingCount))）…", "Uploading (\(String(attachments.uploadingCount)))…"))
                                        .font(.owLabelS)
                                        .foregroundStyle(OW.textDim)
                                }
                                .padding(.horizontal, 8).padding(.vertical, 5)
                                .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.s, style: .continuous))
                            }
                        }
                    }
                }
            }
        }
    }
}

/// 已发送主助手消息里的附图条（带 Bearer 鉴权与全屏查看）
private struct AssistantCardImagesStrip: View {
    let msgId: String
    let count: Int
    let client: OwnwardClient
    @State private var viewer: ImageViewerRequest?

    var body: some View {
        if count > 0 {
            let paths = (0..<count).map { OwnwardClient.assistantImagePath(msgId: msgId, index: $0) }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(Array(paths.enumerated()), id: \.offset) { i, path in
                        Button {
                            presentOW { viewer = ImageViewerRequest(items: paths.map { .remote(client.absURL($0)) }, start: i) }
                        } label: {
                            AuthedImage(url: client.absURL(path), client: client)
                                .frame(width: 84, height: 84)
                                .clipped()
                                .clipShape(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(imageThumbLabel(index: i, count: paths.count))
                    }
                }
                .padding(.top, 2)
            }
            .imageViewer($viewer, client: client)
        }
    }
}

/// 已发送主助手消息里的文件附件卡片条（与会话气泡文件卡片同口径）
private struct AssistantCardUploadsStrip: View {
    let uploads: [AssistantUpload]

    var body: some View {
        if !uploads.isEmpty {
            UserFileCards(files: UserMessageParser.fromUploads(uploads))
                .padding(.top, 2)
        }
    }
}

/// 后台 AI 熔断 / 暂停横幅（与 web BreakerNotice 同口径，避免空态误导用户）
private struct AssistantBreakerBanner: View {
    let incident: BreakerIncident

    var body: some View {
        let paused = incident.status == "paused"
        VStack(alignment: .leading, spacing: 4) {
            Text(paused ? tr("后台 AI 已暂停", "Background AI paused") : tr("后台 AI 暂时不可用", "Background AI temporarily unavailable"))
                .font(.owLabel).foregroundStyle(OW.warn)
            if !incident.reason.isEmpty {
                Text(incident.reason).font(.owBodyS).foregroundStyle(OW.text)
            }
            if paused {
                Text(tr("先处理暂停原因并在工作台恢复后台 AI 后，即可继续派发新任务。", "Resolve the issue above and resume background AI in the workbench to continue dispatching."))
                    .font(.owLabelS).foregroundStyle(OW.textDim)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(OW.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous).strokeBorder(OW.warn.opacity(0.45), lineWidth: 1))
        .padding(.horizontal, 12)
    }
}

/// 顶部按钮触发的新开事卡内联编辑卡（替代底部常驻输入框）
private struct InlineNewCardComposer: View {
    let assistantName: String
    let enginePicker: DraftEnginePicker
    @Binding var text: String
    let attachments: AssistantDraftAttachments
    let busy: Bool
    let canCollapse: Bool
    @FocusState.Binding var focused: Bool
    let onAddImages: ([PhotosPickerItem]) -> Void
    let onPickFiles: () -> Void
    let onRemoveImage: (UUID) -> Void
    let onRemoveUpload: (String) -> Void
    let onClose: () -> Void
    let onSend: () -> Void
    @State private var pickerItems: [PhotosPickerItem] = []

    var body: some View {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let canSend = !busy && attachments.uploadingCount == 0 && !trimmed.isEmpty
        let remainingImages = max(1, ImageEncoder.maxImages - attachments.images.count)
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(tr("新开一张事卡", "Start a new card")).font(.owLabel).foregroundStyle(OW.text)
                Spacer()
                enginePicker
                if canCollapse {
                    Button(tr("收起", "Close")) { Haptics.tap(); onClose() }
                        .font(.owLabelS).buttonStyle(.borderless)
                }
            }
            Text(tr("交给 \(assistantName) 判断派发，支持添加图片和文件", "Send to \(assistantName) to route & dispatch; supports images and files"))
                .font(.owLabelS).foregroundStyle(OW.textDim)
            AssistantDraftAttachmentsStrip(
                attachments: attachments,
                onRemoveImage: onRemoveImage,
                onRemoveUpload: onRemoveUpload
            )
            TextField(tr("跟 \(assistantName) 说要办的事…", "Tell \(assistantName) what needs doing…"), text: $text, axis: .vertical)
                .lineLimit(2...6)
                .font(.owBodyM)
                .focused($focused)
                .padding(.horizontal, 10).padding(.vertical, 8)
                .background(OW.bg, in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous).strokeBorder(OW.outline, lineWidth: 1))
            if trimmed.isEmpty && attachments.hasAny {
                Text(tr("说一句要办什么，图片和附件会一起发出", "Add a brief note — images and files will be sent along"))
                    .font(.owLabelS).foregroundStyle(OW.textDim)
            }
            HStack(spacing: 4) {
                PhotosPicker(selection: $pickerItems, maxSelectionCount: remainingImages, matching: .images) {
                    Image(systemName: "photo.on.rectangle.angled")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(!busy && attachments.images.count < ImageEncoder.maxImages ? OW.textDim : OW.outline)
                        .frame(width: 34, height: 34)
                        .contentShape(Circle())
                }
                .disabled(busy || attachments.images.count >= ImageEncoder.maxImages)
                .accessibilityLabel(tr("添加图片", "Add images"))
                .onChange(of: pickerItems) { _, items in
                    guard !items.isEmpty else { return }
                    pickerItems = []
                    onAddImages(items)
                }

                Button {
                    Haptics.tap()
                    onPickFiles()
                } label: {
                    Image(systemName: "paperclip")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(!busy && attachments.uploads.count < UploadLimits.maxFiles ? OW.textDim : OW.outline)
                        .frame(width: 34, height: 34)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(busy || attachments.uploads.count >= UploadLimits.maxFiles)
                .accessibilityLabel(tr("添加附件", "Add files"))

                Spacer()

                Button { Haptics.action(); onSend() } label: {
                    Group {
                        if busy { ProgressView() }
                        else { Image(systemName: "arrow.up").font(.system(size: 15, weight: .bold)) }
                    }
                    .foregroundStyle(OW.bg)
                    .frame(width: 34, height: 34)
                    .background(canSend ? OW.text : OW.outline, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityLabel(tr("发送", "Send"))
            }
        }
        .padding(12)
        .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous).strokeBorder(OW.accent.opacity(0.6), lineWidth: 1.5))
        .padding(.horizontal, 12)
    }
}

/// 一件事一张卡：默认紧凑瓷砖态（待拍板/异常/实时了解情况自动展开），点开看全部对话、在卡内原地追问
private struct AssistantCardShell: View {
    let client: OwnwardClient
    let g: AssistantThread
    let st: AssistantState
    let state: ThreadState
    let work: [WorkItem]
    let expanded: Bool
    let focused: Bool
    let continuing: Bool
    let unreadIds: [String]
    let consults: [AssistantActivity]
    let topics: [TopicView]
    let store: AssistantStore
    let enginePicker: DraftEnginePicker
    @Binding var replyText: String
    let replyAttachments: AssistantDraftAttachments
    @FocusState.Binding var replyFocused: Bool
    let onAddReplyImages: ([PhotosPickerItem]) -> Void
    let onPickReplyFiles: () -> Void
    let onRemoveReplyImage: (UUID) -> Void
    let onRemoveReplyUpload: (String) -> Void
    let onToggleExpand: (_ pinOpen: Bool) -> Void
    let onStartContinue: () -> Void
    let onCancelContinue: () -> Void
    let onSendReply: () -> Void
    let onArchive: (_ archived: Bool) -> Void
    let openItem: (String) -> Void
    let openDispatch: () -> Void
    let choose: (_ askId: String, _ roleId: String) -> Void
    let resend: (AssistantMsg) -> Void
    @State private var replyPickerItems: [PhotosPickerItem] = []

    var body: some View {
        let tone: Color = switch state.key { case .run: OW.success; case .ask, .warn: OW.warn; case .bad: OW.danger; case .done: OW.textDim }
        let turns = g.turns.isEmpty ? [AssistantTurn(key: g.key, user: g.user, items: g.items, lastTs: g.lastTs)] : g.turns
        let title = threadBriefTitle(g)
        let role = threadPrimaryRole(g)
        let latestDispatch = g.items.last(where: { $0.dispatch != nil })?.dispatch
        let shiftTaskId = threadShiftTaskId(g)
        let archived = isThreadArchived(g, st)
        let canArchive = !archived && (state.key == .done || state.key == .bad || state.key == .warn) && !hasActiveLinkedWork(g, work: work)
        let turnKeys = Set(turns.map(\.key))
        let activeTurn = visibleTurnControls(st, turnIds: turnKeys).compactMap(\.active).first

        if !expanded {
            VStack(alignment: .leading, spacing: 8) {
                Button { Haptics.tap(); onToggleExpand(false) } label: {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            StatusDot(color: tone)
                            Text(state.label).font(.owLabelS).foregroundStyle(tone)
                            if !unreadIds.isEmpty {
                                Text(tr("新结论", "New")).font(.owLabelS).foregroundStyle(OW.accent)
                                    .padding(.horizontal, 6).padding(.vertical, 1)
                                    .background(OW.accent.opacity(0.12), in: Capsule())
                            }
                            if turns.count > 1 {
                                Text(tr("\(String(turns.count)) 轮", "\(String(turns.count)) turns")).font(.owLabelS).foregroundStyle(OW.textDim)
                            }
                            Spacer(minLength: 4)
                            Text(TimeFormat.ago(iso: g.lastTs)).font(.owLabelS).foregroundStyle(OW.textDim)
                        }
                        Text(title.isEmpty ? tr("较早的一问", "Earlier question") : title)
                            .font(.owBodyM.weight(.semibold)).foregroundStyle(OW.text).lineLimit(2)
                        if let activeTurn {
                            Text(activeTurnCompactSummary(activeTurn))
                                .font(.owLabelS).foregroundStyle(OW.success).lineLimit(1)
                        }
                        let summary = threadSummaryText(g)
                        if !summary.isEmpty && summary != title {
                            Text(summary).font(.owBodyS).foregroundStyle(OW.textDim).lineLimit(2)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if let d = latestDispatch {
                    DispatchCard(d: d, work: work) { openItem(d.taskId) }
                }

                HStack(spacing: 10) {
                    if let role {
                        Text(role.name).font(.owLabelS).foregroundStyle(OW.textDim)
                            .padding(.horizontal, 7).padding(.vertical, 2)
                            .background(OW.surface2, in: Capsule())
                    }
                    Spacer()
                    if canArchive {
                        Button {
                            Haptics.tap()
                            onArchive(true)
                        } label: {
                            Label(tr("归档", "Archive"), systemImage: "archivebox")
                                .font(.owLabelS).foregroundStyle(OW.textDim)
                        }
                        .buttonStyle(.borderless)
                    } else if archived {
                        Button(tr("恢复到工作中", "Restore to working")) {
                            Haptics.tap()
                            onArchive(false)
                        }
                        .font(.owLabelS).foregroundStyle(OW.accent).buttonStyle(.borderless)
                    }
                    if latestDispatch == nil && !shiftTaskId.isEmpty {
                        Button(tr("打开会话", "Open session")) { Haptics.tap(); openItem(shiftTaskId) }
                            .font(.owLabelS).buttonStyle(.borderless)
                    }
                    if g.user != nil {
                        Button(tr("接着说", "Follow up")) { onStartContinue() }
                            .font(.owLabelS).buttonStyle(.borderless)
                    }
                    Button(tr("展开", "Expand")) { Haptics.tap(); onToggleExpand(false) }
                        .font(.owLabelS).buttonStyle(.borderless)
                }
            }
            .padding(12)
            .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous).strokeBorder(focused ? OW.accent : OW.outlineFaint, lineWidth: focused ? 1.5 : 1))
            .padding(.horizontal, 12)
        } else {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    StatusDot(color: tone)
                    Text(state.label).font(.owLabelS).foregroundStyle(tone)
                    if turns.count > 1 { Text(tr("\(String(turns.count)) 轮", "\(String(turns.count)) turns")).font(.owLabelS).foregroundStyle(OW.textDim) }
                    Spacer()
                    Text(TimeFormat.ago(iso: g.lastTs)).font(.owLabelS).foregroundStyle(OW.textDim)
                    Button(tr("收起", "Collapse")) { Haptics.tap(); onToggleExpand(false) }
                        .font(.owLabelS).buttonStyle(.borderless)
                }
                if g.user == nil && g.items.contains(where: { $0.shift != nil }) && !title.isEmpty {
                    Text(title).font(.owBodyM.weight(.semibold)).foregroundStyle(OW.text)
                }
                if !consults.isEmpty { ConsultCard(list: consults) }
                ForEach(topics) { tp in
                    TopicCardView(topic: tp, work: work, openItem: openItem)
                }
                ForEach(Array(turns.enumerated()), id: \.element.key) { idx, turn in
                    if idx > 0 { Divider() }
                    if let u = turn.user {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(tr("我", "Me")).font(.owLabelS).foregroundStyle(OW.textDim)
                            if !u.text.isEmpty {
                                UserMessageContent(text: u.text, compact: true, lineLimit: 8).textSelection(.enabled)
                            }
                            if !u.images.isEmpty {
                                AssistantCardImagesStrip(msgId: u.id, count: u.images.count, client: client)
                            }
                            if !u.uploads.isEmpty {
                                AssistantCardUploadsStrip(uploads: u.uploads)
                            }
                            if st.orphans.contains(u.id) {
                                HStack {
                                    Text(tr("这句没处理完（daemon 重启了）", "This wasn't finished (the daemon restarted)")).font(.owBodyS).foregroundStyle(OW.danger)
                                    Button(tr("重发", "Resend")) { Haptics.action(); resend(u) }.font(.owLabel).buttonStyle(.bordered)
                                }
                            }
                        }
                    } else if idx == 0 && turn.items.contains(where: { !($0.replyTo ?? "").isEmpty }) {
                        Text(tr("较早的一问（已不在最近的记录里）", "An earlier question (no longer in recent history)")).caption()
                    }
                    ForEach(turn.items) { m in
                        let bodyText = m.shift != nil ? shiftMessageBody(m) : m.text
                        if isRealErrorMsg(m) {
                            HStack(alignment: .firstTextBaseline) {
                                Text(bodyText).font(.owBodyS).foregroundStyle(OW.danger)
                                if let u = turn.user, m.id == turn.items.last(where: isRealErrorMsg)?.id {
                                    Button(tr("重发", "Resend")) { Haptics.action(); resend(u) }.font(.owLabel).buttonStyle(.bordered)
                                }
                            }
                        } else if isShiftAlertMsg(m) {
                            MarkdownText(text: bodyText)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(10)
                                .background(OW.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous).strokeBorder(OW.warn.opacity(0.45), lineWidth: 1))
                        } else if let r = m.report {
                            ReportBlock(m: m, r: r, openItem: openItem)
                        } else {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 6) {
                                    Text("Ownward").font(.owLabelS).foregroundStyle(OW.textDim)
                                    if m.mode == "simple" { SimpleModeChip() }
                                }
                                if let card = m.askUser {
                                    AskUserCard(card: card, picks: store.picks(for: card), sending: store.askSending.contains(card.id), sent: store.askSent.contains(card.id),
                                                toggle: { q, l in onToggleExpand(true); store.togglePick(card, q, l) },
                                                submit: { onToggleExpand(true); Task { await store.answer(card) } })
                                } else if !bodyText.isEmpty { MarkdownText(text: bodyText).textSelection(.enabled) }
                                if let d = m.dispatch { DispatchCard(d: d, work: work) { openItem(d.taskId) } }
                                if let ask = m.ask { AskCard(m: m, ask: ask, resolved: st.resolvedAsks.contains(m.id), choose: { a, r in onToggleExpand(true); choose(a, r) }, openDispatch: openDispatch) }
                            }
                        }
                    }
                }

                if continuing {
                    let canReply = !store.sending && replyAttachments.uploadingCount == 0 && (!replyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || replyAttachments.hasAny)
                    let remainingReplyImages = max(1, ImageEncoder.maxImages - replyAttachments.images.count)
                    VStack(alignment: .leading, spacing: 6) {
                        Divider()
                        HStack(spacing: 6) {
                            Text(tr("卡内追问", "In-card follow-up")).font(.owLabelS).foregroundStyle(OW.accent)
                            Spacer()
                            enginePicker
                            Button(tr("取消", "Cancel")) { Haptics.tap(); onCancelContinue() }
                                .font(.owLabelS).buttonStyle(.borderless)
                        }
                        AssistantDraftAttachmentsStrip(
                            attachments: replyAttachments,
                            onRemoveImage: onRemoveReplyImage,
                            onRemoveUpload: onRemoveReplyUpload
                        )
                        TextField(tr("接着这件事说…", "Follow up on this card…"), text: $replyText, axis: .vertical)
                            .lineLimit(1...5)
                            .font(.owBodyM)
                            .focused($replyFocused)
                            .padding(.horizontal, 10).padding(.vertical, 8)
                            .background(OW.bg, in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous).strokeBorder(OW.outline, lineWidth: 1))
                        HStack(spacing: 4) {
                            PhotosPicker(selection: $replyPickerItems, maxSelectionCount: remainingReplyImages, matching: .images) {
                                Image(systemName: "photo.on.rectangle.angled")
                                    .font(.system(size: 16, weight: .medium))
                                    .foregroundStyle(!store.sending && replyAttachments.images.count < ImageEncoder.maxImages ? OW.textDim : OW.outline)
                                    .frame(width: 34, height: 34)
                                    .contentShape(Circle())
                            }
                            .disabled(store.sending || replyAttachments.images.count >= ImageEncoder.maxImages)
                            .accessibilityLabel(tr("添加图片", "Add images"))
                            .onChange(of: replyPickerItems) { _, items in
                                guard !items.isEmpty else { return }
                                replyPickerItems = []
                                onAddReplyImages(items)
                            }

                            Button {
                                Haptics.tap()
                                onPickReplyFiles()
                            } label: {
                                Image(systemName: "paperclip")
                                    .font(.system(size: 16, weight: .medium))
                                    .foregroundStyle(!store.sending && replyAttachments.uploads.count < UploadLimits.maxFiles ? OW.textDim : OW.outline)
                                    .frame(width: 34, height: 34)
                                    .contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .disabled(store.sending || replyAttachments.uploads.count >= UploadLimits.maxFiles)
                            .accessibilityLabel(tr("添加附件", "Add files"))

                            Spacer()

                            Button { Haptics.action(); onSendReply() } label: {
                                Group {
                                    if store.sending { ProgressView() }
                                    else { Image(systemName: "arrow.up").font(.system(size: 14, weight: .bold)) }
                                }
                                .foregroundStyle(OW.bg)
                                .frame(width: 34, height: 34)
                                .background(canReply ? OW.text : OW.outline, in: Circle())
                            }
                            .buttonStyle(.plain)
                            .disabled(!canReply)
                            .accessibilityLabel(tr("发送", "Send"))
                        }
                    }
                    .padding(.top, 4)
                }

                HStack(spacing: 12) {
                    if g.user != nil && !continuing {
                        Button(tr("接着这件事说", "Follow up")) { onStartContinue() }
                            .font(.owLabelS).buttonStyle(.borderless)
                    }
                    if !shiftTaskId.isEmpty {
                        Button(tr("打开完整会话", "Open full session")) { Haptics.tap(); openItem(shiftTaskId) }
                            .font(.owLabelS).buttonStyle(.borderless)
                    }
                    Spacer()
                    if canArchive {
                        Button {
                            Haptics.tap()
                            onArchive(true)
                        } label: {
                            Label(tr("归档", "Archive"), systemImage: "archivebox")
                                .font(.owLabelS).foregroundStyle(OW.textDim)
                        }
                        .buttonStyle(.borderless)
                    } else if archived {
                        Button(tr("恢复到工作中", "Restore to working")) {
                            Haptics.tap()
                            onArchive(false)
                        }
                        .font(.owLabelS).foregroundStyle(OW.accent).buttonStyle(.borderless)
                    }
                }
                .padding(.top, 2)
            }
            .padding(12)
            .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous).strokeBorder(focused ? OW.accent : ((state.key == .ask || state.key == .warn) ? OW.warn.opacity(0.6) : (state.key == .bad ? OW.danger.opacity(0.5) : OW.outlineFaint)), lineWidth: focused || state.key == .ask || state.key == .warn ? 1.5 : 1))
            .padding(.horizontal, 12)
        }
    }
}

/// Ownward 的派发卡：派给了谁、短状态标签（绝不把整段 conclusion 塞进状态位），点进那件事
private struct DispatchCard: View {
    let d: AssistantDispatch
    let work: [WorkItem]
    let open: () -> Void

    var body: some View {
        let it = work.first { $0.id == d.taskId || $0.links.sessionId == d.taskId }
        let st = it.map(dispatchCardStatus)
        let stColor: Color = switch st?.tone { case "run": OW.success; case "wait": OW.warn; case "bad": OW.danger; default: OW.textDim }
        let name = d.roleName.flatMap { $0.isEmpty ? nil : $0 } ?? d.project.flatMap { $0.isEmpty ? nil : $0 } ?? tr("任务", "Tasks")
        let title = it.map(workHeadline) ?? d.taskId
        let c = Color(hexString: roleColor(d.roleName, d.project))
        Button { Haptics.tap(); open() } label: {
            HStack(spacing: 10) {
                Text(String(name.prefix(1)).uppercased()).font(.owLabelM).foregroundStyle(c).frame(width: 30, height: 30)
                    .background(c.opacity(0.16), in: Circle())
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(name).font(.owLabel).foregroundStyle(OW.text)
                        Text(d.mode == "follow" ? tr("追加到已有会话", "Appended to an existing session") : tr("新任务", "New task")).font(.owLabelS).foregroundStyle(OW.textDim)
                    }
                    HStack(spacing: 6) {
                        if let st {
                            HStack(spacing: 4) {
                                StatusDot(color: stColor, size: 6)
                                Text(st.text).font(.owLabelS.weight(.medium)).foregroundStyle(stColor)
                            }
                            .fixedSize()
                        }
                        Text(title).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(OW.textDim)
            }
            .padding(10)
            .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(tr("打开这件事", "Open this item"))
    }
}

/// 选角色卡：拿不准交给谁时问你；点一个 → /api/assistant/choose。「我自己派…」进派任务表单
private struct AskCard: View {
    let m: AssistantMsg
    let ask: AssistantAsk
    let resolved: Bool
    let choose: (_ askId: String, _ roleId: String) -> Void
    let openDispatch: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !ask.instruction.isEmpty { Text(ask.instruction).font(.owBodyS).foregroundStyle(OW.warn) }
            FlowButtons {
                ForEach(ask.options, id: \.roleId) { o in
                    Button(o.name.isEmpty ? o.roleId : o.name) { Haptics.action(); choose(m.id, o.roleId) }
                        .buttonStyle(.bordered).font(.owLabel).disabled(resolved)
                }
                Button(tr("我自己派…", "I'll dispatch it myself…")) { Haptics.tap(); openDispatch() }.buttonStyle(.borderless).font(.owLabel).disabled(resolved)
            }
            if resolved { Text(tr("已处理", "Handled")).caption() }
        }
        .padding(10)
        .background(OW.warn.opacity(0.08), in: RoundedRectangle(cornerRadius: OWRadius.m))
    }
}

/// 角色带回的结论：先露第一段，点开看全文；「打开完整会话」进那件事
private struct ReportBlock: View {
    let m: AssistantMsg
    let r: AssistantReport
    let openItem: (String) -> Void
    @State private var open = false

    var body: some View {
        let f = reportFold(m.text)
        let tail = ["interrupted": tr(" · 被停掉了", " · stopped"), "unknown": tr(" · 结果未知", " · outcome unknown"), "cancelled": tr(" · 没有下发", " · not dispatched")][r.outcome] ?? ""
        let who = r.roleName.flatMap { $0.isEmpty ? nil : $0 } ?? r.project.flatMap { $0.isEmpty ? nil : $0 } ?? tr("角色", "Roles")
        VStack(alignment: .leading, spacing: 6) {
            Text(tr("\(who) 的结论", "Conclusion from \(who)") + tail).font(.owLabel).foregroundStyle(r.outcome == "done" ? OW.success : OW.warn)
            MarkdownText(text: f.folded && !open ? f.short : m.text).textSelection(.enabled)
            HStack {
                if f.folded || open { Button(open ? tr("收起", "Collapse") : tr("展开全文", "Show all")) { open.toggle() }.font(.owLabelS).buttonStyle(.borderless) }
                if r.truncated == true { Text(tr("内容较长，这里只有前面一部分", "This is long; only the beginning is shown here")).caption() }
                Spacer()
                Button(tr("打开完整会话 ›", "Open full session ›")) { Haptics.tap(); openItem(r.taskId) }.font(.owLabelS).buttonStyle(.borderless)
            }
        }
        .padding(10)
        .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m))
    }
}

/// 一排按钮放不下就换行（选项按钮数不定）
struct FlowButtons<Content: View>: View {
    @ViewBuilder let content: () -> Content
    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { content() }
            VStack(alignment: .leading, spacing: 6) { content() }
        }
    }
}
