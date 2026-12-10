// 英文词典覆盖：Ownward/ 下每个含汉字的字符串字面量，要么是 tr("中文", "English") 的第一个参数（或嵌在它的插值里），
// 要么在白名单 LangAllowlist.txt 里（V3 之前的旧页文案 + 只认中文的协议串，比如匹配服务端原文的正则）——否则红。
// 白名单只许减不许加：里面的条目在源码里找不到了（翻译掉了 / 删了）也红，提醒顺手删掉那一行。
// 另查 tr 的第二个参数：必须有、非空、不含汉字（英文译文漏写 / 写成中文都算没补齐）。
// 不扫：注释、Core/Lang.swift 本身、raw string（#"…"#，只用来写正则）。
// 文件位置按本文件真实路径（解掉 SwiftPM 临时包的软链）回推 ios/，与 PayloadDecodeTests 同法。
import Foundation
import Testing
@testable import Ownward

struct SwiftLiteral: Equatable {
    let body: String          // 引号之间的源码原文（插值照原样，如 `第 \(n) 轮`）
    let line: Int
    let hasOwnHan: Bool       // 汉字在它自己身上（不算嵌在插值里的子字面量：那些单独成条）
    let isTrZh: Bool          // tr( 的第一个参数，或嵌在它插值里的字面量
    let trEn: String?         // isTrZh 且直接是 tr 第一参时：第二个参数的原文（nil = 没写成字面量）
}

/// 足够扫本仓库 Swift 源码的小词法器：跳过 // 与 /* */ 注释、raw string；"…" 与 """…""" 都认，插值里的字面量递归收。
func scanSwiftLiterals(_ src: String) -> [SwiftLiteral] {
    let s = Array(src.unicodeScalars)
    let n = s.count
    struct Raw { var start: Int; var end: Int; var bodyStart: Int; var bodyEnd: Int; var parent: Int? }
    var raws: [Raw] = []
    func at(_ i: Int, _ lit: String) -> Bool {
        let u = Array(lit.unicodeScalars)
        guard i + u.count <= n else { return false }
        for k in 0..<u.count where s[i + k] != u[k] { return false }
        return true
    }
    func string(_ i0: Int, parent: Int?) -> Int {
        let multi = at(i0, "\"\"\"")
        let q = multi ? 3 : 1
        let me = raws.count
        raws.append(Raw(start: i0, end: n, bodyStart: i0 + q, bodyEnd: n, parent: parent))
        var i = i0 + q
        while i < n {
            if multi ? at(i, "\"\"\"") : s[i] == "\"" {
                raws[me].bodyEnd = i; raws[me].end = i + q
                return i + q
            }
            if s[i] == "\\", i + 1 < n, s[i + 1] == "(" {
                i += 2
                var depth = 1
                while i < n, depth > 0 {
                    if s[i] == "\"" { i = string(i, parent: me); continue }
                    if s[i] == "(" { depth += 1 } else if s[i] == ")" { depth -= 1 }
                    i += 1
                }
                continue
            }
            i += s[i] == "\\" ? 2 : 1
        }
        return n
    }
    var i = 0
    while i < n {
        if at(i, "//") { while i < n, s[i] != "\n" { i += 1 }; continue }
        if at(i, "/*") { i += 2; while i < n, !at(i, "*/") { i += 1 }; i += 2; continue }
        if at(i, "#\"") { i += 2; while i < n, !at(i, "\"#") { i += 1 }; i += 2; continue }
        if s[i] == "\"" { i = string(i, parent: nil); continue }
        i += 1
    }
    func text(_ a: Int, _ b: Int) -> String {
        var u = String.UnicodeScalarView(); u.append(contentsOf: s[a..<min(b, n)]); return String(u)
    }
    func isIdent(_ c: Unicode.Scalar) -> Bool { c == "_" || c.properties.isAlphabetic || ("0"..."9").contains(c) }
    /// 字面量前面（跳过空白）紧挨着 `tr(`，且 tr 不是别的标识符的尾巴
    func afterTrParen(_ start: Int) -> Bool {
        var k = start - 1
        while k >= 0, s[k] == " " || s[k] == "\n" || s[k] == "\t" { k -= 1 }
        guard k >= 2, s[k] == "(", s[k - 1] == "r", s[k - 2] == "t" else { return false }
        return k - 3 < 0 || !isIdent(s[k - 3])
    }
    var lineAt: [Int] = []; lineAt.reserveCapacity(n + 1)
    var line = 1
    for c in s { lineAt.append(line); if c == "\n" { line += 1 } }
    lineAt.append(line)
    func ownHan(_ idx: Int) -> Bool {
        let r = raws[idx]
        let kids = raws.filter { $0.parent == idx }
        var k = r.bodyStart
        while k < r.bodyEnd {
            if let kid = kids.first(where: { $0.start == k }) { k = kid.end; continue }
            if (0x3400...0x9FFF).contains(s[k].value) { return true }
            k += 1
        }
        return false
    }
    var covered = [Bool](repeating: false, count: raws.count)
    var out: [SwiftLiteral] = []
    for (idx, r) in raws.enumerated() {
        let direct = afterTrParen(r.start)
        covered[idx] = direct || (r.parent.map { covered[$0] } ?? false)
        var en: String?
        if direct {
            // 第二个参数：跳过空白、逗号、空白，紧跟着的字面量
            var k = r.end
            while k < n, s[k] == " " || s[k] == "\n" { k += 1 }
            if k < n, s[k] == "," {
                k += 1
                while k < n, s[k] == " " || s[k] == "\n" { k += 1 }
                if let next = raws.first(where: { $0.start == k }) { en = text(next.bodyStart, next.bodyEnd) }
            }
        }
        out.append(SwiftLiteral(body: text(r.bodyStart, r.bodyEnd), line: lineAt[r.start], hasOwnHan: ownHan(idx), isTrZh: covered[idx], trEn: direct ? (en ?? "") : nil))
    }
    return out
}

