// 「来源」页的纯逻辑：web/src/sources/feed-model.ts（通知流）与 lark-model.ts（飞书会话）的移植，不碰 SwiftUI。
// 用例原样搬自 feed-model.test.ts / lark-model.test.ts（SourcesModelTests.swift；android 对同一张表）。
// 第一版只读：通知流 + 飞书会话列表 / 消息，不发消息、不做邮件。
import Foundation

// MARK: - 通知流

/// 来源的短标签（同 web FEED_SOURCES；色由视图层按 key 取）。未知来源按 system 处理
var feedSources: [(key: String, label: String)] { [
    ("lark", tr("飞", "LK")), ("github", "GH"), ("gmail", "M"), ("stock", tr("股", "ST")), ("dispatch", ">_"), ("heartbeat", "HB"), ("system", "SYS"),
] }
func feedSourceLabel(_ s: String) -> String {
    feedSources.first { $0.key == s }?.label ?? "SYS"
}
func feedKnownSource(_ s: String) -> String { feedSources.contains { $0.key == s } ? s : "system" }

enum FeedKind: String, CaseIterable, Sendable { case all, notify, log
    var label: String { switch self { case .all: tr("全部", "All"); case .notify: tr("已通知", "Notified"); case .log: tr("仅记录", "Logged only") } }
}
struct FeedFilter: Equatable, Sendable {
    var kind: FeedKind = .all
    var sources: [String] = []
}

func feedVisible(_ e: FeedEntry, _ f: FeedFilter) -> Bool {
    if f.kind != .all && e.kind != f.kind.rawValue { return false }
    if !f.sources.isEmpty && !f.sources.contains(e.source) { return false }
    return true
}
func filterFeed(_ list: [FeedEntry], _ f: FeedFilter) -> [FeedEntry] { list.filter { feedVisible($0, f) } }

/// 筛选 chip 上的来源：固定那几家（system 不出 chip）+ 流里真出现过的未知来源
func sourceChips(_ list: [FeedEntry]) -> [String] {
    var out = feedSources.map(\.key).filter { $0 != "system" }
    for e in list where !e.source.isEmpty && e.source != "system" && !out.contains(e.source) { out.append(e.source) }
    return out
}

/// 条目没有 id：ts + 来源 + 种类 + 文本当身份
func feedKey(_ e: FeedEntry) -> String { "\(e.ts)|\(e.source)|\(e.kind)|\(e.text)" }

/// 「已通知 · 飞书」/「已通知」/「记录」
func feedFlag(_ e: FeedEntry) -> (notified: Bool, text: String) {
    if e.kind == "notify" { return (true, e.channels.contains("lark") ? tr("已通知 · 飞书", "Notified · Lark") : tr("已通知", "Notified")) }
    return (false, tr("记录", "Logged"))
}

/// 并入：新的放最前，按 key 去重，封顶 cap 条（SSE `feed` 一帧 / 下拉刷新的整页都走它）
func mergeFeed(_ shown: [FeedEntry], _ fresh: [FeedEntry], cap: Int = 300) -> [FeedEntry] {
    var seen = Set<String>(), out: [FeedEntry] = []
    for e in fresh + shown {
        let k = feedKey(e)
        if seen.contains(k) { continue }
        seen.insert(k); out.append(e)
    }
    return Array(out.prefix(cap))
}

// MARK: - 飞书

/// 飞书时间三种形态："1784188263201"（ms）/ 10 位秒 / "2026-07-16 18:19:31"（东八区，同 src/lark-state.ts parseLarkTs）；其余 ISO；解析不出 0
func larkTsMs(_ v: String) -> Int64 {
    let s = v.trimmingCharacters(in: .whitespaces)
    if s.isEmpty { return 0 }
    if s.count == 13, s.allSatisfy(\.isASCII), s.allSatisfy(\.isNumber), let n = Int64(s) { return n }
    if s.count == 10, s.allSatisfy(\.isASCII), s.allSatisfy(\.isNumber), let n = Int64(s) { return n * 1000 }
    if s.range(of: #"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$"#, options: .regularExpression) != nil {
        var iso = s.replacingOccurrences(of: " ", with: "T")
        if iso.count == 16 { iso += ":00" }
        return TimeFormat.parse(iso + "+08:00").map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) } ?? 0
    }
    return TimeFormat.parse(s).map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) } ?? 0
}

enum ChatFilter: String, CaseIterable, Sendable { case all, p2p, group
    var label: String { switch self { case .all: tr("全部", "All"); case .p2p: tr("单聊", "Direct"); case .group: tr("群聊", "Group") } }
}

func filterChats(_ chats: [LarkChat], _ f: ChatFilter, _ q: String = "") -> [LarkChat] {
    let s = q.trimmingCharacters(in: .whitespaces).lowercased()
    return chats
        .filter { f == .p2p ? $0.mode == "p2p" : f == .group ? $0.mode != "p2p" : true }
        .filter { s.isEmpty || $0.name.lowercased().contains(s) || $0.last_text.lowercased().contains(s) }
}
/// 待处理（有未读）在上、已处理在下，组内保持服务端顺序（最近在前）
func splitChats(_ chats: [LarkChat]) -> (pending: [LarkChat], done: [LarkChat]) {
    (chats.filter { $0.unread > 0 }, chats.filter { $0.unread <= 0 })
}
func unreadTotal(_ chats: [LarkChat]) -> Int { chats.reduce(0) { $0 + $1.unread } }
func badgeText(_ n: Int) -> String { n > 99 ? "99+" : String(n) }

/// 服务端回一页消息（时间正序）：按 id 去重、按时间正序（同时间按到达顺序），坏条目（没 id）丢掉。只读版本没有乐观气泡
func orderLarkMsgs(_ incoming: [LarkMessage]) -> [LarkMessage] {
    var seen = Set<String>(), out: [(LarkMessage, Int, Int64)] = []
    for (i, m) in incoming.enumerated() where !m.id.isEmpty && !seen.contains(m.id) {
        seen.insert(m.id); out.append((m, i, larkTsMs(m.ts)))
    }
    return out.sorted { $0.2 != $1.2 ? $0.2 < $1.2 : $0.1 < $1.1 }.map(\.0)
}
