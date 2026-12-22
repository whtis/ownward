import SwiftUI

/// 深链暂存：onOpenURL 收到的 ownward:// 先放这里；还没配服务器就一直放着，配置完 MainShell 出来再跳（Route / 解析在 UI/AppLink.swift）
@MainActor @Observable
final class LinkInbox {
    var pending: Route?
}

struct RootView: View {
    @Environment(AppSettings.self) private var settings

    var body: some View {
        if let client = settings.client {
            MainShell(client: client)
                .id(settings.config)
                .id(settings.langRevision)
        } else {
            SetupView()
        }
    }
}

struct MainShell: View {
    let client: OwnwardClient
    private let tabPreference: AppTabPreference
    @State private var tab: AppTab
    @State private var assistantPath: [Route] = []
    @State private var workPath: [Route] = []
    @State private var todayPath: [Route] = []
    @State private var pendingDraftKey: String? = nil
    @State private var morePath: [Route] = []
    @State private var approvalCenter: ApprovalCenter
    @State private var badgeOrder = WorkSnapshotOrder(polling: true)
    @State private var badgeItems: [WorkItem] = []
    @State private var showApprovalSheet = false
    @State private var showNew = false
    @State private var workFocus: WorkFocus?
    @Environment(LinkInbox.self) private var links
    @Environment(AppSettings.self) private var settings

    init(client: OwnwardClient, defaults: UserDefaults = .standard) {
        self.client = client
        _approvalCenter = State(initialValue: ApprovalCenter(client: client))
        let tabPreference = AppTabPreference(defaults: defaults)
        self.tabPreference = tabPreference
        var tab = tabPreference.initialTab()
        var assistantPath: [Route] = []
        var workPath: [Route] = []
        var todayPath: [Route] = []
        var morePath: [Route] = []
        #if DEBUG
        let d = defaults
        let debugTab = d.string(forKey: "ownward.debugTab")
        tab = tabPreference.initialTab(debugOverride: debugTab)
        if let r = d.string(forKey: "ownward.debugRoute"), let route = parseAppLink(r) {
            let p = linkPlacement(route)
            tab = p.tab
            switch p.tab {
            case .assistant: assistantPath = p.stack
            case .work: workPath = p.stack
            case .today: todayPath = p.stack
            case .more: morePath = p.stack
            }
        }
        #endif
        _tab = State(initialValue: tab)
        _assistantPath = State(initialValue: assistantPath)
        _workPath = State(initialValue: workPath)
        _todayPath = State(initialValue: todayPath)
        _morePath = State(initialValue: morePath)
    }

    private var pendingSessionIds: [String] {
        approvalCenter.pending.map { !$0.decision.sessionId.isEmpty ? $0.decision.sessionId : $0.taskId }
    }

    private var pendingRequestedAt: [String: Int64] {
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let isoPlain = ISO8601DateFormatter()
        var out: [String: Int64] = [:]
        for p in approvalCenter.pending {
            let date = iso.date(from: p.decision.requestedAt) ?? isoPlain.date(from: p.decision.requestedAt)
            guard let date else { continue }
            let ms = Int64(date.timeIntervalSince1970 * 1000)
            for k in [p.decision.sessionId, p.taskId] where !k.isEmpty {
                if let prev = out[k] { if ms < prev { out[k] = ms } } else { out[k] = ms }
            }
        }
        return out
    }

    var body: some View {
        tabShell
            .modifier(UpdateShellOverlay(
                client: client,
                isAtTopLevel: isAtTopLevel,
                hasVisibleApprovals: !visibleApprovals.isEmpty,
                hasOpenModal: showApprovalSheet || showNew
            ))
    }

    private func refreshWorkBadge() async -> Duration {
        let request = badgeOrder.beginRequest()
        if let board = try? await client.workItems(), !Task.isCancelled,
           badgeOrder.receive(board, request: request) == .apply {
            badgeItems = board.items
        }
        return .seconds(30)
    }

