// 「来源」（侧边栏进）：第一版只做两样，都只读——
// 1. 通知流：GET /api/feed?limit=50（新的在前）+ SSE `feed` 一帧并一条；行 = 来源标 · 时间 · 一句话 · 已通知 / 仅记录；
//    筛选：全部 / 已通知 / 仅记录 × 按来源（多选并集）。规则在 UI/SourcesModel.swift（web sources/feed-model.ts 同表）。
// 2. 飞书会话：GET /api/lark/chats（全部 / 单聊 / 群聊，有未读的在上）→ 点开 GET /api/lark/messages 只读，不发。
// 时间一律按 /api/state.timezone。邮件不做。
import SwiftUI

private enum SourcesTab: String, CaseIterable {
    case feed, lark, external
    var label: String {
        switch self {
        case .feed: tr("通知流", "Feed")
        case .lark: tr("飞书", "Lark")
        case .external: tr("外部会话", "External")
        }
    }
}

@MainActor @Observable
final class FeedStore {
    let client: OwnwardClient
    var entries: [FeedEntry] = []
    var filter = FeedFilter()
    var error: String?
    var loaded = false
    var timezone: String?

    init(client: OwnwardClient) { self.client = client }

    func refresh() async {
        if timezone == nil, let s = try? await client.state() { timezone = s.timezone }
        do {
            let page = try await client.feed(limit: 50)
            entries = mergeFeed(entries, page)
            error = nil
        } catch {
            self.error = error.userMessage
        }
        loaded = true
    }

    /// SSE `feed`：一帧一条，插在最前（去重、封顶）
    func stream() async {
        while !Task.isCancelled {
            do {
                for try await ev in client.events() {
                    if Task.isCancelled { break }
                    guard ev.event == "feed" else { continue }
                    if let e = try? JSONDecoder().decode(FeedEntry.self, from: Data(ev.data.utf8)), !e.text.isEmpty {
                        withOWAnimation(.snappy) { entries = mergeFeed(entries, [e]) }
                    }
                }
            } catch {}
            try? await Task.sleep(nanoseconds: 3_000_000_000)
        }
    }

    func toggleSource(_ s: String) {
        if filter.sources.contains(s) { filter.sources.removeAll { $0 == s } } else { filter.sources.append(s) }
    }
}

@MainActor @Observable
final class LarkStore {
    let client: OwnwardClient
    var chats: [LarkChat] = []
    var filter: ChatFilter = .all
    var error: String?
    var loaded = false

    init(client: OwnwardClient) { self.client = client }

    func refresh() async {
        do { chats = try await client.larkChats(); error = nil }
        catch { self.error = error.userMessage }
        loaded = true
    }
}

@MainActor @Observable
final class ExternalSessionStore {
    let client: OwnwardClient
    var sessions: [ObservedSession] = []
    var terminalTasks: [WorkTask] = []
    var error: String?
    var loaded = false

    init(client: OwnwardClient) { self.client = client }

    func refresh() async {
        async let cc = try? client.ccSessions()
        async let ts = try? client.tasks()
        do {
            sessions = try await client.ccSessions()
            error = nil
        } catch {
            if let fallback = await cc { sessions = fallback }
            self.error = error.userMessage
        }
        if let allTasks = await ts {
            terminalTasks = allTasks.filter { $0.status == "running" && $0.mode == "terminal" }
        }
        loaded = true
    }
}

struct SourcesView: View {
    let client: OwnwardClient
    let openChat: (LarkChat) -> Void
    var openObserve: (_ ccId: String?, _ taskId: String?) -> Void = { _, _ in }
    var openRoute: (Route) -> Void = { _ in }
    @State private var tab: SourcesTab = .feed
    @State private var feed: FeedStore
    @State private var lark: LarkStore
    @State private var ext: ExternalSessionStore

