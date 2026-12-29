// 路由与深链（纯逻辑，不碰 SwiftUI；RootViewTests 直接测）。
// ownward:// 的格式以服务端 src/app-links.ts 为准（飞书卡片「在 App 打开」发的就是它），格式定了就别改——
// 改了，已经发出去的卡片上的按钮全部失效：
//   ownward://item/<id>?view=chat|conclusion|process   一件事（id = 任务号，线程卡 `任务号#n`，主助手的一问 `as:<id>`）
//   ownward://decision/<taskId:requestId>               一条审批 → 那个任务的对话视图，滚到那张卡
//   ownward://today                                     今日
// id 一律 encodeURIComponent（冒号 %3A、# %23、中文），这里先解码再拆。android 是 ui/AppLink.kt，两边同一张用例表。
// DEBUG 启动参数 -ownward.debugRoute 的简写（task:<id> / settings / …，深链没有的页）也走这里，一个入口、一套解析、一套落位（linkPlacement）。
import Foundation

/// 一件事页的三个视图
enum ItemView: String, Hashable, Sendable, CaseIterable {
    case conclusion, chat, process
    var label: String {
        switch self {
        case .conclusion: tr("结论", "Conclusion")
        case .chat: tr("对话", "Chat")
        case .process: tr("过程", "Process")
        }
    }
}

/// ＋ 新建里选中的对象（草稿态的一件事页写明「发给谁」）
enum NewTarget: Hashable, Sendable {
    case assistant
    case role(id: String, name: String, sub: String, color: String)
}

/// 四个 tab 各自的路由（每个 tab 一条 NavigationStack）
enum Route: Hashable, Sendable {
    case chatSearch(query: String, archived: Bool)
    case task(String)
    case taskThread(id: String, thread: Int)        // 「工作」里的线程卡：同一会话，定位到第 n 问
    case item(id: String, view: ItemView)           // 深链 / 指定视图打开一件事（id 可带 #n）
    case decision(taskId: String, requestId: String) // 深链：那个任务的对话视图，滚到这张审批卡
    case today                                      // 深链：今日（不入栈，切 tab）
    case todayDraft(jobId: String, date: String)    // 深链：今日并自动打开指定报告草稿审阅面板
    case sources                                    // 更多 → 来源：通知流 + 飞书会话 + 外部会话
    case larkChat(id: String, name: String)         // 来源 → 一个飞书会话（只读）
    case justSentAssistant(String)                  // 仅由当前草稿发送成功后替换进入，不可通过深链伪造
    case assistant(focus: String?)                  // 主助手页；focus = 定位到哪一问（ask 卡 as:<id> 的 id）
    case draft(NewTarget, text: String = "")                           // ＋ 新建选了主助手 / 角色：草稿态（头部 + 输入框）
    case notes                                      // 更多 → 笔记库
    case noteDetail(String)                         // 笔记库 → 单篇阅读/编辑
    case roleHub(String)                            // 角色主页（进行中 / 历史 / 记忆 / 续聊与新派）
    case settings
    case dispatch                                   // 派新任务表单
    case dispatchRole(String)                       // 点名角色的派发表单
    case roles                                      // 角色列表（项目 Owner / 跨项目角色 / 建议）
    case observe(ccId: String?, taskId: String?)    // 旁观外部会话 / terminal 任务
}

/// V4 四个底栏 tab：会话（默认首页）/ 事项 / 今日 / 更多。rawValue 存进 UserDefaults 记住上次停在哪
enum AppTab: String, Hashable, CaseIterable {
    case assistant, work, today, more
    var title: String {
        switch self {
        case .assistant: tr("会话", "Chats")
        case .work: tr("事项", "Work")
        case .today: tr("今日", "Today")
        case .more: tr("更多", "More")
        }
    }
    var systemImage: String {
        switch self {
        case .assistant: "bubble.left.and.text.bubble.right"
        case .work: "checklist"
        case .today: "sun.max"
        case .more: "square.grid.2x2"
        }
    }
}

