// 主助手页（最小版，web/src/assistant/AssistantView.tsx 的手机端）：从「工作」的 ask 卡或 ＋ 新建进来。
// GET /api/assistant 按「一件事一块」画（UI/AssistantModel.swift asThreads，有单测）：你的一问、Ownward 的派发卡（点进那件事）、
// 角色带回的结论（先露第一段）、选角色卡（点一个 → POST /api/assistant/choose）、没处理完的「重发」。底部输入框发 /api/assistant/send。
// 没有 SSE：正在安排、或有角色在答（了解情况在跑）时 1.5s 一轮，平时 10s（仅前台可见）。派发卡的状态读看板（/api/work/items，同一轮一起拉）。
// ask_user 卡（askUser）：画成选项卡（AssistantCards.swift AskUserCard），提交 = /api/assistant/send 带 answers；同一张卡没回包
// 再点复用同一个 clientMutationId，服务端回「这张卡已经答过了」也算成功。不点卡、直接在输入框打字回答也行。
// 多角色编排阶段 1：每一问下面、回话上面一张「了解情况」卡（activity），输入框上方一行「正在问 ERP…」，mode=simple 时页头
// 与那条回话上一枚「简化模式」芯片；对不上哪一问的 consult 进对话最末独立的「其他了解情况」块。老 daemon 没这些字段：都不画。
import SwiftUI

