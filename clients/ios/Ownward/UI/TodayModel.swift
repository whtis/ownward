// 「今日」页的纯逻辑：web/src/today/model.ts 的移植（不碰 SwiftUI）。用例原样搬自 today/model.test.ts
// （TodayModelTests.swift；android TodayModelTest.kt 对同一张表）。
// 口径：任务类的审批 / 提问 / 待上线（perm: / pipeline:）在「工作」页「等你」列，今日页不重复——审批只走胶囊条与工作页。
import Foundation

// MARK: - 行动项

/// 任务类：perm:<taskId>:<requestId>（会话审批 / 提问，现在由 Decision 承载）与 pipeline:<taskId>（待上线 / 流水线停下）
func isTaskClass(_ id: String) -> Bool { id.hasPrefix("perm:") || id.hasPrefix("pipeline:") }

/// V4 已移除旧 routines 引擎：遗留的 routine:* 行动项不再进入行动卡（草稿由 /api/report-drafts 承载）
func isLegacyRoutine(_ id: String) -> Bool { id.hasPrefix("routine:") }

/// pending 的拍板 Decision 背后的 Action id（web today/model.ts signoffActionIds 同口径）：已在请求坞/胶囊条承载，今日行动卡不重复摆
func signoffActionIds(_ decisions: [Decision]) -> Set<String> {
    var ids: Set<String> = []
    for d in decisions where d.state == "pending" && d.kind == "signoff" {
        if let aid = d.actionId, !aid.isEmpty { ids.insert(aid) }
        else if d.requestId.hasPrefix("action:") {
            let tail = String(d.requestId.dropFirst("action:".count))
            if !tail.isEmpty { ids.insert(tail) }
        }
    }
    return ids
}

/// 今日页「需要你处理」的行动项：open / snoozed，去掉任务类、旧 routine 与已桥接为拍板 Decision 的行动卡；approve 排前面，其余保持服务端顺序
func todayActions(_ list: [ActionItem], excluding bridged: Set<String> = []) -> [ActionItem] {
    let open = list.filter { ($0.state == "open" || $0.state == "snoozed") && !isTaskClass($0.id) && !isLegacyRoutine($0.id) && !bridged.contains($0.id) }
    // 稳定排序：Swift 的 sort 不保证稳定，带上原下标
    return open.enumerated().sorted { x, y in
        let ax = x.element.kind == "approve" ? 0 : 1, ay = y.element.kind == "approve" ? 0 : 1
        return ax != ay ? ax < ay : x.offset < y.offset
    }.map(\.element)
}

var actionKindLabel: [String: String] { ["reply": tr("回复", "Reply"), "review": "Review", "approve": tr("审批", "Approve"), "follow_up": tr("跟进", "Follow up"), "decide": tr("决定", "Decide")] }

// MARK: - 预制草稿（Staged Actions）

private var stageErrText: [String: String] { ["llm_unavailable": tr("模型暂时不可用", "Model temporarily unavailable"), "context_unavailable": tr("取不到上下文", "Couldn't get the context"), "parse": tr("模型输出解析失败", "Couldn't parse the model output"), "budget": tr("今日预制额度已用完", "Today's prep quota is used up")] }
func stageErr(_ code: String?) -> String {
    let c = code ?? ""
    return stageErrText[c] ?? (c.isEmpty ? tr("未知原因", "Unknown reason") : c)
}

struct StageBadge: Equatable, Sendable {
    let tone: String     // "" | accent | warn | bad
    let text: String
    let title: String
    let toggle: Bool     // 能不能点开草稿
}

/// 卡片上的草稿徽标：就绪 / 已更新可点开，其余只是提示（失败把原因写进 title，不藏）
func stageBadge(_ a: ActionItem) -> StageBadge? {
    guard let st = a.stage, !st.status.isEmpty else { return nil }
    switch st.status {
    case "ready": return StageBadge(tone: "accent", text: tr("草稿就绪", "Draft ready"), title: tr("展开草稿", "Show draft"), toggle: true)
    case "stale": return StageBadge(tone: "warn", text: tr("草稿已更新", "Draft may be stale"), title: tr("草稿生成后又有新消息，发送前留意；可重新生成", "New messages arrived after the draft was written. Check before sending, or regenerate."), toggle: true)
    case "running": return StageBadge(tone: "", text: tr("预制中…", "Preparing…"), title: "", toggle: false)
    case "queued": return StageBadge(tone: "", text: tr("待预制", "Queued"), title: st.error.map { stageErr($0) } ?? "", toggle: false)
    case "failed": return StageBadge(tone: "bad", text: tr("预制失败", "Prep failed"), title: tr("预制失败：", "Prep failed: ") + stageErr(st.error), toggle: false)
    default: return nil
    }
}