struct AppTabPreference {
    static let key = "ownward.lastAppTab"
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    /// 默认首页是「会话」；之后记住上次停在哪。调试入口只覆盖本次初始显示，不写回用户上次选择。
    func initialTab(debugOverride: String? = nil) -> AppTab {
        if let debugOverride, let tab = Self.tab(debugOverride) { return tab }
        return defaults.string(forKey: Self.key).flatMap(Self.tab) ?? .assistant
    }

    static func tab(_ raw: String) -> AppTab? {
        AppTab(rawValue: raw)
    }

    func save(_ tab: AppTab) {
        defaults.set(tab.rawValue, forKey: Self.key)
    }
}

/// 一件事的 id → 路由：`任务号#n` 是线程卡，`as:<id>` 是主助手的一问，`assistant` 是主助手首页，`pr:` 卡在手机上没有页（外链），其余是任务
func itemRoute(_ id: String, view: ItemView) -> Route? {
    if id.isEmpty { return nil }
    if id == "assistant" { return .assistant(focus: nil) }
    if id.hasPrefix("as:") { return .assistant(focus: String(id.dropFirst(3))) }
    if id.hasPrefix("pr:") { return nil }
    return .item(id: id, view: view)
}

/// 从站内相对路由（/?tab=...）或工作台 http(s) 链接解析 App 内路由（供通知流点击站内直达会话/事卡）
func routeFromWorkbenchQuery(_ query: String) -> Route? {
    let q = query.hasPrefix("/?") ? String(query.dropFirst(2)) : (query.hasPrefix("?") ? String(query.dropFirst()) : query)
    guard !q.isEmpty else { return nil }
    func param(_ name: String) -> String? {
        for kv in q.split(separator: "&") {
            guard let eq = kv.firstIndex(of: "="), kv[..<eq] == name else { continue }
            return strictPercentDecode(String(kv[kv.index(after: eq)...]))?.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return nil
    }
    if let item = param("item") ?? param("session"), !item.isEmpty {
        let view = param("view").flatMap(ItemView.init(rawValue:)) ?? (param("drawer") == "process" ? .process : .chat)
        return itemRoute(item, view: view)
    }
    if let roomId = param("roomId"), !roomId.isEmpty { return itemRoute("room:\(roomId)", view: .chat) }
    if let threadId = param("threadId"), !threadId.isEmpty { return .assistant(focus: threadId) }
    let tab = param("tab") ?? ""
    if tab == "today" {
        if let rawDraft = param("draft"), !rawDraft.isEmpty, let colon = rawDraft.lastIndex(of: ":") {
            let jobId = String(rawDraft[..<colon]), date = String(rawDraft[rawDraft.index(after: colon)...])
            let okJob = !jobId.isEmpty && jobId.count <= 64 && jobId.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }
            let okDate = date.count == 10 && date.split(separator: "-").map(\.count) == [4, 2, 2]
            if okJob && okDate { return .todayDraft(jobId: jobId, date: date) }
        }
        return .today
    }
    if tab == "roles" { return .roles }
    if tab == "notes" { return .notes }
    if tab == "settings" { return .settings }
    return nil
}