    @ViewBuilder
    private var tabShell: some View {
        let totalNeeds = needsYouBadgeCount(badgeItems, pendingSessionIds: pendingSessionIds)
        TabView(selection: $tab) {
            Tab(AppTab.assistant.title, systemImage: AppTab.assistant.systemImage, value: .assistant) {
                NavigationStack(path: $assistantPath) {
                    ChatListView(
                        client: client,
                        pendingSessionIds: pendingSessionIds,
                        open: { assistantPath.append($0) },
                        newChat: { presentOW { showNew = true } }
                    )
                    .navigationDestination(for: Route.self) { destination($0, path: $assistantPath) }
                }
            }

            Tab(AppTab.work.title, systemImage: AppTab.work.systemImage, value: .work) {
                NavigationStack(path: $workPath) {
                    AgentListView(
                        client: client,
                        openTask: { workPath.append(.task($0)) },
                        openDispatch: { presentOW { showNew = true } },
                        openChats: { query, archived in workPath.append(.chatSearch(query: query, archived: archived)) },
                        openThread: { workPath.append(.taskThread(id: $0, thread: $1)) },
                        openAssistant: { focus in
                            if let focus, !focus.isEmpty { workPath.append(.assistant(focus: focus)) }
                            else { tab = .assistant; assistantPath = [] }
                        },
                        pendingSessionIds: pendingSessionIds,
                        pendingRequestedAt: pendingRequestedAt,
                        focus: $workFocus
                    )
                    .navigationDestination(for: Route.self) { destination($0, path: $workPath) }
                }
            }
            .badge(totalNeeds > 0 ? totalNeeds : 0)

            Tab(AppTab.today.title, systemImage: AppTab.today.systemImage, value: .today) {
                NavigationStack(path: $todayPath) {
                    TodayView(
                        client: client,
                        openRoute: { open($0) },
                        openSettings: { tab = .more; morePath = [.settings] },
                        initialDraftKey: pendingDraftKey,
                        onDraftConsumed: { pendingDraftKey = nil }
                    )
                    .navigationDestination(for: Route.self) { destination($0, path: $todayPath) }
                }
            }

            Tab(AppTab.more.title, systemImage: AppTab.more.systemImage, value: .more) {
                NavigationStack(path: $morePath) {
                    MoreView(client: client) { route in
                        morePath.append(route)
                    }
                    .navigationDestination(for: Route.self) { destination($0, path: $morePath) }
                }
            }
        }
        .tabBarMinimizeBehavior(.onScrollDown)
        .onChange(of: tab) { _, tab in
            Haptics.selection()
            tabPreference.save(tab)
        }
        .onChange(of: assistantPath.count) { old, new in if new < old { Haptics.back() } }
        .onChange(of: workPath.count) { old, new in if new < old { Haptics.back() } }
        .onChange(of: todayPath.count) { old, new in if new < old { Haptics.back() } }
        .onChange(of: morePath.count) { old, new in if new < old { Haptics.back() } }
        .safeAreaInset(edge: .top, spacing: 0) {
            ApprovalBar(
                items: visibleApprovals,
                onQuickApprove: { item in
                    Task { await approvalCenter.decide(item, choice: "allow") }
                },
                onExpand: { presentOW { showApprovalSheet = true } }
            )
        }
        .sheet(isPresented: $showApprovalSheet) {
            ApprovalSheet(items: visibleApprovals, openTask: { taskId, requestId in
                presentOW { showApprovalSheet = false }
                open(.decision(taskId: taskId, requestId: requestId))
            })
            .environment(approvalCenter)
        }
        .sheet(isPresented: $showNew) {
            NewSheet(client: client) { contact in
                presentOW { showNew = false }
                let draft: Route
                switch contact.key {
                case .assistant:
                    draft = .draft(.assistant)
                case .role(let id):
                    draft = .draft(.role(id: id, name: contact.name, sub: contact.sub, color: contact.role.map(roleHue) ?? roleColor(contact.name)))
                case .dir:
                    draft = .dispatch
                }
                if tab == .assistant { assistantPath.append(draft) }
                else { workPath.append(draft) }
            }
        }
        .poll(id: "approval-center") { await approvalCenter.tick() }
        .poll(id: "shell-work-badge") { await refreshWorkBadge() }
        .task { await approvalCenter.stream() }
        .onAppear {
            guard let r = settings.routeAfterRebuild else { return }
            settings.routeAfterRebuild = nil
            open(r)
        }
        .onChange(of: links.pending, initial: true) { _, route in
            guard let route else { return }
            links.pending = nil
            open(route)
        }
        .environment(approvalCenter)
    }

    private func open(_ route: Route) {
        presentOW { showApprovalSheet = false; showNew = false }
        if case .todayDraft(let jobId, let date) = route {
            pendingDraftKey = "\(jobId):\(date)"
        }
        let p = linkPlacement(route)
        tab = p.tab
        switch p.tab {
        case .assistant: assistantPath = p.stack
        case .work: workPath = p.stack
        case .today: todayPath = p.stack
        case .more: morePath = p.stack
        }
    }

    private var suppressedTaskId: String? {
        let top: Route? = switch tab {
        case .assistant: assistantPath.last
        case .work: workPath.last
        case .today: todayPath.last
        case .more: morePath.last
        }
        switch top {
        case .task(let id), .taskThread(let id, _), .decision(let id, _): return id
        case .item(let id, _): return threadParts(id)?.taskId ?? id
        default: return nil
        }
    }

