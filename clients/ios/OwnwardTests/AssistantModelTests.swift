// 共享预期表：主助手分块与 web/src/assistant/model.test.ts 同一份夹具、同一组期望（服务端 src/work-items.test.ts 的 ASSISTANT 夹具同语义）。
import Foundation
import Testing
@testable import Ownward

private let H: Double = 3_600_000
private let NOW: Double = 1_793_793_600_000   // 2026-11-04T12:00:00Z
/// JS toISOString 同形：2026-11-04T10:30:00.000Z
private func iso(_ ms: Double) -> String {
    let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: Date(timeIntervalSince1970: ms / 1000))
}
private func m(_ id: String, _ role: String, _ ts: Double, replyTo: String? = nil, threadId: String? = nil, error: Bool? = nil, reportFor: String? = nil,
               dispatch: AssistantDispatch? = nil, ask: AssistantAsk? = nil, report: AssistantReport? = nil, askUser: AssistantAskUser? = nil, answers: AskUserAnswers? = nil, text: String? = nil) -> AssistantMsg {
    AssistantMsg(id: id, role: role, text: text ?? id, ts: iso(ts), replyTo: replyTo, threadId: threadId, error: error, reportFor: reportFor, dispatch: dispatch, ask: ask, report: report, askUser: askUser, answers: answers)
}
private func disp(_ taskId: String, roleName: String? = nil, mode: String = "new") -> AssistantDispatch { AssistantDispatch(taskId: taskId, roleId: nil, roleName: roleName, project: nil, mode: mode) }
private func rep(_ taskId: String, _ outcome: String) -> AssistantReport { AssistantReport(taskId: taskId, roleName: nil, project: nil, outcome: outcome, truncated: nil) }

private let ST = AssistantState(messages: [
    m("u1", "user", NOW - 1.5 * H), m("a1", "assistant", NOW - 1.4 * H, replyTo: "u1", dispatch: disp("run1", roleName: "ERP")),
    m("u2", "user", NOW - 2 * H), m("a2", "assistant", NOW - 2 * H + 60_000, replyTo: "u2"),
    m("u3", "user", NOW - 0.1 * H),
    m("u4", "user", NOW - 0.5 * H), m("a4", "assistant", NOW - 0.5 * H + 1000, replyTo: "u4", ask: AssistantAsk(options: [AssistantAskOption(roleId: "erp", name: "ERP", why: nil)], instruction: "改日报编号")),
    m("u5", "user", NOW - 3 * H),
    m("a6", "assistant", NOW - 4 * H, replyTo: "gone", dispatch: disp("t6")),
    m("r6", "assistant", NOW - 0.2 * H, replyTo: "gone", reportFor: "a6", report: rep("t6", "done")),
], busy: ["u3"], orphans: ["u5"], resolvedAsks: [])

@Suite(.lang(.zh))
struct AssistantModelTests {
    @Test func 一问一块_回复按replyTo收进那一问_按最近动静排() {
        let th = asThreads(ST)
        #expect(th.map(\.key) == ["u5", "u2", "u1", "u4", "gone", "u3"])
        #expect(th.first { $0.key == "u1" }!.items.map(\.id) == ["a1"])
        let gone = th.first { $0.key == "gone" }!
        #expect(gone.user == nil)
        #expect(gone.items.map(\.id) == ["a6", "r6"])
        #expect(gone.lastTs == iso(NOW - 0.2 * H))
        #expect(asThreads(nil).isEmpty)
    }

