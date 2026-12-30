// 一条导航栈记录只渲染收到的那个话题。旧 daemon 忽略 threadId 时同样按根 id 过滤。
import SwiftUI
import PhotosUI
import UniformTypeIdentifiers

struct AssistantView: View {
    let client: OwnwardClient
    let openItem: (String) -> Void
    let openDispatch: () -> Void
    let newChat: () -> Void
    let handoff: (String) -> Void
    @Environment(\.scenePhase) private var scenePhase

    @Environment(ApprovalCenter.self) private var approvals
    @State private var store: AssistantStore
    @State private var reply = ""
    @State private var quote: QuoteDraft?
    @State private var retry = AssistantDraftRetry()
    @State private var engine: ActiveEngineSpec?
    @State private var timezone: String?
    @State private var photos: [PhotosPickerItem] = []
    @State private var images: [PendingImage] = []
    @State private var uploads: [AssistantUpload] = []
    @State private var uploadScope: String?
    @State private var uploading = 0
    @State private var importing = false
    @State private var scrollTrigger = 0
    @State private var submittingReply = false
    @FocusState private var focused: Bool

    init(client: OwnwardClient, focusKey: String, justSent: Bool, openItem: @escaping (String) -> Void,
         openDispatch: @escaping () -> Void, newChat: @escaping () -> Void, handoff: @escaping (String) -> Void) {
        self.client = client
        self.newChat = newChat
        self.handoff = handoff
        self.openItem = openItem
        self.openDispatch = openDispatch
        _store = State(initialValue: AssistantStore(client: client, focusKey: focusKey, justSent: justSent))
    }

    private var pendingIds: Set<String> {
        Set(approvals.pending.compactMap(\.workID))
    }

    private var requests: [PendingDecision] {
        guard let thread = store.thread, let state = store.state else {
            return approvals.items.filter { $0.decision.workItemId == .item("as:" + store.focusKey) }
        }
        return approvals.items.filter { assistantOwns($0.decision, thread: thread, state: state) }
    }

    var body: some View {
        VStack(spacing: 0) {
            if let incident = store.state?.breaker { AssistantBreakerBanner(incident: incident) }
            if let error = store.error {
                HStack {
                    Text(error).font(.owBodyS).foregroundStyle(OW.danger)
                    Spacer()
                    Button(tr("重试", "Retry")) { Task { await store.refresh() } }
                }
                .padding(.horizontal, 16).frame(minHeight: 44)
            }
            if let st = store.state, let thread = store.thread {
                conversation(thread, state: st)
                    .toolbar { heading(thread, state: st) }
            } else if store.state != nil {
                ContentUnavailableView(tr("找不到这个会话", "Chat unavailable"), systemImage: "bubble.left",
                    description: Text(tr("请从会话列表重新搜索，或检查服务端版本。", "Search again from Chats or check your server version.")))
            } else if store.error == nil {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Spacer()
            }
        }
        .background(OW.bg)
        .safeAreaBar(edge: .bottom) {
            if !requests.isEmpty {
                ScrollView { InlineRequests(items: requests) }
                    .frame(maxHeight: 240).background(.ultraThinMaterial)
            } else if let st = store.state, let thread = store.thread {
                composer(thread, state: st)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toast($store.notice)
        .actionToast($store.actionToast)
        .onChange(of: pendingIds, initial: true) { _, ids in store.pendingIds = ids }
        .onChange(of: scenePhase) { _, phase in if phase != .active { store.cancelHandoff() } }
        .onDisappear { store.cancelHandoff() }
        .onChange(of: focused) { _, editing in if editing { store.cancelHandoff() } }
        .onChange(of: submittingReply ? nil : store.handoffTarget) { _, target in
            guard let target else { return }
            store.cancelHandoff()
            guard scenePhase == .active, requests.isEmpty, reply.isEmpty, quote == nil, images.isEmpty,
                  uploads.isEmpty, uploading == 0, !importing, !focused else { return }
            handoff(target)
        }
        .task { timezone = try? await client.state().timezone }
        .poll(id: store.focusKey) { await store.refresh(); return store.pollInterval }
        .onChange(of: photos) { _, items in
            guard !items.isEmpty else { return }
            photos = []
            addPhotos(items)
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls): addFiles(urls)
            case .failure(let error): store.notice = error.userMessage
            }
        }
    }

