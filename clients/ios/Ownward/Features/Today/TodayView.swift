// 「今日」（原收件箱）：口径与 web today/ 一致——只放非任务类的「需要你处理」，审批只走胶囊条与工作页。
// 区块：会议条 → agent 状态（卡住 / 待收尾，点了按 Route 跳那件事）→ 方案论证 → 例行 → 行动卡（含预制草稿）→ 本周目标 → 项目健康。
// 数据：web today/store.ts 同一批接口（/api/actions /api/attention /api/routines /api/goals /api/roles/stewards，
// 会议单独走 /api/calendar/today，lark-cli 没配时要等超时，不能拖住主栏）；方案论证只有 /api/inbox 的 vets 有，只读它这一段
// （approvals 不再读）。SSE `inbox` / `feed` 到了刷新；下拉刷新；页面开着每 60s 兜底。
// 加载失败要和「空」分开：任一来源没拿到，页头不说「都处理完了」。
import SwiftUI

/// 并发拉几张表时各自成败：一张失败不拖累其他
private func attempt<T: Sendable>(_ f: () async throws -> T) async -> Result<T, Error> {
    do { return .success(try await f()) } catch { return .failure(error) }
}

@MainActor @Observable
final class TodayStore {
    let client: OwnwardClient
    var meetings: [Meeting] = []
    var actions: [ActionItem] = []
    var attention: [AttentionItem] = []
    var goals: GoalsSummary?
    var stewards: [StewardInfo] = []
    var workItems: [WorkItem] = []
    var shifts: [ShiftJobItem] = []
    var reportDrafts: [ReportDraftSummary] = []
    var busyShiftIds: Set<String> = []
    /// actions / attention：哪一块没加载出来（显示原因，不当空）
    var errors: [String: String] = [:]
    var timezone: String?
    var loadedOnce = false
    private var seq = 0
    private var poked: Task<Void, Never>?

    init(client: OwnwardClient) { self.client = client }

    var visibleActions: [ActionItem] { todayActions(actions) }
    var activeShifts: [ShiftJobItem] { shifts.filter { $0.enabled } }
    var pendingCount: Int { todayPendingCount(actions: actions, attention: attention, pendingDrafts: reportDrafts.filter { $0.status == "pending" }.count) }
    var failed: Bool { errors["actions"] != nil || errors["attention"] != nil }
    var isEmpty: Bool {
        loadedOnce && !failed && visibleActions.isEmpty && attention.isEmpty && reportDrafts.isEmpty && activeShifts.isEmpty
    }

    func refresh() async {
        seq += 1
        let my = seq
        if timezone == nil, let s = try? await client.state() { timezone = s.timezone }
        async let a = attempt { try await client.actions() }
        async let at = attempt { try await client.attention() }
        async let g = try? await client.goals()
        async let st = try? await client.stewards()
        async let wi = try? await client.workItems()
        async let sh = try? await client.shifts()
        async let dr = try? await client.reportDrafts()
        let (ra, rat, rg, rst, rwi, rsh, rdr) = await (a, at, g, st, wi, sh, dr)
        guard my == seq else { return }   // 期间又发了一次：以后到的为准，别拿旧快照盖回去
        var errs: [String: String] = [:]
        switch ra { case .success(let v): actions = v; case .failure(let e): actions = []; errs["actions"] = e.userMessage }
        switch rat { case .success(let v): attention = v; case .failure(let e): attention = []; errs["attention"] = e.userMessage }
        // 目标、项目健康、定时任务、待审草稿是锦上添花：取不到就安静地不显示
        goals = rg.flatMap { $0.goals.isEmpty ? nil : $0 }
        stewards = rst ?? []
        if let rwi { workItems = rwi.items }
        if let rsh, rsh.ok { shifts = rsh.shifts }
        if let rdr, rdr.ok { reportDrafts = rdr.drafts }
        errors = errs
        loadedOnce = true
    }

    /// SSE 帧到了：去抖 800ms 再整拉（feed 一阵能推好几条，别每条都打六个接口）
    func poke() {
        poked?.cancel()
        poked = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 800_000_000)
            guard !Task.isCancelled else { return }
            await self?.refresh()
        }
    }

    func refreshMeetings() async {
        if let m = try? await client.calendarToday() { meetings = m }
    }

    /// 完成 / 暂缓 / 忽略：先从界面拿掉，失败把服务端 msg 交给浮条
    func act(_ a: ActionItem, state: String) async -> String? {
        withOWAnimation(.snappy) { actions.removeAll { $0.id == a.id } }
        var msg: String?
        do { _ = try await client.actionState(id: a.id, state: state, snoozeMin: state == "snoozed" ? 120 : nil) }
        catch { msg = error.userMessage; Haptics.error() }
        await refresh()
        return msg
    }

    /// 勾目标：本地先翻，服务端没写进去就翻回来；409 = goals.md 在别处被改过，提示并重新拉
    func toggleGoal(_ id: String, done: Bool) async -> String? {
        if let g = goals { goals = applyGoal(g, id: id, done: done) }
        do {
            _ = try await client.goalToggle(id: id, done: done)
            return nil
        } catch {
            if let g = goals { goals = applyGoal(g, id: id, done: !done) }
            let code = (error as? ApiError)?.code ?? 0
            if goalToggleOutcome(ok: false, status: code) == "conflict" {
                await refresh()
                return tr("目标已在别处改过，已重新载入，请再勾一次", "The goal was changed elsewhere and has been reloaded. Please check it again.")
            }
            return error.userMessage
        }
    }

    func runShiftNow(_ s: ShiftJobItem) async -> String {
        guard !busyShiftIds.contains(s.id) else { return "" }
        busyShiftIds.insert(s.id)
        defer { busyShiftIds.remove(s.id) }
        do {
            let r = try await client.runShift(id: s.id)
            if !r.ok { Haptics.error(); return r.msg.isEmpty ? tr("触发失败", "Trigger failed") : r.msg }
            if let updated = r.shift, let idx = shifts.firstIndex(where: { $0.id == s.id }) { shifts[idx] = updated }
            Haptics.success()
            await refresh()
            return tr("已触发「\(s.name.isEmpty ? s.id : s.name)」", "Triggered “\(s.name.isEmpty ? s.id : s.name)”")
        } catch {
            Haptics.error()
            return error.userMessage
        }
    }

    func toggleShiftEnabled(_ s: ShiftJobItem) async -> String {
        guard !busyShiftIds.contains(s.id) else { return "" }
        busyShiftIds.insert(s.id)
        defer { busyShiftIds.remove(s.id) }
        let target = !s.enabled
        do {
            let r = try await client.setShiftEnabled(id: s.id, enabled: target)
            if !r.ok { Haptics.error(); return r.msg.isEmpty ? tr("操作失败", "Action failed") : r.msg }
            if let updated = r.shift, let idx = shifts.firstIndex(where: { $0.id == s.id }) { shifts[idx] = updated }
            Haptics.selection()
            await refresh()
            return target ? tr("已恢复排班", "Shift resumed") : tr("已暂停排班", "Shift paused")
        } catch {
            Haptics.error()
            return error.userMessage
        }
    }
}