    @Test func 每块的状态() {
        let lookup: TaskLookup = { $0 == "run1" ? "running" : "" }
        let by = Dictionary(uniqueKeysWithValues: asThreads(ST).map { g in (g.key, asThreadState(g, ST, task: lookup)) })
        #expect(by.mapValues { "\($0.key.rawValue):\($0.label)" } == [
            "u3": "run:正在安排", "u5": "bad:没处理完", "u4": "ask:等你选角色", "u1": "run:在跑", "u2": "done:已回复", "gone": "done:有结论",
        ])
        let g1 = asThreads(ST).first { $0.key == "u1" }!
        #expect(asThreadState(g1, ST, task: { _ in "pending" }) == ThreadState(key: .ask, label: "等你处理"))
        // 选过角色的卡不再算等你
        let g4 = asThreads(ST).first { $0.key == "u4" }!
        var resolved = ST; resolved.resolvedAsks = ["a4"]
        #expect(asThreadState(g4, resolved).key == .done)
        // 结论不是 done：照 outcome 说
        let bad = AssistantThread(key: "x", user: nil, items: [m("d", "assistant", NOW, dispatch: disp("t")), m("r", "assistant", NOW, reportFor: "d", report: rep("t", "interrupted"))], lastTs: "")
        #expect(asThreadState(bad, ST) == ThreadState(key: .bad, label: "被停掉了"))
        var err = bad; err.items = [m("e", "assistant", NOW, error: true)]
        #expect(asThreadState(err, ST) == ThreadState(key: .bad, label: "出错了"))
    }

    @Test func 派出去的任务怎样_看板那张卡说了算() {
        func it(_ id: String, _ column: String, pending: Int = 0, sid: String = "") -> WorkItem {
            WorkItem(id: id, kind: "task", title: id, who: WorkWho(roleId: nil, roleName: "", project: "", color: nil), column: column, reason: "", pending: pending,
                     nodes: [], conclusion: "", lastAt: 0, startedAt: nil, links: WorkLinks(sessionId: sid.isEmpty ? id : sid, threadIndex: nil, prUrl: nil, url: nil), seen: false, fresh: false)
        }
        let look = taskLookup(from: [it("a", "needs-you", pending: 1), it("b", "needs-you"), it("c", "running"), it("d", "done"), it("e#1", "done", sid: "e")])
        #expect(["a", "b", "c", "d", "e", "zz"].map(look) == ["pending", "failed", "running", "done", "done", ""])
    }

    @Test func 结论折叠_ask卡id到块key() {
        #expect(reportFold("第一段\n\n第二段") == ReportFold(short: "第一段", folded: true))
        #expect(reportFold("只有一段") == ReportFold(short: "只有一段", folded: false))
        #expect(reportFold(String(repeating: "x", count: 500)).short.count == 401)
        #expect(askKeyOf("as:u4") == "u4")
        #expect(askKeyOf("20261104-abcd") == "")
        #expect(askKeyOf(nil) == "")
    }

    @Test func 真实回包能解() throws {
        // dev daemon（bun scripts/dev-web.ts）GET /api/assistant 的原样回包
        let raw = #"{"messages":[{"id":"mw23gnnd-z3ogz","role":"user","text":"契约快照预置的一问","ts":"2026-11-04T12:29:53.209Z","cid":"contract-fixture"},{"id":"mw23gnwb-ij1cm","role":"assistant","ts":"2026-11-04T12:29:53.531Z","replyTo":"mw23gnnd-z3ogz","text":"分派引擎这次没给出结果，你直接选交给谁：","ask":{"options":[],"instruction":"契约快照预置的一问"}}],"busy":[],"orphans":[],"resolvedAsks":[]}"#
        let st = try JSONDecoder().decode(AssistantState.self, from: Data(raw.utf8))
        let th = asThreads(st)
        #expect(th.map(\.key) == ["mw23gnnd-z3ogz"])
        #expect(asThreadState(th[0], st) == ThreadState(key: .ask, label: "等你选角色"))
    }

    @Test func 解出askUser_mode_activity() throws {
        // 预发布 daemon GET /api/assistant 的原样片段（一张答过的卡 + 一条 consult）；老 daemon 没 mode / activity 时都落空
        let raw = #"{"messages":[{"id":"u1","role":"user","text":"问","ts":"2026-11-07T06:51:56.424Z"},{"id":"a1","role":"assistant","ts":"2026-11-07T06:52:10.505Z","replyTo":"u1","mode":"simple","text":"兜底正文","askUser":{"id":"ask-1","questions":[{"id":"q1","question":"周期？","header":"周期","options":[{"label":"周五","description":"傍晚出","recommended":true},{"label":"周一","description":"早上出"}]},{"id":"q2","question":"怎么发？","multiSelect":true,"options":[{"label":"飞书","description":"x"}]}],"modelInput":true,"answer":{"msgId":"u2","ts":"2026-11-07T06:52:19.874Z","picks":[{"id":"q1","labels":["周五"]}]}}}],"busy":[],"orphans":[],"resolvedAsks":[],"mode":"session","activity":[{"id":"cons-1","kind":"consult","roleId":"domain-erp","roleName":"ERP","question":"合并怎么做的","state":"answered","startedAt":"2026-11-06T13:43:31.542Z","replyTo":"u1","endedAt":"2026-11-06T13:44:01.696Z","answer":"**结论**","outcome":"done"},{"id":"cons-2","kind":"consult","roleId":"r","roleName":"","question":"q","state":"timeout","startedAt":"2026-11-06T13:43:31.542Z","replyTo":"","late":true,"lateAt":"2026-11-06T14:00:00.000Z","outcome":"failed"}]}"#
        let st = try JSONDecoder().decode(AssistantState.self, from: Data(raw.utf8))
        #expect(st.mode == "session")
        let a1 = try #require(st.messages.first { $0.id == "a1" })
        #expect(a1.mode == "simple")
        let card = try #require(a1.askUser)
        #expect(card.id == "ask-1" && card.modelInput)
        #expect(card.questions.map(\.id) == ["q1", "q2"])
        #expect(card.questions[0].header == "周期" && card.questions[0].multiSelect == nil && card.questions[1].multiSelect == true)
        #expect(card.questions[0].options.map(\.recommended) == [true, nil])
        #expect(card.answer == AskAnswer(msgId: "u2", ts: "2026-11-07T06:52:19.874Z", picks: [AskPick(id: "q1", labels: ["周五"])]))
        #expect(st.activity.map(\.id) == ["cons-1", "cons-2"])
        #expect(st.activity[0].roleName == "ERP" && st.activity[0].state == "answered" && st.activity[0].answer == "**结论**" && st.activity[0].outcome == "done")
        #expect(st.activity[1].late == true && st.activity[1].lateAt == "2026-11-06T14:00:00.000Z" && st.activity[1].endedAt == nil)
        let old = try JSONDecoder().decode(AssistantState.self, from: Data(#"{"messages":[],"activity":"x"}"#.utf8))
        #expect(old.mode == nil && old.activity.isEmpty)
    }

    // MARK: - ask_user 卡还在不在等你（src/work-items.ts askWaiting、web model.test.ts 同一组用例）

    @Test func 没答之后也没再说话是等你回答_卡上提交过或之后直接打字回了就不再等() {
        let card = AssistantAskUser(id: "ask-1", questions: [AskUserQuestion(id: "q1", question: "范围？", options: [AskUserOption(label: "a", description: "x"), AskUserOption(label: "b", description: "y")])])
        func st(_ extra: [AssistantMsg] = []) -> AssistantState {
            AssistantState(messages: [m("u7", "user", NOW - H), m("a7", "assistant", NOW - H + 5000, replyTo: "u7", askUser: card)] + extra)
        }
        let g = asThreads(st()).first { $0.key == "u7" }!
        #expect(askWaiting(st().messages[1], st().messages))
        #expect(asThreadState(g, st()) == ThreadState(key: .ask, label: "等你回答"))
        let typed = st([m("u8", "user", NOW - 0.5 * H)])
        #expect(!askWaiting(typed.messages[1], typed.messages))
        var answeredCard = card; answeredCard.answer = AskAnswer(msgId: "u8", ts: iso(NOW), picks: [])
        let answered = AssistantState(messages: st().messages.map { $0.askUser != nil ? m($0.id, $0.role, NOW - H + 5000, replyTo: "u7", askUser: answeredCard) : $0 })
        #expect(asThreadState(asThreads(answered).first { $0.key == "u7" }!, answered) == ThreadState(key: .done, label: "已回复"))
        let otherCardMsg = st([m("u-other", "user", NOW - 0.5 * H, threadId: "u1")])
        #expect(askWaiting(otherCardMsg.messages[1], otherCardMsg.messages))
        #expect(!askWaiting(m("a0", "assistant", NOW), []))
    }

    @Test func 多事并行续聊归并_显式threadId_answers_followTask全部归入原卡片根() {
        let askCard = AssistantAskUser(id: "ask-src", questions: [AskUserQuestion(id: "q1", question: "来源？", options: [AskUserOption(label: "本地库", description: "x"), AskUserOption(label: "远端库", description: "y")])])
        let multi = AssistantState(messages: [
            m("m1", "user", NOW - 3 * H, text: "手头事项放侧边栏加二级分类更丝滑？"),
            m("a1", "assistant", NOW - 2.9 * H, replyTo: "m1", text: "轻量二级折叠方案，对味说一声就改"),
            m("m2", "user", NOW - 2.5 * H, text: "绘制新版图标"),
            m("a2", "assistant", NOW - 2.4 * H, replyTo: "m2", dispatch: disp("t-icon", roleName: "ownward Owner")),
            m("r2", "assistant", NOW - 1.5 * H, replyTo: "m2", reportFor: "a2", report: rep("t-icon", "done")),
            m("m3", "user", NOW - 2 * H, text: "群消息问答页"),
            m("a3", "assistant", NOW - 1.9 * H, replyTo: "m3", askUser: askCard, text: "请选择来源"),
            m("m3-ans", "user", NOW - 1.8 * H, answers: AskUserAnswers(askId: "ask-src", picks: [AskPick(id: "q1", labels: ["本地库"])]), text: "我的选择：本地库"),
            m("a3-go", "assistant", NOW - 1.7 * H, replyTo: "m3-ans", dispatch: disp("t-src", roleName: "工具链")),
            m("m1-go", "user", NOW - 0.8 * H, threadId: "m1", text: "可以开始改"),
            m("a1-go", "assistant", NOW - 0.7 * H, replyTo: "m1-go", threadId: "m1", dispatch: disp("t-fold", roleName: "ownward Owner")),
            m("m2-pick", "user", NOW - 0.4 * H, text: "选方案 A 落四端"),
            m("a2-pick", "assistant", NOW - 0.3 * H, replyTo: "m2-pick", dispatch: disp("t-icon", roleName: "ownward Owner", mode: "follow")),
        ], busy: [], orphans: [], resolvedAsks: [], activity: [act("cons-sub", "m1-go", -45, state: "answered")])
        let th = asThreads(multi)
        #expect(th.map(\.key) == ["m3", "m1", "m2"])
        let g1 = th.first { $0.key == "m1" }!
        #expect(g1.user?.text == "手头事项放侧边栏加二级分类更丝滑？")
        #expect(g1.turns.map(\.key) == ["m1", "m1-go"])
        #expect(g1.items.map(\.id) == ["a1", "a1-go"])
        #expect(asThreadState(g1, multi, task: { $0 == "t-fold" ? "running" : "" }) == ThreadState(key: .run, label: "在跑"))
        #expect(th.first { $0.key == "m2" }!.turns.map(\.key) == ["m2", "m2-pick"])
        #expect(th.first { $0.key == "m3" }!.turns.map(\.key) == ["m3", "m3-ans"])
        #expect(activityByThread(multi, now: NOW).byThread["m1"]?.map(\.id) == ["cons-sub"])
    }

    // MARK: - 了解情况（activity）：与 web/src/assistant/model.test.ts「了解情况」三张表同一份 ACT 夹具

    @Test func 了解情况挂哪块_replyTo是块key_空串和对不上的进其他_都按startedAt正序() {
        let (byThread, other) = { let r = activityByThread(withAct(ST, ACT), now: NOW); return (r.byThread, r.other) }()
        #expect(byThread.mapValues { $0.map(\.id) } == ["u1": ["ERP", "ERP2", "late"], "gone": ["old"]])
        #expect(other.map(\.id) == ["gone2", "orphan"])
        // 和 busy 无关：那句忙完了（busy 清空），replyTo 空的照样在「其他」里
        var idle = withAct(ST, ACT); idle.busy = []
        #expect(activityByThread(idle, now: NOW).other.map(\.id) == ["gone2", "orphan"])
        var busy = withAct(ST, [act("x", "", 0, state: "running")]); busy.busy = ["u4", "u3"]
        #expect(activityByThread(busy, now: NOW).byThread.isEmpty)
        // 老 daemon：没有 activity → 空
        for s in [ST, nil] as [AssistantState?] {
            let r = activityByThread(s, now: NOW)
            #expect(r.byThread.isEmpty && r.other.isEmpty)
        }
    }

    @Test func 其他了解情况限时间窗_在跑的都收_已结束的按lateAt或endedAt或startedAt算_按块挂上的不受影响() {
        #expect(consultOtherWindowMs == 2 * H)
        let list = [
            act("fresh", "", -100, state: "answered", endedAt: iso(NOW - 1.5 * H)),
            act("edge", "nope", -200, state: "failed", endedAt: iso(NOW - 2 * H)),
            act("stale", "", -200, state: "answered", endedAt: iso(NOW - 2 * H - 60_000)),
            act("staleStart", "nope", -180, state: "timeout"),
            act("lateDone", "", -300, state: "timeout", late: true, outcome: "done", endedAt: iso(NOW - 4 * H), lateAt: iso(NOW - 3 * H)),
            act("lateFresh", "", -240, state: "timeout", late: true, outcome: "done", endedAt: iso(NOW - 3.9 * H), lateAt: iso(NOW - 1.9 * H)),
            act("longRun", "", -600, state: "running"),
            act("oldThread", "u1", -600, state: "answered", endedAt: iso(NOW - 9 * H)),
        ]
        let r = activityByThread(withAct(ST, list), now: NOW)
        #expect(r.other.map(\.id) == ["longRun", "lateFresh", "edge", "fresh"])
        #expect(r.byThread["u1"]?.map(\.id) == ["oldThread"])
        #expect(activityByThread(withAct(ST, list), now: NOW + 3 * H).other.map(\.id) == ["longRun"])
    }

    @Test func 状态字_失败没等到是bad_超时不用暖色_超时后迟到的按outcome分() {
        let table: [(String, Bool?, String?, ConsultTone, String)] = [
            ("running", nil, nil, .run, "正在问"),
            ("answered", nil, nil, .done, "已答"),
            ("answered", true, nil, .done, "超时后已答"),
            ("answered", true, "done", .done, "超时后已答"),
            ("timeout", nil, nil, .done, "超时，答复会稍后送到"),
            ("timeout", true, "done", .done, "超时后已答"),
            ("timeout", true, "failed", .bad, "没等到"),
            ("timeout", true, "interrupted", .bad, "没等到"),
            ("timeout", true, nil, .bad, "没等到"),
            ("failed", nil, nil, .bad, "失败"),
            ("failed", true, "failed", .bad, "失败"),
        ]
        for (state, late, outcome, tone, label) in table {
            #expect(consultStatus(act("x", "", 0, state: state, late: late, outcome: outcome)) == ConsultStatus(tone: tone, label: label), "\(state) \(String(describing: late)) \(String(describing: outcome))")
        }
        let md: [(String, Bool?, String?, Bool)] = [
            ("answered", nil, nil, true), ("timeout", true, "done", true), ("timeout", true, "failed", true),
            ("timeout", nil, nil, false), ("failed", nil, nil, false), ("running", nil, nil, false),
        ]
        for (state, late, outcome, yes) in md { #expect(consultAnswerIsMd(act("x", "", 0, state: state, late: late, outcome: outcome)) == yes) }
        #expect(consultTally([act("a", "", 0, state: "failed"), act("b", "", 0, state: "timeout", late: true, outcome: "failed"), act("c", "", 0, state: "timeout"),
                              act("d", "", 0, state: "timeout", late: true, outcome: "done"), act("e", "", 0, state: "answered")]) == ConsultTally(bad: 2, timeout: 1))
    }

    @Test func 计时_running用now减startedAt_结束的用endedAt减startedAt_解析不出给0() {
        let s = iso(NOW)
        #expect(consultElapsed(AssistantActivity(id: "x", state: "running", startedAt: s), now: NOW + 80_000) == 80_000)
        #expect(consultElapsed(AssistantActivity(id: "x", state: "answered", startedAt: s, endedAt: iso(NOW + 5000)), now: NOW + 999_999) == 5000)
        #expect(consultElapsed(AssistantActivity(id: "x", state: "failed", startedAt: s), now: NOW) == 0)
        #expect(consultElapsed(AssistantActivity(id: "x", state: "running", startedAt: "坏"), now: NOW) == 0)
        #expect(consultElapsed(AssistantActivity(id: "x", state: "running", startedAt: iso(NOW + 5000)), now: NOW) == 0)   // 时钟漂移：不出负数
        let table: [(Double, String)] = [(0, "0 秒"), (59_999, "59 秒"), (60_000, "1 分 0 秒"), (80_000, "1 分 20 秒"), (3_599_000, "59 分 59 秒"), (3_600_000, "1 小时 0 分"), (3_900_000, "1 小时 5 分")]
        for (ms, text) in table { #expect(elapsedText(ms) == text) }
    }

    @Test func 问题前一子句_角色名去重_输入框上方正在问() {
        #expect(questionHead("客户 A 的合同到哪一步了，顺便看下回款") == "客户 A 的合同到哪一步了")
        #expect(questionHead("web-portal 的登录页谁在改?还有别的吗") == "web-portal 的登录页谁在改")
        #expect(questionHead("问 ERP：合同状态") == "问 ERP：合同状态")   // 冒号不切
        #expect(questionHead("，开头就是标点") == "，开头就是标点")
        #expect(consultRoles([AssistantActivity(id: "1", roleId: "erp", roleName: "ERP", state: "answered", startedAt: ""),
                              AssistantActivity(id: "2", roleId: "w", roleName: "web-portal", state: "answered", startedAt: ""),
                              AssistantActivity(id: "3", roleId: "erp", roleName: "ERP", state: "answered", startedAt: ""),
                              AssistantActivity(id: "4", roleId: "x", roleName: "", state: "answered", startedAt: "")]) == ["ERP", "web-portal", "x"])
        let run = [act("B", "u1", 5, state: "running"), act("A", "u1", 0, state: "running"), act("C", "u1", 1, state: "answered")]
        #expect(runningRoles(AssistantState(activity: run)) == ["A", "B"])   // 先问的在前
        #expect(runningRoles(AssistantState()) == [])
        #expect(runningRoles(nil) == [])
    }

    @Test func 方案B分组排序与摘要_待拍板异常进行中未读结论优先_已收口独立分组() {
        let th = asThreads(ST)
        let unarchived = splitBentoThreads(th, ST, task: { $0 == "run1" ? "running" : "" }, unreadTaskIds: ["t6"])
        #expect(unarchived.active.map(\.key) == ["u4", "u5", "u3", "u1", "gone", "u2"])
        #expect(unarchived.settled.isEmpty)
        var stArch = ST; stArch.archivedThreads = ["u2": iso(NOW), "gone": iso(NOW)]
        let split = splitBentoThreads(th, stArch, task: { $0 == "run1" ? "running" : "" }, unreadTaskIds: ["t6"])
        #expect(split.active.map(\.key) == ["u4", "u5", "u3", "u1"])
        #expect(split.settled.map(\.key) == ["gone", "u2"])
        let counts = asHeroCounts(th, ST, task: { $0 == "run1" ? "running" : "" }, unreadTaskIds: ["t6"])
        #expect(counts == AssistantHeroCounts(all: 6, ask: 1, run: 2, newCount: 1))
        let g1 = th.first { $0.key == "u1" }!
        #expect(threadPrimaryRole(g1)?.name == "ERP")
        #expect(threadTaskIds(g1) == ["run1"])
        let g4 = th.first { $0.key == "u4" }!
        #expect(threadSummaryText(g4) == "改日报编号")
    }

    @Test func Shift定时异常与业务告警卡_分态展示_去重标题且置顶可收口() throws {
        let raw = #"{"messages":[{"id":"sh-err-1","role":"assistant","text":"⚠️ 定时异常 · 记忆整理员（工作）\nCLI 连接超时","ts":"2026-11-04T11:54:00.000Z","error":true,"shift":{"jobId":"work-daily-curator","jobName":"记忆整理员（工作）","taskId":"20261205-sh9","status":"error"}},{"id":"sh-alert-1","role":"assistant","text":"⚠️ 定时告警 · 记忆整理员（工作）｜每日归档与日会周表草稿\n飞书授权已过期，无法拉取昨日会议纪要。","ts":"2026-11-04T11:57:00.000Z","error":true,"shift":{"jobId":"work-daily-curator","jobName":"记忆整理员（工作）｜每日归档与日会周表草稿","taskId":"20261208-jaew","status":"alert"}}],"busy":[],"orphans":[],"resolvedAsks":[]}"#
        let decoded = try JSONDecoder().decode(AssistantState.self, from: Data(raw.utf8))
        let errMsg = try #require(decoded.messages.first { $0.id == "sh-err-1" })
        let alertMsg = try #require(decoded.messages.first { $0.id == "sh-alert-1" })
        #expect(errMsg.shift == AssistantShiftMeta(jobId: "work-daily-curator", jobName: "记忆整理员（工作）", taskId: "20261205-sh9", status: "error"))
        #expect(alertMsg.shift == AssistantShiftMeta(jobId: "work-daily-curator", jobName: "记忆整理员（工作）｜每日归档与日会周表草稿", taskId: "20261208-jaew", status: "alert"))
        #expect(isRealErrorMsg(errMsg))
        #expect(!isShiftAlertMsg(errMsg))
        #expect(isShiftAlertMsg(alertMsg))
        #expect(!isRealErrorMsg(alertMsg))

        var combined = ST; combined.messages.append(contentsOf: [errMsg, alertMsg])
        let th = asThreads(combined)
        let errCard = try #require(th.first { $0.key == "sh-err-1" })
        let alertCard = try #require(th.first { $0.key == "sh-alert-1" })

        #expect(asThreadState(errCard, combined) == ThreadState(key: .bad, label: "定时任务执行出错"))
        #expect(threadBriefTitle(errCard) == "记忆整理员（工作）")
        #expect(shiftMessageBody(errMsg) == "CLI 连接超时")
        #expect(threadSummaryText(errCard) == "CLI 连接超时")
        #expect(threadShiftTaskId(errCard) == "20261205-sh9")
        #expect(threadTaskIds(errCard).isEmpty)

        #expect(asThreadState(alertCard, combined) == ThreadState(key: .warn, label: "定时任务报告异常"))
        #expect(threadBriefTitle(alertCard) == "记忆整理员（工作）｜每日归档与日会周表草稿")
        #expect(shiftMessageBody(alertMsg) == "飞书授权已过期，无法拉取昨日会议纪要。")
        #expect(threadSummaryText(alertCard) == "飞书授权已过期，无法拉取昨日会议纪要。")
        #expect(threadShiftTaskId(alertCard) == "20261208-jaew")

        let split = splitBentoThreads(th, combined, task: { $0 == "run1" ? "running" : "" }, unreadTaskIds: ["20261205-sh9", "20261208-jaew"])
        #expect(Array(split.active.prefix(3).map(\.key)) == ["u4", "sh-alert-1", "sh-err-1"])

        var archivedSt = combined; archivedSt.archivedThreads["sh-alert-1"] = iso(NOW)
        let splitArch = splitBentoThreads(th, archivedSt, task: { $0 == "run1" ? "running" : "" })
        #expect(splitArch.settled.contains { $0.key == "sh-alert-1" })
    }

    // 三端共享表（Web model.test.ts ↔ Android AssistantModelTest.kt ↔ iOS AssistantModelTests.swift）：
    // 停留期间卡片顺序锁定（stabilizeBentoOrder）
    @Test func stabilizeBentoOrder_停留期间锁序_新卡置顶_归档复活正常迁移() {
        func mk(_ key: String, _ min: Double) -> AssistantThread {
            let u = m(key, "user", NOW + min * 60_000)
            return AssistantThread(
                key: key,
                user: u,
                items: [],
                lastTs: iso(NOW + min * 60_000),
                turns: [AssistantTurn(key: key, user: u, items: [], lastTs: iso(NOW + min * 60_000))]
            )
        }
        let a = mk("a", 1), b = mk("b", 2), c = mk("c", 3), d = mk("d", 4), s1 = mk("s1", -10)

        let r0 = stabilizeBentoOrder(AssistantBentoGroups(active: [a, b, c], settled: [s1]), prevActiveOrder: [], prevSettledOrder: [])
        #expect(r0.activeOrder == ["a", "b", "c"])
        #expect(r0.settledOrder == ["s1"])
        #expect(r0.orderDrifted == false)

        let r1 = stabilizeBentoOrder(AssistantBentoGroups(active: [c, b, a], settled: [s1]), prevActiveOrder: r0.activeOrder, prevSettledOrder: r0.settledOrder)
        #expect(r1.active.map(\.key) == ["a", "b", "c"])
        #expect(r1.orderDrifted == true)

        let r2 = stabilizeBentoOrder(AssistantBentoGroups(active: [d, c, b, a], settled: [s1]), prevActiveOrder: r1.activeOrder, prevSettledOrder: r1.settledOrder)
        #expect(r2.active.map(\.key) == ["d", "a", "b", "c"])
        #expect(r2.orderDrifted == true)

        let r3 = stabilizeBentoOrder(AssistantBentoGroups(active: [d, c, a], settled: [b, s1]), prevActiveOrder: r2.activeOrder, prevSettledOrder: r2.settledOrder)
        #expect(r3.active.map(\.key) == ["d", "a", "c"])
        #expect(r3.settled.map(\.key) == ["b", "s1"])

        let r4 = stabilizeBentoOrder(AssistantBentoGroups(active: [s1, d, a, c], settled: [b]), prevActiveOrder: r3.activeOrder, prevSettledOrder: r3.settledOrder)
        #expect(r4.active.map(\.key) == ["s1", "d", "a", "c"])
        #expect(r4.settled.map(\.key) == ["b"])
        #expect(r4.orderDrifted == false)
    }

    @Test func 后台AI暂停熔断_解码breaker且busy事卡标记为异常暂停() throws {
        let raw = #"{"messages":[{"id":"u-brk","role":"user","text":"检查构建","ts":"2026-12-08T03:00:00.000Z"}],"busy":["u-brk"],"orphans":[],"resolvedAsks":[],"breaker":{"status":"paused","incidentId":"inc-1","reason":"登录认证失效","retryAt":null}}"#
        let decoded = try JSONDecoder().decode(AssistantState.self, from: Data(raw.utf8))
        #expect(decoded.breaker == BreakerIncident(status: "paused", incidentId: "inc-1", reason: "登录认证失效", retryAt: nil))
        let th = asThreads(decoded)
        let card = try #require(th.first { $0.key == "u-brk" })
        #expect(asThreadState(card, decoded) == ThreadState(key: .bad, label: "后台 AI 已暂停"))
    }

    @Test func 工具耗时和排队按各自时间显示_没有工具证据时仅提示事件间隔() throws {
        let raw = #"""
        {
          "messages": [
            {"id":"u1","role":"user","text":"排查","ts":"2026-11-04T11:58:00.000Z"},
            {"id":"u2","role":"user","threadId":"u1","text":"继续","ts":"2026-11-04T11:59:36.000Z"}
          ],
          "controls": [{
            "active": {
              "commandId":"cmd","messageId":"u1","phase":"thinking","lastEventAt":"2026-11-04T11:58:30.000Z",
              "stepCount":3, "runningTools":[
                {"tool":"list_tasks","startedAt":"2026-11-04T11:59:50.000Z"},
                {"tool":"other","startedAt":"2026-11-04T11:58:40.000Z"}
              ],
              "partial":" ", "lastProgress":" 正在核对 "
            },
            "queued":[{"queueId":"q","messageId":"u2"},{"queueId":"other","messageId":"u3"}]
          }]
        }
        """#
        let state = try JSONDecoder().decode(AssistantState.self, from: Data(raw.utf8))
        var active = try #require(state.controls.first?.active)
        let thread = try #require(asThreads(state).first)
        #expect(asThreadState(thread, state).label == "本轮正在处理 · 1 条排队中")
        #expect(queuedTurnLabel(state.messages.last?.ts, nowMs: NOW) == "已排队 24 秒")
        #expect(queuedTurnLabel("?", nowMs: NOW) == "消息排队中")
        #expect(queuedTurnLabel(iso(NOW + 1_000), nowMs: NOW) == "消息排队中")
        #expect(activeTurnHeadline(active).title == "正在并行调用 2 个工具")
        #expect(activeTurnHeadline(active, stopping: true).title == "正在停止本轮…")
        #expect(activeTurnHeadline(active).detail == "list_tasks · other")
        #expect(activeTurnMeta(active, nowMs: NOW).heartbeat == "最长已运行 1 分 20 秒")
        #expect(activeTurnMeta(active, nowMs: NOW).steps.isEmpty)
        #expect(active.progressText == "正在核对")
        active.partial = "新进展"
        #expect(active.progressText == "新进展")
        active.runningTools.removeLast()
        active.phase = "tool"
        #expect(activeTurnHeadline(active).title == "正在查看最近任务")
        #expect(activeTurnMeta(active, nowMs: NOW).heartbeat == "工具已运行 10 秒")
        #expect(activeTurnMeta(active, nowMs: NOW).steps.isEmpty)
        active.waiting = true
        #expect(activeTurnHeadline(active).title == "本轮等待你决定")
        #expect(activeTurnMeta(active, nowMs: NOW).heartbeat.isEmpty)
        active.waiting = false
        active.runningTools = []
        active.phase = "thinking"
        #expect(activeTurnHeadline(active).title == "本轮正在处理")
        #expect(activeTurnMeta(active, nowMs: NOW).steps == "已完成 3 步")
        #expect(activeTurnMeta(active, nowMs: NOW).heartbeat == "已 1 分 30 秒 无新事件")
        #expect(activeTurnMeta(active, nowMs: NOW).heartbeatQuiet)
        active.lastEventAt = iso(NOW - 15_000)
        #expect(activeTurnMeta(active, nowMs: NOW).heartbeat == "已 15 秒 无新事件")
        #expect(!activeTurnMeta(active, nowMs: NOW).heartbeatQuiet)
    }

    @Test func 单执行会话保留派发前对话_兼容旧服务() throws {
        let raw = #"{"assistantThread":{"threadId":"u","history":[{"role":"user","text":"查","ts":"a"},{"role":"assistant","text":"明白","ts":"b"}]}}"#
        let detail = try JSONDecoder().decode(WorkItemDetailResponse.self, from: Data(raw.utf8))
        #expect(detail.assistantThread?.history.map(\.text) == ["查", "明白"])
        let legacy = #"{"assistantThread":{"threadId":"u"}}"#
        let old = try JSONDecoder().decode(WorkItemDetailResponse.self, from: Data(legacy.utf8))
        #expect(old.assistantThread?.history == [])
    }

    @Test func 主对话实时进度控制_双视图直派角色与归档联动守卫() throws {
        let raw = #"""
        {
          "messages": [
            {"id":"u-live","role":"user","text":"排查构建问题","ts":"2026-12-10T01:00:00.000Z"}
          ],
          "busy": ["u-live"],
          "controls": [{
            "active": {
              "commandId": "cmd-1",
              "messageId": "u-live",
              "sessionId": "as-main",
              "waiting": false,
              "startedAt": "2026-12-10T01:00:00.000Z",
              "lastEventAt": "2026-12-10T01:00:12.000Z",
              "model": "sonnet",
              "phase": "tool",
              "stepCount": 3,
              "contextTokens": 12000,
              "currentTool": {"tool": "Bash", "detail": "bun test"},
              "recentSteps": [{"tool": "Bash", "detail": "bun test", "at": "2026-12-10T01:00:01.000Z"}]
            },
            "queued": [{"queueId": "q-1", "messageId": "u-q1"}],
            "stalled": null
          }]
        }
        """#
        let decoded = try JSONDecoder().decode(AssistantState.self, from: Data(raw.utf8))
        let controls = visibleTurnControls(decoded)
        #expect(controls.count == 1)
        let active = try #require(controls.first?.active)
        let headline = activeTurnHeadline(active)
        #expect(headline.title.contains("Bash"))
        #expect(headline.detail == "bun test")
        let checkNowMs = try #require(TimeFormat.parse("2026-12-10T01:00:15.000Z")).timeIntervalSince1970 * 1000
        let meta = activeTurnMeta(active, nowMs: checkNowMs)
        #expect(meta.steps == "第 3 步")
        #expect(meta.context.contains("12k"))
        #expect(compactTokenText(12_000) == "12k")
        #expect(activeTurnCompactSummary(active, nowMs: checkNowMs).contains("Bash"))

        let runningCard = WorkItem(
            id: "run1", kind: "task", title: "主对话已覆盖",
            who: WorkWho(roleId: "erp", roleName: "ERP", project: "erp", color: nil),
            column: "running", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: 2100,
            startedAt: nil, links: WorkLinks(sessionId: "run1", threadIndex: nil, prUrl: nil, url: nil),
            seen: false, fresh: true
        )
        let doneCard = WorkItem(
            id: "run1", kind: "task", title: "主对话已覆盖",
            who: WorkWho(roleId: "erp", roleName: "ERP", project: "erp", color: nil),
            column: "done", reason: "", pending: 0, nodes: [], conclusion: "很长的结论文本不应放进短标", lastAt: 2100,
            startedAt: nil, links: WorkLinks(sessionId: "run1", threadIndex: nil, prUrl: nil, url: nil),
            seen: false, fresh: true
        )
        let waitCard = WorkItem(
            id: "w-1", kind: "task", title: "待放行",
            who: WorkWho(roleId: "erp", roleName: "ERP", project: "erp", color: nil),
            column: "needs-you", reason: "可交付放行", pending: 1, nodes: [], conclusion: "", lastAt: 2100,
            startedAt: nil, links: WorkLinks(sessionId: "w-1", threadIndex: nil, prUrl: nil, url: nil),
            seen: false, fresh: true
        )
        #expect(dispatchCardStatus(runningCard) == ItemStatus(tone: "run", text: "进行中"))
        #expect(dispatchCardStatus(doneCard) == ItemStatus(tone: "done", text: "有结论"))
        #expect(dispatchCardStatus(waitCard) == ItemStatus(tone: "wait", text: "待放行"))

        let th = asThreads(ST)
        let u1 = try #require(th.first { $0.key == "u1" })
        #expect(hasActiveLinkedWork(u1, work: [runningCard]))
        #expect(!hasActiveLinkedWork(u1, work: [doneCard]))

        let directItem = WorkItem(
            id: "direct-1", kind: "task", title: "直派角色任务",
            who: WorkWho(roleId: "erp", roleName: "ERP", project: "erp", color: nil),
            column: "running", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: 2000,
            startedAt: nil, links: WorkLinks(sessionId: "direct-1", threadIndex: nil, prUrl: nil, url: nil),
            seen: false, fresh: true
        )
        let prItem = WorkItem(
            id: "pr:o/r#1", kind: "pr", title: "PR",
            who: WorkWho(roleId: nil, roleName: "", project: "o/r", color: nil),
            column: "needs-you", reason: "CI", pending: 0, nodes: [], conclusion: "", lastAt: 2200,
            startedAt: nil, links: WorkLinks(sessionId: "", threadIndex: nil, prUrl: nil, url: nil),
            seen: false, fresh: true
        )
        let directs = directRoleWorkItems(work: [directItem, runningCard, prItem], threads: th)
        #expect(directs.map(\.id) == ["direct-1"])
    }

    @Test func 资料库分享模型_筛选重复检测有效期与打包文案() throws {
        let json = #"""
        {
          "ok": true,
          "shares": [
            {
              "id": "sh-new", "token": "tok1", "title": "架构评审报告", "summary": "最新版", "slug": "arch-v2",
              "visibility": "passcode", "visibilityLabel": "凭码访问", "url": "https://example.com/share/code/tok1",
              "path": "/share/code/tok1", "previewPath": "/share/preview/sh-new", "isDir": false,
              "hasPasscode": true, "passcode": "654321", "passcodeVersion": 1,
              "source": {"taskId": "t-100", "roleName": "架构师"},
              "createdAt": "2026-12-10T02:00:00.000Z", "updatedAt": "2026-12-10T03:00:00.000Z",
              "expiresAt": "2026-12-12T03:00:00.000Z", "expired": false, "bytes": 2048, "storageBytes": 4096,
              "revision": 2, "revisions": []
            },
            {
              "id": "sh-old", "token": "tok0", "title": "架构评审草稿", "summary": "旧版", "slug": "arch-v1",
              "visibility": "link", "visibilityLabel": "免登外发", "url": "https://example.com/share/link/tok0",
              "path": "/share/link/tok0", "previewPath": "/share/preview/sh-old", "isDir": false,
              "hasPasscode": false, "passcodeVersion": 0,
              "source": {"taskId": "t-100", "roleName": "架构师"},
              "createdAt": "2026-12-09T02:00:00.000Z", "expired": true, "bytes": 1024, "storageBytes": 1024,
              "revision": 1, "revisions": []
            }
          ]
        }
        """#
        let resp = try JSONDecoder().decode(SharesListResponse.self, from: Data(json.utf8))
        #expect(resp.shares.count == 2)
        #expect(filterShares(resp.shares, hideExpired: true).map(\.id) == ["sh-new"])
        #expect(filterShares(resp.shares, query: "架构师", visibility: .passcode).map(\.id) == ["sh-new"])
        let dups = findDuplicateShareGroups(resp.shares)
        #expect(dups.count == 1)
        #expect(dups[0].latest.id == "sh-new")
        #expect(dups[0].older.map(\.id) == ["sh-old"])
        #expect(dups[0].olderBytes == 1024)
        let nowMs = Int64((try #require(TimeFormat.parse("2026-12-10T03:00:00.000Z")).timeIntervalSince1970 * 1000).rounded())
        #expect(shareValidityInfo(resp.shares[0], nowMs: nowMs).tone == "soon")
        #expect(shareValidityInfo(resp.shares[1], nowMs: nowMs).tone == "expired")
        let bundle = formatShareCopyBundle(resp.shares[0])
        #expect(bundle.contains("架构评审报告"))
        #expect(bundle.contains("https://example.com/share/code/tok1#code=654321"))
        #expect(bundle.contains("654321"))
        #expect(bundle.contains("点链自动填入"))
        #expect(shareDirectUrl(resp.shares[0]) == "https://example.com/share/code/tok1#code=654321")
        #expect(sharePlainUrl(resp.shares[0]) == "https://example.com/share/code/tok1")
        #expect(shareDirectUrl(resp.shares[1]) == "https://example.com/share/link/tok0")
        #expect(formatShareExpiryDate("2026-12-12T03:00:00.000Z", timezone: "UTC") == "2026-12-12")
        #expect(formatShareBytes(2048) == "2.0 KB")
    }

    @Test func 主动提醒卡可续聊与标题去井号_孤立replyTo不可续聊() throws {
        let gitMsg = m("git-1", "assistant", NOW - 0.5 * H, text: "### 🧹 Git 清理提醒：30 个仓库未提交/未推送 · 10 个残留 Worktree\n- repo-a")
        let st = AssistantState(
            messages: ST.messages + [
                gitMsg,
                m("u-git-follow", "user", NOW - 0.2 * H, threadId: "git-1", text: "帮我清理已合分支"),
                m("a-git-follow", "assistant", NOW - 0.1 * H, replyTo: "u-git-follow", threadId: "git-1", text: "已派角色清理"),
            ],
            busy: ST.busy,
            orphans: ST.orphans,
            resolvedAsks: ST.resolvedAsks
        )
        let th = asThreads(st)
        let u1 = try #require(th.first { $0.key == "u1" })
        let gone = try #require(th.first { $0.key == "gone" })
        let gitCard = try #require(th.first { $0.key == "git-1" })

        #expect(canContinueThread(u1) == true)
        #expect(canContinueThread(gitCard) == true)
        #expect(canContinueThread(gone) == false)
        #expect(gitCard.user == nil)
        #expect(gitCard.turns.count == 2)
        #expect(threadBriefTitle(gitCard) == "🧹 Git 清理提醒：30 个仓库未提交/未推送 · 10 个残留 Worktree")

        let onlyGit = try #require(asThreads(AssistantState(messages: [gitMsg], busy: [], orphans: [], resolvedAsks: [])).first)
        #expect(canContinueThread(onlyGit) == true)
    }
}

// 了解情况的夹具（web model.test.ts 的 act / ACT 原样搬）：roleName = id，问题「问 <id>」，startedAt = NOW + startMin 分钟
private func act(_ id: String, _ replyTo: String, _ startMin: Double, state: String = "answered", late: Bool? = nil, outcome: String? = nil,
                 endedAt: String? = nil, lateAt: String? = nil) -> AssistantActivity {
    AssistantActivity(id: id, roleId: id.lowercased(), roleName: id, question: "问 \(id)", state: state, startedAt: iso(NOW + startMin * 60_000),
                      endedAt: endedAt, replyTo: replyTo, late: late, lateAt: lateAt, outcome: outcome)
}
private let ACT: [AssistantActivity] = [   // 服务端给的顺序：新的在前
    act("late", "u1", 30, state: "timeout", late: true, outcome: "done"),
    act("orphan", "", 20, state: "running"),          // replyTo 解不出 → 「其他了解情况」块（不借 busy 的 u3）
    act("ERP2", "u1", 10, state: "timeout"),
    act("gone2", "nope", 5, state: "failed"),         // 那一问不在窗口里、也没有回话 → 「其他了解情况」块，失败的也照画
    act("ERP", "u1", 0, state: "answered"),
    act("old", "gone", -60),                          // 问题不在窗口里但块在（回话挂着）→ 挂那一块
]
private func withAct(_ st: AssistantState, _ a: [AssistantActivity]) -> AssistantState { var s = st; s.activity = a; return s }

