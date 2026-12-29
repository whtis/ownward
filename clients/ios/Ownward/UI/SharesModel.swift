// 资料库 · 分享管理纯逻辑（对应 web/src/library/shares-model.ts；不碰 SwiftUI）
import Foundation

enum ShareVisibilityFilter: String, CaseIterable, Sendable {
    case all, passcode, link, privateOnly = "private"

    var label: String {
        switch self {
        case .all: tr("全部", "All")
        case .passcode: tr("凭码", "Passcode")
        case .link: tr("免登", "Link")
        case .privateOnly: tr("私密", "Private")
        }
    }
}

func shareVisibilityShortLabel(_ visibility: String) -> String {
    switch visibility {
    case "passcode": tr("凭码", "Passcode")
    case "link": tr("免登", "Link")
    default: tr("私密", "Private")
    }
}

func shareRevisionOf(_ item: ShareAdminItem) -> Int {
    guard let rev = item.revision, rev >= 1 else { return 1 }
    return rev
}

func shareStorageBytes(_ item: ShareAdminItem) -> Int64 {
    if let sb = item.storageBytes, sb >= 0 { return sb }
    return max(0, item.bytes) + item.revisions.reduce(0) { $0 + max(0, $1.bytes) }
}

func shareActivityMs(_ item: ShareAdminItem) -> Int64 {
    if let upd = item.updatedAt, !upd.isEmpty, let d = TimeFormat.parse(upd) {
        return Int64((d.timeIntervalSince1970 * 1000).rounded())
    }
    if let d = TimeFormat.parse(item.createdAt) {
        return Int64((d.timeIntervalSince1970 * 1000).rounded())
    }
    return 0
}

func matchesShareQuery(_ item: ShareAdminItem, query: String) -> Bool {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if q.isEmpty { return true }
    let terms = q.split(whereSeparator: \.isWhitespace).map(String.init)
    let hay = [
        item.title,
        item.summary,
        item.changeNote ?? "",
        item.slug,
        item.token,
        item.source?.roleName ?? "",
        item.source?.roleId ?? "",
        item.source?.taskId ?? "",
        item.source?.threadId ?? "",
    ].filter { !$0.isEmpty }.joined(separator: " ").lowercased()
    return terms.allSatisfy { hay.contains($0) }
}

func filterShares(
    _ items: [ShareAdminItem],
    query: String = "",
    visibility: ShareVisibilityFilter = .all,
    hideExpired: Bool = false,
    archived: Bool = false
) -> [ShareAdminItem] {
    items
        .filter { item in
            if item.archived != archived { return false }
            if hideExpired && item.expired { return false }
            if visibility != .all && item.visibility != visibility.rawValue { return false }
            return matchesShareQuery(item, query: query)
        }
        .sorted { a, b in
            let ma = shareActivityMs(a), mb = shareActivityMs(b)
            if ma != mb { return ma > mb }
            return a.createdAt > b.createdAt
        }
}

struct ShareDuplicateGroup: Equatable, Sendable, Identifiable {
    let key: String
    let kind: String // task | thread
    let sourceId: String
    let label: String
    let items: [ShareAdminItem]
    let latest: ShareAdminItem
    let older: [ShareAdminItem]
    let olderBytes: Int64
    let totalBytes: Int64
    var id: String { key }
}

