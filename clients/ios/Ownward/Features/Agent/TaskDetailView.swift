// 一件事页：头部（原话标题、谁 · 任务号 · 开始时间、一句状态、审批档位）+ 分段 结论 / 对话 / 过程。
// - 对话：消息流（连续工具调用折成一组）+ 计划条/stale 提示 + 审批卡 + composer（Stop/中断、排队消息可撤回、斜杠命令补全、图片）+ 接管租约；
// - 结论：GET /api/work/items/:id（ConclusionView）；过程：一次一轮的工具流（ProcessView）；
// - (i) 信息面板：会话配置 / 接力 / 谱系 + 「审批」一节（档位、本任务记住的规则、最近 10 条已决定）。
// 不流式（服务端按轮询给 partial），partial 走打字机平滑吐字。深链 ownward://decision/… 进来滚到那张审批卡。
import SwiftUI
import PhotosUI

@MainActor @Observable
final class TaskSessionStore {
    let client: OwnwardClient
    let taskId: String
    var state: AgentState?
    var error: String?
    /// 一次性提示（撤回失败等）。不能挂在 error 上：轮询 2.5s 一轮、refresh 成功就把 error 清空，
    /// 挂上去的提示活不过一次轮询，根本来不及读
    var notice: String?
    /// 每张审批卡的状态（按 requestId）：nextPhase 推进，409 已收敛 = 「已在别处处理」
    var phases: [String: CardPhase] = [:]
    var allowFullAccess = false
    /// 线程卡进来：这一问在会话全量消息里的下标（GET /api/work/items/:id 的 thread.fromOrd）；定位完置 nil
    var focusOrd: Int?
    var focusId: Int?
    var sending = false
    /// 每次向服务端要最后多少条；长会话（几千条、好几 MB）整份轮询会拖垮解码与比对。「加载更早」每次多要一页
    static let msgPage = 400
    var msgTail = TaskSessionStore.msgPage
    /// 折叠好的会话流：只在 state 变了时算一次。放在 body 里算的话，打字机 16ms 一跳就整份重折一遍
    private(set) var feed: [FeedItem] = []
    let partial = TypewriterBuffer()
    /// 各家订阅额度：独立于会话状态，60s 才问一次（服务端也缓存 60s），拿不到就保留上一份
    var usage: ProvidersUsage?
    private var usageAt: Date?
    /// 一件事的投影（头部 + 结论）：GET /api/work/items/:id，线程卡用 `任务号#n`
    var detail: WorkItemDetailResponse?
    var detailError: String?
    var markingSeen = false
    var timezone: String?
    let detailId: String
    /// 深链要滚到的那张审批卡（requestId）；找到或确认不在了就置 nil
    var focusRequestId: String?
    /// 信息面板「审批」一节：本任务记住的规则、最近 10 条已决定
    var rules: [ApprovalRuleView] = []
    var decided: [Decision] = []
    var approvalInfoError: String?

    init(client: OwnwardClient, taskId: String, threadIndex: Int? = nil, focusRequestId: String? = nil) {
        self.client = client; self.taskId = taskId
        self.detailId = threadIndex.map { "\(taskId)#\($0)" } ?? taskId
        self.focusRequestId = focusRequestId
    }

    func refreshDetail() async {
        do { detail = try await client.workItemDetail(id: detailId); detailError = nil }
        catch { detailError = error.userMessage }
    }

    func markSeen() async {
        guard let card = detail?.card, !card.seen, !markingSeen else { return }
        markingSeen = true
        defer { markingSeen = false }
        do {
            _ = try await client.workItemsSeen(ids: [card.id])
            Haptics.success()
            notice = tr("已标为已读", "Marked as read")
        } catch let e as ApiError where e.errorCode == "WORK_ITEM_GONE" {
            notice = tr("已标为已读", "Marked as read")
        } catch {
            notice = error.userMessage
            Haptics.error()
        }
        await refreshDetail()
    }

    /// 审批一节：规则按 sessionId 过滤（任务号 + 已决定里出现过的会话 id），已决定只要最近 10 条
    func loadApprovalInfo() async {
        do {
            decided = try await client.decisions(state: "decided", taskId: taskId, limit: 10)
            let sessions = Set([taskId] + decided.map(\.sessionId).filter { !$0.isEmpty })
            rules = try await client.approvalRules().filter { $0.scope == "session" && $0.sessionId.map(sessions.contains) == true }
            approvalInfoError = nil
        } catch { approvalInfoError = error.userMessage }
    }

    /// 深链滚到审批卡：在 pending 里就把 focusId 设成那张卡（卡的 id 是 -(下标+1)，不和消息下标撞）；不在了说一句
    private func settleDecisionFocus() {
        guard let rid = focusRequestId, let s = state else { return }
        focusRequestId = nil
        if let i = s.pending.firstIndex(where: { $0.requestId == rid }) { focusId = -(i + 1) }
        else { notice = tr("这条审批已经不在等你了（可能已在别处处理）", "This approval is no longer waiting on you (it may have been handled elsewhere).") }
    }

