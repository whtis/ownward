// 共享预期表：splitConversation 的用例与 web/src/conversation/split.test.ts、src/web-feed.test.ts 逐条相同（SELF.md 规则 12）。
// 手机「过程」页按它切轮；改规则三处一起改。
import Foundation
import Testing
@testable import Ownward

private func tool(_ name: String, _ text: String = "") -> DevMsg { DevMsg(role: "tool", text: text, name: name, ts: "", images: nil) }
private func user(_ text: String) -> DevMsg { DevMsg(role: "user", text: text, name: nil, ts: "", images: nil) }
private func assistant(_ text: String) -> DevMsg { DevMsg(role: "assistant", text: text, name: nil, ts: "", images: nil) }
private func image() -> DevMsg { tool("image", "🖼 图片 ×1") }
private func thinking(_ text: String = "想一想") -> DevMsg { DevMsg(role: "thinking", text: text, name: nil, ts: "", images: nil) }
private func sys(_ text: String, _ name: String? = nil) -> DevMsg { DevMsg(role: "system", text: text, name: name, ts: "", images: nil) }

/// 两条不变量：每个下标恰好一次；main / process 各自有序
private func invariant(_ msgs: [DevMsg], _ segs: [Segment]) {
    #expect(segs.flatMap { $0.main + $0.process }.sorted() == Array(msgs.indices))
    for s in segs {
        #expect(s.main.sorted() == s.main)
        #expect(s.process.sorted() == s.process)
    }
}

@Suite(.lang(.zh))
struct SplitTests {
    @Test func 主会话的任务结论和目录变脏留在主对话() {
        let seg = splitConversation([user("改"), assistant("开了"), sys("做完了", "role-report"), sys("脏了", "role-dirty")])[0]
        #expect(seg.main == [0, 1, 2, 3])
        #expect(seg.errors == 0)
    }

    @Test func 纯问答一段全在主对话() {
        #expect(splitConversation([user("几点了"), assistant("三点")]) == [Segment(start: 0, main: [0, 1], process: [], tools: 0, thinking: 0, errors: 0, running: false)])
    }

    @Test func 干活的一段() {
        let msgs = [user("改一下"), assistant("我先看看"), tool("Read", "a.ts"), thinking(), tool("Edit", "a.ts"), assistant("改好了")]
        let segs = splitConversation(msgs)
        #expect(segs.count == 1)
        #expect(segs[0].main == [0, 5])
        #expect(segs[0].process == [1, 2, 3, 4])
        #expect([segs[0].tools, segs[0].thinking, segs[0].errors] as [Int] == [2, 1, 0])
        invariant(msgs, segs)
    }

    @Test func 还在跑的一段回复先不认结论() {
        let msgs = [user("改一下"), tool("Read", "a.ts"), assistant("看完了，接下来改")]
        let live = splitConversation(msgs, running: true)
        #expect(live[0].running)
        #expect(live[0].main == [0])
        #expect(live[0].process == [1, 2])
        invariant(msgs, live)
        let done = splitConversation(msgs, running: false)
        #expect(done[0].main == [0, 2])
        #expect(!done[0].running)
    }

    @Test func 只有最后一段受running影响() {
        let msgs = [user("一"), tool("Read"), assistant("一好了"), user("二"), tool("Read")]
        let segs = splitConversation(msgs, running: true)
        #expect(segs.map(\.main) == [[0, 2], [3]])
        #expect(segs.map(\.running) == [false, true])
        invariant(msgs, segs)
    }

    @Test func 真错误留在主对话并计数_工具报错进过程但计数() {
        let msgs = [user("跑测试"), tool("⚠️ 出错", "exit 1"), sys("⚠️ 撞到限流：5h 窗口用完", "error"), sys("⚠️ Codex 警告（本轮照常继续）：x", "warning")]
        let segs = splitConversation(msgs)
        #expect(segs[0].main == [0, 2, 3])
        #expect(segs[0].process == [1])
        #expect(segs[0].errors == 2)
        invariant(msgs, segs)
    }

    @Test func 截图是内容不是过程() {
        let msgs = [user("截个图"), tool("Bash", "screencapture"), image(), assistant("截好了")]
        let segs = splitConversation(msgs)
        #expect(segs[0].main == [0, 2, 3])
        #expect(segs[0].tools == 1)
        invariant(msgs, segs)
    }