    private var isAtTopLevel: Bool {
        switch tab {
        case .assistant: return assistantPath.isEmpty
        case .work: return workPath.isEmpty
        case .today: return todayPath.isEmpty
        case .more: return morePath.isEmpty
        }
    }

    private var visibleApprovals: [PendingDecision] {
        let suppressed = suppressedTaskId
        return approvalCenter.pending.filter { $0.taskId != suppressed && $0.decision.sessionId != suppressed }
    }

    @ViewBuilder
    private func destination(_ route: Route, path: Binding<[Route]>) -> some View {
        switch route {
        case .chatSearch(let query, let archived):
            ChatListView(client: client, pendingSessionIds: pendingSessionIds, initialQuery: query, archiveOnly: archived,
                         open: { path.wrappedValue.append($0) })
                .toolbar(.hidden, for: .tabBar)
        case .task(let id):
            TaskDetailView(client: client, taskId: id) { nextId in
                if !nextId.isEmpty && nextId != id { path.wrappedValue.append(.task(nextId)) }
            }
        case .taskThread(let id, let n):
            TaskDetailView(client: client, taskId: id, threadIndex: n) { nextId in
                if !nextId.isEmpty && nextId != id { path.wrappedValue.append(.task(nextId)) }
            }
        case .item(let id, let view):
            if let t = threadParts(id) {
                TaskDetailView(client: client, taskId: t.taskId, threadIndex: t.index, initialView: view) { nextId in
                    if !nextId.isEmpty && nextId != t.taskId { path.wrappedValue.append(.task(nextId)) }
                }
            } else {
                TaskDetailView(client: client, taskId: id, initialView: view) { nextId in
                    if !nextId.isEmpty && nextId != id { path.wrappedValue.append(.task(nextId)) }
                }
            }
        case .decision(let taskId, let requestId):
            TaskDetailView(client: client, taskId: taskId, initialView: .chat, focusRequestId: requestId) { nextId in
                if !nextId.isEmpty && nextId != taskId { path.wrappedValue.append(.task(nextId)) }
            }
        case .today, .todayDraft:
            EmptyHint(text: tr("今日", "Today"))
        case .sources:
            SourcesView(
                client: client,
                openChat: { c in path.wrappedValue.append(.larkChat(id: c.chat_id, name: c.name)) },
                openObserve: { ccId, taskId in path.wrappedValue.append(.observe(ccId: ccId, taskId: taskId)) },
                openRoute: { r in open(r) }
            )
        case .larkChat(let id, let name):
            LarkChatView(client: client, chatId: id, name: name)
        case .assistant(let focus):
            AssistantView(
                client: client,
                focusKey: focus ?? "",
                openItem: { id in if let r = itemRoute(id, view: .chat) { path.wrappedValue.append(r) } },
                openDispatch: { path.wrappedValue.append(.dispatch) }
            )
        case .draft(let target):
            DraftView(client: client, target: target,
                      openAssistant: { tab = .assistant; assistantPath = [] }) { focus in
                guard path.wrappedValue.last == route else { return }
                if case .id(let id) = focus, let route = itemRoute(id, view: .chat) {
                    path.wrappedValue = replacingLast(path.wrappedValue, with: route)
                } else {
                    path.wrappedValue = []
                    tab = .work
                    workFocus = focus
                }
            }
        case .notes:
            NotesView(
                client: client,
                openNote: { notePath in path.wrappedValue.append(.noteDetail(notePath)) },
                openRoute: { route in open(route) }
            )
        case .noteDetail(let notePath):
            NoteDetailView(client: client, path: notePath)
        case .roleHub(let roleId):
            RoleHubView(
                client: client,
                roleId: roleId,
                openTask: { id in path.wrappedValue.append(.task(id)) },
                openDispatchRole: { rid in path.wrappedValue.append(.dispatchRole(rid)) }
            )
        case .settings:
            SettingsView()
        case .dispatch:
            DispatchView(client: client) { id in path.wrappedValue = replacingLast(path.wrappedValue, with: .task(id)) }
        case .dispatchRole(let roleId):
            DispatchView(client: client, initialRole: roleId) { id in path.wrappedValue = replacingLast(path.wrappedValue, with: .task(id)) }
        case .roles:
            RolesView(client: client) { roleId in path.wrappedValue.append(.roleHub(roleId)) }
        case .observe(let ccId, let taskId):
            ObserveView(client: client, ccId: ccId, taskId: taskId) { id in
                path.wrappedValue = replacingLast(path.wrappedValue, with: .task(id))
            }
        }
    }

    private func replacingLast(_ stack: [Route], with route: Route) -> [Route] {
        stack.isEmpty ? [route] : stack.dropLast() + [route]
    }
}