    @ToolbarContentBuilder private func heading(_ thread: AssistantThread, state st: AssistantState) -> some ToolbarContent {
        let state = asThreadState(thread, st, task: taskLookup(from: store.work))
        let archived = isThreadArchived(thread, st)
        let canArchive = requests.isEmpty && store.workAvailable && canArchiveThread(thread, status: state, work: store.work, pending: pendingIds)
        let shift = threadShiftTaskId(thread)
        ToolbarItem(placement: .principal) {
            VStack(spacing: 1) {
                Text(threadBriefTitle(thread)).font(.owBodyM.weight(.semibold)).lineLimit(1)
                Text([store.assistantName, archived ? tr("已归档", "Archived") : state.label].joined(separator: " · "))
                    .font(.owLabelM).foregroundStyle(OW.textDim).lineLimit(1)
            }
        }
        if canArchive || archived || !shift.isEmpty {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    if !shift.isEmpty {
                        Button(tr("打开完整会话", "Open full session"), systemImage: "bubble.left.and.bubble.right") { openItem(shift) }
                    }
                    if canArchive || archived {
                        Button(archived ? tr("恢复会话", "Restore chat") : tr("归档会话", "Archive chat"),
                               systemImage: archived ? "tray.and.arrow.up" : "archivebox") {
                            archive(thread, archived: !archived)
                        }
                    }
                } label: { Image(systemName: "ellipsis") }
                .accessibilityLabel(tr("会话操作", "Chat actions"))
            }
        }
    }

    private func archive(_ thread: AssistantThread, archived: Bool) {
        Task { await store.archive(threadId: thread.key, title: threadBriefTitle(thread), archived: archived) }
    }

    private func conversation(_ thread: AssistantThread, state st: AssistantState) -> some View {
        let ids = Set(thread.turns.map(\.key))
        let controls = visibleTurnControls(st, turnIds: ids)
        let consults = activityByThread(st).byThread[thread.key] ?? []
        return ConversationScroll(followKey: thread.lastTs, scrollToBottomTrigger: scrollTrigger) {
            ForEach(Array(thread.turns.enumerated()), id: \.element.key) { idx, turn in
                messages(turn, idx: idx, st: st, readOnly: isThreadArchived(thread, st))
                    .padding(.horizontal, 16).padding(.vertical, 10)
            }
            if !consults.isEmpty { ConsultCard(list: consults).padding(16) }
            if controls.isEmpty, st.busy.contains(where: ids.contains), st.breaker == nil {
                HStack {
                    ThinkingDots()
                    Text(tr("正在处理", "Working")).caption()
                }.padding(16)
            }
            AssistantControls(client: client, state: st, controls: controls, notice: { store.notice = $0 }) {
                await store.refresh()
            }
        }
        .conversationSharing { ShareLine.thread(thread) }
        .environment(\.quoteMessage, canQuote(thread, st) ? beginQuote(thread.key) : nil)
        .refreshable { await store.refresh() }
    }

    private func canQuote(_ thread: AssistantThread, _ st: AssistantState) -> Bool {
        requests.isEmpty && !store.sending && !isThreadArchived(thread, st) && canContinueThread(thread)
    }

    private func beginQuote(_ key: String) -> @MainActor (String, String, String) -> Void {
        { id, role, text in
            guard let thread = store.thread, thread.key == key, let state = store.state, canQuote(thread, state),
                  let draft = QuoteDraft(scope: key, messageId: id, role: role, text: text) else { return }
            store.cancelHandoff()
            quote = draft
            focused = true
        }
    }

    private func messages(_ turn: AssistantTurn, idx: Int, st: AssistantState, readOnly: Bool) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            if let u = turn.user {
                VStack(alignment: .trailing, spacing: 8) {
                    if !u.text.isEmpty {
                        UserBubble(text: u.text, quote: u.quote)
                            .accessibilityElement(children: .combine)
                            .accessibilityLabel(tr("我", "Me"))
                            .accessibilityValue(Text(u.text))
                            .messageActions(UserMessageParser.parse(u.text).body, line: ShareLine(id: u.id, user: true, text: u.text), quoteID: u.id)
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
                            if !readOnly {
                                Button(tr("重发", "Resend")) { Haptics.action(); Task { await store.resend(u) } }.font(.owLabel).buttonStyle(.bordered)
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.leading, 40)
            } else if idx == 0 && turn.items.contains(where: { !($0.replyTo ?? "").isEmpty }) {
                Text(tr("较早的一问（已不在最近的记录里）", "An earlier question (no longer in recent history)")).caption()
            }
            ForEach(turn.items) { m in
                let bodyText = m.shift != nil ? shiftMessageBody(m) : m.text
                if isRealErrorMsg(m) {
                    HStack(alignment: .firstTextBaseline) {
                        SelectableText(bodyText, style: .footnote, color: OW.danger, plain: true).messageActions(bodyText)
                        if !readOnly, let u = turn.user, m.id == turn.items.last(where: isRealErrorMsg)?.id {
                            Button(tr("重发", "Resend")) { Haptics.action(); Task { await store.resend(u) } }.font(.owLabel).buttonStyle(.bordered)
                        }
                    }
                } else if isShiftAlertMsg(m) {
                    MarkdownText(text: bodyText)
                        .messageActions(bodyText, line: ShareLine(id: m.id, user: false, text: bodyText), quoteID: m.id)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                        .background(OW.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous).strokeBorder(OW.warn.opacity(0.45), lineWidth: 1))
                } else if let r = m.report {
                    ReportBlock(m: m, r: r, openItem: openItem)
                } else {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Image("ShibaAvatar").resizable().scaledToFill()
                                .frame(width: 20, height: 20).clipShape(RoundedRectangle(cornerRadius: 6))
                                .accessibilityHidden(true)
                            Text(store.assistantName).font(.owLabelM).foregroundStyle(OW.textSecondary)
                            if m.mode == "simple" { SimpleModeChip() }
                        }
                        if let card = m.askUser {
                            AskUserCard(card: card, picks: store.picks(for: card), sending: store.askSending.contains(card.id), sent: store.askSent.contains(card.id),
                                        toggle: { q, l in store.togglePick(card, q, l) },
                                        submit: { Task { await store.answer(card) } }).disabled(readOnly)
                        } else if !bodyText.isEmpty {
                            MarkdownText(text: bodyText).messageActions(bodyText, line: ShareLine(id: m.id, user: false, text: bodyText), quoteID: m.id)
                        }
                        if let d = m.dispatch { DispatchCard(d: d, work: store.work) { openItem(d.taskId) } }
                        if let ask = m.ask { AskCard(m: m, ask: ask, resolved: st.resolvedAsks.contains(m.id), choose: { a, r in Task { await store.choose(askId: a, roleId: r) } }, openDispatch: openDispatch).disabled(readOnly) }
                    }
                }
            }
        }
    }

    @ViewBuilder private func composer(_ thread: AssistantThread, state st: AssistantState) -> some View {
        if isThreadArchived(thread, st) {
            Button(tr("恢复会话", "Restore chat"), systemImage: "tray.and.arrow.up") {
                archive(thread, archived: false)
            }.frame(minHeight: 44)
        } else if canContinueThread(thread) {
            VStack(alignment: .leading, spacing: 0) {
                DraftEngineBar(client: client, selection: $engine, defaultEngine: st.replyEngine, timezone: timezone)
                ComposerBar(
                    text: $reply, pendingImages: $images, pickerItems: $photos,
                    canSend: !store.sending, busy: store.sending,
                    sendBlocked: client.codexFast.blocksSend((engine ?? st.replyEngine)?.provider),
                    quote: quote, onCancelQuote: { quote = nil },
                    placeholder: tr("回复主助手…", "Reply to assistant…"),
                    onSend: { Task { await send(thread.key) } },
                    pendingUploads: uploads, uploadingCount: uploading,
                    onRemoveUpload: removeFile, onPickFiles: { importing = true }, focused: $focused
                )
            }.disabled(store.sending).background(.ultraThinMaterial)
        }
    }

    private func send(_ key: String) async {
        guard !client.codexFast.blocksSend((engine ?? store.state?.replyEngine)?.provider) else { return }
        let text = reply.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let thread = store.thread, thread.key == key, let state = store.state, canQuote(thread, state),
              uploading == 0, !text.isEmpty || !images.isEmpty || !uploads.isEmpty,
              quote?.allowsReply(text, in: key) != false else { return }
        if resetsAssistantContext(text, hasAttachments: !images.isEmpty || !uploads.isEmpty) {
            store.cancelHandoff()
            reply = ""
            focused = false
            newChat()
            return
        }
        submittingReply = true
        defer { submittingReply = false }
        let cid = retry.key(text: text, images: images.map(\.id), uploadScope: uploadScope, uploads: uploads, engine: engine, quote: quote?.quote)
        guard await store.send(text, cid: cid, threadId: key, engine: engine, images: images.map(\.payload),
                               uploadScope: uploads.isEmpty ? nil : uploadScope, quote: quote?.quote) else { return }
        quote = nil
        reply = ""
        engine = nil
        images = []
        uploads = []
        uploadScope = nil
        retry = AssistantDraftRetry()
        scrollTrigger += 1
        focused = false
    }

    private func addPhotos(_ items: [PhotosPickerItem]) {
        let remaining = max(0, ImageEncoder.maxImages - images.count)
        uploading += 1
        Task {
            defer { uploading -= 1 }
            let (loaded, failed) = await PendingImage.load(Array(items.prefix(remaining)))
            images = Array((images + loaded).prefix(ImageEncoder.maxImages))
            if items.count > remaining || failed > 0 {
                store.notice = tr("部分图片读取失败或超过限制", "Some images failed or exceeded the limit")
            }
        }
    }

    private func addFiles(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        let scope = uploadScope ?? UploadLimits.newDraftScope()
        uploadScope = scope
        uploading += urls.count
        Task {
            for url in urls {
                let bytes = uploads.reduce(Int64(0)) { $0 + $1.bytes }
                if let file = await store.uploadFile(scope: scope, url: url, existingCount: uploads.count, existingTotalBytes: bytes) {
                    retry = AssistantDraftRetry()
                    uploads.removeAll { $0.name == file.name }
                    uploads.append(file)
                }
                uploading -= 1
            }
        }
    }

    private func removeFile(_ name: String) {
        guard let scope = uploadScope else { return }
        uploading += 1
        Task {
            defer { uploading -= 1 }
            if await store.removeUpload(scope: scope, name: name) { uploads.removeAll { $0.name == name } }
        }
    }
}

