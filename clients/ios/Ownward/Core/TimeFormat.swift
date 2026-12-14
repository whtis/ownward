import Foundation

enum TimeFormat {
    // formatter 每次现建：调用频率低（列表行/发送时），省掉共享可变静态的线程问题
    private static func formatter(fractional: Bool) -> ISO8601DateFormatter {
        let f = ISO8601DateFormatter()
        f.formatOptions = fractional ? [.withInternetDateTime, .withFractionalSeconds] : [.withInternetDateTime]
        return f
    }

    /// 服务端 toISOString / +08:00 偏移都可能出现
    static func parse(_ s: String) -> Date? {
        formatter(fractional: true).date(from: s) ?? formatter(fractional: false).date(from: s)
    }

    static func ago(epochMs: Int64) -> String {
        guard epochMs > 0 else { return "" }
        return ago(Date(timeIntervalSince1970: Double(epochMs) / 1000))
    }

    static func ago(iso s: String) -> String {
        guard let d = parse(s) else { return "" }
        return ago(d)
    }

    static func ago(_ date: Date, now: Date = Date()) -> String {
        let diff = Int(now.timeIntervalSince(date))
        switch diff {
        case ..<60: return "刚刚"
        case ..<3600: return "\(diff / 60) 分钟前"
        case ..<86400: return "\(diff / 3600) 小时前"
        default: return "\(diff / 86400) 天前"
        }
    }

    /// "2026-08-14T09:30:00+08:00" → "09:30"；解析不出就原样返回
    static func clock(_ iso: String) -> String {
        guard let t = iso.firstIndex(of: "T") else { return iso }
        let start = iso.index(after: t)
        guard let end = iso.index(start, offsetBy: 5, limitedBy: iso.endIndex) else { return iso }
        return String(iso[start..<end])
    }

    static func nowISO() -> String { formatter(fractional: true).string(from: Date()) }

    // MARK: 按 daemon 时区（/api/state.timezone；老 daemon 不下发 / 认不出的名字 → 手机本地）

    static func zone(_ tz: String?) -> TimeZone {
        tz.flatMap { $0.isEmpty ? nil : TimeZone(identifier: $0) } ?? .current
    }

    private static func fixed(_ pattern: String, _ tz: String?) -> DateFormatter {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = zone(tz)
        f.dateFormat = pattern
        return f
    }

    /// 那个时区的钟点（0–23）：今日页问候用
    static func hour(_ date: Date, timezone tz: String?) -> Int {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = zone(tz)
        return cal.component(.hour, from: date)
    }

    /// 「HH:mm」按 daemon 时区（会议条用：ISO 带偏移，按时区重排，不按字符串截取）；解析不出退回 clock(iso)
    static func clock(_ iso: String, timezone tz: String?) -> String {
        guard let d = parse(iso) else { return clock(iso) }
        return fixed("HH:mm", tz).string(from: d)
    }

    /// 列表行的短时间：同一天（daemon 时区）只写 HH:mm，否则 MM/dd HH:mm；解析不出给空串
    static func short(_ date: Date?, now: Date = Date(), timezone tz: String?) -> String {
        guard let date else { return "" }
        let day = fixed("yyyy-MM-dd", tz)
        let same = day.string(from: date) == day.string(from: now)
        return fixed(same ? "HH:mm" : "MM/dd HH:mm", tz).string(from: date)
    }

    /// 「M月d日 周三」/「Wed, Nov 4」：今日页页头的日期（跟界面语言走，不跟系统地区）
    static func dayLabel(_ date: Date, timezone tz: String?) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: UILang.current == .zh ? "zh_CN" : "en_US_POSIX")
        f.timeZone = zone(tz)
        f.dateFormat = tr("M月d日 EEE", "EEE, MMM d")
        return f.string(from: date)
    }
}

/// 多久：web time.ts durationText 同口径（不到 1 秒不说）
func durationText(ms: Int64) -> String {
    guard ms >= 1000 else { return "" }
    let sec = Int64((Double(ms) / 1000).rounded(.toNearestOrAwayFromZero))
    if sec < 60 { return tr("\(sec) 秒", "\(sec)s") }
    if sec < 3600 { return tr("\(Int64((Double(sec) / 60).rounded(.toNearestOrAwayFromZero))) 分钟", "\(Int64((Double(sec) / 60).rounded(.toNearestOrAwayFromZero))) min") }
    return tr("\(sec / 3600) 小时 \(Int64((Double(sec % 3600) / 60).rounded(.toNearestOrAwayFromZero))) 分", "\(sec / 3600) h \(Int64((Double(sec % 3600) / 60).rounded(.toNearestOrAwayFromZero))) min")
}

/// 绝对时刻「MM/dd HH:mm」，按 daemon 的时区（/api/state.timezone）；解析不出给空串（规则过期时间这类将来的时刻用它，不说「多久前」）
func dateTimeLabel(_ iso: String, timezone: String?) -> String {
    guard let d = TimeFormat.parse(iso) else { return "" }
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "MM/dd HH:mm"
    f.timeZone = timezone.flatMap { $0.isEmpty ? nil : TimeZone(identifier: $0) } ?? .current
    return f.string(from: d)
}