/// 通知流一条记录 → 优先站内 Route（命中具体会话、审批、主助手事卡或今日草稿）；纯外链返回 nil 交系统浏览器打开
func feedEntryRoute(_ e: FeedEntry) -> Route? {
    if let decisionId = e.decisionId?.trimmingCharacters(in: .whitespacesAndNewlines),
       let colon = decisionId.firstIndex(of: ":") {
        let taskId = String(decisionId[..<colon]), reqId = String(decisionId[decisionId.index(after: colon)...])
        if !taskId.isEmpty, !reqId.isEmpty, e.threadId == nil, e.roomId == nil {
            return .decision(taskId: taskId, requestId: reqId)
        }
    }
    if let route = e.route?.trimmingCharacters(in: .whitespacesAndNewlines),
       route.hasPrefix("/?") || route.hasPrefix("?"),
       let r = routeFromWorkbenchQuery(route) {
        return r
    }
    if let roomId = e.roomId?.trimmingCharacters(in: .whitespacesAndNewlines), !roomId.isEmpty {
        return itemRoute("room:\(roomId)", view: .chat)
    }
    if let threadId = e.threadId?.trimmingCharacters(in: .whitespacesAndNewlines), !threadId.isEmpty {
        return .assistant(focus: threadId)
    }
    if let taskId = e.taskId?.trimmingCharacters(in: .whitespacesAndNewlines), !taskId.isEmpty {
        return itemRoute(taskId, view: .chat)
    }
    if let sessionId = e.sessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !sessionId.isEmpty {
        return itemRoute(sessionId, view: .chat)
    }
    if let rawLink = e.link?.trimmingCharacters(in: .whitespacesAndNewlines), !rawLink.isEmpty {
        if rawLink.hasPrefix("/?") || rawLink.hasPrefix("?") {
            return routeFromWorkbenchQuery(rawLink)
        }
        if rawLink.lowercased().hasPrefix("ownward://") {
            return parseAppLink(rawLink)
        }
        if let u = URL(string: rawLink),
           let scheme = u.scheme?.lowercased(), scheme == "http" || scheme == "https",
           u.path.isEmpty || u.path == "/" || u.path == "/index.html",
           let q = u.query, !q.isEmpty,
           let r = routeFromWorkbenchQuery(q) {
            return r
        }
    }
    return nil
}

/// `任务号#n` → (任务号, n)；不是线程 id 是 nil（与服务端 /^(.+)#(\d+)$/ 同口径）
func threadParts(_ id: String) -> (taskId: String, index: Int)? {
    guard let hash = id.lastIndex(of: "#") else { return nil }
    let head = String(id[..<hash]), tail = id[id.index(after: hash)...]
    guard !head.isEmpty, !tail.isEmpty, tail.allSatisfy(\.isASCII), tail.allSatisfy(\.isNumber), let n = Int(tail) else { return nil }
    return (head, n)
}

/// 深链 / 调试路由 → Route。认不出的一律 nil（宁可不跳，也不打开一个找不到的页）。
/// - 带 `://` 的按 ownward:// 文法解析（scheme 大小写不敏感，别的 scheme 一律 nil）；
/// - 不带的是 DEBUG 启动参数的简写：settings | newchat | dispatch | roles | assistant | today | sources | none |
///   role:<id> | chat:<id> | task:<id> | observe:<ccId> | vertical:<href>
func parseAppLink(_ raw: String) -> Route? {
    let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.contains("://") { return parseOwnwardURL(s) }
    switch s {
    case "settings": return .settings
    case "newchat": return .assistant(focus: nil)
    case "dispatch": return .dispatch
    case "roles": return .roles
    case "notes": return .notes
    case "assistant": return .assistant(focus: nil)
    case "today": return .today
    case "sources": return .sources
    case "", "none": return nil
    default: break
    }
    func after(_ p: String) -> String? { s.hasPrefix(p) && s.count > p.count ? String(s.dropFirst(p.count)) : nil }
    if let id = after("role:") { return .dispatchRole(id) }
    if let id = after("task:") { return .task(id) }
    if let id = after("observe:") { return .observe(ccId: id, taskId: nil) }
    return nil
}

func parseAppLink(_ url: URL) -> Route? { parseAppLink(url.absoluteString) }

/// 百分号解码：只认 %XX（UTF-8），`+` 原样（encodeURIComponent 不产生 +）；坏的转义 / 解出来不是 UTF-8 = nil（android percentDecode 同口径）
func strictPercentDecode(_ s: String) -> String? {
    var i = s.startIndex
    while let p = s[i...].firstIndex(of: "%") {
        let a = s.index(after: p)
        guard a < s.endIndex, let b = s.index(a, offsetBy: 2, limitedBy: s.endIndex),
              s[a..<b].allSatisfy(\.isHexDigit) else { return nil }
        i = b
    }
    return s.removingPercentEncoding
}