struct TodayView: View {
    let client: OwnwardClient
    let openRoute: (Route) -> Void
    let openSettings: () -> Void
    var initialDraftKey: String? = nil
    var onDraftConsumed: () -> Void = {}
    @State private var store: TodayStore
    @State private var toast: String?
    @State private var healthOpen = false
    @State private var shiftsExpanded = false
    @State private var prsExpanded = false
    @State private var dismissingPrIds: Set<String> = []
    @State private var activeDraft: ReportDraftDetail?
    @Environment(AppSettings.self) private var settings
    @Environment(ApprovalCenter.self) private var approvalCenter
    @Environment(\.openURL) private var openURL

    private var bridgedSignoffs: Set<String> { signoffActionIds(approvalCenter.decisions) }
    private var visibleActions: [ActionItem] { todayActions(store.actions, excluding: bridgedSignoffs) }
    private var pendingCount: Int {
        todayPendingCount(actions: store.actions, attention: store.attention, pendingDrafts: store.reportDrafts.filter { $0.status == "pending" }.count, excluding: bridgedSignoffs)
    }
    private var quietPrs: [WorkItem] {
        quietPrItems(store.workItems).filter { !dismissingPrIds.contains($0.id) }
    }
    private var isEmpty: Bool {
        store.loadedOnce && !store.failed && visibleActions.isEmpty && store.attention.isEmpty && store.reportDrafts.isEmpty && store.activeShifts.isEmpty && quietPrs.isEmpty
    }

    init(
        client: OwnwardClient,
        openRoute: @escaping (Route) -> Void,
        openSettings: @escaping () -> Void,
        initialDraftKey: String? = nil,
        onDraftConsumed: @escaping () -> Void = {}
    ) {
        self.client = client; self.openRoute = openRoute; self.openSettings = openSettings
        self.initialDraftKey = initialDraftKey; self.onDraftConsumed = onDraftConsumed
        _store = State(initialValue: TodayStore(client: client))
    }

    private func openTask(_ id: String) { if let r = itemRoute(id, view: .chat) { openRoute(r) } }