func findDuplicateShareGroups(_ items: [ShareAdminItem]) -> [ShareDuplicateGroup] {
    var buckets: [String: (kind: String, sourceId: String, items: [ShareAdminItem])] = [:]
    for item in items where !item.archived {
        guard let src = item.source else { continue }
        let meta: (key: String, kind: String, id: String)? = {
            if let tid = src.taskId?.trimmingCharacters(in: .whitespacesAndNewlines), !tid.isEmpty {
                return ("task:\(tid)", "task", tid)
            }
            if let th = src.threadId?.trimmingCharacters(in: .whitespacesAndNewlines), !th.isEmpty {
                return ("thread:\(th)", "thread", th)
            }
            return nil
        }()
        guard let meta else { continue }
        var b = buckets[meta.key] ?? (meta.kind, meta.id, [])
        b.items.append(item)
        buckets[meta.key] = b
    }
    var groups: [ShareDuplicateGroup] = []
    for (key, b) in buckets where b.items.count >= 2 {
        let sorted = b.items.sorted { a, b in
            let ma = shareActivityMs(a), mb = shareActivityMs(b)
            if ma != mb { return ma > mb }
            let ra = shareRevisionOf(a), rb = shareRevisionOf(b)
            if ra != rb { return ra > rb }
            return a.createdAt > b.createdAt
        }
        let latest = sorted[0]
        let older = Array(sorted.dropFirst())
        let roleLabel = latest.source?.roleName ?? latest.source?.roleId ?? ""
        let idLabel = b.kind == "task"
            ? tr("任务 \(b.sourceId)", "Task \(b.sourceId)")
            : tr("主对话 \(String(b.sourceId.prefix(10)))", "Main chat \(String(b.sourceId.prefix(10)))")
        let label = roleLabel.isEmpty ? idLabel : "\(roleLabel) · \(idLabel)"
        let olderBytes = older.reduce(0) { $0 + shareStorageBytes($1) }
        let totalBytes = sorted.reduce(0) { $0 + shareStorageBytes($1) }
        groups.append(ShareDuplicateGroup(
            key: key, kind: b.kind, sourceId: b.sourceId, label: label,
            items: sorted, latest: latest, older: older, olderBytes: olderBytes, totalBytes: totalBytes
        ))
    }
    return groups.sorted { shareActivityMs($0.latest) > shareActivityMs($1.latest) }
}

struct ShareValidityInfo: Equatable, Sendable {
    let text: String
    let tone: String // permanent | ok | soon | expired
}

func shareValidityInfo(_ item: ShareAdminItem, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> ShareValidityInfo {
    if item.expired {
        return ShareValidityInfo(text: tr("已过期", "Expired"), tone: "expired")
    }
    guard let exp = item.expiresAt, !exp.isEmpty else {
        return ShareValidityInfo(text: tr("永久", "Permanent"), tone: "permanent")
    }
    guard let expDate = TimeFormat.parse(exp) else {
        return item.expired
            ? ShareValidityInfo(text: tr("已过期", "Expired"), tone: "expired")
            : ShareValidityInfo(text: tr("永久", "Permanent"), tone: "permanent")
    }
    let expMs = Int64((expDate.timeIntervalSince1970 * 1000).rounded())
    if item.expired || expMs <= nowMs {
        return ShareValidityInfo(text: tr("已过期", "Expired"), tone: "expired")
    }
    let diff = expMs - nowMs
    let dayMs: Int64 = 86_400_000
    let hourMs: Int64 = 3_600_000
    if diff < dayMs {
        let hours = max(1, Int((Double(diff) / Double(hourMs)).rounded(.up)))
        return ShareValidityInfo(text: tr("剩余 \(String(hours)) 小时", "\(String(hours))h left"), tone: "soon")
    }
    let days = Int((Double(diff) / Double(dayMs)).rounded(.up))
    return ShareValidityInfo(text: tr("剩余 \(String(days)) 天", "\(String(days))d left"), tone: days <= 3 ? "soon" : "ok")
}

func shareSourceLabel(_ source: ShareSource?) -> String {
    guard let source else { return "" }
    if let r = source.roleName, !r.isEmpty { return r }
    if let r = source.roleId, !r.isEmpty { return r }
    if let th = source.threadId, !th.isEmpty { return tr("主对话", "Main chat") }
    if let tid = source.taskId, !tid.isEmpty { return tr("原任务", "Source task") }
    return ""
}

private let sharePasscodeAllowedChars = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")

func sharePlainUrl(_ item: ShareAdminItem) -> String {
    if let p = item.plainUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
        return p
    }
    let raw = item.url.trimmingCharacters(in: .whitespacesAndNewlines)
    if let hashIdx = raw.firstIndex(of: "#") {
        return String(raw[..<hashIdx])
    }
    return raw
}

// 仅将本机资料库路由指向已连接设备，浏览器不会拿到客户端认证头。
func libraryURL(_ target: String, base: String) -> String {
    guard !base.isEmpty else { return target }
    var path = target
    for local in ["http://localhost:4517", "http://127.0.0.1:4517"] where target.hasPrefix(local) {
        path = String(target.dropFirst(local.count))
    }
    if path.hasPrefix("/share/") || path.hasPrefix("/library?") || path.hasPrefix("/library/") ||
        path.hasPrefix("/library#") || path == "/library" { return base + path }
    return target
}

