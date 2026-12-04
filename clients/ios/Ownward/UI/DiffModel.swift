// 统一 diff 纯解析（web/src/conversation/diff.ts 的同口径移植；DiffModelTests 直接测）。
import Foundation

struct DiffLine: Equatable, Hashable, Sendable {
    let t: Character      // "+", "-", " "
    let text: String
    let oldNo: Int?
    let newNo: Int?
}

struct DiffHunk: Equatable, Hashable, Sendable {
    let header: String
    let oldStart: Int
    let newStart: Int
    let lines: [DiffLine]
}

struct DiffFile: Equatable, Hashable, Sendable, Identifiable {
    let path: String
    let oldPath: String
    let add: Int
    let del: Int
    let hunks: [DiffHunk]
    let binary: Bool
    let untracked: Bool
    let status: String // modified | added | deleted | renamed | untracked
    var id: String { path }
}

struct DiffStat: Equatable, Sendable {
    let files: Int
    let add: Int
    let del: Int
}

private let untrackedHeader = #"=== 未跟踪的新文件 ==="#

private func stripAB(_ p: String) -> String {
    var s = p
    if s.hasPrefix("a/") || s.hasPrefix("b/") { s = String(s.dropFirst(2)) }
    if s.count >= 2, s.hasPrefix("\""), s.hasSuffix("\"") {
        s = String(s.dropFirst().dropLast())
    }
    return s
}

func parseUnifiedDiff(_ text: String) -> [DiffFile] {
    guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
    struct MFile {
        var path: String
        var oldPath: String
        var add = 0
        var del = 0
        var hunks: [MHunk] = []
        var binary = false
        var untracked = false
        var status = "modified"
    }
    struct MHunk {
        var header: String
        var oldStart: Int
        var newStart: Int
        var lines: [DiffLine] = []
    }
    let diffGitRe = try! NSRegularExpression(pattern: #"^diff --git (?:"?a/[^"]*"?|a/\S+) (.*)$"#)
    let diffBRe = try! NSRegularExpression(pattern: #"(?:^|\s)(?:"b/(.*)"|b/(\S+))\s*$"#)
    let hunkRe = try! NSRegularExpression(pattern: #"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$"#)

    var out: [MFile] = []
    var fi: Int? = nil
    var hi: Int? = nil
    var oldNo = 0
    var newNo = 0
    var untrackedMode = false

    for rawSub in text.split(separator: "\n", omittingEmptySubsequences: false) {
        let line = rawSub.hasSuffix("\r") ? String(rawSub.dropLast()) : String(rawSub)
        if line.hasPrefix(untrackedHeader) {
            untrackedMode = true
            fi = nil
            hi = nil
            continue
        }
        if untrackedMode {
            let p = line.trimmingCharacters(in: .whitespaces)
            if !p.isEmpty, !p.hasPrefix("…") {
                out.append(MFile(path: p, oldPath: p, untracked: true, status: "untracked"))
            }
            continue
        }
        if line.hasPrefix("=== ") { continue }
        let ns = line as NSString
        if diffGitRe.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) != nil {
            let parts = String(line.dropFirst("diff --git ".count))
            let pns = parts as NSString
            let path: String
            if let m = diffBRe.firstMatch(in: parts, range: NSRange(location: 0, length: pns.length)) {
                let g1 = m.range(at: 1).location != NSNotFound ? pns.substring(with: m.range(at: 1)) : ""
                let g2 = m.range(at: 2).location != NSNotFound ? pns.substring(with: m.range(at: 2)) : ""
                path = stripAB(g1.isEmpty ? g2 : g1)
            } else if let r = parts.range(of: " b/", options: .backwards) {
                path = stripAB(String(parts[r.upperBound...]))
            } else {
                path = stripAB(parts)
            }
            out.append(MFile(path: path, oldPath: path))
            fi = out.count - 1
            hi = nil
            continue
        }
        guard let curFi = fi else { continue }
        if line.hasPrefix("new file mode") { out[curFi].status = "added"; continue }
        if line.hasPrefix("deleted file mode") { out[curFi].status = "deleted"; continue }
        if line.hasPrefix("rename from ") {
            out[curFi].oldPath = String(line.dropFirst("rename from ".count))
            out[curFi].status = "renamed"
            continue
        }
        if line.hasPrefix("rename to ") { out[curFi].path = String(line.dropFirst("rename to ".count)); continue }
        if line.hasPrefix("Binary files ") { out[curFi].binary = true; continue }
        if line.hasPrefix("--- ") || line.hasPrefix("+++ ") || line.hasPrefix("index ") ||
            line.hasPrefix("old mode") || line.hasPrefix("new mode") || line.hasPrefix("similarity index") { continue }
        if let hh = hunkRe.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) {
            oldNo = Int(ns.substring(with: hh.range(at: 1))) ?? 0
            newNo = Int(ns.substring(with: hh.range(at: 3))) ?? 0
            out[curFi].hunks.append(MHunk(header: line, oldStart: oldNo, newStart: newNo))
            hi = out[curFi].hunks.count - 1
            continue
        }
        guard let curHi = hi else { continue }
        if line.hasPrefix("\\") { continue }
        if let c = line.first, c == "+" {
            out[curFi].hunks[curHi].lines.append(DiffLine(t: "+", text: String(line.dropFirst()), oldNo: nil, newNo: newNo))
            newNo += 1
            out[curFi].add += 1
        } else if let c = line.first, c == "-" {
            out[curFi].hunks[curHi].lines.append(DiffLine(t: "-", text: String(line.dropFirst()), oldNo: oldNo, newNo: nil))
            oldNo += 1
            out[curFi].del += 1
        } else {
            out[curFi].hunks[curHi].lines.append(DiffLine(t: " ", text: line.isEmpty ? "" : String(line.dropFirst()), oldNo: oldNo, newNo: newNo))
            oldNo += 1
            newNo += 1
        }
    }
    return out.map { f in
        DiffFile(
            path: f.path, oldPath: f.oldPath, add: f.add, del: f.del,
            hunks: f.hunks.map { DiffHunk(header: $0.header, oldStart: $0.oldStart, newStart: $0.newStart, lines: $0.lines) },
            binary: f.binary, untracked: f.untracked, status: f.status
        )
    }
}

func diffStatOf(_ files: [DiffFile]) -> DiffStat {
    DiffStat(files: files.count, add: files.reduce(0) { $0 + $1.add }, del: files.reduce(0) { $0 + $1.del })
}

func parseStatLine(_ stat: String) -> DiffStat? {
    guard let line = stat.split(separator: "\n").map({ $0.trimmingCharacters(in: .whitespaces) }).last(where: { !$0.isEmpty }) else { return nil }
    let re = try! NSRegularExpression(pattern: #"(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?"#)
    let ns = line as NSString
    guard let m = re.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) else { return nil }
    let files = Int(ns.substring(with: m.range(at: 1))) ?? 0
    let add = m.range(at: 2).location != NSNotFound ? (Int(ns.substring(with: m.range(at: 2))) ?? 0) : 0
    let del = m.range(at: 3).location != NSNotFound ? (Int(ns.substring(with: m.range(at: 3))) ?? 0) : 0
    return DiffStat(files: files, add: add, del: del)
}

func quoteDiffLine(path: String, line: DiffLine?, hunk: DiffHunk? = nil) -> String {
    let no = line.flatMap { $0.newNo ?? $0.oldNo } ?? hunk?.newStart
    guard let no else { return "> \(path)\n" }
    return "> \(path):\(String(no))\n"
}