/// 列表中只呈现缺少话题锚点的控制项，详情中只呈现属于该话题的项。两处使用相同的控制与确认逻辑。
struct AssistantControls: View {
    let client: OwnwardClient
    let state: AssistantState
    let controls: [AssistantTurnControl]
    let notice: (String) -> Void
    let refresh: @MainActor () async -> Void
    @State private var busy = false
    @State private var stopping: String?

    var body: some View {
        ForEach(Array(controls.enumerated()), id: \.offset) { _, control in
            AssistantTurnControlsCard(
                state: state, control: control, busy: busy, stoppingCommandId: stopping,
                onStop: { submit("stop", target: $0) },
                onWithdraw: { submit("withdraw", target: $0) },
                onResolve: { submit("resolve", target: $0, confirm: "MARK_UNKNOWN_OUTCOME") }
            )
        }
    }

    private func submit(_ action: String, target: String, confirm: String? = nil) {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                let result = try await client.assistantControl(action: action, target: target, confirm: confirm).requireOk()
                if action == "stop" { stopping = target }
                notice(result.msg.isEmpty ? tr("已处理", "Done") : result.msg)
                Haptics.success()
            } catch {
                notice(error.userMessage)
                Haptics.error()
            }
            await refresh()
        }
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
                                Text(head.title).font(.owLabel).foregroundStyle(OW.text).lineLimit(2)
                                if let d = head.detail, !d.isEmpty {
                                    Text(d).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                                }
                                if !metaParts.isEmpty || !meta.errors.isEmpty || !meta.context.isEmpty {
                                    HStack(spacing: 4) {
                                        Text(metaParts.joined(separator: " · "))
                                            .font(.owLabelS)
                                            .foregroundStyle(meta.heartbeatQuiet ? OW.warn : OW.textDim)
                                            .lineLimit(2)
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

                        if let progress = active.progressText {
                            Text(progress)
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

            if control.active != nil && !control.queued.isEmpty && state.breaker == nil && control.stalled == nil {
                Text(tr("本轮结束后自动依次处理", "Processed in order after this turn"))
                    .font(.owLabelS).foregroundStyle(OW.textDim)
            }
            ForEach(control.queued) { q in
                let message = state.messages.first(where: { $0.id == q.messageId && $0.role == "user" })
                let preview = message?.text.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        TimelineView(.periodic(from: .now, by: 1.0)) { context in
                            Text(queuedTurnLabel(message?.ts, nowMs: context.date.timeIntervalSince1970 * 1000))
                                .font(.owLabel).foregroundStyle(OW.text)
                        }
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
struct AssistantBreakerBanner: View {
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
            MarkdownText(text: f.folded && !open ? f.short : m.text)
                .messageActions(m.text, line: ShareLine(id: m.id, user: false, text: m.text), quoteID: m.id)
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