    func refresh() async {
        do {
            let next = try await client.devMessages(id: taskId, tail: msgTail)
            let prev = state
            if next != prev {
                state = next
                if next.messages != prev?.messages || next.omitted != prev?.omitted {
                    feed = foldToolRuns(next.messages).map { $0.shifted(by: next.omitted) }
                }
                partial.set(next.partial)
                if !next.isRunning { partial.flush() }
                if let prev {
                    if prev.isRunning, !next.isRunning { Haptics.success() }          // 一轮干完
                    if next.pending.count > prev.pending.count { Haptics.warning() }  // 新的待决
                }
            }
            error = nil
            settleDecisionFocus()
        } catch {
            self.error = error.userMessage
        }
        if usageAt.map({ Date().timeIntervalSince($0) >= 60 }) ?? true {
            usageAt = Date()
            if let next = try? await client.usage() { usage = next }
        }
    }

    func loadEarlier() async { msgTail += Self.msgPage; await refresh() }

    var pollInterval: Duration { state?.isRunning == true ? .milliseconds(2500) : .seconds(8) }

    func send(text: String, images: [OutImage]) async -> Bool {
        sending = true
        defer { sending = false }
        do {
            _ = try await client.devSend(id: taskId, text: text, images: images)
            await refresh()
            return true
        } catch {
            self.error = error.userMessage; Haptics.error()
            return false
        }
    }

    func interrupt() async {
        do { _ = try await client.devInterrupt(id: taskId) } catch { self.error = error.userMessage }
        await refresh()
    }

    /// 撤不到（本轮刚结束、这条已经合并发出了）服务端回 409，原因必须让用户看见
    func cancelQueued(_ q: QueuedView) async {
        var failure: String?
        do { _ = try await client.devQueueRemove(id: taskId, queueId: q.id) }
        catch { failure = error.userMessage; Haptics.error() }
        await refresh()
        if let failure { notice = failure }
    }

    enum HandoffOutcome: Equatable { case ok, needsConfirm, failed(String) }

    /// 跨引擎接力（android TaskDetailScreen 同款流程）：策略性「结果未知」错误转确认弹窗，其余如实报错
    func handoff(to providerId: String, model: String, effort: String,
                 reason: String, confirmUnknownOutcome: Bool) async -> HandoffOutcome {
        do {
            _ = try await client.devHandoff(
                id: taskId, providerId: providerId, confirmUnknownOutcome: confirmUnknownOutcome,
                model: model, effort: effort, reason: reason)
            Haptics.success()
            await refresh()
            return .ok
        } catch {
            if needsUnknownHandoffConfirmation(error) { return .needsConfirm }
            Haptics.error()
            await refresh()
            return .failed(error.userMessage)
        }
    }

    /// 接管租约：take 取回输入权 / release 交还只旁观（web「接管输入 / 释放输入权」同款）
    func setControl(_ action: String) async {
        do {
            let r = try await client.devControl(id: taskId, action: action)
            if !r.ok { error = r.msg } else { Haptics.success() }
        } catch { self.error = error.userMessage; Haptics.error() }
        await refresh()
    }

    /// 作答：统一走 POST /api/decisions/:id（规则 13 唯一入口）
    func decide(_ perm: PendingPerm, choice: String, answer: String, remember: String) async {
        guard let id = perm.decisionId, !id.isEmpty else { return }
        let key = perm.requestId
        let cur = phases[key] ?? .idle
        let started = nextPhase(cur, .submit(choice))
        if started == cur { return }    // 提交中 / 已答过：不重复提交
        phases[key] = started
        let now = ISO8601DateFormatter().string(from: Date())
        let ev: CardEvent
        do {
            ev = .ok(decision: try await client.decide(decisionId: id, body: decideBody(choice, answer: answer, remember: remember)).decision, at: now)
        } catch let e as ApiError {
            ev = .fail(status: e.code, errorCode: e.errorCode, msg: e.message, decision: decisionFromErrorBody(e.body), at: now)
        } catch {
            ev = .fail(status: 0, errorCode: nil, msg: error.userMessage, decision: nil, at: now)
        }
        let next = nextPhase(phases[key] ?? started, ev)
        phases[key] = next
        if case .error = next { Haptics.error() } else { Haptics.success() }
        await refresh()
    }

    /// 切会话审批档位（POST /api/dev/approval-mode {id, mode}）；结果用一次性提示说
    func setMode(_ mode: String) async {
        do {
            let r = try await client.setApprovalMode(id: taskId, mode: mode)
            notice = r.msg.isEmpty ? tr("已切到「\(modeLabel(mode))」", "Switched to “\(modeLabel(mode))”") : r.msg
            Haptics.success()
        } catch { notice = error.userMessage; Haptics.error() }
        await refresh()
    }

    func loadAux(threadIndex: Int?) async {
        if let s = try? await client.state() { allowFullAccess = s.allowFullAccess; timezone = s.timezone }
        if detail == nil { await refreshDetail() }
        guard threadIndex != nil else { return }
        focusOrd = detail?.thread?.fromOrd
        // 轮询的首帧可能还没回来：等到有 state 再定位（最多 10s）
        for _ in 0..<50 where state == nil && !Task.isCancelled { try? await Task.sleep(nanoseconds: 200_000_000) }
        await settleFocus()
    }

