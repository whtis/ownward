// 统一会话抽屉（过程 / 改动 / 任务三页，对齐 web Drawer.tsx 与 Android SessionSheets.kt）。
import SwiftUI

enum SessionSheetTab: String, CaseIterable, Hashable, Sendable {
    case process, changes, task
    var label: String {
        switch self {
        case .process: tr("过程", "Process")
        case .changes: tr("改动", "Changes")
        case .task: tr("任务", "Task")
        }
    }
}

struct SessionDrawerSheet: View {
    let client: OwnwardClient
    let taskId: String
    let store: TaskSessionStore
    @State var tab: SessionSheetTab
    @State var turnStart: Int?
    let onDismiss: () -> Void
    let onOpenEngineSheet: () -> Void
    let onQuoteIntoComposer: (String) -> Void

    @State private var repo: RepoStatus?
    @State private var repoErr: String?
    @State private var diffFiles: [DiffFile]?
    @State private var diffErr: String?
    @State private var turns: [TurnSummary] = []
    @State private var loadingChanges = false
    @State private var changesLoaded = false

    @State private var scopeMode = "task" // task | turn
    @State private var turnDiffCache: [String: [DiffFile]] = [:]
    @State private var turnDiffLoading = false
    @State private var turnDiffErr: String?

    var body: some View {
        let selectedErrs: Int = {
            guard let state = store.state, !store.segs.isEmpty else { return 0 }
            let idx = pickSegment(store.segs, base: state.omitted, turnStart: turnStart)
            return idx >= 0 && idx < store.segs.count ? store.segs[idx].errors : 0
        }()
        NavigationStack {
            VStack(spacing: 0) {
                Picker(tr("面板", "Drawer"), selection: $tab) {
                    ForEach(SessionSheetTab.allCases, id: \.self) { t in
                        if t == .process, selectedErrs > 0 {
                            Text("\(t.label) (\(String(selectedErrs)))").tag(t)
                        } else {
                            Text(t.label).tag(t)
                        }
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16).padding(.vertical, 8)
                .onChange(of: tab) { _, next in
                    Haptics.selection()
                    if next == .changes, !changesLoaded { Task { await loadChanges() } }
                    if next == .task { Task { await store.loadApprovalInfo() } }
                }

                Divider().overlay(OW.outlineFaint)

                switch tab {
                case .process: processPane
                case .changes: changesPane
                case .task: taskPane
                }
            }
            .background(OW.bg)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(tr("完成", "Done")) { Haptics.tap(); onDismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(OW.bg)
        .task {
            if tab == .changes, !changesLoaded { await loadChanges() }
            if tab == .task { await store.loadApprovalInfo() }
        }
    }

    private func loadChanges() async {
        loadingChanges = true
        repoErr = nil
        diffErr = nil
        do {
            repo = try await client.repoStatus(id: taskId)
            let d = try await client.repoDiff(id: taskId)
            if d.ok {
                diffFiles = parseUnifiedDiff(d.text)
            } else {
                diffErr = d.msg.isEmpty ? tr("diff 获取失败", "Failed to load diff") : d.msg
                diffFiles = []
            }
            turns = (try? await client.repoTurns(id: taskId).turns) ?? []
        } catch {
            repoErr = error.userMessage
            diffFiles = []
        }
        loadingChanges = false
        changesLoaded = true
    }

    // MARK: - 过程页

    @ViewBuilder
    private var processPane: some View {
        if let state = store.state {
            let msgs = state.messages
            let segs = store.segs
            let k = segs.isEmpty ? -1 : pickSegment(segs, base: state.omitted, turnStart: turnStart)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if k < 0 {
                        EmptyHint(text: tr("还没有过程记录", "No process log yet"))
                    } else {
                        let seg = segs[k]
                        let isLatest = k == segs.count - 1
                        let sum = store.summaries[seg.start] ?? segmentSummary(seg, msgs: msgs)
                        let procMsgs = seg.process.compactMap { $0 < msgs.count ? msgs[$0] : nil }
                        let items = foldToolRuns(procMsgs)

                        HStack {
                            Button(tr("‹ 上一轮", "‹ Previous")) {
                                Haptics.selection()
                                turnStart = segs[k - 1].start + state.omitted
                            }
                            .disabled(k <= 0)
                            Spacer()
                            VStack(spacing: 2) {
                                Text(tr("第 \(String(k + 1)) / \(String(segs.count)) 轮", "Round \(String(k + 1)) / \(String(segs.count))"))
                                    .font(.owMonoS).foregroundStyle(OW.text)
                                HStack(spacing: 6) {
                                    let dur = durationText(ms: sum.durationMs)
                                    let te = matchSegmentTurnEnd(msgs, segs: segs, k: k, turnEnds: state.turnEnds)
                                    let alert = segmentAlert(seg, msgs: msgs, turnEnd: te)
                                    let stText = seg.running ? tr("进行中", "In progress") : (alert?.label ?? segmentStatus(seg))
                                    let meta = [stText, dur].filter { !$0.isEmpty }.joined(separator: " · ")
                                    Text(meta).font(.owLabelS).foregroundStyle(
                                        seg.running ? OW.success : (alert?.tone == "bad" ? OW.danger : (alert?.tone == "warn" ? OW.warn : OW.textDim))
                                    )
                                    if seg.errors > 0 {
                                        Text(tr("⚠ \(String(seg.errors)) 出错", "⚠ \(String(seg.errors)) errors"))
                                            .font(.owLabelS).foregroundStyle(OW.danger)
                                    }
                                }
                            }
                            Spacer()
                            Button(tr("下一轮 ›", "Next ›")) {
                                Haptics.selection()
                                turnStart = isLatest ? nil : (k + 1 == segs.count - 1 ? nil : segs[k + 1].start + state.omitted)
                            }
                            .disabled(isLatest)
                        }
                        .font(.owLabel).buttonStyle(.borderless)
                        .padding(.horizontal, 16).padding(.vertical, 8)

                        Text(segmentTitle(seg, msgs: msgs, omitted: state.omitted, k: k))
                            .font(.owBodyS).foregroundStyle(OW.textDim).lineLimit(2)
                            .padding(.horizontal, 16).padding(.bottom, 6)

                        if isLatest, !state.plan.isEmpty {
                            PlanStrip(plan: state.plan).padding(.horizontal, 4)
                        }

                        if procMsgs.isEmpty {
                            Text(seg.running ? tr("agent 正在思考…", "The agent is thinking…") : tr("这一轮没有中间过程，直接给出了答复", "No intermediate steps in this round"))
                                .caption().padding(24)
                        } else {
                            ForEach(items) { it in
                                switch it {
                                case .tools(_, let group):
                                    ToolRunGroup(
                                        msgs: group,
                                        live: seg.running && it.index == items.last?.index,
                                        initiallyOpen: group.contains(where: \.isToolError)
                                    )
                                case .one(_, let m):
                                    if m.role == "tool" {
                                        ToolRow(name: m.toolDisplayName, text: m.text, initiallyOpen: m.isToolError, isError: m.isToolError)
                                    } else if m.role == "thinking" {
                                        ThinkingProcessRow(text: m.text)
                                    } else {
                                        DevMessageRow(msg: m, client: client)
                                    }
                                }
                            }
                        }
                    }
                    Spacer(minLength: 24)
                }
                .id(k < 0 ? -1 : segs[k].start + state.omitted)
            }
        } else {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    // MARK: - 改动页

    private var activeFiles: [DiffFile] {
        if scopeMode == "turn" {
            if let last = turns.last, let exact = turnDiffCache[last.commandId] { return exact }
            if let state = store.state {
                let k = pickSegment(store.segs, base: state.omitted, turnStart: turnStart)
                if k >= 0, k < store.segs.count {
                    let guessed = segmentEdits(state.messages, seg: store.segs[k])
                    let all = diffFiles ?? []
                    return guessed.compactMap { p in all.first { $0.path == p || p.hasSuffix("/\($0.path)") || $0.path.hasSuffix("/\(p)") } }
                }
            }
            return []
        }
        return diffFiles ?? []
    }

    private var changesPane: some View {
        let files = activeFiles
        let stat = diffStatOf(files)
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Picker(tr("范围", "Scope"), selection: $scopeMode) {
                        Text(tr("本任务", "Task")).tag("task")
                        Text(tr("最近一轮", "Latest round")).tag("turn")
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: scopeMode) { _, next in
                        Haptics.selection()
                        if next == "turn", let last = turns.last, last.unavailable == nil, turnDiffCache[last.commandId] == nil {
                            Task { await loadTurnDiff(last) }
                        }
                    }
                    Button {
                        Haptics.tap()
                        Task { await loadChanges() }
                    } label: {
                        Image(systemName: "arrow.clockwise").frame(width: 32, height: 32)
                    }
                    .disabled(loadingChanges)
                    .accessibilityLabel(tr("刷新改动", "Refresh changes"))
                }
                .padding(.horizontal, 16).padding(.top, 10)

                if let repo {
                    let repoMeta = [
                        repo.branch.isEmpty ? "" : repo.branch + (repo.isWorktree ? " · worktree" : ""),
                        repo.gitOk == false ? tr("git 状态读不出", "Git status unavailable")
                            : (repo.dirty > 0 ? tr("\(String(repo.dirty)) 个未提交", "\(String(repo.dirty)) uncommitted") : tr("已全部提交", "All committed")),
                        repo.upstream == false ? tr("未推送", "Not pushed")
                            : (repo.ahead > 0 || repo.behind > 0 ? "↑\(String(repo.ahead)) ↓\(String(repo.behind))" : ""),
                    ].filter { !$0.isEmpty }.joined(separator: " · ")

                    HStack(spacing: 6) {
                        Text(repoMeta).font(.owMonoS).foregroundStyle(OW.textDim).lineLimit(1)
                        Spacer(minLength: 4)
                        if stat.files > 0 {
                            Text("+\(String(stat.add))").font(.owMonoS.weight(.semibold)).foregroundStyle(OW.success)
                            Text("−\(String(stat.del))").font(.owMonoS.weight(.semibold)).foregroundStyle(OW.danger)
                        }
                    }
                    .padding(.horizontal, 16)
                }

                if loadingChanges || (scopeMode == "turn" && turnDiffLoading) {
                    ProgressView().frame(maxWidth: .infinity).padding(32)
                } else if let repoErr {
                    Text(repoErr).font(.owBodyS).foregroundStyle(OW.danger).padding(16)
                } else if let diffErr {
                    Text(diffErr).font(.owBodyS).foregroundStyle(OW.danger).padding(16)
                } else if scopeMode == "turn", let turnDiffErr {
                    Text(turnDiffErr).font(.owBodyS).foregroundStyle(OW.danger).padding(16)
                } else if files.isEmpty {
                    EmptyHint(text: scopeMode == "turn"
                        ? tr("最近一轮没有可展示的代码改动", "No code changes in the latest round")
                        : tr("工作区没有改动", "No changes in workspace"))
                } else {
                    if scopeMode == "turn", turns.last == nil {
                        Text(tr("按对话中识别到的编辑记录筛选", "Filtered by edits seen in this round"))
                            .font(.owLabelS).foregroundStyle(OW.textDim).padding(.horizontal, 16)
                    }
                    ForEach(files) { file in
                        DiffFileCard(file: file) { quote in
                            onQuoteIntoComposer(quote)
                            onDismiss()
                        }
                    }
                }
                Spacer(minLength: 24)
            }
        }
    }