    init(client: OwnwardClient, openChat: @escaping (LarkChat) -> Void, openObserve: @escaping (_ ccId: String?, _ taskId: String?) -> Void = { _, _ in }, openRoute: @escaping (Route) -> Void = { _ in }) {
        self.client = client; self.openChat = openChat; self.openObserve = openObserve; self.openRoute = openRoute
        _feed = State(initialValue: FeedStore(client: client))
        _lark = State(initialValue: LarkStore(client: client))
        _ext = State(initialValue: ExternalSessionStore(client: client))
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker(tr("来源", "Sources"), selection: $tab) {
                ForEach(SourcesTab.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 16).padding(.vertical, 8)
            switch tab {
            case .feed: feedList
            case .lark: larkList
            case .external: externalList
            }
        }
        .background(OW.bg)
        .navigationTitle(tr("来源", "Sources"))
        .navigationBarTitleDisplayMode(.inline)
        .task { await feed.refresh() }
        .task { await feed.stream() }
        .onChange(of: tab, initial: false) { _, t in
            Haptics.selection()
            if t == .lark && !lark.loaded { Task { await lark.refresh() } }
            if t == .external && !ext.loaded { Task { await ext.refresh() } }
        }
    }

    // MARK: 通知流

    private var feedList: some View {
        let list = filterFeed(feed.entries, feed.filter)
        let now = Date()
        return List {
            Section {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(FeedKind.allCases, id: \.self) { k in
                            chip(k.label, on: feed.filter.kind == k) { feed.filter.kind = k }
                        }
                        Divider().frame(height: 16)
                        ForEach(sourceChips(feed.entries), id: \.self) { s in
                            chip(s, on: feed.filter.sources.contains(s), dot: sourceColor(s)) { feed.toggleSource(s) }
                        }
                    }
                    .padding(.vertical, 2)
                }
                .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12))
                .listRowBackground(Color.clear)
            }
            if let err = feed.error {
                Text(tr("通知流没加载出来：\(err)", "Feed didn't load: \(err)")).font(.owBodyS).foregroundStyle(OW.warn).listRowBackground(Color.clear)
            }
            ForEach(list, id: \.self) { e in FeedEntryRow(entry: e, now: now, timezone: feed.timezone, openRoute: openRoute) }
            if feed.loaded && list.isEmpty && feed.error == nil {
                Text(feed.entries.isEmpty ? tr("还没有事件", "No events yet") : tr("没有符合筛选的事件", "No events match the filter")).caption().listRowBackground(Color.clear)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .refreshable { Haptics.tap(); await feed.refresh() }
    }

    // MARK: 飞书

    private var larkList: some View {
        let shown = filterChats(lark.chats, lark.filter)
        let split = splitChats(shown)
        return List {
            Section {
                HStack(spacing: 6) {
                    ForEach(ChatFilter.allCases, id: \.self) { f in chip(f.label, on: lark.filter == f) { lark.filter = f } }
                    Spacer()
                    let n = unreadTotal(lark.chats)
                    if n > 0 { Text(tr("未读 \(badgeText(n))", "\(badgeText(n)) unread")).font(.owLabelS).foregroundStyle(OW.accent) }
                }
                .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12))
                .listRowBackground(Color.clear)
            }
            if let err = lark.error {
                Text(tr("飞书会话没载进来：\(err)（没开飞书源的话，在服务端设置里打开 connectors.lark）", "Lark chats didn't load: \(err) (if the Lark source is off, enable connectors.lark in the server settings)"))
                    .font(.owBodyS).foregroundStyle(OW.warn).listRowBackground(Color.clear)
            }
            if !split.pending.isEmpty {
                Section(tr("待处理", "To handle")) { ForEach(split.pending) { c in chatRow(c) } }
            }
            if !split.done.isEmpty {
                Section(split.pending.isEmpty ? "" : tr("已处理", "Handled")) { ForEach(split.done) { c in chatRow(c) } }
            }
            if lark.loaded && shown.isEmpty && lark.error == nil {
                Text(tr("没有会话", "No chats")).caption().listRowBackground(Color.clear)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .refreshable { Haptics.tap(); await lark.refresh() }
        .poll(id: "sources-lark") { await lark.refresh(); return .seconds(30) }
    }

    // MARK: 外部会话（Claude / Codex / AGY 终端会话只读旁观与一键接管）

    private var externalList: some View {
        List {
            if let err = ext.error {
                Text(tr("外部会话没加载出来：\(err)", "External sessions didn't load: \(err)")).font(.owBodyS).foregroundStyle(OW.warn).listRowBackground(Color.clear)
            }
            if !ext.terminalTasks.isEmpty {
                Section(tr("运行中的终端任务", "Running terminal tasks")) {
                    ForEach(ext.terminalTasks) { t in
                        Button {
                            Haptics.tap()
                            openObserve(t.ccSessionId, t.id)
                        } label: {
                            HStack(spacing: 10) {
                                Circle().fill(OW.success).frame(width: 8, height: 8)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text((t.title?.isEmpty == false ? t.title! : t.task)).listBody().foregroundStyle(OW.text).lineLimit(1)
                                    Text("\(t.project) · terminal · \(TimeFormat.ago(iso: t.startedAt))").font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                                }
                                Spacer()
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            if !ext.sessions.isEmpty {
                Section(tr("本机 CLI 会话", "Local CLI sessions")) {
                    ForEach(ext.sessions.prefix(40)) { s in
                        let kind = s.isAgy ? "AGY" : s.isCodex ? "Codex" : "Claude"
                        let title = !s.title.isEmpty ? s.title : (!s.firstUser.isEmpty ? s.firstUser : s.id)
                        Button {
                            Haptics.tap()
                            openObserve(s.id, nil)
                        } label: {
                            HStack(spacing: 10) {
                                Circle().fill(s.active ? OW.success : OW.textDim.opacity(0.5)).frame(width: 8, height: 8)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(title).listBody().foregroundStyle(OW.text).lineLimit(1)
                                    Text("\(s.project.isEmpty ? s.cwd : s.project) · \(kind) · \(TimeFormat.ago(epochMs: s.mtime))")
                                        .font(.owLabelS).foregroundStyle(OW.textDim).lineLimit(1)
                                }
                                Spacer()
                                if s.active {
                                    Text(tr("活跃", "Active")).font(.owLabelS).foregroundStyle(OW.success)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            if ext.loaded && ext.sessions.isEmpty && ext.terminalTasks.isEmpty && ext.error == nil {
                Text(tr("本机暂无外部 CLI 会话", "No external CLI sessions on this host")).caption().listRowBackground(Color.clear)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .refreshable { Haptics.tap(); await ext.refresh() }
        .poll(id: "sources-external") { await ext.refresh(); return .seconds(30) }
    }

    private func chatRow(_ c: LarkChat) -> some View {
        Button { Haptics.tap(); openChat(c) } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: c.mode == "p2p" ? "person" : "person.3").foregroundStyle(OW.textDim).frame(width: 20)
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text(c.name.isEmpty ? c.chat_id : c.name).listBody().foregroundStyle(OW.text).lineLimit(1)
                        Spacer()
                        Text(TimeFormat.short(c.last_ts > 0 ? Date(timeIntervalSince1970: Double(c.last_ts) / 1000) : nil, timezone: feed.timezone))
                            .font(.owLabelS).foregroundStyle(OW.textDim)
                    }
                    HStack {
                        Text([c.last_sender, c.last_text].filter { !$0.isEmpty }.joined(separator: "：")).caption().lineLimit(1)
                        Spacer()
                        if c.unread > 0 {
                            Text(badgeText(c.unread)).font(.owLabelS).foregroundStyle(.white)
                                .padding(.horizontal, 6).padding(.vertical, 1).background(OW.danger, in: Capsule())
                        }
                    }
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func chip(_ text: String, on: Bool, dot: Color? = nil, action: @escaping () -> Void) -> some View {
        Button { Haptics.selection(); action() } label: {
            HStack(spacing: 4) {
                if let dot { Circle().fill(dot).frame(width: 6, height: 6) }
                Text(text).font(.owLabelS)
            }
            .foregroundStyle(on ? OW.accent : OW.textDim)
            .padding(.horizontal, 10).padding(.vertical, 5)
            .background(on ? OW.accent.opacity(0.14) : OW.surface1, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// 来源色：同 web 的 --source-* 一组（未知来源按 system）
func sourceColor(_ s: String) -> Color {
    switch feedKnownSource(s) {
    case "lark": OW.accent
    case "github": OW.text
    case "gmail": OW.danger
    case "stock": OW.warn
    case "dispatch": OW.success
    case "heartbeat": OW.textDim
    default: OW.textDim.opacity(0.6)
    }
}

private struct FeedEntryRow: View {
    let entry: FeedEntry
    let now: Date
    let timezone: String?
    var openRoute: (Route) -> Void = { _ in }
    @State private var open = false
    @Environment(\.openURL) private var openURL

    var body: some View {
        let e = entry, flag = feedFlag(e)
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(feedSourceLabel(e.source)).font(.owMonoS).foregroundStyle(sourceColor(e.source)).frame(minWidth: 22, alignment: .leading)
                Text(TimeFormat.short(TimeFormat.parse(e.ts), now: now, timezone: timezone)).font(.owMonoS).foregroundStyle(OW.textDim)
                Text(e.text).font(.owBodyS).foregroundStyle(OW.text).lineLimit(open ? nil : 2)
                Spacer(minLength: 4)
                Text(flag.text).font(.owLabelS).foregroundStyle(flag.notified ? OW.accent : OW.textDim)
            }
            if open, let d = e.detail, !d.isEmpty { Text(d).caption().textSelection(.enabled) }
        }
        .contentShape(Rectangle())
        .onTapGesture {
            if let r = feedEntryRoute(e) { Haptics.tap(); openRoute(r) }
            else if let s = e.link, s.hasPrefix("http"), let u = URL(string: s) { openURL(u) }
            else if e.detail?.isEmpty == false { withOWAnimation(.snappy) { open.toggle() } }
        }
        .listRowBackground(Color.clear)
    }
}

/// 一个飞书会话的消息，只读（不发）。打开即读过（同 web）；开着时 8s 一轮拉最近一页
struct LarkChatView: View {
    let client: OwnwardClient
    let chatId: String
    let name: String
    @State private var msgs: [LarkMessage] = []
    @State private var error: String?
    @State private var loaded = false
    @State private var timezone: String?

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 8) {
                    if let error { Text(tr("消息没载进来：\(error)", "Messages didn't load: \(error)")).font(.owBodyS).foregroundStyle(OW.warn) }
                    if loaded && msgs.isEmpty && error == nil { EmptyHint(text: tr("没有消息", "No messages")) }
                    ForEach(msgs) { m in
                        VStack(alignment: m.mine ? .trailing : .leading, spacing: 2) {
                            Text("\(m.mine ? tr("我", "Me") : m.sender) · \(TimeFormat.short(larkTsMs(m.ts) > 0 ? Date(timeIntervalSince1970: Double(larkTsMs(m.ts)) / 1000) : nil, timezone: timezone))")
                                .font(.owLabelS).foregroundStyle(OW.textDim)
                            SelectableText(m.text, style: .footnote, plain: true)
                                .padding(.horizontal, 10).padding(.vertical, 6)
                                .background(m.mine ? OW.userBubble : OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                                .messageActions(m.text)
                        }
                        .frame(maxWidth: .infinity, alignment: m.mine ? .trailing : .leading)
                        .id(m.id)
                    }
                    Text(tr("只读：在手机上不回复飞书", "Read-only: Lark replies aren't sent from the phone")).font(.owLabelS).foregroundStyle(OW.textDim).frame(maxWidth: .infinity).padding(.top, 8)
                }
                .padding(12)
            }
            .onChange(of: msgs.last?.id) { _, id in if let id { proxy.scrollTo(id, anchor: .bottom) } }
        }
        .background(OW.bg)
        .navigationTitle(name.isEmpty ? tr("飞书", "Lark") : name)
        .navigationBarTitleDisplayMode(.inline)
        .task { if let s = try? await client.state() { timezone = s.timezone } }
        .poll(id: "lark-chat-\(chatId)") { await load(); return .seconds(8) }
        .refreshable { await load() }
    }

    private func load() async {
        // 服务端每次回最近一页：和已有的并起来（翻出窗口的旧消息不消失），同 id 以服务端新的那份为准
        do { msgs = orderLarkMsgs(try await client.larkMessages(chatId: chatId) + msgs); error = nil }
        catch { self.error = error.userMessage }
        loaded = true
    }
}
