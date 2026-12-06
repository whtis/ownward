// 「今日」纯逻辑：用例原样搬自 web/src/today/model.test.ts（android TodayModelTest.kt 对同一张表）。
// 多出来的一张是「N 件待办」：web TodayPage「需要你处理」旁的计数 = todayActions + routineDue + attention。
import Foundation
import Testing
@testable import Ownward

private func A(id: String = "x", kind: String = "reply", source: String = "lark", title: String = "t", reason: String = "r", state: String = "open",
               ref: ActionRef = ActionRef(), stage: ActionStage? = nil) -> ActionItem {
    ActionItem(id: id, kind: kind, source: source, title: title, reason: reason, state: state, createdAt: "", updatedAt: "", ref: ref, stage: stage)
}
private func ref(chat: String? = nil, mail: String? = nil, vet: String? = nil) -> ActionRef {
    var r = ActionRef(); r.chat_id = chat; r.mail_id = mail; r.vet_id = vet; return r
}
private func stage(_ status: String, kind: String = "reply_draft", error: String? = nil, preview: String? = nil) -> ActionStage {
    ActionStage(status: status, kind: kind, error: error, preview: preview, outcome: nil)
}
private func S(id: String = "s", presence: String = "normal", running: Int = 0, open: Int = 0, gitDirty: Bool = false, changes: Int? = nil,
               days: Int? = nil, staleLog: Bool = false) -> StewardInfo {
    StewardInfo(id: id, name: "S", presence: presence, runningTaskCount: running, openActionCount: open, gitDirty: gitDirty,
                changes: changes, daysSinceLog: days, staleLog: staleLog)
}
private func T(_ kind: String, id: String = "t") -> AttentionItem {
    AttentionItem(taskId: id, project: "p", backend: "claude", kind: kind, title: "", detail: "", age: 0, since: 0)
}

@Suite(.lang(.zh))
struct TodayModelTests {
    // MARK: 行动项：审批类不进今日

    @Test func 任务类去工作页等你() {
        #expect(isTaskClass("perm:20261104-ab:req1"))
        #expect(isTaskClass("pipeline:20261104-ab"))
        #expect(!isTaskClass("lark:oc_1"))
        #expect(!isTaskClass("evolve:20261104-ab"))
    }

    @Test func 只留open与snoozed_去掉任务类_approve排前() {
        let list = [
            A(id: "a1"), A(id: "perm:t:1", kind: "approve"), A(id: "routine:standup:2026-11-10", kind: "decide"), A(id: "a2", state: "resolved"), A(id: "a3", state: "snoozed"),
            A(id: "evolve:t", kind: "approve"), A(id: "pipeline:t", kind: "review"), A(id: "a4", state: "dismissed"), A(id: "a5"),
        ]
        #expect(todayActions(list).map(\.id) == ["evolve:t", "a1", "a3", "a5"])
        #expect(isLegacyRoutine("routine:standup:2026-11-10"))
        #expect(!isLegacyRoutine("lark:oc_1"))
    }