    private func openDraft(jobId: String, date: String) {
        Task {
            do {
                let res = try await client.reportDraft(jobId: jobId, date: date)
                if res.ok, let d = res.draft {
                    activeDraft = d
                } else {
                    toast = res.msg.isEmpty ? tr("找不到该草稿", "Draft not found") : res.msg
                }
            } catch {
                toast = error.userMessage
            }
        }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                header
                if !store.meetings.isEmpty { MeetingStrip(meetings: store.meetings, timezone: store.timezone) }

                // agent 状态：卡住的进对话，待收尾的进结论
                if !store.attention.isEmpty || store.errors["attention"] != nil {
                    SectionHeader(text: tr("agent 状态", "Agent status"))
                    if let err = store.errors["attention"] { SectionErrorRow(text: err) }
                    ForEach(store.attention) { item in
                        AttentionRow(item: item) {
                            if let r = itemRoute(item.taskId, view: item.kind == "stuck" ? .chat : .conclusion) { openRoute(r) }
                        }
                    }
                }

                // 待你审的草稿（如日会周表草稿：预览、编辑、确认写入）
                if !store.reportDrafts.isEmpty {
                    HStack {
                        SectionHeader(text: tr("待你审的草稿", "Drafts to review"))
                        Spacer()
                        Text(String(store.reportDrafts.count)).font(.owLabelS).foregroundStyle(OW.textDim).padding(.trailing, 16)
                    }
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(store.reportDrafts) { d in
                            VStack(alignment: .leading, spacing: 6) {
                                Button {
                                    Haptics.tap()
                                    openDraft(jobId: d.jobId, date: d.date)
                                } label: {
                                    VStack(alignment: .leading, spacing: 4) {
                                        HStack(spacing: 8) {
                                            StatusDot(color: d.status == "writing" ? OW.accent : OW.warn)
                                            Text(d.title).font(.owBodyS.weight(.semibold)).foregroundStyle(OW.text).lineLimit(1)
                                            Spacer(minLength: 4)
                                            Text(d.status == "writing" ? tr("写入中…", "Writing…") : tr("待审", "Pending"))
                                                .font(.owLabelS).foregroundStyle(d.status == "writing" ? OW.accent : OW.warn)
                                        }
                                        if !d.diffSummary.isEmpty {
                                            Text(d.diffSummary).font(.owLabelS).foregroundStyle(OW.textDim).padding(.leading, 14)
                                        }
                                        if !d.preview.isEmpty {
                                            Text(d.preview).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(3).padding(.leading, 14)
                                        }
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 14) {
                                        Button(tr("看草稿", "View draft")) {
                                            Haptics.tap()
                                            openDraft(jobId: d.jobId, date: d.date)
                                        }
                                        .font(.owLabel.weight(.semibold))
                                        .foregroundStyle(OW.accent)
                                        .tapTarget()

                                        if let s = d.docUrl, s.hasPrefix("http"), let u = URL(string: s) {
                                            Button(tr("打开原文档", "Open doc")) {
                                                Haptics.tap()
                                                openURL(u)
                                            }
                                            .font(.owLabel)
                                            .foregroundStyle(OW.textDim)
                                            .tapTarget()
                                        }

                                        if d.status == "writing", let wid = d.writeTaskId, !wid.isEmpty {
                                            Button(tr("查看写入任务", "View write task")) {
                                                Haptics.tap()
                                                openTask(wid)
                                            }
                                            .font(.owLabel)
                                            .foregroundStyle(OW.textDim)
                                            .tapTarget()
                                        } else if let sid = d.sourceTaskId, !sid.isEmpty {
                                            Button(tr("生成记录", "Source run")) {
                                                Haptics.tap()
                                                openTask(sid)
                                            }
                                            .font(.owLabel)
                                            .foregroundStyle(OW.textDim)
                                            .tapTarget()
                                        }
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.leading, 14)
                            }
                            .padding(.horizontal, 12).padding(.vertical, 8)
                        }
                    }
                    .padding(.vertical, 4)
                    .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                    .padding(.horizontal, 12).padding(.vertical, 3)
                }

                // 定时任务（仅展示当前生效 enabled=true 的 Shift，附完成状态并可点击进入最近一次运行记录）
                let activeShifts = store.activeShifts
                if !activeShifts.isEmpty {
                    HStack {
                        SectionHeader(text: tr("定时任务", "Scheduled tasks"))
                        Spacer()
                        Text(String(activeShifts.count)).font(.owLabelS).foregroundStyle(OW.textDim).padding(.trailing, 16)
                    }
                    let shownShifts = shiftsExpanded ? activeShifts : Array(activeShifts.prefix(5))
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(shownShifts) { sh in
                            let latestTaskId = (sh.state.runningTaskId?.isEmpty == false ? sh.state.runningTaskId : nil)
                                ?? sh.recentRuns.last(where: { !($0.taskId ?? "").isEmpty })?.taskId
                            ShiftControlRow(
                                shift: sh,
                                busy: store.busyShiftIds.contains(sh.id),
                                timezone: store.timezone,
                                targetTaskId: latestTaskId,
                                onOpenTask: {
                                    if let tid = latestTaskId, !tid.isEmpty { openTask(tid) }
                                },
                                onOpenDraft: { jobId, date in
                                    openDraft(jobId: jobId, date: date)
                                },
                                onRunNow: {
                                    Task {
                                        let m = await store.runShiftNow(sh)
                                        if !m.isEmpty { toast = m }
                                    }
                                }
                            )
                        }
                        if activeShifts.count > 5 {
                            Button(shiftsExpanded ? tr("收起", "Collapse") : tr("展开其余 \(String(activeShifts.count - 5)) 项", "Show \(String(activeShifts.count - 5)) more")) {
                                Haptics.tap()
                                withOWAnimation(.snappy) { shiftsExpanded.toggle() }
                            }
                            .font(.owLabel).foregroundStyle(OW.accent).buttonStyle(.plain).padding(10)
                        }
                    }
                    .padding(.vertical, 4)
                    .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                    .padding(.horizontal, 12).padding(.vertical, 3)
                }

                // 行动卡
                let actions = visibleActions
                if !actions.isEmpty || store.errors["actions"] != nil {
                    SectionHeader(text: tr("行动卡", "Action cards"))
                    if let err = store.errors["actions"] { SectionErrorRow(text: err) }
                    ForEach(actions) { a in
                        TodayActionCard(action: a, client: client, openTask: openTask,
                                        onState: { st in Task { if let m = await store.act(a, state: st) { toast = m } } },
                                        onToast: { toast = $0 },
                                        onChanged: { Task { await store.refresh() } })
                    }
                }