@MainActor @Observable
final class AssistantStore {
    let client: OwnwardClient
    var state: AssistantState?
    var work: [WorkItem] = []
    var topics: [TopicView] = []
    var activeEngine: ActiveEngineResponse?
    var error: String?
    var notice: String?
    var sending = false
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
        do {
            let next = try await client.assistant()
            if next != state { state = next }
            error = nil
        } catch { self.error = error.userMessage }
        if let w = try? await client.workItems() { work = w.items }
        if let tp = try? await client.topics() { topics = tp.topics }
        if let ae = try? await client.activeEngine(), ae.ok { activeEngine = ae }
    }

    /// 正在安排、或有角色在答（了解情况在跑）时 1.5s，平时 10s（和 web / Android 一致：在问的那条转成「答了」不该晚 10 秒才看到）
    var pollInterval: Duration {
        let busy = !(state?.busy.isEmpty ?? true)
            || (state?.activity.contains { $0.state == "running" } ?? false)
            || topics.contains { $0.status == "open" || $0.status == "verifying" }
        return busy ? .milliseconds(1500) : .seconds(10)
    }

    func send(_ text: String, cid: String, resendOf: String? = nil, threadId: String? = nil) async -> Bool {
        sending = true
        defer { sending = false }
        do {
            let r = try await client.assistantSend(text: text, clientMutationId: cid, resendOf: resendOf, threadId: threadId)
            if !r.ok { throw ApiError(code: 200, message: r.msg.isEmpty ? tr("没发出去", "Not sent") : r.msg) }
            Haptics.success()
            await refresh()
            return true
        } catch { notice = error.userMessage; Haptics.error(); return false }
    }

    func choose(askId: String, roleId: String) async {
        do {
            let r = try await client.assistantChoose(askId: askId, roleId: roleId)
            notice = r.msg.isEmpty ? tr("已派出", "Dispatched") : r.msg
            Haptics.success()
        } catch { notice = error.userMessage; Haptics.error() }
        await refresh()
    }

    /// 按 id 重发：这里的 m.text 可能是截短版（长材料只下发开头），原文由服务端从线程里取
    func resend(_ m: AssistantMsg) async {
        _ = await send(m.text, cid: mutationId(), resendOf: m.id)
        if notice == nil { notice = tr("已重发", "Resent") }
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
    @State private var text = ""
    @State private var cid = mutationId()
    @State private var continuingKey: String? = nil
    @State private var continuingTitle = ""
    @State private var scrolledToFocus = false
    @State private var showEngineSheet = false
    @FocusState private var focused: Bool

    init(client: OwnwardClient, focusKey: String = "", isRootTab: Bool = false, openItem: @escaping (String) -> Void, openDispatch: @escaping () -> Void = {}, openNew: (() -> Void)? = nil) {
        self.client = client; self.focusKey = focusKey; self.isRootTab = isRootTab; self.openItem = openItem; self.openDispatch = openDispatch; self.openNew = openNew
        _store = State(initialValue: AssistantStore(client: client))
    }

    var body: some View {
        let st = store.state
        let threads = asThreads(st)
        let lookup = taskLookup(from: store.work)
        let consults = activityByThread(st)
        let asking = runningRoles(st)
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    HStack(alignment: .center, spacing: 6) {
                        DraftHead(target: .assistant)
                        if st?.mode == "simple" { SimpleModeChip() }
                        Button {
                            Haptics.tap()
                            showEngineSheet = true
                        } label: {
                            HStack(spacing: 4) {
                                Circle().fill(OW.accent).frame(width: 6, height: 6)
                                Text(globalEnginePillLabel(store.activeEngine))
                                    .font(.owLabelS).foregroundStyle(OW.text).lineLimit(1)
                                Image(systemName: "chevron.down")
                                    .font(.system(size: 9, weight: .semibold)).foregroundStyle(OW.textDim)
                            }
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .background(OW.surface2, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .padding(.trailing, 16)
                    }
                    ErrorBanner(message: st == nil ? store.error.map { tr("主助手暂时无法载入：", "The assistant couldn't load: ") + $0 } : store.error.map { tr("刷新失败，下面是上一次拿到的内容：", "Refresh failed. Showing the last loaded content: ") + $0 })
                    if st == nil && store.error == nil {
                        HStack(spacing: 8) { ProgressView(); Text(tr("正在载入…", "Loading…")).caption() }.padding(.horizontal, 16)
                    } else if let st, threads.isEmpty {
                        Text(tr("说一句要办的事，比如「派发弹窗的最近目录排序不对，改一下」。它会交给对应的角色，派出去的任务在这里能看到进展。", "Say what needs doing, e.g. “The recent-folders order in the dispatch dialog is wrong, fix it.” It hands the work to the right role, and you can follow dispatched tasks here."))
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
                        ForEach(threads) { g in
                            let ids = threadDispatchedIds[g.key] ?? []
                            let blockTopics = store.topics.filter { ids.contains($0.masterTaskId) }
                            AssistantBlock(g: g, st: st, state: asThreadState(g, st, task: lookup), work: store.work, focused: g.key == focusKey || g.key == continuingKey,
                                           consults: consults.byThread[g.key] ?? [], topics: blockTopics, store: store,
                                           openItem: openItem, openDispatch: openDispatch,
                                           onContinue: {
                                               continuingKey = g.key
                                               continuingTitle = String((g.user?.text ?? g.items.first?.text ?? "").split(whereSeparator: \.isNewline).first ?? "").trimmingCharacters(in: .whitespaces).prefix(36).description
                                               focused = true
                                           },
                                           choose: { a, r in Task { await store.choose(askId: a, roleId: r) } },
                                           resend: { m in Task { await store.resend(m) } })
                                .id(g.key)
                        }
                        if !st.busy.isEmpty {
                            HStack(spacing: 10) { ThinkingDots(); Text(tr("正在安排 · 看看交给谁", "Arranging · deciding who takes it")).caption() }.padding(.horizontal, 16)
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
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.vertical, 8)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: threads.count) {
                // 有焦点块（从 ask 卡进来）先滚到它一次；之后新内容贴底
                if !focusKey.isEmpty, !scrolledToFocus, threads.contains(where: { $0.key == focusKey }) {
                    scrolledToFocus = true
                    // 同一帧里滚：LazyVStack 还没按新内容排版，defaultScrollAnchor(.bottom) 会把它盖回最底；等一拍再滚。
                    // 顶对齐：ask_user 卡那一块往往比一屏高，居中只露出中间
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(150))
                        proxy.scrollTo(focusKey, anchor: .top)
                    }
                } else {
                    withOWAnimation(.snappy) { proxy.scrollTo("bottom", anchor: .bottom) }
                }
            }
        }
        .background(OW.bg)
        .safeAreaBar(edge: .bottom) {
            VStack(spacing: 0) {
                if !asking.isEmpty {
                    HStack(spacing: 8) {
                        ThinkingDots()
                        Text(tr("正在问 \(joinNames(asking))…", "Asking \(joinNames(asking))…")).font(.owLabelS).foregroundStyle(OW.textDim)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 20).padding(.vertical, 4)
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.updatesFrequently)
                }
                if let ck = continuingKey, !ck.isEmpty {
                    HStack(spacing: 8) {
                        Text(tr("正在续", "Continuing")).font(.owLabelS).foregroundStyle(OW.accent)
                        Text(continuingTitle).font(.owBodyS).foregroundStyle(OW.text).lineLimit(1)
                        Spacer(minLength: 0)
                        Button(tr("取消", "Cancel")) { continuingKey = nil; continuingTitle = "" }.font(.owLabelS).buttonStyle(.borderless)
                    }
                    .padding(.horizontal, 20).padding(.vertical, 4)
                }
                PlainComposer(text: $text, placeholder: (continuingKey?.isEmpty == false) ? tr("接着「\(continuingTitle)」说…", "Continue “\(continuingTitle)”…") : tr("跟 Ownward 说要办的事", "Tell Ownward what needs doing"), busy: store.sending, focused: $focused) {
                    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !t.isEmpty else { return }
                    let tid = continuingKey
                    Task { if await store.send(t, cid: cid, threadId: tid) { text = ""; continuingKey = nil; continuingTitle = ""; cid = mutationId() } }
                }
            }
        }
        .toast($store.notice)
        .toolbar(isRootTab ? .visible : .hidden, for: .tabBar)
        .navigationTitle(isRootTab ? tr("主对话", "Assistant") : "Ownward").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let openNew {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { Haptics.tap(); openNew() } label: { Image(systemName: "plus") }
                        .accessibilityLabel(tr("新建", "New"))
                }
            }
        }
        .refreshable { await store.refresh() }
        .poll(id: "assistant") { await store.refresh(); return store.pollInterval }
        .sheet(isPresented: $showEngineSheet) {
            EngineTupleSheet(
                client: client,
                mode: .globalDefault(current: store.activeEngine, onApplied: { store.activeEngine = $0 })
            )
            .presentationDetents([.medium, .large])
        }
    }
}