    @Test func 已桥接的拍板行动卡从今日去重() throws {
        let bridged: Decision = try JSONDecoder().decode(Decision.self, from: Data(#"{"id":"t1:action:deliver:t1","taskId":"t1","sessionId":"t1","requestId":"action:deliver:t1","kind":"signoff","actionId":"deliver:t1","state":"pending","requestedAt":"2026-11-04T10:00:00Z"}"#.utf8))
        let legacy: Decision = try JSONDecoder().decode(Decision.self, from: Data(#"{"id":"t2:action:watchdog:t2","taskId":"t2","sessionId":"t2","requestId":"action:watchdog:t2","kind":"signoff","state":"pending","requestedAt":"2026-11-04T10:00:00Z"}"#.utf8))
        let done: Decision = try JSONDecoder().decode(Decision.self, from: Data(#"{"id":"t3:action:deliver:t3","taskId":"t3","sessionId":"t3","requestId":"action:deliver:t3","kind":"signoff","actionId":"deliver:t3","state":"decided","requestedAt":"2026-11-04T10:00:00Z"}"#.utf8))
        let ids = signoffActionIds([bridged, legacy, done])
        #expect(ids == ["deliver:t1", "watchdog:t2"])
        let acts = [A(id: "deliver:t1", kind: "decide"), A(id: "watchdog:t2", kind: "decide"), A(id: "deliver:t3", kind: "decide"), A(id: "lark:1")]
        #expect(todayActions(acts, excluding: ids).map(\.id) == ["deliver:t3", "lark:1"])
        #expect(todayPendingCount(actions: acts, attention: [], excluding: ids) == 2)
    }

    // MARK: 预制草稿

    @Test func 草稿徽标() {
        #expect(stageBadge(A(stage: stage("ready")))?.toggle == true)
        #expect(stageBadge(A(stage: stage("ready")))?.tone == "accent")
        #expect(stageBadge(A(stage: stage("stale")))?.toggle == true)
        #expect(stageBadge(A(stage: stage("stale")))?.tone == "warn")
        #expect(stageBadge(A(stage: stage("failed", error: "budget")))?.title == "预制失败：今日预制额度已用完")
        #expect(stageBadge(A(stage: stage("running")))?.toggle == false)
        #expect(stageBadge(A()) == nil)
    }

    @Test func 草稿预览只给就绪与已更新() {
        #expect(stagePreview(A(stage: stage("ready", preview: "好的，明天给你"))) == "好的，明天给你")
        #expect(stagePreview(A(stage: stage("stale", preview: "p"))) == "p")
        #expect(stagePreview(A(stage: stage("running", preview: "p"))) == "")
        #expect(stagePreview(A()) == "")
    }

    @Test func 怎么发() {
        #expect(stageSendPlan(A(stage: stage("ready", kind: "review_brief"))) == .copy)
        #expect(stageSendPlan(A(source: "gmail", ref: ref(mail: "me@x.com:abc"))) == .mail(id: "abc", account: "me@x.com"))
        #expect(stageSendPlan(A(source: "gmail")) == .none(why: "缺邮件 id，无法直接发送"))
        #expect(stageSendPlan(A(id: "lark:oc1", ref: ref(chat: "oc1"))) == .lark(chatId: "oc1", resolveAfter: false))
        #expect(stageSendPlan(A(id: "other:1", ref: ref(chat: "oc1"))) == .lark(chatId: "oc1", resolveAfter: true))
        #expect(mailRef(A(ref: ref(mail: "abc")))! == ("abc", nil))
    }

    @Test func 原样采用与改过() {
        #expect(stageOutcome(" 好的 \n", body: "好的") == "sent_as_is")
        #expect(stageOutcome("好的，明天", body: "好的") == "edited")
    }

    // MARK: 本周目标

    @Test func 勾选409是冲突() {
        #expect(goalToggleOutcome(ok: true, status: 200) == "ok")
        #expect(goalToggleOutcome(ok: false, status: 409) == "conflict")
        #expect(goalToggleOutcome(ok: false, status: 400) == "error")
        #expect(goalToggleOutcome(ok: false, status: 0) == "error")
    }

    @Test func 本地翻勾选不改别的() throws {
        let s = try JSONDecoder().decode(GoalsSummary.self, from: Data(#"{"week":"W45","goals":[{"id":"g1","text":"a","done":false},{"id":"g2","text":"b","done":true}]}"#.utf8))
        #expect(applyGoal(s, id: "g1", done: true).goals.map(\.done) == [true, true])
        #expect(s.goals[0].done == false)
        #expect(goalsWeek(s) == ("W45", 1, 2))
    }

    // MARK: 项目健康

    @Test func 忙大于注意大于休眠大于正常() {
        #expect(stewardStatus(S(presence: "busy")) == "running")
        #expect(stewardStatus(S(open: 1)) == "attention")
        #expect(stewardStatus(S(gitDirty: true, staleLog: true)) == "dormant")
        #expect(stewardStatus(S()) == "ok")
        let parts = stewardParts(S(running: 2, gitDirty: true))
        #expect(parts.map(\.0) == ["{0} 个任务进行中", "{0} 个未提交改动"])
        #expect(parts.map(\.1) == [2, 1])
        #expect(fillCount("{0} 个任务进行中", 2) == "2 个任务进行中")
    }

    @Test func 前排只放活跃的最多6个() {
        let list = [S(id: "ok"), S(id: "stale", staleLog: true), S(id: "dirty", gitDirty: true, staleLog: true)] + (0..<7).map { S(id: "b\($0)", presence: "busy") }
        let r = healthSplit(list)
        #expect(r.shown.map(\.id) == ["b0", "b1", "b2", "b3", "b4", "b5"])
        #expect(r.rest.map(\.id) == ["b6", "dirty", "stale", "ok"])
        #expect(r.active == 7)
    }

    // MARK: 页头

    @Test func 问候按钟点() {
        #expect(hello(3) == "夜深了")
        #expect(hello(9) == "早上好")
        #expect(hello(12) == "中午好")
        #expect(hello(15) == "下午好")
        #expect(hello(20) == "晚上好")
        // 安卓 TodayModelTest「页头」同一组边界：4 / 5 / 11 / 14 / 18 点
        #expect([4, 5, 11, 14, 18].map(hello) == ["夜深了", "早上好", "中午好", "下午好", "晚上好"])
        // 钟点按 daemon 时区：09:00Z 在上海是 17 点
        let t = TimeFormat.parse("2026-11-04T09:00:00Z")!
        #expect(TimeFormat.hour(t, timezone: "Asia/Shanghai") == 17)
        #expect(TimeFormat.hour(t, timezone: "UTC") == 9)
    }

    static let countTable: [(actions: [ActionItem], attention: [AttentionItem], n: Int)] = [
        ([], [], 0),
        ([A(id: "a1"), A(id: "perm:t:1", kind: "approve"), A(id: "pipeline:t"), A(id: "a2", state: "resolved")], [], 1),
        ([A(id: "a1", state: "snoozed")], [], 1),
        ([], [T("stuck"), T("done", id: "u")], 2),
        ([A(id: "a1")], [T("stuck")], 2),
        ([A(id: "a1"), A(id: "perm:t:1", kind: "approve"), A(id: "routine:standup:2026-11-10", kind: "decide"), A(id: "a2", state: "resolved")], [T("stuck", id: "t1")], 2),
    ]
    @Test func N件待办的口径() {
        for (i, r) in Self.countTable.enumerated() {
            #expect(todayPendingCount(actions: r.actions, attention: r.attention) == r.n, "row \(i)")
        }
        #expect(todayPendingCount(actions: [], attention: [], pendingDrafts: 1) == 1)
    }

    @Test func 页头一句_加载失败不说都处理完了() {
        #expect(todayHeadline(hour: 9, count: 3, failed: false) == "早上好 · 3 件待办")
        #expect(todayHeadline(hour: 9, count: 3, failed: true) == "早上好 · 3 件待办")
        #expect(todayHeadline(hour: 20, count: 0, failed: false) == "晚上好 · 都处理完了")
        #expect(todayHeadline(hour: 20, count: 0, failed: true) == "晚上好 · 有来源没加载出来")
    }

    @Test func 行动项带stage能解() throws {
        let a = try JSONDecoder().decode(ActionItem.self, from: Data(#"{"id":"lark:oc_1","kind":"reply","source":"lark","title":"回复张三","reason":"他问周报","state":"open","createdAt":"","updatedAt":"","ref":{"chat_id":"oc_1"},"stage":{"status":"ready","kind":"reply_draft","attempt":1,"updatedAt":"x","preview":"好的"}}"#.utf8))
        #expect(a.stage?.status == "ready")
        #expect(stagePreview(a) == "好的")
        #expect(a.options.isEmpty)
        let old = try JSONDecoder().decode(ActionItem.self, from: Data(#"{"id":"x"}"#.utf8))
        #expect(old.stage == nil)
    }
}