                // 本周目标
                if let g = store.goals {
                    let w = goalsWeek(g)
                    HStack {
                        SectionHeader(text: tr("本周目标", "This week's goals"))
                        Spacer()
                        Text((w.week.isEmpty ? "" : w.week + " · ") + tr("已完成 \(String(w.done))/\(String(w.total))", "Done \(String(w.done))/\(String(w.total))"))
                            .font(.owLabelS).foregroundStyle(OW.textDim).padding(.trailing, 16)
                    }
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(g.goals) { x in
                            GoalRow(goal: x) { done in
                                Haptics.selection()
                                Task { if let m = await store.toggleGoal(x.id, done: done) { Haptics.error(); toast = m } }
                            }
                        }
                    }
                    .padding(.vertical, 4)
                    .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                    .padding(.horizontal, 12).padding(.vertical, 3)
                }

                // 项目健康
                if !store.stewards.isEmpty {
                    let h = healthSplit(store.stewards)
                    HStack {
                        SectionHeader(text: tr("项目健康", "Project health"))
                        Spacer()
                        Text("\(String(h.active))/\(String(store.stewards.count))").font(.owLabelS).foregroundStyle(OW.textDim).padding(.trailing, 16)
                    }
                    VStack(alignment: .leading, spacing: 0) {
                        if h.shown.isEmpty { Text(tr("项目都很安静", "All projects are quiet")).caption().padding(10) }
                        ForEach(h.shown) { HealthRow(steward: $0) }
                        if healthOpen { ForEach(h.rest) { HealthRow(steward: $0) } }
                        if !h.rest.isEmpty {
                            Button(healthOpen ? tr("收起", "Collapse") : tr("+\(String(h.rest.count)) 个项目", "+\(String(h.rest.count)) projects")) { Haptics.tap(); withOWAnimation(.snappy) { healthOpen.toggle() } }
                                .font(.owLabel).foregroundStyle(OW.accent).buttonStyle(.plain).padding(10)
                        }
                    }
                    .padding(.vertical, 4)
                    .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                    .padding(.horizontal, 12).padding(.vertical, 3)
                }

                // 安静收拢的 GitHub PR 提醒（全部 PR 移出工作列表，在今日页按需展开）
                let prs = quietPrs
                if !prs.isEmpty {
                    VStack(alignment: .leading, spacing: 0) {
                        Button {
                            Haptics.selection()
                            withOWAnimation(.snappy) { prsExpanded.toggle() }
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: prsExpanded ? "chevron.down" : "chevron.right")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(OW.textDim)
                                Text(tr("PR · \(String(prs.count))", "PRs · \(String(prs.count))"))
                                    .font(.owBodyS.weight(.semibold))
                                    .foregroundStyle(OW.text)
                                Spacer()
                                Text(prsExpanded ? tr("收起", "Collapse") : tr("展开查看", "Expand"))
                                    .font(.owLabelS).foregroundStyle(OW.textDim)
                            }
                            .padding(.horizontal, 12).padding(.vertical, 10)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if prsExpanded {
                            Divider().padding(.horizontal, 12)
                            ForEach(prs) { pr in
                                VStack(alignment: .leading, spacing: 5) {
                                    Text(workHeadline(pr))
                                        .font(.owBodyS.weight(.medium))
                                        .foregroundStyle(OW.text)
                                        .lineLimit(2)
                                    let meta = [pr.who.project, pr.reason, pr.lastAt > 0 ? TimeFormat.ago(epochMs: pr.lastAt) : ""]
                                        .filter { !$0.isEmpty }.joined(separator: " · ")
                                    if !meta.isEmpty {
                                        Text(meta).font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                                    }
                                    HStack(spacing: 14) {
                                        if let u = pr.links.url, !u.isEmpty, let url = URL(string: u) {
                                            Button(tr("打开 PR", "Open PR")) {
                                                Haptics.tap()
                                                openURL(url)
                                            }
                                            .font(.owLabel.weight(.semibold))
                                            .foregroundStyle(OW.accent)
                                            .buttonStyle(.plain)
                                        }
                                        Button(tr("不再提醒", "Dismiss")) {
                                            Haptics.tap()
                                            dismissingPrIds.insert(pr.id)
                                            Task {
                                                _ = try? await client.workItemsSeen(ids: [pr.id])
                                                await store.refresh()
                                                dismissingPrIds.remove(pr.id)
                                            }
                                        }
                                        .font(.owLabel)
                                        .foregroundStyle(OW.textDim)
                                        .buttonStyle(.plain)
                                    }
                                }
                                .padding(.horizontal, 12).padding(.vertical, 8)
                            }
                        }
                    }
                    .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                    .padding(.horizontal, 12).padding(.vertical, 6)
                }

                if isEmpty { EmptyHint(text: tr("都处理完了", "All caught up")) }
                Spacer(minLength: 24)
            }
            .padding(.top, 4)
            .owAnimation(.snappy, value: store.actions)
        }
        .background(OW.bg)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) { Text(tr("今日", "Today")).font(.headline) }
            ToolbarItem(placement: .topBarTrailing) {
                Button { openSettings() } label: {
                    Image(systemName: "gearshape")
                        .overlay(alignment: .topTrailing) {
                            if settings.updateAvailable { Circle().fill(OW.accent).frame(width: 7, height: 7).offset(x: 3, y: -3) }
                        }
                }
                .accessibilityLabel(tr("设置", "Settings"))
            }
        }
        .toast($toast)
        .sheet(item: $activeDraft) { draft in
            ReportDraftSheet(
                draft: draft,
                client: client,
                openTask: { tid in activeDraft = nil; openTask(tid) },
                onChanged: { msg in
                    if let msg, !msg.isEmpty { toast = msg }
                    activeDraft = nil
                    Task { await store.refresh() }
                }
            )
        }
        .onChange(of: initialDraftKey, initial: true) { _, key in
            guard let key, !key.isEmpty, let idx = key.lastIndex(of: ":") else { return }
            let jobId = String(key[..<idx]), date = String(key[key.index(after: idx)...])
            onDraftConsumed()
            openDraft(jobId: jobId, date: date)
        }
        .refreshable { Haptics.tap(); async let m: Void = store.refreshMeetings(); await store.refresh(); await m }
        .poll(id: "today-meetings") { await store.refreshMeetings(); return .seconds(300) }
        .poll(id: "today") { await store.refresh(); return .seconds(60) }
        .task {
            // SSE：inbox（行动项变了）与 feed（来源有新事件，行动项多半跟着变）都刷；一阵帧合并成一次
            while !Task.isCancelled {
                do {
                    for try await ev in client.events() {
                        if Task.isCancelled { break }
                        if ev.event == "inbox" || ev.event == "feed" { store.poke() }
                    }
                } catch {}
                try? await Task.sleep(nanoseconds: 3_000_000_000)
            }
        }
    }

    /// 页头：问候（daemon 时区的钟点）+ 「N 件待办」+ 日期
    private var header: some View {
        let now = Date()
        return VStack(alignment: .leading, spacing: 2) {
            if store.loadedOnce {
                Text(todayHeadline(hour: TimeFormat.hour(now, timezone: store.timezone), count: pendingCount, failed: store.failed))
                    .font(.owTitleM).foregroundStyle(pendingCount > 0 ? OW.text : (store.failed ? OW.warn : OW.textDim))
            } else {
                Text(tr("正在整理今天的工作台…", "Putting today together…")).font(.owTitleM).foregroundStyle(OW.textDim)
            }
            Text(TimeFormat.dayLabel(now, timezone: store.timezone)).caption()
        }
        .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 6)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