    /// 线程定位：这一问在省掉的前文里就先多要一些，再把 focusId 设成那一行（ConversationScroll 滚过去）
    func settleFocus() async {
        guard let ord = focusOrd, let s = state else { return }
        if ord < s.omitted {
            msgTail = s.omitted + s.messages.count - ord + 20
            await refresh()
            guard let s2 = state, ord >= s2.omitted else { focusOrd = nil; return }
        }
        if let i = threadFeedIndex(feed, ord: ord) { focusId = feed[i].index }
        focusOrd = nil
    }

    /// SSE `decision`：这个会话的审批有变化（新的要问人 / 别处答掉 / 超时）就立刻刷新，不等下一轮轮询
    func listenDecisions() async {
        while !Task.isCancelled {
            do {
                for try await ev in client.events() {
                    if Task.isCancelled { break }
                    if ev.event == "decision", decisionConcerns(ev.data, taskId: taskId) { await refresh() }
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
    @State private var store: TaskSessionStore
    @State private var input = ""
    @State private var pendingImages: [PendingImage] = []
    @State private var pickerItems: [PhotosPickerItem] = []
    @State private var providers: [String: [String]] = [:]
    @State private var showInfo = false
    @State private var showEngineSheet = false
    @State private var view: ItemView
    @State private var turnStart: Int?
    @FocusState private var focused: Bool
    @Environment(\.dynamicTypeSize) private var typeSize

    init(client: OwnwardClient, taskId: String, threadIndex: Int? = nil, initialView: ItemView = .chat, focusRequestId: String? = nil) {
        self.client = client; self.taskId = taskId; self.threadIndex = threadIndex
        _store = State(initialValue: TaskSessionStore(client: client, taskId: taskId, threadIndex: threadIndex, focusRequestId: focusRequestId))
        _view = State(initialValue: initialView)
    }

    private var state: AgentState? { store.state }
    private var running: Bool { state?.isRunning ?? false }

    var body: some View {
        Group {
            switch view {
            case .chat: chatBody
            case .conclusion: ConclusionView(detail: store.detail, error: store.detailError, isThread: threadIndex != nil)
            case .process:
                if let s = state { ProcessView(state: s, client: client, turnStart: $turnStart) }
                else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).background(OW.bg) }
            }
        }
        .safeAreaBar(edge: .top) { topStrips }
        .safeAreaBar(edge: .bottom) {
            if view == .chat {
                ComposerBar(
                    text: $input, pendingImages: $pendingImages, pickerItems: $pickerItems,
                    canSend: !store.sending && (state?.canInput ?? false),
                    busy: store.sending, running: running,
                    queued: state?.queued ?? [],
                    onCancelQueued: { q in Task { await store.cancelQueued(q) } },
                    controlHint: controlHint,
                    controlAction: controlAction,
                    // 只有 claude 引擎会回报 slash_commands；codex 没有命令表就不开菜单（web/tasks.js 同款判断）
                    commands: state?.backend == "claude" ? (state?.commands ?? []) : nil,
                    onSend: { Task { await send() } },
                    onInterrupt: { Task { await store.interrupt() } },
                    focused: $focused
                )
            }
        }
        .toast($store.notice)
        .toolbar(.hidden, for: .tabBar)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                HStack(spacing: 8) {
                    StatusDot(color: state == nil ? OW.textDim : (running ? OW.success : (state!.alive ? OW.accent : OW.textDim)))
                    Text(titleText).font(.owTitleS)
                }
            }
            if let card = store.detail?.card, canQuickMarkSeen(card) {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Haptics.tap()
                        Task { await store.markSeen() }
                    } label: {
                        Image(systemName: "checkmark.circle")
                            .foregroundStyle(OW.success)
                    }
                    .disabled(store.markingSeen)
                    .accessibilityLabel(tr("标为已读", "Mark as read"))
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { Haptics.tap(); showInfo = true } label: { Image(systemName: "info.circle") }
                    .disabled(state == nil)
                    .accessibilityLabel(tr("详情", "Details"))
            }
        }
        .sheet(isPresented: $showInfo) {
            if let s = state {
                InfoSheet(state: s, store: store, providers: providers, setControl: { action in
                    showInfo = false
                    Task { await store.setControl(action) }
                }, dismissInfo: { showInfo = false })
                .presentationDetents([.medium, .large])
            }
        }
        .sheet(isPresented: $showEngineSheet) {
            if let s = state {
                EngineTupleSheet(client: client, mode: .session(state: s, store: store))
                    .presentationDetents([.medium, .large])
            }
        }
        // 运行中 2.5s，空闲 8s；仅前台可见时轮询
        .poll(id: "task-\(taskId)") { await store.refresh(); return store.pollInterval }
        // 头部 + 结论：看结论时 10s 一轮，其余 30s（服务端会读一次会话状态，别拉太勤）
        .poll(id: "detail-\(store.detailId)-\(view.rawValue)") { await store.refreshDetail(); return view == .conclusion ? .seconds(10) : .seconds(30) }
        .task { await store.loadAux(threadIndex: threadIndex) }
        .task { await store.listenDecisions() }
        .task {
            if let available = try? await client.providerCatalogModels() { providers = available }
            #if DEBUG
            // 调试：-ownward.debugInput "/" 预填输入框，用来给斜杠补全菜单截图
            //（模拟器没法脚本化打字；截图/自动化用，Release 不编译）
            if let s = UserDefaults.standard.string(forKey: "ownward.debugInput"), !s.isEmpty { input = s }
            #endif
        }
        .onChange(of: pickerItems) { _, items in
            guard !items.isEmpty else { return }
            Task {
                let (imgs, failed) = await PendingImage.load(items)
                pendingImages = Array((pendingImages + imgs).prefix(ImageEncoder.maxImages))
                if failed > 0 { store.error = "部分图片读取失败或超过 5MB" }
                pickerItems = []
            }
        }
        .onDisappear { store.partial.flush() }
    }

    /// 对话视图：现在的会话主体（消息流 + 审批卡）
    private var chatBody: some View {
        let total = (state?.omitted ?? 0) + (state?.messages.count ?? 0)
        let omitted = state?.omitted ?? 0
        let partial = store.partial.displayed
        let pending = state?.pending ?? []
        // 连续工具调用折成一组：一轮几十次 Edit/Bash 一条一行能把整屏铺满，
        // 而这段时间要看的只有「还在跑、第几步、有没有出错」。id 是组的起点下标——
        // 尾部那组会一直长大但起点不动，追加时旧项不换位
        let feed = store.feed
        // 消息只拿尾部时 count 封顶不变，跟随要按全量条数算
        return ConversationScroll(followKey: total * 1000 + pending.count * 7 + partial.utf16.count / 40, focusId: store.focusId) {
            if omitted > 0 {
                Button { Task { await store.loadEarlier() } } label: { Text("加载更早的 \(String(omitted)) 条").caption() }
                    .buttonStyle(.borderless).frame(maxWidth: .infinity).padding(.vertical, 8)
            }
            ForEach(feed) { item in
                // 最后一项就是流的末尾：本轮还在跑时，这组显示「正在执行」
                FeedRow(item: item, live: item.index == feed.last?.index && running, client: client)
            }
            if !partial.isEmpty {
                // agent 还在输出的这条同样长按可复制——复制已经吐出来的部分，不必等它写完
                StreamingMarkdown(text: partial, showCursor: running)
                    .padding(.horizontal, 16).padding(.vertical, 8)
                    .copyOnLongPress(store.partial.displayed)
            } else if running {
                HStack(spacing: 10) { ThinkingDots(); Text("agent 正在工作").caption() }
                    .padding(.horizontal, 16).padding(.vertical, 8)
            }
            // 审批卡的 id 用负数（-(下标+1)）：不和消息下标撞，深链 ownward://decision/… 滚到这里
            ForEach(Array(pending.enumerated()), id: \.element.id) { i, perm in
                DecisionCardView(perm: perm, phase: store.phases[perm.requestId] ?? .idle) { choice, answer, remember in
                    Task { await store.decide(perm, choice: choice, answer: answer, remember: remember) }
                }
                .id(-(i + 1))
            }
            Spacer(minLength: 8)
        }
        .background(OW.bg)
    }

    private var titleText: String {
        if running { return "运行中" }
        if let s = state, s.control != "ownward" { return "只旁观" }
        return "会话"
    }

    private var controlHint: String? {
        guard let s = state else { return nil }
        if s.operability == "read-only" { return "会话已归档（只读）" }
        if s.control == "observing" { return "只旁观：输入权已释放" }
        if s.control == "external" { return "输入权在桌面终端（由其他端驱动）" }
        return nil
    }

    /// 释放过的会话可以在手机上直接接管回来（external 是别的端在驱动，和 web 一样不提供抢夺）
    private var controlAction: (label: String, action: () -> Void)? {
        guard let s = state, s.control == "observing", s.operability != "read-only" else { return nil }
        return ("接管输入", { Task { await store.setControl("take") } })
    }

    @ViewBuilder
    private var topStrips: some View {
        VStack(alignment: .leading, spacing: 4) {
            itemHeader
            // 引擎 · 模型 · 深度 + 额度 常驻顶部：接力或就地换模型后一眼能看出现在是谁在干活、还剩多少额度，
            // 不用点进详情。窄屏放不下时横向滑，两枚胶囊都不截断
            if let s = state {
                let usage = store.usage?.usage(for: agentProvider(s))
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        Button {
                            Haptics.tap()
                            showEngineSheet = true
                        } label: {
                            HStack(spacing: 4) {
                                Text(sessionIdentityLabel(s)).font(.owLabelS).foregroundStyle(OW.text).lineLimit(1)
                                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(OW.textDim)
                            }
                            .padding(.horizontal, 12).padding(.vertical, 4)
                            .glassEffect(.regular, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        // 审批档位：只有「全部放行」画红色；点开切档（POST /api/dev/approval-mode）
                        if let mode = s.approvalMode { modeMenu(s, mode: mode) }
                        if let label = usageLabel(usage) {
                            Text(label).font(.owLabelS).foregroundStyle(usageColor(usageSeverity(usage))).lineLimit(1)
                                .padding(.horizontal, 12).padding(.vertical, 4)
                                .glassEffect(.regular, in: Capsule())
                                .accessibilityLabel(tr("额度 ", "Quota ") + label)
                        }
                    }
                    .padding(.horizontal, 8)
                }
            }
            Picker(tr("视图", "View"), selection: $view) {
                ForEach(ItemView.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 8)
            .onChange(of: view) { _, _ in Haptics.selection() }
            if view == .chat, let s = state, !s.plan.isEmpty || s.stale || store.error != nil {
                VStack(alignment: .leading, spacing: 0) {
                    PlanStrip(plan: s.plan)
                    if s.stale { StaleBanner(errorCode: s.errorCode) }
                    ErrorBanner(message: store.error)
                }
                .padding(.vertical, 4)
                .glassEffect(.regular, in: RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous))
                .padding(.horizontal, 8)
            } else if let err = store.error {
                ErrorBanner(message: err)
            }
        }
    }

    /// 头部：人的原话标题、谁 · 任务号 · 开始时间、一句状态（等你的暖色底，同「工作」列表）
    private var itemHeader: some View {
        let card = store.detail?.card
        let item = store.detail?.item
        let title = [card?.title, item?.title, store.detail?.thread?.ask].compactMap { $0 }.first { !$0.isEmpty } ?? tr("会话", "Session")
        let who = card.map(whoName) ?? item.map { !$0.roleName.isEmpty ? $0.roleName : $0.project } ?? ""
        let started = card?.startedAt ?? item?.startedAt ?? store.detail?.thread?.startedAt ?? ""
        let startedMs = TimeFormat.parse(started).map { Int64($0.timeIntervalSince1970 * 1000) } ?? 0
        let when = workTimeLabel(ms: startedMs, now: Int64(Date().timeIntervalSince1970 * 1000), timezone: store.timezone)
        return VStack(alignment: .leading, spacing: 3) {
            // 辅助功能字号下多给几行：头部宁可高一点也不裁掉人的原话
            Text(title).font(.owBodyM.weight(.semibold)).foregroundStyle(OW.text).lineLimit(typeSize.isAccessibilitySize ? 5 : 2)
                .accessibilityAddTraits(.isHeader)
            Text([who, store.detailId, when.isEmpty ? "" : tr("开始于 ", "Started ") + when].filter { !$0.isEmpty }.joined(separator: " · "))
                .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
            if let card { WorkStatusLine(st: itemStatus(card)) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16).padding(.top, 2)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private func modeMenu(_ s: AgentState, mode: String) -> some View {
        let avail = modeAvailability(providerId: s.providerId ?? s.backend, operability: s.operability, fullAccess: s.fullAccess, allowFullAccess: store.allowFullAccess)
        Menu {
            if !avail.can { Text(avail.why) }
            ForEach(approvalModes, id: \.mode) { m in
                Button {
                    Task { await store.setMode(m.mode) }
                } label: {
                    if m.mode == mode { Label(m.label, systemImage: "checkmark") } else { Text(m.label) }
                    Text(m.mode == "all-access" && avail.can && !avail.allAccess ? avail.allWhy : m.explain)
                }
                .disabled(!avail.can || m.mode == mode || (m.mode == "all-access" && !avail.allAccess))
            }
        } label: {
            Text(tr("审批：", "Approvals: ") + modeLabel(mode)).font(.owLabelS)
                .foregroundStyle(modeIsDanger(mode) ? OW.danger : OW.textDim).lineLimit(1)
                .padding(.horizontal, 12).padding(.vertical, 4)
                .glassEffect(.regular, in: Capsule())
        }
        .accessibilityLabel(tr("审批档位 ", "Approval mode ") + modeLabel(mode))
    }

    private func send() async {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let images = pendingImages
        guard !text.isEmpty || !images.isEmpty else { return }
        if await store.send(text: text, images: images.map(\.payload)) {
            input = ""; pendingImages = []
        }
    }
}

private struct InfoSheet: View {
    let state: AgentState
    let store: TaskSessionStore
    let providers: [String: [String]]
    let setControl: (String) -> Void
    let dismissInfo: () -> Void

    @State private var handoffTarget: String?
    @State private var provider: String
    @State private var model: String
    @State private var effort: String
    @State private var confirmUnknown = false
    @State private var switching = false
    @State private var alertShown = false
    @State private var handoffError: String?

    init(state: AgentState, store: TaskSessionStore, providers: [String: [String]],
         setControl: @escaping (String) -> Void, dismissInfo: @escaping () -> Void) {
        self.state = state
        self.store = store
        self.providers = providers
        self.setControl = setControl
        self.dismissInfo = dismissInfo
        let currentProvider = agentProvider(state)
        _provider = State(initialValue: currentProvider)
        _model = State(initialValue: state.model ?? "")
        _effort = State(initialValue: state.effort ?? "")
    }

    var body: some View {
        let s = state
        let currentProvider = agentProvider(s)
        let sameProvider = provider == currentProvider
        let modelOptions = uniqueSessionOptions((sameProvider && (s.model?.isEmpty != false) ? [""] : [])
            + workProviderModels(provider, providers: providers)
            + (model.isEmpty ? [] : [model]))
        let allowedEfforts = workProviderEfforts(provider, model: model)
        let effortOptions = uniqueSessionOptions((sameProvider && (s.effort?.isEmpty != false) ? [""] : [])
            + (!effort.isEmpty && !allowedEfforts.contains(effort) ? [effort] : [])
            + allowedEfforts)
        let noop = sessionConfigIsNoop(
            currentProvider: currentProvider, currentModel: s.model ?? "", currentEffort: s.effort ?? "",
            provider: provider, model: model, effort: effort)
        let valid = !provider.isEmpty && workProviderSelectionIsValid(
            provider, model: model, effort: effort, allowOmitted: sameProvider)
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                InfoRow(label: "Provider", value: currentProvider)
            InfoRow(label: "模型", value: s.model?.isEmpty == false ? s.model! : "Provider 默认")
            InfoRow(label: "思考深度", value: s.effort?.isEmpty == false ? s.effort! : "Provider 默认")
            InfoRow(label: "控制权", value: s.control == "ownward" ? "ownward（可输入）" : (s.control == "external" ? "桌面终端" : "旁观（已释放输入权）"))
            if let t = s.tokens {
                let total = t.total ?? ((t.input ?? 0) + (t.output ?? 0))
                InfoRow(label: "token", value: String(format: "%.1fk", Double(total) / 1000))
            }
            if let c = s.ctxTokens { InfoRow(label: "上下文", value: String(format: "%.1fk", Double(c) / 1000)) }
            InfoRow(label: "最近活动", value: TimeFormat.ago(epochMs: s.lastActivityAt))
            approvalSection(s)
            Text("会话配置").font(.owLabel).foregroundStyle(OW.textDim).padding(.top, 16)
            let block = handoffBlockReason(s)
            Picker("Provider", selection: $provider) {
                ForEach(workEngines, id: \.key) { Text($0.label).tag($0.key) }
            }
            .pickerStyle(.segmented)
            .onChange(of: provider) { _, next in
                if next == currentProvider {
                    model = s.model ?? ""
                    effort = s.effort ?? ""
                } else {
                    model = workProviderHandoffModel(next)
                    effort = workProviderDefaultEffort(next, model: model)
                }
                handoffError = nil
            }
            .disabled(block != nil || switching)
            .padding(.top, 8)
            Picker("模型", selection: Binding(
                get: { model },
                set: { next in
                    model = next
                    let allowed = workProviderEfforts(provider, model: next)
                    if !(sameProvider && effort.isEmpty), !allowed.contains(effort) {
                        effort = workProviderDefaultEffort(provider, model: next)
                    }
                    handoffError = nil
                }
            )) {
                ForEach(modelOptions, id: \.self) { Text($0.isEmpty ? "Provider 默认" : $0).tag($0) }
            }
            .disabled(block != nil || switching)
            Picker("思考深度", selection: $effort) {
                ForEach(effortOptions, id: \.self) { Text($0.isEmpty ? "Provider 默认" : $0).tag($0) }
            }
            .disabled(block != nil || switching)
            Button(sameProvider ? "应用配置" : "切换引擎并应用") {
                Haptics.tap()
                confirmUnknown = false; handoffError = nil
                handoffTarget = provider; alertShown = true
            }
            .buttonStyle(.borderedProminent)
            .disabled(block != nil || switching || !valid || noop)
            .padding(.top, 8)
            if let block {
                Text(block).font(.owBodyS).foregroundStyle(OW.textDim).padding(.top, 4)
            } else if noop {
                Text("请选择不同的模型、思考深度或 Provider")
                    .font(.owBodyS).foregroundStyle(OW.textDim).padding(.top, 4)
            }
            if let handoffError {
                Text(handoffError).font(.owBodyS).foregroundStyle(OW.danger).padding(.top, 4)
            }
            // 接管租约切换（web detailHead 同款）：ownward → 可释放给桌面终端；observing → 接管回手机
            if s.operability != "read-only" {
                HStack(spacing: 8) {
                    if s.control == "ownward" {
                        Button("释放输入权") { Haptics.tap(); setControl("release") }.buttonStyle(.bordered)
                    } else if s.control == "observing" {
                        Button("接管输入") { Haptics.action(); setControl("take") }.buttonStyle(.borderedProminent)
                    }
                }
                .font(.owLabel)
                .padding(.top, 8)
            }
            // 会话谱系：接力链上每个引擎的原生会话 ID + 恢复命令（服务端拼好，这里只展示/复制）；没有 ref 的如实说
            if !s.lineage.isEmpty {
                Text("会话谱系与恢复命令").font(.owLabel).foregroundStyle(OW.textDim).padding(.top, 16)
                ForEach(s.lineage) { entry in
                    ForEach(Array(lineageRows(entry).enumerated()), id: \.offset) { _, row in
                        Text("\(entry.providerId) · \(row.label) · 模型 \(entry.model?.isEmpty == false ? entry.model! : "默认") · 深度 \(entry.effort?.isEmpty == false ? entry.effort! : "默认")")
                            .font(.owLabelS).foregroundStyle(OW.textDim).padding(.top, 8).padding(.bottom, 4)
                        if let cmd = row.cmd, !cmd.isEmpty {
                            HStack(spacing: 8) {
                                Text(cmd).font(.owMonoS).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                                Button("复制") { UIPasteboard.general.string = cmd; Haptics.selection() }.font(.owLabel)
                            }
                            .padding(.horizontal, 12).padding(.vertical, 8)
                            .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.s))
                        } else {
                            Text("尚无原生会话 ID").font(.owLabelS).foregroundStyle(OW.textDim)
                        }
                    }
                }
            }
            // 释放后在别的终端续聊的命令（服务端按 nativeRef 拼好），复制到剪贴板方便发给 Mac
            if let cmd = s.resume?.cmd, !cmd.isEmpty, s.control == "observing" {
                Text("在其他终端继续：").font(.owLabelS).foregroundStyle(OW.textDim)
                    .padding(.top, 12).padding(.bottom, 4)
                HStack(spacing: 8) {
                    Text(cmd).font(.owMonoS).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                    Button("复制") { UIPasteboard.general.string = cmd; Haptics.selection() }.font(.owLabel)
                }
                .padding(.horizontal, 12).padding(.vertical, 8)
                .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.s))
            }
                Spacer()
            }
            .padding(.horizontal, 24).padding(.top, 28)
        }
        .presentationBackground(OW.bg)
        .task { await store.loadApprovalInfo() }
        .alert(confirmUnknown ? "确认未知副作用后切换？" : (sameProvider ? "应用会话配置？" : "切换到 \(handoffTarget ?? "")？"), isPresented: $alertShown) {
            Button("取消", role: .cancel) { handoffTarget = nil; confirmUnknown = false }
            Button(confirmUnknown ? "理解风险，继续" : "确认切换") { Task { await confirmHandoff() } }
        } message: {
            Text(confirmUnknown
                ? "旧 Run 的执行结果未知，可能已经产生文件或命令副作用。继续接力不会重放旧命令，请先核对工作区状态。"
                : (sameProvider
                    ? "当前会话的有界历史会保留，新的模型和思考深度从下一轮生效。"
                    : "当前会话的有界历史会保留，新引擎将接力继续这个任务。"))
        }
    }

    /// 「审批」一节：三态档位（同会话头的胶囊，modeAvailability 判能不能切）+ 本任务记住的规则 + 最近 10 条已决定（谁答的、何时）
    @ViewBuilder
    private func approvalSection(_ s: AgentState) -> some View {
        Text(tr("审批", "Approvals")).font(.owLabel).foregroundStyle(OW.textDim).padding(.top, 16)
        if let mode = s.approvalMode {
            let avail = modeAvailability(providerId: s.providerId ?? s.backend, operability: s.operability, fullAccess: s.fullAccess, allowFullAccess: store.allowFullAccess)
            Picker(tr("审批档位", "Approval mode"), selection: Binding(get: { mode }, set: { m in Task { await store.setMode(m) } })) {
                ForEach(approvalModes, id: \.mode) { m in Text(m.label).tag(m.mode) }
            }
            .pickerStyle(.segmented)
            .disabled(!avail.can)
            .padding(.top, 6)
            let info = approvalModes.first { $0.mode == mode }
            Text(!avail.can ? avail.why : (info?.explain ?? "")).caption().padding(.top, 4)
            if avail.can, !avail.allAccess, mode != "all-access" { Text(avail.allWhy).caption() }
        } else {
            Text(tr("这个会话没有审批档位（老 daemon 或非 Runner 会话）", "This session has no approval mode (older daemon or not a Runner session).")).caption().padding(.top, 4)
        }
        if let err = store.approvalInfoError { Text(err).font(.owBodyS).foregroundStyle(OW.danger).padding(.top, 4) }
        Text(tr("本任务记住的规则", "Rules remembered for this task")).font(.owLabelS).foregroundStyle(OW.textDim).padding(.top, 10)
        if store.rules.isEmpty { Text(tr("没有", "None")).caption() }
        ForEach(store.rules) { r in
            HStack(spacing: 6) {
                Text(r.kind == "bash" ? tr("命令", "Command") : tr("工具", "Tool")).font(.owLabelS).foregroundStyle(OW.textDim)
                Text(r.pattern).font(.owMonoS).lineLimit(1)
                Spacer(minLength: 4)
                Text(r.expiresAt.map { tr("到 ", "until ") + dateTimeLabel($0, timezone: store.timezone) } ?? tr("本任务内", "Within this task")).font(.owLabelS).foregroundStyle(OW.textDim)
                if r.hits > 0 { Text(tr("用过 \(r.hits) 次", "Used \(r.hits) times")).font(.owLabelS).foregroundStyle(OW.textDim) }
            }
            .padding(.vertical, 2)
        }
        Text(tr("最近已决定", "Recently decided")).font(.owLabelS).foregroundStyle(OW.textDim).padding(.top, 10)
        if store.decided.isEmpty { Text(tr("没有", "None")).caption() }
        ForEach(Array(store.decided.enumerated()), id: \.offset) { _, d in
            let o = outcomeText(d)
            VStack(alignment: .leading, spacing: 1) {
                Text(pendingSentence(d).replacingOccurrences(of: tr("需要你批准 ", "Approve "), with: "")).font(.owBodyS).lineLimit(1)
                Text([o.by, o.what, TimeFormat.ago(iso: d.outcome?.at ?? d.requestedAt)].filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
            }
            .padding(.vertical, 2)
        }
    }

    private func confirmHandoff() async {
        guard let target = handoffTarget, !switching else { return }
        let currentProvider = agentProvider(state)
        guard !sessionConfigIsNoop(
            currentProvider: currentProvider, currentModel: state.model ?? "", currentEffort: state.effort ?? "",
            provider: target, model: model, effort: effort) else {
            handoffTarget = nil; confirmUnknown = false; handoffError = "配置没有变化"
            return
        }
        guard workProviderSelectionIsValid(
            target, model: model, effort: effort, allowOmitted: target == currentProvider
        ) else {
            handoffTarget = nil; confirmUnknown = false; handoffError = "所选模型不支持这个思考深度"
            return
        }
        switching = true
        let outcome = await store.handoff(
            to: target, model: model, effort: effort,
            reason: target == currentProvider ? "manual-reconfigure" : "manual-handoff",
            confirmUnknownOutcome: confirmUnknown)
        switching = false
        switch outcome {
        case .ok:
            handoffTarget = nil; confirmUnknown = false
            dismissInfo()
        case .needsConfirm:
            // 换成确认文案重新弹（服务端 SESSION_HANDOFF_UNKNOWN_CONFIRM_REQUIRED）
            confirmUnknown = true; alertShown = true
        case .failed(let msg):
            handoffTarget = nil; confirmUnknown = false
            handoffError = msg
        }
    }
}