    private func loadTurnDiff(_ turn: TurnSummary) async {
        turnDiffLoading = true
        turnDiffErr = nil
        do {
            let res = try await client.repoTurnDiff(id: taskId, turn: turn.commandId)
            if res.ok { turnDiffCache[turn.commandId] = parseUnifiedDiff(res.text) }
            else { turnDiffErr = res.msg.isEmpty ? tr("本轮 diff 获取失败", "Failed to load round diff") : res.msg }
        } catch {
            turnDiffErr = error.userMessage
        }
        turnDiffLoading = false
    }

    // MARK: - 任务页（原 InfoSheet 整合）

    @ViewBuilder
    private var taskPane: some View {
        if let s = store.state {
            let currentProvider = agentProvider(s)
            let providerUsage = store.usage?.usage(for: currentProvider)
            let quotaText = usageLabel(providerUsage)
            let who = store.detail?.card.map(whoName) ?? store.detail?.item.map { !$0.roleName.isEmpty ? $0.roleName : $0.project } ?? ""
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    InfoRow(label: tr("任务号", "Task ID"), value: taskId)
                    if !who.isEmpty { InfoRow(label: tr("角色", "Role"), value: who) }
                    InfoRow(label: tr("引擎", "Engine"), value: sessionIdentityLabel(s))
                    if !s.cwd.isEmpty { InfoRow(label: tr("目录", "Directory"), value: s.cwd) }
                    InfoRow(
                        label: tr("控制权", "Control"),
                        value: s.control == "ownward"
                            ? tr("ownward（可输入）", "ownward (can type)")
                            : (s.control == "external" ? tr("桌面终端", "Desktop terminal") : tr("旁观（已释放输入权）", "Observing (input released)"))
                    )
                    if let c = s.ctxTokens {
                        InfoRow(label: tr("上下文", "Context"), value: String(format: "%.1fk", Double(c) / 1000))
                    }
                    if let t = s.tokens {
                        let total = t.total ?? ((t.input ?? 0) + (t.output ?? 0))
                        InfoRow(label: "Token", value: String(format: "%.1fk", Double(total) / 1000))
                    }
                    if currentProvider == "agy" {
                        AgyQuotaRow(client: client)
                    } else if let quotaText {
                        InfoRow(label: tr("订阅额度", "Quota"), value: quotaText)
                    }
                    InfoRow(label: tr("最近活动", "Last activity"), value: TimeFormat.ago(epochMs: s.lastActivityAt))

                    HStack(spacing: 8) {
                        Button(tr("切换引擎 / 模型", "Switch engine / model")) {
                            Haptics.tap()
                            onDismiss()
                            onOpenEngineSheet()
                        }
                        .buttonStyle(.bordered)
                        if s.operability != "read-only" {
                            if s.control == "ownward" {
                                Button(tr("释放输入权", "Release input")) {
                                    Haptics.tap()
                                    onDismiss()
                                    Task { await store.setControl("release") }
                                }
                                .buttonStyle(.bordered)
                            } else if s.control == "observing" {
                                Button(tr("接管输入", "Take over input")) {
                                    Haptics.action()
                                    onDismiss()
                                    Task { await store.setControl("take") }
                                }
                                .buttonStyle(.borderedProminent)
                            }
                        }
                    }
                    .font(.owLabel).padding(.top, 12)

                    approvalSection(s)

                    if !s.lineage.isEmpty {
                        Text(tr("会话谱系与恢复命令", "Session lineage and resume commands"))
                            .font(.owLabel).foregroundStyle(OW.textDim).padding(.top, 16)
                        ForEach(s.lineage) { entry in
                            ForEach(Array(lineageRows(entry).enumerated()), id: \.offset) { _, row in
                                let mLabel = entry.model?.isEmpty == false ? entry.model! : tr("默认", "default")
                                let effortSuffix = entry.effort?.isEmpty == false ? tr(" · 深度 \(entry.effort!)", " · depth \(entry.effort!)") : ""
                                Text(tr("\(entry.providerId) · \(row.label) · 模型 \(mLabel)\(effortSuffix)", "\(entry.providerId) · \(row.label) · model \(mLabel)\(effortSuffix)"))
                                    .font(.owLabelS).foregroundStyle(OW.textDim).padding(.top, 8).padding(.bottom, 4)
                                if let cmd = row.cmd, !cmd.isEmpty {
                                    HStack(spacing: 8) {
                                        Text(cmd).font(.owMonoS).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                                        Button(tr("复制", "Copy")) { UIPasteboard.general.string = cmd; Haptics.selection() }.font(.owLabel)
                                    }
                                    .padding(.horizontal, 12).padding(.vertical, 8)
                                    .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.s))
                                } else {
                                    Text(tr("尚无原生会话 ID", "No native session ID yet")).font(.owLabelS).foregroundStyle(OW.textDim)
                                }
                            }
                        }
                    }