private struct GoalRow: View {
    let goal: ActiveGoal
    let onToggle: (Bool) -> Void
    var body: some View {
        Button { onToggle(!goal.done) } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: goal.done ? "checkmark.square.fill" : "square").foregroundStyle(goal.done ? OW.success : OW.textDim)
                if let p = goal.project, !p.isEmpty { Text(p).font(.owLabelS).foregroundStyle(OW.accent) }
                Text(goal.text).font(.owBodyS).foregroundStyle(goal.done ? OW.textDim : OW.text).strikethrough(goal.done)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10).padding(.vertical, 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(goal.done ? .isSelected : [])
    }
}

private struct RoutineReportRow: View {
    let entry: RoutineReportEntry
    let timezone: String?
    let onTap: () -> Void

    var body: some View {
        let it = entry.item
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let dotColor: Color = it.column == "running" ? OW.accent : (failedUnseen(it) ? OW.danger : OW.success)
        let title = it.title.isEmpty ? it.id : it.title
        let summary = it.conclusion.isEmpty ? itemStatus(it).text : it.conclusion
        let who = whoName(it)
        Button(action: onTap) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    StatusDot(color: dotColor)
                    Text(title).font(.owBodyS.weight(.medium)).foregroundStyle(OW.text).lineLimit(1)
                    if entry.count > 1 {
                        Text("×\(String(entry.count))")
                            .font(.owLabelS).foregroundStyle(OW.accent)
                            .padding(.horizontal, 6).padding(.vertical, 1)
                            .background(OW.accent.opacity(0.14), in: Capsule())
                    }
                    Spacer(minLength: 4)
                    Text(workTimeLabel(ms: it.lastAt, now: nowMs, timezone: timezone))
                        .font(.owLabelS).foregroundStyle(OW.textDim)
                }
                Text((who.isEmpty ? "" : who + " · ") + summary)
                    .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(2)
                    .padding(.leading, 14)
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private func shiftScheduleLabel(_ s: ShiftJobItem) -> String {
    switch s.schedule.kind {
    case "every":
        let ms = s.schedule.everyMs ?? 0
        if ms >= 3_600_000 {
            let h = max(1, Int(ms / 3_600_000))
            return tr("每 \(String(h)) 小时", "Every \(String(h))h")
        }
        let m = max(1, Int(ms / 60_000))
        return tr("每 \(String(m)) 分钟", "Every \(String(m))m")
    case "at":
        return s.schedule.at ?? tr("单次定时", "One-off")
    default:
        let expr = (s.schedule.expr ?? "").trimmingCharacters(in: .whitespaces)
        let parts = expr.split(whereSeparator: \.isWhitespace).map(String.init)
        if parts.count == 5, parts[0].allSatisfy(\.isNumber), parts[1].allSatisfy(\.isNumber), parts[2] == "*", parts[3] == "*" {
            let hh = parts[1].count == 1 ? "0" + parts[1] : parts[1]
            let mm = parts[0].count == 1 ? "0" + parts[0] : parts[0]
            let hhmm = "\(hh):\(mm)"
            if parts[4] == "*" { return tr("每天 \(hhmm)", "Daily \(hhmm)") }
            if parts[4] == "1-5" { return tr("工作日 \(hhmm)", "Weekdays \(hhmm)") }
            if parts[4] == "0,6" || parts[4] == "6,0" { return tr("周末 \(hhmm)", "Weekends \(hhmm)") }
        }
        return expr.isEmpty ? "cron" : expr
    }
}

private struct ShiftControlRow: View {
    let shift: ShiftJobItem
    let busy: Bool
    let timezone: String?
    let targetTaskId: String?
    let onOpenTask: () -> Void
    let onOpenDraft: (String, String) -> Void
    let onRunNow: () -> Void