func hasHan(_ s: String) -> Bool { s.unicodeScalars.contains { (0x3400...0x9FFF).contains($0.value) } }

@Suite(.lang(.zh))
struct LangCoverageTests {
    private static var iosRoot: URL {
        URL(fileURLWithPath: #filePath).resolvingSymlinksInPath().deletingLastPathComponent().deletingLastPathComponent()
    }

    private static func sources() throws -> [(rel: String, text: String)] {
        let root = iosRoot.appendingPathComponent("Ownward")
        guard let it = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil) else { return [] }
        var out: [(String, String)] = []
        for case let url as URL in it where url.pathExtension == "swift" {
            let rel = String(url.resolvingSymlinksInPath().path.dropFirst(root.resolvingSymlinksInPath().path.count + 1))
            if rel == "Core/Lang.swift" { continue }
            out.append((rel, try String(contentsOf: url, encoding: .utf8)))
        }
        return out.sorted { $0.0 < $1.0 }
    }

    /// `相对路径<TAB>字面量原文`；# 开头与空行是注释
    private static func allowlist() throws -> Set<String> {
        let f = iosRoot.appendingPathComponent("OwnwardTests/LangAllowlist.txt")
        let text = try String(contentsOf: f, encoding: .utf8)
        return Set(text.split(separator: "\n", omittingEmptySubsequences: true).map(String.init).filter { !$0.hasPrefix("#") })
    }