                    if let cmd = s.resume?.cmd, !cmd.isEmpty, s.control == "observing" {
                        Text(tr("在其他终端继续：", "Continue in another terminal:")).font(.owLabelS).foregroundStyle(OW.textDim)
                            .padding(.top, 12).padding(.bottom, 4)
                        HStack(spacing: 8) {
                            Text(cmd).font(.owMonoS).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                            Button(tr("复制", "Copy")) { UIPasteboard.general.string = cmd; Haptics.selection() }.font(.owLabel)
                        }
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.s))
                    }
                    Spacer(minLength: 24)
                }
                .padding(.horizontal, 20).padding(.top, 12)
            }
        } else {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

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
                Text(r.expiresAt.map { tr("到 ", "until ") + dateTimeLabel($0, timezone: store.timezone) } ?? tr("本任务内", "Within this task"))
                    .font(.owLabelS).foregroundStyle(OW.textDim)
                if r.hits > 0 { Text(tr("用过 \(String(r.hits)) 次", "Used \(String(r.hits)) times")).font(.owLabelS).foregroundStyle(OW.textDim) }
            }
            .padding(.vertical, 2)
        }
        Text(tr("最近已决定", "Recently decided")).font(.owLabelS).foregroundStyle(OW.textDim).padding(.top, 10)
        if store.decided.isEmpty { Text(tr("没有", "None")).caption() }
        ForEach(Array(store.decided.enumerated()), id: \.offset) { _, d in
            let o = outcomeText(d)
            VStack(alignment: .leading, spacing: 1) {
                let summary = pendingSentence(d)
                    .replacingOccurrences(of: tr("需要你批准 ", "Approve "), with: "")
                    .replacingOccurrences(of: tr("等你回答：", "Waiting for your answer: "), with: "")
                    .replacingOccurrences(of: tr("等你拍板：", "Waiting for your sign-off: "), with: "")
                Text(summary).font(.owBodyS).lineLimit(1)
                Text([o.by, o.what, TimeFormat.ago(iso: d.outcome?.at ?? d.requestedAt)].filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
            }
            .padding(.vertical, 2)
        }
    }
}