    var body: some View {
        let latestRun = shift.recentRuns.last
        let isRunning = shift.state.runningAtMs != nil || !(shift.state.runningTaskId ?? "").isEmpty || latestRun?.status == "running"
        let hasError = !isRunning && (shift.state.lastStatus == "error" || latestRun?.status == "error" || !(shift.state.lastError ?? "").isEmpty)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let lastAt = shift.state.lastRunAtMs ?? 0
        let lastTimeStr = lastAt > 0 ? workTimeLabel(ms: lastAt, now: nowMs, timezone: timezone) : ""
        let ranToday = lastAt > 0 && (nowMs - lastAt) < 86_400_000 && !lastTimeStr.contains("-")
        let dotColor: Color = isRunning ? OW.accent : (hasError ? OW.danger : (lastAt > 0 ? OW.success : OW.textDim.opacity(0.45)))
        let statusText: String = isRunning ? tr("运行中", "Running")
            : hasError ? tr("执行失败", "Failed")
            : ranToday ? tr("今日已完成", "Done today")
            : lastAt > 0 ? tr("上次成功", "Last succeeded")
            : tr("待运行", "Not run yet")
        let statusColor: Color = isRunning ? OW.accent : (hasError ? OW.danger : (ranToday ? OW.success : OW.textDim))
        let name = shift.name.isEmpty ? shift.id : shift.name
        let summary: String = {
            if hasError { return (shift.state.lastError ?? latestRun?.error ?? tr("执行异常", "Execution error")) }
            guard let raw = latestRun?.summary, !raw.isEmpty else { return "" }
            for line in raw.split(separator: "\n") {
                let s = String(line)
                    .replacingOccurrences(of: #"^\s*(?:#{1,6}\s+|[-*•]\s+|\d+\.\s+|>\s*)+"#, with: "", options: .regularExpression)
                    .replacingOccurrences(of: #"[*_`~]"#, with: "", options: .regularExpression)
                    .trimmingCharacters(in: .whitespaces)
                if !s.isEmpty { return s }
            }
            return ""
        }()

        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                StatusDot(color: dotColor)
                Button(action: onOpenTask) {
                    HStack(spacing: 6) {
                        Text(name)
                            .font(.owBodyS.weight(.medium))
                            .foregroundStyle(OW.text)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text(statusText)
                            .font(.owLabelS).foregroundStyle(statusColor)
                        if let tid = targetTaskId, !tid.isEmpty {
                            Text("›").font(.owLabelS).foregroundStyle(OW.textDim)
                        }
                    }
                }
                .buttonStyle(.plain)
                .disabled((targetTaskId ?? "").isEmpty)
            }

            HStack(spacing: 6) {
                let sched = shiftScheduleLabel(shift)
                let timing = lastAt > 0 ? tr("上次 \(lastTimeStr)", "Last \(lastTimeStr)") : ""
                let meta = [shift.roleName ?? "", sched, timing].filter { !$0.isEmpty }.joined(separator: " · ")
                Text(meta)
                    .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                Spacer(minLength: 4)
                if let ld = shift.latestDraft, !ld.jobId.isEmpty, !ld.date.isEmpty {
                    Button(tr("看草稿", "View draft")) {
                        Haptics.tap()
                        onOpenDraft(ld.jobId, ld.date)
                    }
                    .font(.owLabelS.weight(.semibold))
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                }
                Button(tr("立即运行", "Run now"), action: onRunNow)
                    .font(.owLabelS)
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .disabled(busy || isRunning)
            }
            .padding(.leading, 14)

            if !summary.isEmpty {
                Text(summary)
                    .font(.owLabelS)
                    .foregroundStyle(hasError ? OW.danger : OW.textDim)
                    .lineLimit(2)
                    .padding(.leading, 14)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
    }
}

private struct ReportDraftSheet: View {
    let draft: ReportDraftDetail
    let client: OwnwardClient
    let openTask: (String) -> Void
    let onChanged: (String?) -> Void
    @State private var editMode = false
    @State private var text: String
    @State private var savedText: String
    @State private var busy = false
    @State private var confirmWrite = false
    @State private var feedback: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    init(draft: ReportDraftDetail, client: OwnwardClient, openTask: @escaping (String) -> Void, onChanged: @escaping (String?) -> Void) {
        self.draft = draft; self.client = client; self.openTask = openTask; self.onChanged = onChanged
        _text = State(initialValue: draft.content)
        _savedText = State(initialValue: draft.content)
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 10) {
                Picker("", selection: $editMode) {
                    Text(tr("预览", "Preview")).tag(false)
                    Text(tr("编辑", "Edit")).tag(true)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal)

                if !draft.diffSummary.isEmpty || (draft.docUrl?.hasPrefix("http") == true) || !(draft.sourceTaskId ?? "").isEmpty {
                    HStack(spacing: 12) {
                        if !draft.diffSummary.isEmpty {
                            Text(draft.diffSummary).font(.owLabelS).foregroundStyle(OW.textDim)
                        }
                        Spacer(minLength: 4)
                        if let s = draft.docUrl, s.hasPrefix("http"), let u = URL(string: s) {
                            Button(tr("原文档", "Doc")) { openURL(u) }
                                .font(.owLabelS)
                                .foregroundStyle(OW.accent)
                                .buttonStyle(.plain)
                        }
                        if let sid = draft.sourceTaskId, !sid.isEmpty {
                            Button(tr("生成记录", "Source run")) { openTask(sid) }
                                .font(.owLabelS)
                                .foregroundStyle(OW.textDim)
                                .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal)
                }
                if let feedback {
                    Text(feedback).font(.owLabelS).foregroundStyle(OW.warn).padding(.horizontal)
                }

                if editMode {
                    TextEditor(text: $text)
                        .font(.system(.callout, design: .monospaced))
                        .padding(.horizontal, 12)
                } else {
                    ScrollView {
                        MarkdownText(text: text)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                            .padding(.horizontal)
                    }
                }

                HStack(spacing: 8) {
                    Button(tr("跳过", "Skip"), role: .destructive) {
                        Task {
                            busy = true
                            defer { busy = false }
                            if let r = try? await client.skipReportDraft(jobId: draft.jobId, date: draft.date), r.ok {
                                onChanged(r.msg.isEmpty ? tr("已跳过本次草稿", "Draft skipped") : r.msg)
                            } else {
                                feedback = tr("操作失败", "Action failed")
                            }
                        }
                    }
                    .disabled(busy)

                    Spacer()

                    if text != savedText {
                        Button(tr("保存", "Save")) {
                            Task {
                                busy = true
                                defer { busy = false }
                                if let r = try? await client.saveReportDraft(jobId: draft.jobId, date: draft.date, content: text), r.ok {
                                    savedText = text
                                    feedback = tr("草稿已保存", "Draft saved")
                                } else {
                                    feedback = tr("保存失败", "Save failed")
                                }
                            }
                        }
                        .disabled(busy)
                    }

                    if draft.status == "writing", let wid = draft.writeTaskId, !wid.isEmpty {
                        Button(tr("查看写入任务", "View write task")) { openTask(wid) }
                            .buttonStyle(.borderedProminent)
                    } else {
                        Button(tr("确认写入飞书文档", "Approve & write")) { confirmWrite = true }
                            .buttonStyle(.borderedProminent)
                            .disabled(busy)
                    }
                }
                .padding()
            }
            .navigationTitle(draft.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(tr("关闭", "Close")) { dismiss() }
                }
            }
            .confirmationDialog(tr("确认写入飞书文档？", "Write to Feishu doc?"), isPresented: $confirmWrite, titleVisibility: .visible) {
                Button(tr("确定写入", "Confirm")) {
                    Task {
                        busy = true
                        defer { busy = false }
                        if text != savedText {
                            guard let saved = try? await client.saveReportDraft(jobId: draft.jobId, date: draft.date, content: text), saved.ok else {
                                feedback = tr("保存失败，未派发写入", "Save failed")
                                return
                            }
                            savedText = text
                        }
                        if let r = try? await client.approveReportDraft(jobId: draft.jobId, date: draft.date), r.ok {
                            onChanged(r.msg.isEmpty ? tr("已派发写入任务", "Write task dispatched") : r.msg)
                            if let tid = r.taskId, !tid.isEmpty { openTask(tid) }
                        } else {
                            feedback = tr("派发失败", "Dispatch failed")
                        }
                    }
                }
                Button(tr("取消", "Cancel"), role: .cancel) {}
            } message: {
                Text(tr("将派发任务把这份已审阅草稿局部写入对应单元格并回读核验。", "This will dispatch a task to write the reviewed draft into the target cells and verify."))
            }
        }
    }
}

private struct HealthRow: View {
    let steward: StewardInfo
    @Environment(\.dynamicTypeSize) private var typeSize
    var body: some View {
        let st = stewardStatus(steward), parts = stewardParts(steward)
        let lines = typeSize.isAccessibilitySize ? 3 : 1
        AdaptiveStack(spacing: 10) {
            HStack(spacing: 10) {
                StatusDot(color: st == "running" ? OW.success : st == "attention" ? OW.warn : OW.textDim.opacity(st == "ok" ? 0.4 : 0.8))
                Text(steward.name).font(.owBodyS).foregroundStyle(OW.text).lineLimit(lines)
            }
            Spacer(minLength: 8)
            Text(parts.isEmpty ? tr("暂无阻塞", "Nothing blocked") : parts.map { fillCount($0.0, $0.1) }.joined(separator: " · "))
                .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(lines)
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .accessibilityElement(children: .combine)
    }
}

/// 行动卡：kind · 来源 · 标题 · 理由（必须显示——误判会摧毁信任）；预制草稿在卡上折叠 / 展开，「发送」永远要人点（红线 4：不替人对外说话）
private struct TodayActionCard: View {
    let action: ActionItem
    let client: OwnwardClient
    let openTask: (String) -> Void
    let onState: (_ state: String) -> Void
    let onToast: (String) -> Void
    let onChanged: () -> Void
    @Environment(\.openURL) private var openURL
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var expanded = false
    @State private var art: StageArtifact?
    @State private var text = ""
    @State private var loadError: String?
    @State private var busy = false