    @Test func 结构化提问是内容且为分界_提问前方案留在主对话() {
        let msgs = [user("出个方案"), assistant("我先读一下代码"), tool("Read", "src/a.ts"), assistant("完整 60 行正式方案正文"), tool("AskUserQuestion", "1. 选哪个？")]
        let segs = splitConversation(msgs)
        #expect(segs[0].main == [0, 3, 4])
        #expect(segs[0].process == [1, 2])
        #expect(segs[0].tools == 1)
        invariant(msgs, segs)
    }

    @Test func 首句之前的系统消息并进第一段() {
        let segs = splitConversation([sys("已带上「ownward Owner」的记忆", "role"), user("开工"), assistant("好")])
        #expect(segs.count == 1)
        #expect(segs[0].main == [1, 2])
        #expect(segs[0].process == [0])
    }

    @Test func 连发几句还没人回同一段() {
        #expect(splitConversation([user("一"), user("二"), assistant("收到")]).map(\.main) == [[0, 1, 2]])
    }

    @Test func 后台任务汇报是分界() {
        let msgs = [user("跑起来"), tool("Bash", "nohup"), assistant("已在后台跑"), sys("⚠️ 后台任务 b1 → completed：ok", "error"), tool("Read", "out.log"), assistant("跑完了，结果正常")]
        let segs = splitConversation(msgs)
        #expect(segs[0].main == [0, 2, 5])
        #expect(segs[0].process == [1, 3, 4])
        invariant(msgs, segs)
    }

    @Test func 后台任务跑完的通知进过程不计出错() {
        let msgs = [user("跑"), tool("Bash", "verify"), sys("⚠️ 后台任务 b1 → completed：Run full verify", "error"), sys("⚠️ 上一轮的后台任务 b2 → failed：smoke", "error"), assistant("verify 过了，smoke 挂了")]
        let segs = splitConversation(msgs)
        #expect(segs[0].main == [0, 3, 4])
        #expect(segs[0].process == [1, 2])
        #expect(segs[0].errors == 1)
        invariant(msgs, segs)
    }

    @Test func background通知含失败进过程不计出错仍是分界_上一轮遗留是warning() {
        let msgs = [user("跑"), tool("Bash", "nohup"), assistant("已在后台跑"), sys("后台任务 b1 → failed：Run new PG tests", "background"), tool("Read", "out.log"), assistant("测试挂了，在修"), sys("⚠️ 上一轮的后台任务 b2 → stopped：x", "warning")]
        let segs = splitConversation(msgs)
        #expect(segs[0].main == [0, 2, 5, 6])
        #expect(segs[0].process == [1, 3, 4])
        #expect(segs[0].errors == 0)
        invariant(msgs, segs)
    }

    @Test func 压缩进度进过程_换引擎分叉留在主对话() {
        let msgs = [user("继续"), sys("⏳ 正在压缩上下文（/compact）…"), sys("已切换引擎", "handoff"), sys("已从原会话分叉", "fork"), assistant("好了")]
        let segs = splitConversation(msgs)
        #expect(segs[0].main == [0, 2, 3, 4])
        #expect(segs[0].process == [1])
        #expect(segs[0].errors == 0)
    }

    @Test func legacy会话的失败按文本认() {
        let msgs = [user("跑"), tool("Bash"), sys("本轮失败: {\"message\":\"overloaded\"}"), sys("进程退出 (code 1)"), sys("codex 进程退出 (code 137)"),
                    sys("⚠️ 进程已退出，挂起的审批随会话中断已失效"), sys("⌛ 审批挂起超 6 小时，兜底拒绝"), sys("✅ 上下文已压缩"), sys("⛔ 已拒绝", "decision")]
        let segs = splitConversation(msgs)
        #expect(segs[0].main == [0, 2, 3, 4, 5, 6])
        #expect(segs[0].process == [1, 7, 8])
        #expect(segs[0].errors == 5)
        invariant(msgs, segs)
    }

    @Test func 警告不是分界() {
        let msgs = [user("改"), assistant("先看看"), sys("⚠️ Codex 警告（本轮照常继续）：x", "warning"), tool("Read"), assistant("改好了")]
        let segs = splitConversation(msgs)
        #expect(segs[0].main == [0, 2, 4])
        #expect(segs[0].process == [1, 3])
    }