/// ownward://<host>/<path>?<query>#<fragment>：手拆，不经 URLComponents（它会把坏转义 %ZZ 悄悄改写成 %25ZZ 放行）
private func parseOwnwardURL(_ s: String) -> Route? {
    guard let sep = s.range(of: "://"), s[..<sep.lowerBound].lowercased() == "ownward" else { return nil }
    var rest = String(s[sep.upperBound...])
    if let h = rest.firstIndex(of: "#") { rest = String(rest[..<h]) }
    var query = ""
    if let q = rest.firstIndex(of: "?") { query = String(rest[rest.index(after: q)...]); rest = String(rest[..<q]) }
    let slash = rest.firstIndex(of: "/")
    let host = String(slash.map { rest[..<$0] } ?? rest[...]).lowercased()
    // path 取编码态、去掉首尾的 /，再整段解码（%2F 编进 id 里的斜杠照样还原）
    var raw = slash.map { String(rest[rest.index(after: $0)...]) } ?? ""
    while raw.hasSuffix("/") { raw.removeLast() }
    func param(_ name: String) -> String? {
        for kv in query.split(separator: "&") {
            guard let eq = kv.firstIndex(of: "="), kv[..<eq] == name else { continue }
            return strictPercentDecode(String(kv[kv.index(after: eq)...]))
        }
        return nil
    }
    switch host {
    case "today":
        guard raw.isEmpty else { return nil }
        if let rawDraft = param("draft")?.trimmingCharacters(in: .whitespacesAndNewlines), !rawDraft.isEmpty,
           let colon = rawDraft.lastIndex(of: ":") {
            let jobId = String(rawDraft[..<colon]), date = String(rawDraft[rawDraft.index(after: colon)...])
            let okJob = !jobId.isEmpty && jobId.count <= 64 && jobId.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }
            let okDate = date.count == 10 && date.split(separator: "-").map(\.count) == [4, 2, 2]
            if okJob && okDate { return .todayDraft(jobId: jobId, date: date) }
        }
        return .today
    case "item":
        guard let id = strictPercentDecode(raw), !id.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        return itemRoute(id, view: param("view").flatMap(ItemView.init(rawValue:)) ?? .chat)
    case "decision":
        // decisionId = `${taskId}:${requestId}`：按第一个冒号拆（任务号里没有冒号；requestId 里可能有）
        guard let id = strictPercentDecode(raw), let colon = id.firstIndex(of: ":") else { return nil }
        let taskId = String(id[..<colon]), requestId = String(id[id.index(after: colon)...])
        guard !taskId.isEmpty, !requestId.isEmpty else { return nil }
        return .decision(taskId: taskId, requestId: requestId)
    default:
        return nil
    }
}

/// 深链落在哪：主对话 → 主对话 tab；今日 → 今日 tab 的根；角色/笔记/来源/设置挂「更多」栈；其余事项与任务进「事项」。
func linkPlacement(_ route: Route) -> (tab: AppTab, stack: [Route]) {
    switch route {
    case .today, .todayDraft: return (.today, [])
    case .justSentAssistant: return (.assistant, [route])
    case .assistant(let focus): return (.assistant, (focus == nil || focus?.isEmpty == true) ? [] : [route])
    case .roles, .roleHub, .notes, .noteDetail, .sources, .larkChat, .settings:
        return (.more, [route])
    default: return (.work, [route])
    }
}

/// 发出去之后在「工作」列表里要高亮的那张卡：知道 id 就是它；不知道（响应里没带）就等 SSE `work` 带来的、
/// 发出那一刻之后才有动静的最新一张（2 秒容差，手机和 daemon 的钟不会差太多）
enum WorkFocus: Equatable, Sendable {
    case id(String)
    case newSince(Int64)
}

func focusedCardId(_ items: [WorkItem], focus: WorkFocus?) -> String? {
    switch focus {
    case .id(let id)?: return items.contains { $0.id == id } ? id : nil
    case .newSince(let ms)?: return items.filter { $0.lastAt >= ms - 2000 }.max { $0.lastAt < $1.lastAt }?.id
    case nil: return nil
    }
}