    var body: some View {
        let a = action
        let badge = stageBadge(a)
        let preview = stagePreview(a)
        VStack(alignment: .leading, spacing: 4) {
            // 头一行：种类 · 来源 · 草稿徽标 · 已暂缓。辅助功能字号下竖排（不裁字）；VoiceOver 合成一句读
            AdaptiveStack(spacing: 6) {
                Text(actionKindLabel[a.kind] ?? a.kind).font(.owLabelS).foregroundStyle(OW.accent)
                Text(a.source).font(.owLabelS).foregroundStyle(OW.textDim)
                if let badge {
                    Text(badge.text).font(.owLabelS).foregroundStyle(tone(badge.tone))
                        .padding(.horizontal, 6).padding(.vertical, 1)
                        .background(tone(badge.tone).opacity(0.12), in: Capsule())
                }
                Spacer(minLength: 0)
                if a.state == "snoozed" { Text(tr("已暂缓", "Snoozed")).font(.owLabelS).foregroundStyle(OW.warn) }
            }
            .accessibilityElement(children: .combine)
            .accessibilityHint(badge?.title ?? "")
            Text(a.title).listBody()
            if !a.reason.isEmpty { Text(a.reason).caption() }
            if let badge, !badge.toggle, !badge.title.isEmpty, badge.tone == "bad" { Text(badge.title).font(.owBodyS).foregroundStyle(OW.danger) }

            if badge?.toggle == true {
                stagePanel(preview: preview)
            }

            // 操作：普通字号一行横滑；辅助功能字号竖排、每颗整行可点。触控目标一律 ≥ 44pt
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 0) { actionButtons(a) }
                    .font(.owLabel).buttonStyle(.plain)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 14) { actionButtons(a) }
                        .font(.owLabel).buttonStyle(.plain)
                }
            }
        }
        .padding(12)
        .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.l))
        .padding(.horizontal, 12).padding(.vertical, 3)
    }

    @ViewBuilder
    private func actionButtons(_ a: ActionItem) -> some View {
        if let id = a.ref.task_id { Button(a.ref.investigated_at != nil ? tr("看排查任务", "View investigation") : tr("看任务", "View task")) { openTask(id) }.tapTarget() }
        if let s = a.ref.url, s.hasPrefix("http"), let u = URL(string: s) { Button(tr("打开链接", "Open link")) { openURL(u) }.tapTarget() }
        if !typeSize.isAccessibilitySize { Spacer(minLength: 12) }
        Button(tr("完成", "Done")) { Haptics.success(); onState("resolved") }.foregroundStyle(OW.success).tapTarget()
            .accessibilityHint(tr("标为已处理，从今日移走", "Marks it handled and removes it from Today"))
        Button(tr("暂缓 2 小时", "Snooze 2 hours")) { Haptics.tap(); onState("snoozed") }.tapTarget()
        Button(tr("忽略", "Dismiss")) { Haptics.tap(); onState("dismissed") }.foregroundStyle(OW.textDim).tapTarget()
    }

    private func tone(_ t: String) -> Color {
        switch t { case "accent": OW.accent; case "warn": OW.warn; case "bad": OW.danger; default: OW.textDim }
    }

    /// 草稿：收起态是一段预览（点开看全文、可改），展开态是可编辑全文 + 发送 / 复制；发送失败把服务端 msg 原样上浮条
    @ViewBuilder
    private func stagePanel(preview: String) -> some View {
        let a = action
        VStack(alignment: .leading, spacing: 6) {
            Button {
                Haptics.tap()
                withOWAnimation(.snappy) { expanded.toggle() }
                if expanded && art == nil { Task { await load() } }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.owLabelS)
                    Text(tr("草稿预览", "Draft preview")).font(.owLabelS)
                    Spacer()
                }
                .foregroundStyle(OW.accent)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(expanded ? tr("收起草稿", "Hide draft") : tr("展开草稿", "Show draft"))

            if !expanded {
                if !preview.isEmpty { Text(preview).font(.owBodyS).foregroundStyle(OW.text).lineLimit(3) }
            } else if let loadError {
                Text(loadError).font(.owBodyS).foregroundStyle(OW.danger)
            } else if let art {
                let plan = stageSendPlan(a, artKind: art.kind)
                if a.stage?.status == "stale" { Text(tr("草稿生成后又有新动态，核对后再用", "There's been new activity since the draft was written. Check it before using.")).font(.owBodyS).foregroundStyle(OW.warn) }
                if !art.basis.isEmpty {
                    Text(tr("基于：", "Based on: ") + art.basis.map { $0.label + ($0.at.map { " (\($0))" } ?? "") }.joined(separator: "；")).caption()
                }
                ForEach(art.caveats, id: \.self) { Text("· " + $0).font(.owBodyS).foregroundStyle(OW.warn) }
                TextEditor(text: $text)
                    .font(.owBodyS).frame(minHeight: 96)
                    .scrollContentBackground(.hidden)
                    .padding(6).background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.s))
                    .disabled(busy)
                HStack(spacing: 14) {
                    switch plan {
                    case .copy:
                        Button(tr("复制意见", "Copy comments")) { copy(art) }.disabled(busy)
                    case .none(let why):
                        Text(why).font(.owBodyS).foregroundStyle(OW.textDim)
                    case .lark, .mail:
                        Button(busy ? tr("发送中…", "Sending…") : (a.source == "gmail" ? tr("发送邮件回复", "Send email reply") : tr("发送回复", "Send reply"))) { send(art, plan: plan) }
                            .disabled(busy || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    Spacer()
                }
                .font(.owLabel).buttonStyle(.borderless)
            } else {
                ProgressView().controlSize(.small)
            }
        }
        .padding(8)
        .background(OW.bg.opacity(0.6), in: RoundedRectangle(cornerRadius: OWRadius.m))
    }

    private func load() async {
        loadError = nil
        do {
            let r = try await client.actionStage(id: action.id)
            art = r; text = r.body
        } catch {
            loadError = tr("草稿读取失败：", "Couldn't load the draft: ") + error.userMessage
        }
    }

    private func send(_ art: StageArtifact, plan: StageSendPlan) {
        guard !busy, let req = stageSendRequests(action, plan: plan, text: text, original: art.body) else { return }
        busy = true
        Haptics.action()
        Task {
            do {
                let r = try await client.stageSend(req)
                Haptics.success()
                onToast(r.msg.isEmpty ? tr("已发送", "Sent") : r.msg)
                expanded = false
                onChanged()
            } catch {
                Haptics.error()
                onToast(error.userMessage)
            }
            busy = false
        }
    }

    private func copy(_ art: StageArtifact) {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { onToast(tr("意见内容为空", "The comments are empty")); return }
        UIPasteboard.general.string = t
        Haptics.success()
        onToast(tr("已复制 Review 意见", "Review comments copied"))
        let id = action.id, outcome = stageOutcome(text, body: art.body)
        Task { _ = try? await client.post("/api/actions/stage/feedback", ["id": .string(id), "outcome": .string(outcome)]) as OkMsg }
    }
}