// 只在查看任务时请求，慢 CLI 不占用会话消息轮询。
private struct AgyQuotaRow: View {
    let client: OwnwardClient
    @Environment(\.scenePhase) private var phase
    @State private var text: String?

    var body: some View {
        InfoRow(label: tr("AGY 额度", "AGY quota"), value: text ?? tr("加载中…", "Loading…"))
            .task(id: phase) {
                guard phase == .active else { text = nil; return }
                while !Task.isCancelled {
                    let next = try? await client.agyUsage()
                    guard !Task.isCancelled else { return }
                    text = next == nil ? tr("额度刷新失败", "Quota refresh failed") : agyUsageLabel(next?.usage(for: "agy"))
                    try? await Task.sleep(for: .seconds(60))
                }
            }
    }
}

func agyUsageLabel(_ usage: ProviderUsage?, now: Date = Date()) -> String {
    switch usage?.status {
    case "sign_in": return tr("请检查 agy 登录", "Check agy sign-in")
    case "rate_limited": return tr("查询限频，稍后重试", "Rate limited. Try later")
    case "failed": return tr("额度刷新失败", "Quota refresh failed")
    case "unsupported": return tr("请检查 agy 版本和登录方式", "Check agy version and sign-in method")
    case "ok": break
    default: return tr("暂无额度数据", "No quota data")
    }
    let lines = (usage?.windows ?? []).compactMap { w -> String? in
        guard let group = w.group, ["Gemini", "Claude/GPT"].contains(group),
              let percent = w.percent, (0...100).contains(percent), [18000, 604800].contains(w.seconds) else { return nil }
        if let reset = w.resetsAt, (parseISODate(reset) ?? .distantPast) <= now { return nil }
        let eta = usageEta(w.resetsAt, now: now)
        let pct = percent > 0 && percent < 1 ? "<1" : percent > 99 && percent < 100 ? ">99" : String(Int(percent.rounded()))
        let window = w.seconds == 604800 ? tr("周", "Week") : "5h"
        return "\(group) · \(window) \(pct)%" + (eta.isEmpty ? "" : tr("，\(eta) 后重置", ", resets in \(eta)"))
    }
    guard !lines.isEmpty else { return tr("暂无额度数据", "No quota data") }
    let updated = usage?.fetchedAt.flatMap(parseISODate).map { " · " + TimeFormat.ago($0, now: now) } ?? ""
    return tr("已用", "Used") + updated + "\n" + lines.joined(separator: "\n")
}