/// 卡上的「草稿预览」：只有 ready / stale 才有
func stagePreview(_ a: ActionItem) -> String {
    guard let st = a.stage, st.status == "ready" || st.status == "stale", let p = st.preview else { return "" }
    return p
}

/// 邮件引用：mail_id 可写成 `<账号邮箱>:<id>`（src/staging.ts parseMailRef 同一约定）
func mailRef(_ a: ActionItem) -> (id: String, account: String?)? {
    let s = (a.ref.mail_id ?? "").trimmingCharacters(in: .whitespaces)
    if s.isEmpty { return nil }
    guard let i = s.lastIndex(of: ":"), i > s.startIndex else { return (s, nil) }
    return (String(s[s.index(after: i)...]), String(s[..<i]))
}

enum StageSendPlan: Equatable, Sendable {
    case copy                                            // review_brief：只复制
    case mail(id: String, account: String?)              // Gmail 回邮件，发完收掉行动项
    case lark(chatId: String, resolveAfter: Bool)        // 回飞书会话
    case none(why: String)                               // 缺 id，按钮禁用并说明
}

/// 草稿怎么发：review_brief 只复制；Gmail 回邮件；其余回飞书会话
func stageSendPlan(_ a: ActionItem, artKind: String? = nil) -> StageSendPlan {
    if (artKind ?? a.stage?.kind) == "review_brief" { return .copy }
    if a.source == "gmail" {
        guard let m = mailRef(a) else { return .none(why: tr("缺邮件 id，无法直接发送", "Missing email id; can't send directly")) }
        return .mail(id: m.id, account: m.account)
    }
    guard let chat = a.ref.chat_id, !chat.isEmpty else { return .none(why: tr("缺会话 id，无法直接发送", "Missing chat id; can't send directly")) }
    // /api/lark/send 只收 lark:<chat_id> 这一种 id 的行动项；别的 id 形态发完要自己补一刀 resolved
    return .lark(chatId: chat, resolveAfter: a.id != "lark:\(chat)")
}

/// 与原稿一致算「原样采用」，否则算「改过」（首尾空白不算改）——预制质量的反馈信号
func stageOutcome(_ text: String, body: String) -> String {
    text.trimmingCharacters(in: .whitespacesAndNewlines) == body.trimmingCharacters(in: .whitespacesAndNewlines) ? "sent_as_is" : "edited"
}

/// 「发送」那一下的请求（web ActionCard StagePanel.send 同一组接口，ClientWireTests 逐字断言）：
/// 先发（飞书 /api/lark/send {chat_id,text}；Gmail /api/gmail/reply {id,text,account?}），成功后 feedback，再按需 resolved
struct StageSendRequests: Equatable, Sendable {
    let send: (path: String, body: [String: JSONValue])
    let feedback: [String: JSONValue]
    let resolve: [String: JSONValue]?
    static func == (l: Self, r: Self) -> Bool { l.send.path == r.send.path && l.send.body == r.send.body && l.feedback == r.feedback && l.resolve == r.resolve }
}
func stageSendRequests(_ a: ActionItem, plan: StageSendPlan, text: String, original: String) -> StageSendRequests? {
    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !t.isEmpty else { return nil }
    let fb: [String: JSONValue] = ["id": .string(a.id), "outcome": .string(stageOutcome(text, body: original))]
    switch plan {
    case .lark(let chatId, let resolveAfter):
        return StageSendRequests(send: ("/api/lark/send", ["chat_id": .string(chatId), "text": .string(t)]), feedback: fb,
                                 resolve: resolveAfter ? ["id": .string(a.id), "state": .string("resolved")] : nil)
    case .mail(let id, let account):
        var b: [String: JSONValue] = ["id": .string(id), "text": .string(t)]
        if let account { b["account"] = .string(account) }
        return StageSendRequests(send: ("/api/gmail/reply", b), feedback: fb, resolve: ["id": .string(a.id), "state": .string("resolved")])
    case .copy, .none:
        return nil
    }
}

