import Foundation

// 与 Web、Android 共用 test/share-redact-cases.json 的逐字预期。
private let redactRules = [
    (try! NSRegularExpression(pattern: ##"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)"##), "••••••"),
    (try! NSRegularExpression(pattern: ##"(?:/private)?/var/folders/[^/\s'"`)\]]+/[^/\s'"`)\]]+(?:/T(?=[/\s'"`)\]]|$))?"##), "\\$TMPDIR"),
    (try! NSRegularExpression(pattern: ##"(?:/private/var/root|/root)(?=[/\s'"`)\]]|$)"##), "~"),
    (try! NSRegularExpression(pattern: ##"\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s'"`)\]]+"##), "~"),
    (try! NSRegularExpression(pattern: ##"/(?:Users|home)/[^/\s'"`)\]]+"##), "~"),
    (try! NSRegularExpression(pattern: ##"(?<![A-Za-z0-9])(?:sk-(?:ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b"##), "••••••"),
    (try! NSRegularExpression(pattern: ##"(hooks\.slack\.com/services/)[A-Za-z0-9/_-]+"##), "$1••••••"),
    (try! NSRegularExpression(pattern: ##"(?i)(\b[a-z][a-z0-9+.-]*://[^\s:/@]+:)[^\s@/]+@"##), "$1••••••@"),
    (try! NSRegularExpression(pattern: ##"(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*"##), "$1••••••"),
    (try! NSRegularExpression(pattern: ##"(Basic\s+)[A-Za-z0-9+/]{8,}=*"##), "$1••••••"),
    (try! NSRegularExpression(pattern: ##"(?i)((?:api[_-]?key|access[_-]?token|token|secret|password|passwd)["']?\s*[:=]\s*)(["'])[^"'\n]{4,}?\2"##), "$1$2••••••$2"),
    (try! NSRegularExpression(pattern: ##"(?i)((?:api[_-]?key|access[_-]?token|token|secret|password|passwd)["']?\s*[:=]\s*)(["']?)[^\s"',;]{6,}\2"##), "$1$2••••••$2"),
]

// 移动端只导出正文，隐藏实际链接、访问码；编辑后也要重新过滤。
private let codeLabels = "访问码|凭码访问|凭码|提取码|分享码|验证码|密码|口令|解锁码|密钥"
private let markdownLink = try! NSRegularExpression(pattern: ##"!?\[([^\[\]\n]+)\]\((?:[^\s()<>]++|\([^\s()<>]*\))++\)"##)

func linkLabels(_ text: String) -> String {
    guard text.contains("](") else { return text }
    return markdownLink.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: "$1")
        .replacingOccurrences(of: "**", with: "")
}

private let cardRules = [
    (try! NSRegularExpression(pattern: ##"(?i)(?:[a-z][a-z0-9+.-]{0,15}://|/share/|/library[/?#]|www\.)[^\s<>\uFF0C\u3002\uFF01\uFF1F\uFF1B\u3001\uFF09]+"##), "••••"),
    (try! NSRegularExpression(pattern: ##"(?m)^[ \t]*```[a-zA-Z0-9._+-]*[ \t]*\r?\n?"##), ""),
    (try! NSRegularExpression(pattern: ##"\*\*|`"##), ""),
    (try! NSRegularExpression(pattern: ##"(?i)(\##(codeLabels)|passcode|access[ _-]?code|api[ _-]?key|access[ _-]?token|token|secret|password|passwd|bearer|basic|[?#&]code)(?:["'](?=\s*[:=]))?[\s\uFF1A:=|]*(?:\u4E3A|\u662F|is\s+)?[\s\uFF1A:=|]*(?:"[^"\n]*"|'[^'\n]*'|\u201C[^\u201D\n]*\u201D|[^\s|\uFF0C\u3002\uFF01\uFF1F\uFF1B\u3001\uFF09]+)"##), "$1 ••••"),
    (try! NSRegularExpression(pattern: ##"(?<![a-zA-Z0-9])[A-Z0-9]{6}(?![a-zA-Z0-9])"##), "••••"),
    (try! NSRegularExpression(pattern: ##"(?m)^[ \t]*\|[-:| \t]{3,}\|[ \t]*\r?\n?"##), ""),
]

private func replaceShare(_ text: String, rules: [(NSRegularExpression, String)]) -> String {
    rules.reduce(text) { t, pair in
        pair.0.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: pair.1)
    }
}

func redactShare(_ text: String) -> String { replaceShare(text, rules: redactRules) }
private let shareCode = try! NSRegularExpression(pattern: #"(?i)[?#&]code=([a-z0-9._~!%+*'()-]{4,96})"#)

// encodeURIComponent 保留括号。兼容 Markdown 尾标、跨消息重复粘贴和明文副本。
func shareCodes(_ text: String) -> Set<String> {
    var result = Set<String>()
    for match in shareCode.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
        var key = (text as NSString).substring(with: match.range(at: 1))
        while key.count >= 4 {
            result.insert(key)
            if let decoded = key.removingPercentEncoding, decoded.count >= 4 { result.insert(decoded) }
            guard let last = key.last, ")*.!'".contains(last) else { break }
            key.removeLast()
        }
    }
    return result
}

func shareText(_ text: String, codes: Set<String>? = nil) -> String {
    var masked = linkLabels(redactShare(text))
    for value in (codes ?? shareCodes(text)).sorted(by: { $0.count > $1.count }) {
        masked = masked.replacingOccurrences(of: value, with: "••••")
    }
    let clean = replaceShare(masked, rules: cardRules)
    return clean.components(separatedBy: "\n").map { line in
        let t = line.trimmingCharacters(in: .whitespaces)
        guard t.hasPrefix("|"), t.hasSuffix("|") else { return line }
        return t.split(separator: "|").map { $0.trimmingCharacters(in: .whitespaces) }.joined(separator: "  ·  ")
    }.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
}