/// 一件事一块：状态 + 你的一问 + Ownward 的回复（派发卡 / 选角色卡）+ 角色带回的结论
private struct AssistantBlock: View {
    let g: AssistantThread
    let st: AssistantState
    let state: ThreadState
    let work: [WorkItem]
    let focused: Bool
    /// 这一问下面的「了解情况」（activityByThread 挂到这一块的）
    let consults: [AssistantActivity]
    let topics: [TopicView]
    let store: AssistantStore
    let openItem: (String) -> Void
    let openDispatch: () -> Void
    let onContinue: () -> Void
    let choose: (_ askId: String, _ roleId: String) -> Void
    let resend: (AssistantMsg) -> Void

    var body: some View {
        let tone: Color = switch state.key { case .run: OW.success; case .ask: OW.warn; case .bad: OW.danger; case .done: OW.textDim }
        let turns = g.turns.isEmpty ? [AssistantTurn(key: g.key, user: g.user, items: g.items, lastTs: g.lastTs)] : g.turns
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                StatusDot(color: tone)
                Text(state.label).font(.owLabelS).foregroundStyle(tone)
                if turns.count > 1 { Text(tr("\(turns.count) 轮", "\(turns.count) turns")).font(.owLabelS).foregroundStyle(OW.textDim) }
                Spacer()
                Text(TimeFormat.ago(iso: g.lastTs)).font(.owLabelS).foregroundStyle(OW.textDim)
                if g.user != nil { Button(tr("接着说", "Follow up")) { Haptics.tap(); onContinue() }.font(.owLabelS).buttonStyle(.borderless) }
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
                        Text(u.text).listBody().lineLimit(8).textSelection(.enabled)
                        if st.orphans.contains(u.id) {
                            HStack {
                                Text(tr("这句没处理完（daemon 重启了）", "This wasn't finished (the daemon restarted)")).font(.owBodyS).foregroundStyle(OW.danger)
                                Button(tr("重发", "Resend")) { Haptics.action(); resend(u) }.font(.owLabel).buttonStyle(.bordered)
                            }
                        }
                    }
                } else if idx == 0 {
                    Text(tr("较早的一问（已不在最近的记录里）", "An earlier question (no longer in recent history)")).caption()
                }
                ForEach(turn.items) { m in
                    if m.error == true {
                        // 安排失败（分派引擎出错）：原话重发一次
                        HStack(alignment: .firstTextBaseline) {
                            Text(m.text).font(.owBodyS).foregroundStyle(OW.danger)
                            if let u = turn.user, m.id == turn.items.last(where: { $0.error == true })?.id {
                                Button(tr("重发", "Resend")) { Haptics.action(); resend(u) }.font(.owLabel).buttonStyle(.bordered)
                            }
                        }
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
                                            toggle: { q, l in store.togglePick(card, q, l) },
                                            submit: { Task { await store.answer(card) } })
                            } else if !m.text.isEmpty { MarkdownText(text: m.text).textSelection(.enabled) }   // 主会话的回话基本是 markdown（web 用 Md）；error 回话、你自己的话仍是纯文本
                            if let d = m.dispatch { DispatchCard(d: d, work: work) { openItem(d.taskId) } }
                            if let ask = m.ask { AskCard(m: m, ask: ask, resolved: st.resolvedAsks.contains(m.id), choose: choose, openDispatch: openDispatch) }
                        }
                    }
                }
            }
        }
        .padding(12)
        .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.l))
        .overlay(RoundedRectangle(cornerRadius: OWRadius.l).strokeBorder(focused ? OW.accent : .clear, lineWidth: 1.5))
        .padding(.horizontal, 12)
    }
}

/// Ownward 的派发卡：派给了谁、那件事现在怎样（读看板那张卡的一句状态），点进那件事
private struct DispatchCard: View {
    let d: AssistantDispatch
    let work: [WorkItem]
    let open: () -> Void

    var body: some View {
        let it = work.first { $0.id == d.taskId || $0.links.sessionId == d.taskId }
        let name = d.roleName.flatMap { $0.isEmpty ? nil : $0 } ?? d.project.flatMap { $0.isEmpty ? nil : $0 } ?? tr("任务", "Tasks")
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
                    Text(it.map { itemStatus($0).text } ?? d.taskId).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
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