// MARK: - 本周目标

func goalsWeek(_ s: GoalsSummary) -> (week: String, done: Int, total: Int) {
    (s.week, s.goals.filter(\.done).count, s.goals.count)
}
/// 勾选的回包：409 = goals.md 在别处被改过、旧 id 对不上——要提示重载，不能让勾选状态骗人
func goalToggleOutcome(ok: Bool, status: Int) -> String {
    ok ? "ok" : status == 409 ? "conflict" : "error"
}
func applyGoal(_ s: GoalsSummary, id: String, done: Bool) -> GoalsSummary {
    var n = s
    n.goals = s.goals.map { g in var x = g; if x.id == id { x.done = done }; return x }
    return n
}

// MARK: - 项目健康（领域管家）

let healthShow = 6
func stewardActive(_ s: StewardInfo) -> Bool { s.presence == "busy" || s.openActionCount > 0 || (s.gitDirty && !s.staleLog) }
/// running | attention | dormant | ok
func stewardStatus(_ s: StewardInfo) -> String {
    s.presence == "busy" ? "running" : stewardActive(s) ? "attention" : s.gitDirty || s.staleLog ? "dormant" : "ok"
}
/// 每段单独一条（「{0} 个任务进行中」…），调用方把数字填进去
func stewardParts(_ s: StewardInfo) -> [(String, Int)] {
    var parts: [(String, Int)] = []
    if s.runningTaskCount > 0 { parts.append((tr("{0} 个任务进行中", "{0} tasks running"), s.runningTaskCount)) }
    if s.openActionCount > 0 { parts.append((tr("{0} 件待办行动", "{0} open actions"), s.openActionCount)) }
    if s.gitDirty { parts.append((tr("{0} 个未提交改动", "{0} uncommitted changes"), (s.changes ?? 0) > 0 ? s.changes! : 1)) }
    if s.staleLog, let d = s.daysSinceLog { parts.append((tr("{0} 天没写日志", "{0} days without a log"), d)) }
    return parts
}
func fillCount(_ template: String, _ n: Int) -> String { template.replacingOccurrences(of: "{0}", with: String(n)) }

/// 只摆「现在就能动手」的项目，其余收进「+N」：没挤进前排的活跃项目 → 有旧改动的 → 日志旧的 → 正常
func healthSplit(_ list: [StewardInfo]) -> (shown: [StewardInfo], rest: [StewardInfo], active: Int) {
    let active = list.filter(stewardActive)
    func rank(_ s: StewardInfo) -> Int { stewardActive(s) ? 0 : s.gitDirty ? 1 : s.staleLog ? 2 : 3 }
    let restRaw = Array(active.dropFirst(healthShow)) + list.filter { !stewardActive($0) }
    let rest = restRaw.enumerated().sorted { rank($0.element) != rank($1.element) ? rank($0.element) < rank($1.element) : $0.offset < $1.offset }.map(\.element)
    return (Array(active.prefix(healthShow)), rest, active.count)
}

// MARK: - 页头

/// 问候按 daemon 时区的钟点
func hello(_ hour: Int) -> String {
    hour < 5 ? tr("夜深了", "It's late") : hour < 11 ? tr("早上好", "Good morning") : hour < 14 ? tr("中午好", "Good afternoon") : hour < 18 ? tr("下午好", "Good afternoon") : tr("晚上好", "Good evening")
}

/// 「N 件待办」= 今日行动项（todayActions）+ 运行关注（attention 全部）+ 待审草稿。不含审批（在胶囊条 / 事项页）。
func todayPendingCount(actions: [ActionItem], attention: [AttentionItem], pendingDrafts: Int = 0, excluding bridged: Set<String> = []) -> Int {
    todayActions(actions, excluding: bridged).count + attention.count + max(0, pendingDrafts)
}

/// 页头一句：没拿到数据不等于没有事——任一来源失败都不说「都处理完了」（同 web zen 的口径）
func todayHeadline(hour: Int, count: Int, failed: Bool) -> String {
    let h = hello(hour)
    if count > 0 { return tr("\(h) · \(count) 件待办", "\(h) · \(count) to do") }
    return failed ? tr("\(h) · 有来源没加载出来", "\(h) · some sources didn't load") : tr("\(h) · 都处理完了", "\(h) · all caught up")
}