func sharePreviewURL(_ item: ShareAdminItem, base: String) -> URL? {
    let direct = shareDirectUrl(item)
    guard item.previewPath.hasPrefix("/share/") else { return URL(string: libraryURL(direct, base: base)) }
    let fragment = item.visibility == "passcode" ? direct.range(of: "#code=").map { String(direct[$0.lowerBound...]) } ?? "" : ""
    return URL(string: base + String(item.previewPath.prefix { $0 != "#" }) + fragment)
}

func shareDirectUrl(_ item: ShareAdminItem) -> String {
    let plain = sharePlainUrl(item)
    let code = item.passcode?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if item.visibility == "passcode", code.isEmpty, item.url.contains("#code=") {
        return item.url.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if item.visibility == "passcode", !code.isEmpty, !plain.isEmpty {
        let encoded = code.addingPercentEncoding(withAllowedCharacters: sharePasscodeAllowedChars) ?? code
        return "\(plain)#code=\(encoded)"
    }
    return plain
}

func shareDateInputString(_ date: Date, timezone tz: String? = nil) -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = TimeFormat.zone(tz)
    f.dateFormat = "yyyy-MM-dd"
    return f.string(from: date)
}

func formatShareExpiryDate(_ iso: String?, timezone tz: String? = nil) -> String {
    guard let iso, !iso.isEmpty else { return "" }
    if let d = TimeFormat.parse(iso) {
        return shareDateInputString(d, timezone: tz)
    }
    return iso.count >= 10 ? String(iso.prefix(10)) : ""
}

func formatShareCopyBundle(_ item: ShareAdminItem, timezone tz: String? = nil) -> String {
    let direct = shareDirectUrl(item)
    var lines = [item.title, tr("链接：\(direct)", "Link: \(direct)")]
    if item.visibility == "passcode", let code = item.passcode, !code.isEmpty {
        lines.append(tr("访问码：\(code)（点链自动填入）", "Passcode: \(code) (auto-fills from link)"))
    }
    let day = formatShareExpiryDate(item.expiresAt, timezone: tz)
    if !day.isEmpty {
        lines.append(tr("有效期至：\(day)", "Expires: \(day)"))
    } else {
        lines.append(tr("有效期：永久有效", "Expires: Permanent"))
    }
    return lines.joined(separator: "\n")
}

func formatShareBytes(_ bytes: Int64) -> String {
    if bytes <= 0 { return "0 B" }
    if bytes < 1024 { return "\(String(bytes)) B" }
    if bytes < 1024 * 1024 {
        let kb = Double(bytes) / 1024.0
        return bytes < 10 * 1024 ? String(format: "%.1f KB", kb) : "\(String(Int(kb.rounded()))) KB"
    }
    return String(format: "%.1f MB", Double(bytes) / (1024.0 * 1024.0))
}

struct ShareSelection {
    private var tags: [String: String] = [:]

    static let limit = 200
    var full: Bool { tags.count >= Self.limit }

    static func stillListed(_ items: [ShareAdminItem], in visible: [ShareAdminItem]) -> Bool {
        let available = Dictionary(visible.map { ($0.token, $0.stateTag) }, uniquingKeysWith: { a, _ in a })
        return items.allSatisfy { available[$0.token] == $0.stateTag }
    }

    func contains(_ item: ShareAdminItem) -> Bool { tags[item.token] == item.stateTag }
    func chosen(in visible: [ShareAdminItem]) -> [ShareAdminItem] { visible.filter(contains) }

    mutating func toggle(_ item: ShareAdminItem) {
        if contains(item) { tags.removeValue(forKey: item.token) }
        else if !full { tags[item.token] = item.stateTag }
    }

    mutating func toggleAll(_ visible: [ShareAdminItem]) {
        guard visible.count <= Self.limit else { return }
        if visible.allSatisfy(contains) { tags.removeAll() }
        else { tags = Dictionary(visible.map { ($0.token, $0.stateTag) }, uniquingKeysWith: { a, _ in a }) }
    }
}