    @Test func 停下来等人时agent刚说的那句留在主对话() {
        let msgs = [user("跑全量"), tool("Bash", "verify &"), assistant("在后台跑，跑完我汇报"), sys("⏳ 还有 1 个后台任务在跑，跑完会自动汇报")]
        #expect(splitConversation(msgs, running: true, paused: false)[0].main == [0])
        let paused = splitConversation(msgs, running: true, paused: true)
        #expect(paused[0].main == [0, 2])
        #expect(paused[0].process == [1, 3])
        #expect(paused[0].running)
        invariant(msgs, paused)
    }

    @Test func 随机序列也守住不变量() {
        let pool: [() -> DevMsg] = [{ user("u") }, { assistant("a") }, { tool("Read") }, { tool("⚠️ 出错") }, image, { thinking() }, { sys("s") }, { sys("e", "error") },
                                    { sys("w", "warning") }, { sys("进程退出 (code 1)") }, { sys("h", "handoff") }, { sys("⚠️ 后台任务 b → completed：ok", "error") }]
        var seed: UInt64 = 7
        func rnd() -> Double { seed = (seed &* 1103515245 &+ 12345) % 2147483648; return Double(seed) / 2147483648 }
        for _ in 0..<200 {
            let msgs = (0..<Int(rnd() * 30)).map { _ in pool[Int(rnd() * Double(pool.count))]() }
            for running in [false, true] { for paused in [false, true] { invariant(msgs, splitConversation(msgs, running: running, paused: paused)) } }
        }
    }

    @Test func 空列表没有段() {
        #expect(splitConversation([]).isEmpty)
    }

    // MARK: 过程页的轮次选择与标题（web pickSegment 同口径）

    @Test func 过程页看哪一轮() {
        let msgs = [user("一"), tool("Read"), assistant("好"), user("二"), tool("Edit"), assistant("改好")]
        let segs = splitConversation(msgs)
        #expect(pickSegment(segs, base: 0, turnStart: nil) == 1)
        #expect(pickSegment(segs, base: 0, turnStart: 0) == 0)
        #expect(pickSegment(segs, base: 100, turnStart: 103) == 1)
        #expect(pickSegment(segs, base: 0, turnStart: 42) == 1)        // 已滑出窗口 → 最新一轮
        #expect(segmentTitle(segs[1], msgs: msgs, omitted: 0, k: 1) == "二")
        let tail = splitConversation([tool("Read"), assistant("续")])
        #expect(segmentTitle(tail[0], msgs: [tool("Read"), assistant("续")], omitted: 30, k: 0) == "（更早的内容）")
        #expect(segmentTitle(tail[0], msgs: [tool("Read"), assistant("续")], omitted: 0, k: 0) == "会话开始")
        #expect(segmentStatus(segs[0]) == "1 步")
        #expect(segmentStatus(splitConversation(msgs, running: true)[1]) == "进行中")
    }

    @Test func 段摘要_改文件统计与乐观消息收敛() {
        let msgs = [
            DevMsg(role: "user", text: "一", ts: "2026-12-05T01:00:00.000Z"),
            DevMsg(role: "tool", text: "src/a.ts", name: "Edit", ts: "2026-12-05T01:00:10.000Z"),
            DevMsg(role: "assistant", text: "好", ts: "2026-12-05T01:00:45.000Z"),
            DevMsg(role: "user", text: "二", ts: "2026-12-05T01:01:00.000Z"),
            DevMsg(role: "tool", text: "update src/b.ts\nadd src/c.ts", name: "✎ 文件"),
            DevMsg(role: "assistant", text: "改好", ts: "2026-12-05T01:01:12.000Z"),
        ]
        let segs = splitConversation(msgs)
        let sum0 = segmentSummary(segs[0], msgs: msgs)
        #expect(sum0.tools == 1)
        #expect(sum0.edits == 1)
        #expect(sum0.durationMs == 45_000)
        #expect(segmentEdits(msgs, seg: segs[1]) == ["src/b.ts", "src/c.ts"])
        #expect(latestErrors(segs) == 0)

        let opts = [
            OptimisticSend(id: "1", text: "二", baseUserCount: 1),
            OptimisticSend(id: "2", text: "还在路上", baseUserCount: 2),
            OptimisticSend(id: "3", text: "失败保留", baseUserCount: 2, failedError: "timeout"),
        ]
        let left = reconcileOptimistic(opts, serverMsgs: msgs, queued: [])
        #expect(left.map(\.id) == ["2", "3"])
    }
}