private struct ThinkingProcessRow: View {
    let text: String
    @State private var open = false

    var body: some View {
        let preview = text.trimmingCharacters(in: .whitespacesAndNewlines).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        VStack(alignment: .leading, spacing: 4) {
            Button {
                withOWAnimation(.snappy(duration: 0.2)) { open.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Text(tr("思考", "Thought")).font(.owLabelS.weight(.semibold)).foregroundStyle(OW.textDim)
                    Text(preview.isEmpty ? tr("（空）", "(empty)") : String(preview.prefix(72)))
                        .font(.owBodyS).foregroundStyle(OW.textDim.opacity(0.75)).lineLimit(1)
                    Spacer(minLength: 0)
                    Image(systemName: open ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold)).foregroundStyle(OW.textDim)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open {
                Text(text)
                    .font(.owBodyS).foregroundStyle(OW.textDim)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
                    .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.s))
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 5)
    }
}

private struct DiffFileCard: View {
    let file: DiffFile
    let onQuote: (String) -> Void
    @State private var open = false
    @State private var pickedLine: DiffLine?

    var body: some View {
        let expandable = !file.hunks.isEmpty
        VStack(alignment: .leading, spacing: 0) {
            Button {
                guard expandable else { return }
                Haptics.selection()
                withOWAnimation(.snappy(duration: 0.2)) { open.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Text(file.path).font(.owMonoS).foregroundStyle(OW.text).lineLimit(1)
                    Spacer(minLength: 4)
                    if file.binary {
                        Text(tr("二进制", "Binary")).font(.owLabelS).foregroundStyle(OW.textDim)
                    } else if file.untracked {
                        Text(tr("新文件", "Untracked")).font(.owLabelS).foregroundStyle(OW.success)
                    } else {
                        Text("+\(String(file.add))").font(.owMonoS).foregroundStyle(OW.success)
                        Text("−\(String(file.del))").font(.owMonoS).foregroundStyle(OW.danger)
                    }
                    if expandable {
                        Image(systemName: open ? "chevron.up" : "chevron.down")
                            .font(.system(size: 11, weight: .semibold)).foregroundStyle(OW.textDim)
                    }
                }
                .padding(.horizontal, 12).padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if open {
                ForEach(Array(file.hunks.enumerated()), id: \.offset) { _, hunk in
                    Divider().overlay(OW.outlineFaint)
                    Text(hunk.header)
                        .font(.owMonoS).foregroundStyle(OW.textDim)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 10).padding(.vertical, 4)
                        .background(OW.surface3.opacity(0.5))
                    ScrollView(.horizontal, showsIndicators: false) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(hunk.lines.enumerated()), id: \.offset) { _, line in
                                let selected = pickedLine == line
                                Button {
                                    Haptics.selection()
                                    pickedLine = selected ? nil : line
                                } label: {
                                    HStack(spacing: 8) {
                                        Text((line.newNo ?? line.oldNo).map { String(format: "%4d", $0) } ?? "    ")
                                            .font(.owMonoS).foregroundStyle(OW.textDim.opacity(0.7))
                                        Text("\(String(line.t))\(line.text)")
                                            .font(.owMonoS)
                                            .foregroundStyle(line.t == "+" ? OW.success : (line.t == "-" ? OW.danger : OW.text))
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.horizontal, 8).padding(.vertical, 1.5)
                                    .background(selected ? OW.accent.opacity(0.22) : (line.t == "+" ? OW.success.opacity(0.14) : (line.t == "-" ? OW.danger.opacity(0.14) : Color.clear)))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    HStack {
                        Button {
                            Haptics.tap()
                            onQuote(quoteDiffLine(path: file.path, line: pickedLine, hunk: hunk))
                        } label: {
                            if let ln = pickedLine.flatMap({ $0.newNo ?? $0.oldNo }) {
                                Text(tr("引用第 \(String(ln)) 行到输入框", "Quote line \(String(ln))"))
                            } else {
                                Text(tr("引用此块到输入框", "Quote hunk into composer"))
                            }
                        }
                        .font(.owLabelS).buttonStyle(.borderless)
                        Spacer()
                    }
                    .padding(.horizontal, 10).padding(.vertical, 6)
                }
            }
        }
        .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous).strokeBorder(OW.outlineFaint, lineWidth: 1))
        .padding(.horizontal, 16)
    }
}