func agentProvider(_ state: AgentState) -> String {
    if let providerId = state.providerId, !providerId.isEmpty { return providerId }
    return state.backend.isEmpty ? "claude" : state.backend
}

/// 标题栏副标题：引擎 · 模型 · 深度（空值写「默认」，别把三段里的某一段悄悄省掉）
func sessionIdentityLabel(_ state: AgentState) -> String {
    "\(agentProvider(state)) · \(state.model?.isEmpty == false ? state.model! : "默认模型") · \(state.effort?.isEmpty == false ? state.effort! : "默认深度")"
}

/// 额度胶囊：按会话引擎取对应家的窗口，写法对齐 web 头部 / statusline 的「5h 46%(3h10m)」——
/// 括号里是距重置时间。拿不到返回 nil（不画），空着比错数字好
func usageLabel(_ usage: ProviderUsage?, now: Date = Date()) -> String? {
    guard let windows = usage?.windows, !windows.isEmpty else { return nil }
    return "额度 " + windows.map { w in
        let eta = usageEta(w.resetsAt, now: now)
        return "\(w.label) \(Int(w.percent.rounded()))%" + (eta.isEmpty ? "" : "(\(eta))")
    }.joined(separator: " · ")
}

/// 距重置：2d2h / 3h10m / 45m；已过期或解析不了给空串
func usageEta(_ iso: String?, now: Date = Date()) -> String {
    guard let iso, let at = parseISODate(iso) else { return "" }
    let mins = Int((at.timeIntervalSince(now) / 60).rounded())
    guard mins > 0 else { return "" }
    let d = mins / 1440, h = (mins % 1440) / 60, m = mins % 60
    if d > 0 { return "\(d)d" + (h > 0 ? "\(h)h" : "") }
    if h > 0 { return "\(h)h" + (m > 0 ? "\(m)m" : "") }
    return "\(m)m"
}