private struct SectionErrorRow: View {
    let text: String
    var body: some View {
        HStack(spacing: 8) {
            Rectangle().fill(OW.warn).frame(width: 3)
            Text(tr("这一块没加载出来：\(text)", "This section didn't load: \(text)")).font(.owBodyS).foregroundStyle(OW.warn).lineLimit(2)
            Spacer()
        }
        .padding(.horizontal, 12).padding(.vertical, 4)
    }
}

private struct MeetingStrip: View {
    let meetings: [Meeting]
    let timezone: String?
    @Environment(\.openURL) private var openURL
    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(Array(meetings.enumerated()), id: \.offset) { _, m in
                    Button {
                        if let s = m.meetingUrl, let u = URL(string: s) { Haptics.tap(); openURL(u) }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(TimeFormat.clock(m.start, timezone: timezone))–\(TimeFormat.clock(m.end, timezone: timezone))").font(.owLabelS).foregroundStyle(OW.accent)
                            Text(m.title).font(.owBodyS).foregroundStyle(OW.text).lineLimit(1)
                        }
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                    }
                    .buttonStyle(.plain)
                    .disabled(m.meetingUrl?.isEmpty ?? true)
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 6)
        }
    }
}

private struct AttentionRow: View {
    let item: AttentionItem
    let onOpen: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    var body: some View {
        Button { Haptics.tap(); onOpen() } label: {
            HStack(spacing: 10) {
                StatusDot(color: item.kind == "stuck" ? OW.warn : OW.success)
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(item.kind == "stuck" ? tr("卡住", "Stuck") : tr("待收尾", "Wrapping up")) · \(item.project) · \(item.title)").listBody().foregroundStyle(OW.text).lineLimit(typeSize.isAccessibilitySize ? 4 : 1)
                    Text(item.detail).caption().lineLimit(typeSize.isAccessibilitySize ? 6 : 2)
                }
                Spacer(minLength: 0)
            }
            .padding(10)
            .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
            .padding(.horizontal, 12).padding(.vertical, 3)
        }
        .buttonStyle(.plain)
    }
}