    @Test func 词法器认得出tr与插值和注释() {
        let src = #"""
        // 注释里的「中文」不算
        let a = tr("第 \(n) 轮", "Round \(n)")
        let b = "没进词典"
        let c = tr("外 \(x ? "内" : "")", "out \(x ? "in" : "")")
        /* 块注释 "也不算" */
        let d = tr("缺英文", en)
        let e = #"正则\d+"#
        let f = attr("属性")
        """#
        let lits = scanSwiftLiterals(src).filter(\.hasOwnHan)
        #expect(lits.map(\.body) == [#"第 \(n) 轮"#, "没进词典", #"外 \(x ? "内" : "")"#, "内", "缺英文", "属性"])
        #expect(lits.map(\.isTrZh) == [true, false, true, true, true, false])
        #expect(lits[0].trEn == #"Round \(n)"#)
        #expect(lits[4].trEn == "")       // 第二参不是字面量：算没补齐
        #expect(lits[3].trEn == nil)      // 嵌在插值里：英文在外层那条
        #expect(lits.map(\.line) == [2, 3, 4, 4, 6, 8])
    }

    @Test func 用户可见中文都进了词典() throws {
        let allow = try Self.allowlist()
        var missing: [String] = []
        var seen: Set<String> = []
        for (rel, text) in try Self.sources() {
            for lit in scanSwiftLiterals(text) where lit.hasOwnHan && !lit.isTrZh {
                let key = "\(rel)\t\(lit.body)"
                seen.insert(key)
                if !allow.contains(key) { missing.append("\(rel):\(lit.line)  \"\(lit.body)\"") }
            }
        }
        #expect(missing.isEmpty, "这些中文没进 tr(中文, English)：\n\(missing.joined(separator: "\n"))")
        let stale = allow.subtracting(seen).sorted()
        #expect(stale.isEmpty, "白名单里这些条目源码里已经没有了，删掉 LangAllowlist.txt 对应行：\n\(stale.joined(separator: "\n"))")
    }

    /// 「减弱动态效果」：动画只许走 UI/Motion.swift 的 withOWAnimation / owAnimation / presentOW（写在注释里的不算）
    @Test func 动画都走减弱动态的入口() throws {
        var bad: [String] = []
        for (rel, text) in try Self.sources() where rel != "UI/Motion.swift" {
            for (i, line) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
                let code = line.components(separatedBy: "//").first ?? ""
                if code.contains("withAnimation(") || code.contains(".animation(") { bad.append("\(rel):\(i + 1)") }
            }
        }
        #expect(bad.isEmpty, "直接写了 withAnimation / .animation（减弱动态效果时会照样动）：\n\(bad.joined(separator: "\n"))")
    }

    @Test func 每条tr都有英文且不是中文() throws {
        var bad: [String] = []
        var count = 0
        for (rel, text) in try Self.sources() {
            for lit in scanSwiftLiterals(text) {
                guard let en = lit.trEn else { continue }
                count += 1
                if en.trimmingCharacters(in: .whitespaces).isEmpty || hasHan(en) { bad.append("\(rel):\(lit.line)  \"\(lit.body)\" → \"\(en)\"") }
            }
        }
        #expect(count > 400)   // 词典规模的下限：大批 tr 被误删时这里先红
        #expect(bad.isEmpty, "英文没补齐：\n\(bad.joined(separator: "\n"))")
    }
}

/// 设置页「语言」：跟随系统 / 中文 / English 的解析与切换；钉 en 时同一批函数真的出英文
@Suite(.serialized)
struct LangSwitchTests {
    @Test func 选择解析() {
        #expect(UILang.resolve(choice: "zh", preferred: ["en-US"]) == .zh)
        #expect(UILang.resolve(choice: "en", preferred: ["zh-Hans-CN"]) == .en)
        #expect(UILang.resolve(choice: "auto", preferred: ["zh-Hans-CN"]) == .zh)
        #expect(UILang.resolve(choice: nil, preferred: ["en-US"]) == .en)
        #expect(UILang.resolve(choice: "fr", preferred: ["en-US", "zh-Hant-TW"]) == .zh)
        #expect(UILang.choices == ["auto", "zh", "en"])
        #expect(UILang.choiceLabel("zh") == "中文")
        #expect(UILang.choiceLabel("en") == "English")
    }

    @Test func 切换写偏好并立刻换语言() {
        let d = UserDefaults(suiteName: "LangSwitchTests.\(UUID().uuidString)")!
        let before = UILang.current
        defer { UILang.setChoice(UILang.choice(.standard)) }   // 还原成真偏好
        #expect(UILang.choice(d) == "auto")
        UILang.setChoice("en", defaults: d, preferred: ["zh-Hans-CN"])
        #expect(UILang.choice(d) == "en")
        #expect(UILang.current == .en)
        #expect(tr("工作", "Work") == "Work")
        UILang.setChoice("zh", defaults: d, preferred: ["en-US"])
        #expect(UILang.choice(d) == "zh")
        #expect(UILang.current == .zh)
        UILang.setChoice("auto", defaults: d, preferred: ["en-US"])
        #expect(d.string(forKey: UILang.choiceKey) == nil)    // 跟随系统 = 不存值
        #expect(UILang.current == .en)
        UILang.setChoice("bogus", defaults: d, preferred: ["zh-CN"])
        #expect(UILang.choice(d) == "auto")
        // 钉住的语言优先于偏好
        UILang.$forced.withValue(.en) { #expect(UILang.current == .en) }
        _ = before
    }

    @Test(.lang(.en)) func 钉英文时共享表的文案出英文() {
        #expect(AppTab.allCases.map(\.title) == ["Main chat", "Work", "Today", "More"])
        // 「PR」组（30b0527：7 天没动静的旧 PR 单独一组）是专名，两种语言都不译
        #expect(workGroups.map(\.label) == ["Waiting for you", "Running", "Concluded", "PR"])
        #expect(ItemView.allCases.map(\.label) == ["Conclusion", "Chat", "Process"])
        #expect(approvalModes.map(\.label) == ["Policy decides", "Ask me everything", "Allow everything"])
        #expect(fillCount(tr("{0} 个任务进行中", "{0} tasks running"), 3) == "3 tasks running")
    }

    @Test(.lang(.zh)) func 钉中文时同一批文案出中文() {
        #expect(AppTab.allCases.map(\.title) == ["主对话", "事项", "今日", "更多"])
        #expect(workGroups.map(\.label) == ["等你", "在跑", "有结论", "PR"])
        #expect(UILang.resolve(["zh-Hans-CN"]) == .zh)
        #expect(UILang.resolve(["en-US", "zh-Hant-TW"]) == .zh)
        #expect(UILang.resolve(["en-US"]) == .en)
        #expect(UILang.resolve([]) == .en)
    }
}