/// 最满的那个窗口过 70%/90% 变色（web/tasks.js 同阈值）：0 正常 / 1 警告 / 2 危险
func usageSeverity(_ usage: ProviderUsage?) -> Int {
    let worst = usage?.windows.map(\.percent).max() ?? 0
    return worst >= 90 ? 2 : worst >= 70 ? 1 : 0
}

func usageColor(_ severity: Int) -> Color { severity >= 2 ? OW.danger : severity == 1 ? OW.warn : OW.textDim }

/// 服务端出口已统一成标准 ISO（有无毫秒都可能）；formatter 不做全局单例，避开 Sendable 检查
func parseISODate(_ s: String) -> Date? {
    let withFraction = ISO8601DateFormatter(); withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = withFraction.date(from: s) { return d }
    let plain = ISO8601DateFormatter(); plain.formatOptions = [.withInternetDateTime]
    return plain.date(from: s)
}

/// 谱系一条 Session 展开成若干行：被 /new 换掉的旧 ref 在前，当前 ref 在后
func lineageRows(_ entry: SessionLineageEntry) -> [(label: String, cmd: String?)] {
    entry.previousRefs.map { ("已被 /new 换掉", $0.resume?.cmd) }
        + [(entry.current ? "当前" : "已接力" + (entry.reason.map { "：\($0)" } ?? ""), entry.resume?.cmd)]
}

