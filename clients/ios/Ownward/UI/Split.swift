// 主对话 / 过程分段：web/src/conversation/split.ts 的 splitConversation 原样移植（语义一个字不改）。
// 预期表与 web/src/conversation/split.test.ts、src/web-feed.test.ts 是同一张（SplitTests.swift 逐条搬过来，SELF.md 规则 12）。
// 手机上「过程」页按它切轮：一次只看一轮，轮里的 process 再用 foldToolRuns 折（Feed.swift 的共享表不变）。
//
// 按 user 消息切段；首句之前的系统消息并进第一段。思考、工具、中途旁白、系统消息进 process；
// 你的话、每段最后的回复、截图、真错误、换引擎 / 分叉的分隔线、角色主会话的结论与目录变脏进 main。
// 失败永远留在 main 并计数（规则 9）；本轮后台任务的通知投影成 name=background（进 process、不计出错、仍是分界），遗留 / 超时的是 name=warning；
// 更早的投影是 ⚠️ + name=error，isBgDone 兜底。
import Foundation

struct Segment: Equatable, Sendable {
    var start: Int
    var main: [Int]
    var process: [Int]
    var tools: Int
    var thinking: Int
    var errors: Int
    var running: Bool
}

private func matches(_ s: String, _ pattern: String) -> Bool { s.range(of: pattern, options: .regularExpression) != nil }

/// 两条不变量（有测试盯着）：每个下标恰好出现一次；每段的 main、process 各自保持原顺序
func splitConversation(_ list: [DevMsg], running: Bool = false, paused: Bool = false) -> [Segment] {
    func isUser(_ m: DevMsg) -> Bool { m.role == "user" }
    // JS 的 \w 只认 ASCII，这里写成显式字符类，免得 ICU 的 Unicode \w 多认
    func isBgDone(_ m: DevMsg) -> Bool { matches(m.text, #"后台任务 \S+ → (completed|success|succeeded|done)(?![A-Za-z0-9_-])"#) }
    // legacy 会话的失败不带 name，只能认文本；带了 name 的（decision / changes / permission…）按 name 走，不猜
    func isFailure(_ m: DevMsg) -> Bool {
        guard m.role == "system" else { return false }
        if m.name == "error" { return true }
        guard m.name?.isEmpty ?? true else { return false }
        return matches(m.text, "^(⚠️|⛔|⌛)") || matches(m.text, #"本轮失败|进程退出 \(code -?\d+\)"#)
    }
    func isDivider(_ m: DevMsg) -> Bool { m.role == "system" && (m.name == "handoff" || m.name == "fork") }
    // 后台任务通知（name=background；旧投影是 ⚠️ + name=error）不是失败，但仍是分界——和 web/src/conversation/split.ts 同口径；
    // 结构化提问（AskUserQuestion）是给用户看的内容而非后台工具，提问前的正文留在主对话
    func isBg(_ m: DevMsg) -> Bool { m.role == "system" && m.name == "background" }
    func isAskTool(_ m: DevMsg) -> Bool { m.role == "tool" && (m.name == "AskUserQuestion" || m.name == "ask_question") }
    func isBoundary(_ m: DevMsg) -> Bool { isUser(m) || isFailure(m) || isBg(m) || isAskTool(m) }

    struct Building { var seg: Segment; var userSeen = false; var replied = false; var held: [Int] = [] }
    var segs: [Building] = []
    for (i, m) in list.enumerated() {
        // 新段：遇到 user，且当前段已经有人回过话；段首之前的系统消息不算「回过话」
        if segs.isEmpty || (isUser(m) && segs[segs.count - 1].userSeen && segs[segs.count - 1].replied) {
            segs.append(Building(seg: Segment(start: i, main: [], process: [], tools: 0, thinking: 0, errors: 0, running: false)))
        }
        let k = segs.count - 1
        if isUser(m) { segs[k].userSeen = true; segs[k].seg.main.append(i); continue }
        if segs[k].userSeen { segs[k].replied = true }
        switch m.role {
        case "system":
            if isFailure(m) && !isBgDone(m) { segs[k].seg.main.append(i); segs[k].seg.errors += 1 }
            else if m.name == "warning" || isDivider(m) || m.name == "role-report" || m.name == "role-dirty" { segs[k].seg.main.append(i) }
            else { segs[k].seg.process.append(i) }
        case "tool":
            if m.name == "image" || isAskTool(m) { segs[k].seg.main.append(i); continue }
            segs[k].seg.tools += 1
            if m.isToolError { segs[k].seg.errors += 1 }
            segs[k].seg.process.append(i)
        case "thinking":
            segs[k].seg.thinking += 1
            segs[k].seg.process.append(i)
        case "assistant":
            var continued = false
            var j = i + 1
            while j < list.count, !isBoundary(list[j]) {
                if list[j].role == "tool" { continued = true; break }
                j += 1
            }
            if continued { segs[k].seg.process.append(i) }
            else { segs[k].seg.main.append(i); segs[k].held.append(i) }
        default:
            segs[k].seg.process.append(i)   // 不认识的角色：宁可进过程也不丢
        }
    }
    if running, !segs.isEmpty {
        let k = segs.count - 1
        segs[k].seg.running = true
        // 还在跑、也没停下来等人的段：主对话里先撤下「看起来像结论」的回复，原位并回过程（保持原顺序）
        if !paused, !segs[k].held.isEmpty {
            let held = Set(segs[k].held)
            segs[k].seg.main.removeAll { held.contains($0) }
            segs[k].seg.process = (segs[k].seg.process + segs[k].held).sorted()
        }
    }
    return segs.map(\.seg)
}

/// 过程页看哪一轮：turnStart（段首在全量里的绝对下标）对得上就是它；没给 / 已滑出窗口 → 最新一轮（web pickSegment 同口径）
func pickSegment(_ segs: [Segment], base: Int, turnStart: Int?) -> Int {
    if let t = turnStart, let k = segs.firstIndex(where: { $0.start + base == t }) { return k }
    return segs.count - 1
}

/// 过程页每一轮的标题：这一轮你说的第一句；服务端省掉了更早的消息时，第一段多半是上一轮的尾巴
func segmentTitle(_ seg: Segment, msgs: [DevMsg], omitted: Int, k: Int) -> String {
    if let ui = seg.main.first(where: { msgs[$0].role == "user" }) {
        let t = msgs[ui].text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return String(t.prefix(120))
    }
    return omitted > 0 && k == 0 ? tr("（更早的内容）", "(earlier content)") : tr("会话开始", "Session start")
}

/// 过程页每一轮右上那一句：进行中 / 「思考 N 次 · M 步」（出错数单独标红，不在这里）
func segmentStatus(_ seg: Segment) -> String {
    if seg.running { return tr("进行中", "In progress") }
    let parts = [seg.thinking > 0 ? tr("思考 \(seg.thinking) 次", "\(seg.thinking) thoughts") : "", seg.tools > 0 ? tr("\(seg.tools) 步", "\(seg.tools) steps") : ""].filter { !$0.isEmpty }
    return parts.isEmpty ? tr("没有过程", "No process") : parts.joined(separator: " · ")
}