func sessionConfigIsNoop(currentProvider: String, currentModel: String, currentEffort: String,
                         provider: String, model: String, effort: String) -> Bool {
    currentProvider == provider && currentModel == model && currentEffort == effort
}

private func uniqueSessionOptions(_ values: [String]) -> [String] {
    values.reduce(into: []) { result, value in
        if !result.contains(value) { result.append(value) }
    }
}

/// 只有「旧 Run 结果未知」这一个策略错误值得二次确认；其他错误如实展示（android 同款）
func needsUnknownHandoffConfirmation(_ error: Error) -> Bool {
    (error as? ApiError)?.errorCode == "SESSION_HANDOFF_UNKNOWN_CONFIRM_REQUIRED"
}

/// 会话当前不能接力的原因；nil = 可以切（android TaskDetailScreen.handoffBlockReason 同款口径）
func handoffBlockReason(_ s: AgentState) -> String? {
    if s.control != "ownward" { return "仅 ownward 持有输入权时可切换" }
    if s.turn == "running" { return "当前轮次运行中，请等待结束或先中断" }
    if !s.pending.isEmpty { return "有待处理的审批，请先确认" }
    if !s.queued.isEmpty { return "有排队消息，请先等待发送或撤回" }
    if s.operability == "read-only" { return "会话已归档，不能切换" }
    return nil
}
