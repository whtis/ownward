// 共享预期表：与 web/src/work/list-model.test.ts（分组 / 一句状态 / 角色色）、web/src/time.ts 的 ageText、
// android WorkModelTest.kt 一一对应（SELF.md 规则 12）。判列本身是服务端的（src/work-items.test.ts），移动端不重判。
import Foundation
import Testing
@testable import Ownward

private func item(_ id: String, _ column: String, kind: String = "task", reason: String = "", pending: Int = 0, seen: Bool = false,
                  roleName: String = "api-gateway Owner", project: String = "api-gateway", color: String? = nil, title: String? = nil,
                  nodes: [WorkNode] = [], conclusion: String = "", links: WorkLinks? = nil, lastAt: Int64 = 1000,
                  failed: Bool? = nil, aged: String? = nil, automated: Bool = false, manualUnread: Bool? = nil, unreadCount: Int? = nil) -> WorkItem {
    WorkItem(id: id, kind: kind, title: title ?? "标题 \(id)", who: WorkWho(roleId: nil, roleName: roleName, project: project, color: color),
             column: column, reason: reason, pending: pending, nodes: nodes, conclusion: conclusion, lastAt: lastAt, startedAt: nil,
             links: links ?? WorkLinks(sessionId: id, threadIndex: nil, prUrl: nil, url: nil), seen: seen, fresh: false,
             failed: failed, aged: aged, collaboration: nil, automated: automated, manualUnread: manualUnread, unreadCount: unreadCount)
}
private func node(_ label: String, _ state: String, model: String? = nil) -> WorkNode { WorkNode(stage: nil, label: label, state: state, model: model, n: nil) }
private func links(_ sid: String, thread: Int? = nil, prUrl: String? = nil, url: String? = nil) -> WorkLinks { WorkLinks(sessionId: sid, threadIndex: thread, prUrl: prUrl, url: url) }

@Suite(.lang(.zh))
struct WorkModelTests {
    @Test func 协作聚合_只显示父事项_筛选只有子事项时保留子事项() {
        let collaboration = WorkCollaboration(rootTaskId: "parent", total: 2, running: 1, needsAttention: 0, reported: 0)
        var parent = item("parent", "running"), child = item("child", "running")
        parent.collaboration = collaboration; child.collaboration = collaboration
        #expect(groupWorkItems([parent, child]).flatMap { $0.items + $0.seen }.map(\.id) == ["parent"])
        #expect(groupWorkItems([parent, child], query: "child").flatMap { $0.items + $0.seen }.map(\.id) == ["child"])
        #expect(groupWorkItems([child]).flatMap { $0.items + $0.seen }.map(\.id) == ["child"])
    }
    let items = [
        item("a", "needs-you", reason: "待批准", pending: 1), item("b", "running"), item("c", "done"), item("d", "done", seen: true),
        item("e", "needs-you", reason: "失败", seen: true),
        item("f", "done", roleName: "docflow Owner", project: "docflow", title: "岗位文档的检查"),
    ]

    // W8 评审 H1 / H2 / M4：服务端给 failed / aged，三端只认字段（web list-model.test.ts「需要你的老化」同一张表）
    @Test func 降下来的失败与旧PR_只认failed和aged字段() {
        let old = item("f", "done", reason: "失败", failed: true, aged: "failure")
        let ask = item("as:1", "done", kind: "ask", reason: "没办成", failed: true, aged: "failure")
        #expect(itemStatus(old).tone == "bad")
        #expect(itemStatus(ask) == ItemStatus(tone: "bad", text: "没办成"))
        #expect(itemStatus(item("n", "needs-you", kind: "ask", reason: "出错了", failed: true)).tone == "bad")
        #expect(itemStatus(item("c", "done", reason: "失败")).tone == "done")   // 没有字段就不猜
        let stale = item("pr:o/r#2", "done", kind: "pr", reason: "我的 PR：有冲突", aged: "pr")
        let gone = item("pr:o/r#4", "done", kind: "pr", reason: "我的 PR：CI 没过", seen: true)
        let g = groupWorkItems([old, ask, item("c", "done"), stale, gone])
        #expect(g.map(\.key) == ["needs-you", "running", "done", "pr"])
        #expect(g[2].items.map(\.id) == ["f", "as:1", "c"])
        #expect(g[2].seen.map(\.id) == ["pr:o/r#4"])
        #expect(g[3].items.map(\.id) == ["pr:o/r#2"])
        #expect(unseenDone(g[2]) == ["c"])   // 失败不被「全部看过」一键清掉
        #expect(groupWorkItems([old]).map(\.key) == ["needs-you", "running", "done"])   // 没有旧 PR 不画空的 PR 组
    }

    @Test func 读屏一行_标题谁状态() {
        #expect(workRowAccessibilityLabel(item("a", "needs-you", reason: "待批准", pending: 3)) == "标题 a · api-gateway Owner · 待批准（3 条）")
        #expect(workRowAccessibilityLabel(item("c", "done", conclusion: "改好了")) == "标题 c · api-gateway Owner · 改好了 · 未看")
        #expect(workRowAccessibilityLabel(item("d", "done", seen: true, conclusion: "改好了")) == "标题 d · api-gateway Owner · 改好了")
        #expect(workRowAccessibilityLabel(item("b", "running", title: "")) == "b · api-gateway Owner · 在办")
    }

    @Test(.lang(.en)) func 读屏一行英文() {
        #expect(workRowAccessibilityLabel(item("b", "running")) == "标题 b · api-gateway Owner · In progress")
        #expect(workRowAccessibilityLabel(item("a", "needs-you", reason: "待批准", pending: 2)) == "标题 a · api-gateway Owner · 待批准 (2)")
    }

    @Test func 三组竖排_每件事恰好出现一次() {
        let g = groupWorkItems(items)
        #expect(g.map(\.key) == ["needs-you", "running", "done"])
        #expect(g.map(\.label) == ["等你", "在跑", "有结论"])
        #expect(g.flatMap { $0.items + $0.seen }.map(\.id).sorted() == items.map(\.id).sorted())
        #expect(g[0].items.map(\.id) == ["a"])
        #expect(g[0].seen.map(\.id) == ["e"])
        #expect(g[2].items.map(\.id) == ["c", "f"])
        #expect(unseenDone(g[2]) == ["c", "f"])
    }

    @Test func 搜索与角色筛选() {
        #expect(groupWorkItems(items, query: "DOCFLOW")[2].items.map(\.id) == ["f"])
        #expect(groupWorkItems(items, query: "岗位 检查")[2].items.map(\.id) == ["f"])
        #expect(groupWorkItems(items, query: "岗位 不存在").allSatisfy { $0.items.isEmpty })
        #expect(groupWorkItems(items, role: "docflow Owner").flatMap(\.items).map(\.id) == ["f"])
        #expect(matchesQuery(item("x", "done"), "  "))
    }

    @Test func 一句状态() {
        #expect(itemStatus(item("a", "needs-you", reason: "待批准", pending: 3)) == ItemStatus(tone: "wait", text: "待批准", count: 3))
        #expect(itemStatus(item("a", "needs-you", reason: "失败")).tone == "bad")
        #expect(itemStatus(item("a", "running", nodes: [node("判断", "done"), node("实现", "running", model: "opus"), node("自测", "pending")])).text == "实现 · opus")
        #expect(itemStatus(item("a", "running")).text == "在办")
        #expect(itemStatus(item("a", "done", conclusion: "改好了")) == ItemStatus(tone: "done", text: "改好了"))
        #expect(itemStatus(item("a", "needs-you")) == ItemStatus(tone: "wait", text: "等你处理"))
        // ask_user 卡没答：服务端判进 needs-you、reason「等你回答」（src/work-items.ts askWaiting），移动端照画、不重判，点进主助手
        let waitingAsk = item("as:u7", "needs-you", kind: "ask", reason: "等你回答")
        #expect(itemStatus(waitingAsk) == ItemStatus(tone: "wait", text: "等你回答"))
        #expect(workTarget(waitingAsk) == .assistant)
    }

    @Test func 角色色与web哈希一致() {
        // 期望值是用 bun 跑 web/src/work/list-model.ts roleColor 得到的（含中文与 emoji：按 code point）
        #expect(roleColor("api-gateway Owner") == "#8B6BC2")
        #expect(roleColor("proj") == "#B5557A")
        #expect(roleColor("ownward Owner") == "#B5557A")
        #expect(roleColor("架构负责人") == "#3F8E9B")
        #expect(roleColor("🙂x") == "#7A6FBF")
        #expect(roleColor("", "") == "#6B8E3F")
        #expect(roleColor("docflow Owner") == "#5B74C9")
        #expect(roleColor("", "api-gateway") == roleColor("api-gateway"))
        #expect(itemColor(item("x", "done", roleName: "a", color: "#5b8def")) == "#5b8def")
        #expect(itemColor(item("x", "done", roleName: "a", color: "red")) == roleColor("a"))
    }

    @Test func 头像字与谁在办() {
        #expect(avatarText(item("as:1", "needs-you", kind: "ask")) == "O")
        #expect(whoName(item("as:1", "needs-you", kind: "ask")) == "Ownward")
        #expect(avatarText(item("pr:x#1", "needs-you", kind: "pr")) == "PR")
        #expect(avatarText(item("t", "done")) == "A")
        #expect(avatarText(item("t", "done", roleName: "架构负责人")) == "架")
        #expect(avatarText(item("t", "done", roleName: "", project: "proj")) == "P")
    }

    @Test func 点行去哪() {
        #expect(workTarget(item("t", "done")) == .session(id: "t", threadIndex: nil))
        #expect(workTarget(item("t#2", "done", kind: "thread", links: links("t", thread: 2))) == .session(id: "t", threadIndex: 2))
        #expect(workTarget(item("as:1", "needs-you", kind: "ask", links: links(""))) == .assistant)
        #expect(workTarget(item("pr:o/r#1", "needs-you", kind: "pr", links: links("", url: "https://github.com/o/r/pull/1"))) == .url("https://github.com/o/r/pull/1"))
        #expect(workTarget(item("pr:o/r#2", "needs-you", kind: "pr", links: links("", prUrl: "https://github.com/o/r/pull/2"))) == .url("https://github.com/o/r/pull/2"))
        #expect(workTarget(item("pr:o/r#3", "needs-you", kind: "pr", links: links("", url: "javascript:alert(1)"))) == WorkTarget.none)
        #expect(workTarget(item("t", "done", links: links(""))) == .session(id: "t", threadIndex: nil))
    }

    @Test func 时间与web同口径_48小时外按daemon时区() {
        let now: Int64 = 1_800_000_000_000
        let cases: [(Int64, String)] = [(0, "0s 前"), (5, "5s 前"), (89, "89s 前"), (90, "2m 前"), (149, "2m 前"), (5399, "90m 前"), (5400, "2h 前"),
                                        (172_799, "48h 前"), (172_800, "2d 前"), (200_000, "2d 前")]
        for (s, want) in cases { #expect(ageText(ms: now - s * 1000, now: now) == want, "\(s)s") }
        #expect(ageText(ms: now + 5000, now: now) == "0s 前")
        #expect(ageText(ms: 0, now: now) == "")
        // 2026-11-03T16:30:00Z：上海 11/04 00:30，UTC 11/03 16:30
        let ms: Int64 = 1_793_723_400_000
        let later = ms + 3 * 86_400_000
        #expect(workTimeLabel(ms: ms, now: later, timezone: "Asia/Shanghai") == "11/04 00:30")
        #expect(workTimeLabel(ms: ms, now: later, timezone: "UTC") == "11/03 16:30")
        #expect(workTimeLabel(ms: later - 3_600_000, now: later, timezone: "Asia/Shanghai") == "60m 前")
        #expect(workSubtitle(item("t", "done", lastAt: later - 3 * 3_600_000), now: later, timezone: "UTC") == "api-gateway Owner · 3h 前")
    }

    @Test func 线程定位() {
        func m(_ role: String, _ text: String, _ name: String? = nil) -> DevMsg { DevMsg(role: role, text: text, name: name, ts: "", images: nil) }
        let msgs = [m("user", "第一问"), m("assistant", "a"), m("tool", "1", "Read"), m("tool", "2", "Read"), m("tool", "3", "Read"),
                    m("user", "第二问"), m("assistant", "b")]
        let feed = foldToolRuns(msgs).map { $0.shifted(by: 10) }
        #expect(threadFeedIndex(feed, ord: 10).map { feed[$0].index } == 10)
        #expect(threadFeedIndex(feed, ord: 15).map { feed[$0].index } == 15)
        #expect(threadFeedIndex(feed, ord: 13).map { feed[$0].index } == 12)   // 落在工具组里：取组的起点
        #expect(threadFeedIndex(feed, ord: 3) == nil)
    }

    @Test func 真实形状能解() throws {
        let json = #"""
        {"items":[{"id":"20261104-6jsh#2","kind":"thread","title":"空号那条有没有覆盖 400 开头的号码？","who":{"roleName":"api-gateway Owner","project":"api-gateway","color":"#5b8def"},
         "pending":0,"nodes":[{"label":"判断","state":"done"},{"label":"办理","state":"done"}],"conclusion":"覆盖了","lastAt":1793791850281,"startedAt":"2026-11-04T11:28:50.281Z",
         "links":{"sessionId":"20261104-6jsh","threadIndex":2},"column":"done","reason":"","acts":["seen"],"seen":false,"fresh":true}],
         "columns":{"needs-you":5,"running":2,"done":5},"generatedAt":"2026-11-04T11:51:37.793Z"}
        """#
        let p = try JSONDecoder().decode(WorkItemsPayload.self, from: Data(json.utf8))
        #expect(p.columns?.needsYou == 5)
        #expect(p.items.count == 1)
        #expect(workTarget(p.items[0]) == .session(id: "20261104-6jsh", threadIndex: 2))
    }

    @Test func V4合一事项页_需要你跨来源置顶_零空桶_搜索并入更早会话() {
        let autoBlocked = item("auto-1", "needs-you", reason: "待批准", pending: 1, automated: true)
        let autoDone = item("auto-2", "done", conclusion: "巡检正常", automated: true)
        let humanDone = item("human-1", "done", conclusion: "改好了")
        let hand = v4WorkSections([autoBlocked, autoDone, humanDone], pendingSessionIds: ["auto-1"], source: .hand)
        #expect(hand.map(\.key) == ["needs-you", "done"])
        #expect(hand[0].items.map(\.id) == ["auto-1"])
        #expect(hand[1].items.map(\.id) == ["human-1"])
        #expect(needsYouBadgeCount([autoBlocked, item("auto-1#2", "needs-you", links: links("auto-1", thread: 2), automated: true)], pendingSessionIds: ["auto-1"]) == 1)

        #expect(v4WorkSections([autoDone], source: .hand).isEmpty)
        #expect(v4WorkSections([autoDone], source: .auto).map(\.key) == ["done"])

        let seenOld = item("t1", "done", seen: true)
        #expect(v4WorkSections([seenOld], source: .hand)[0].items.isEmpty)
        #expect(v4WorkSections([seenOld], source: .hand)[0].seen.map(\.id) == ["t1"])
        let progressed = item("t1", "done", seen: false, conclusion: "新进展")
        #expect(v4WorkSections([progressed], source: .hand)[0].items.map(\.id) == ["t1"])

        let thread = item("s1#2", "done", kind: "thread", title: "定位登录超时", links: links("s1", thread: 2))
        let recent = [
            RecentSession(id: "s1", project: "erp", title: "定位登录超时", mode: "claude", status: "done", startedAt: "", lastAt: 900, msgs: 4, userMsgs: 2, last: "好", backend: nil, providerId: nil, roleName: nil, automated: false),
            RecentSession(id: "older-human", project: "erp", title: "上周重构登录页", mode: "codex", status: "done", startedAt: "", lastAt: 500, msgs: 6, userMsgs: 2, last: "完成", backend: nil, providerId: nil, roleName: nil, automated: false),
            RecentSession(id: "older-auto", project: "erp", title: "定时登录巡检", mode: "codex", status: "done", startedAt: "", lastAt: 400, msgs: 2, userMsgs: 1, last: "正常", backend: nil, providerId: nil, roleName: nil, automated: true),
        ]
        let hits = v4WorkSections([thread], recent: recent, source: .hand, query: "登录").flatMap { $0.items + $0.seen }.map(\.id)
        #expect(hits == ["s1#2", "older-human"])

        var r1Old = item("a1", "done", title: "[定时] 每日记忆整理", lastAt: 1000, automated: true)
        r1Old.who.roleId = "mem-work"
        var r1New = item("a2", "done", title: "[定时] 每日记忆整理", lastAt: 2000, automated: true)
        r1New.who.roleId = "mem-work"
        var r2 = item("a3", "done", title: "[定时] 每日记忆整理", lastAt: 1500, automated: true)
        r2.who.roleId = "mem-priv"
        let blocked = item("a4", "needs-you", title: "[定时] 异常告警", lastAt: 3000, automated: true)
        let reports = routineReports([r1Old, r1New, r2, blocked])
        #expect(reports.map { "\($0.item.id):\($0.count)" } == ["a2:2", "a3:1"])
    }

    @Test func V4合一事项页协作子任务挂载与详情条摘要_共享表() throws {
        let cDone = WorkCollaboration(rootTaskId: "p-done-unread", total: 2, running: 0, needsAttention: 0, reported: 1)
        var pDoneUnread = item("p-done-unread", "done", seen: false, lastAt: 9000)
        var subDoneUnread = item("c-done-unread", "done", seen: false, roleName: "public Owner", project: "public", lastAt: 8500)
        pDoneUnread.collaboration = cDone; subDoneUnread.collaboration = cDone

        let cRun = WorkCollaboration(rootTaskId: "p-run", total: 3, running: 1, needsAttention: 0, reported: 2)
        var pRun = item("p-run", "running", lastAt: 8000)
        var subRunUnread = item("c-run-unread", "done", seen: false, lastAt: 7500)
        var subRunSeen = item("c-run-seen", "done", seen: true, lastAt: 7000)
        pRun.collaboration = cRun; subRunUnread.collaboration = cRun; subRunSeen.collaboration = cRun

        let cOrphan = WorkCollaboration(rootTaskId: "p-seen", total: 2, running: 0, needsAttention: 0, reported: 1)
        var pSeen = item("p-seen", "done", seen: true, lastAt: 5000)
        var subStillUnread = item("c-still-unread", "done", seen: false, lastAt: 5500)
        pSeen.collaboration = cOrphan; subStillUnread.collaboration = cOrphan

        let cHist = WorkCollaboration(rootTaskId: "p-hist", total: 2, running: 0, needsAttention: 0, reported: 1)
        var pHist = item("p-hist", "done", seen: true, lastAt: 4000)
        var subHist = item("c-hist", "done", seen: true, lastAt: 3500)
        pHist.collaboration = cHist; subHist.collaboration = cHist

        let cWait = WorkCollaboration(rootTaskId: "p-wait", total: 2, running: 0, needsAttention: 2, reported: 0)
        var pWait = item("p-wait", "needs-you", reason: "待批准", pending: 1, lastAt: 9500)
        var subWait = item("c-wait", "needs-you", reason: "待批准", pending: 1, lastAt: 9400)
        pWait.collaboration = cWait; subWait.collaboration = cWait

        let sections = v4WorkSections(
            [pDoneUnread, subDoneUnread, pRun, subRunUnread, subRunSeen, pSeen, subStillUnread, pHist, subHist, pWait, subWait],
            source: .hand
        )

        let needs = try #require(sections.first { $0.key == "needs-you" })
        #expect(needs.items.map(\.id) == ["p-wait"])
        #expect(needs.childrenByRoot["p-wait"]?.map(\.id) == ["c-wait"])

        let running = try #require(sections.first { $0.key == "running" })
        #expect(running.items.map(\.id) == ["p-run"])
        #expect(running.childrenByRoot["p-run"]?.map(\.id) == ["c-run-unread", "c-run-seen"])
        #expect(hasActiveSubtask(running.childrenByRoot["p-run"] ?? []))
        #expect(unseenDone(running).isEmpty)

        let done = try #require(sections.first { $0.key == "done" })
        #expect(done.items.map(\.id) == ["p-done-unread", "c-still-unread"])
        #expect(done.childrenByRoot["p-done-unread"]?.map(\.id) == ["c-done-unread"])
        #expect(done.seen.map(\.id) == ["p-seen", "p-hist"])
        #expect(done.childrenByRoot["p-seen"] == nil)
        #expect(done.childrenByRoot["p-hist"]?.map(\.id) == ["c-hist"])
        #expect(hasActiveSubtask(done.childrenByRoot["p-done-unread"] ?? []))
        #expect(!hasActiveSubtask(done.childrenByRoot["p-hist"] ?? []))
        #expect(hasActiveSubtask(done.childrenByRoot["p-hist"] ?? [], selectedId: "c-hist"))
        #expect(unseenDone(done) == ["p-done-unread", "c-still-unread", "c-done-unread"])

        let filtered = v4WorkSections([pDoneUnread, subDoneUnread], source: .hand, role: "public Owner")
        #expect(filtered.flatMap(\.items).map(\.id) == ["c-done-unread"])
        #expect(filtered.first?.childrenByRoot.isEmpty == true)

        let view = CollaborationView(
            rootTaskId: "root",
            nodes: [
                CollaborationNode(id: "root", taskId: "root", parentTaskId: nil, depth: 0, title: "调研多角色协作方案", roleName: "ownward Owner", purpose: "work", state: "ended", summary: "", prUrl: ""),
                CollaborationNode(id: "sub-1", taskId: "sub-1", parentTaskId: "root", depth: 1, title: "设计运行洞察看板方案", roleName: "public Owner", purpose: "research", state: "reported", summary: "", prUrl: ""),
            ],
            truncated: false,
            lastAt: 1000,
            running: 0,
            needsAttention: 0,
            reported: 1
        )
        #expect(collabSummaryText(view) == "1 项已回报")
        #expect(collabQuickNodes(view, selectedTaskId: "root").compactMap(\.taskId) == ["sub-1"])
        #expect(collabQuickNodes(view, selectedTaskId: "sub-1").compactMap(\.taskId) == ["root"])
        #expect(isSafeGithubPrUrl("https://github.com/whtis/ownward/pull/1"))
        #expect(!isSafeGithubPrUrl("javascript:alert(1)"))
    }

    @Test func 顶部置顶区去重与快照兜底_需要你两级排序_协作父子去双占_徽标去重与快捷忽略() throws {
        let pinNeed = item("pin-need", "needs-you", reason: "待批准", pending: 1, lastAt: 9000)
        let waitOld = item("wait-old", "needs-you", reason: "待批准", pending: 1, lastAt: 4000)
        let failNew = item("fail-new", "needs-you", reason: "失败", lastAt: 9500, failed: true)
        let prRed = item("pr:o/r#8", "needs-you", kind: "pr", reason: "我的 PR：CI 没过", lastAt: 9800)

        let collab = WorkCollaboration(rootTaskId: "p-del", total: 2, running: 0, needsAttention: 1, reported: 0, ownColumn: "done", ownFailed: false)
        var pDel = item("p-del", "needs-you", reason: "协作有 1 项需关注", pending: 0, seen: false, lastAt: 7000)
        var cDel = item("c-del", "needs-you", reason: "待批准", pending: 1, lastAt: 6000)
        pDel.collaboration = collab; cDel.collaboration = collab

        let pins = [
            PinnedSession(kind: "task", ref: "pin-need", project: nil, title: "置顶审批", cwd: nil, pinnedAt: 200),
            PinnedSession(kind: "task", ref: "old-pin", project: "internal", title: "3天前置顶", cwd: nil, pinnedAt: 100),
        ]
        let all = [pinNeed, waitOld, failNew, prRed, pDel, cDel]
        let sections = v4WorkSections(all, source: .hand, pinned: pins)

        #expect(sections.map(\.key) == ["pinned", "needs-you"])
        #expect(sections[0].items.map(\.id) == ["pin-need", "old-pin"])
        #expect(sections[1].items.map(\.id) == ["wait-old", "p-del", "fail-new"])
        #expect(sections[1].childrenByRoot["p-del"]?.map(\.id) == ["c-del"])

        #expect(needsYouBadgeCount(all) == 4)
        #expect(quietPrItems(all).map(\.id) == ["pr:o/r#8"])
        #expect(canQuickDismiss(failNew))
        #expect(canQuickDismiss(prRed))
        #expect(!canQuickDismiss(waitOld))
        #expect(canArchiveMobileItem(failNew))
        #expect(!canArchiveMobileItem(waitOld))
        #expect(!canArchiveMobileItem(prRed))
        #expect(mobileArchiveTargetId(item("t#2", "done", kind: "thread", links: links("t", thread: 2))) == "t")
        #expect(mobileArchiveTargetId(item("as:u1", "done", kind: "ask", links: links(""))) == "as:u1")
    }

    @Test func 四态未读层级_置顶父子折叠聚合_未读筛选_安全全部已读与手动未读_共享表() throws {
        let running = item("run-1", "running", lastAt: 9900)
        let askReply = item("as:q1", "needs-you", kind: "ask", reason: "等你回答", lastAt: 9800)
        let waitConfirm = item("w-1", "needs-you", reason: "待批准", pending: 1, lastAt: 9700)
        let waitDeliver = item("w-deliv", "needs-you", reason: "可交付放行", pending: 1, lastAt: 9680)
        let waitDecide = item("w-decide", "needs-you", reason: "待你拍板方案", lastAt: 9660)
        let failed = item("f-1", "done", reason: "失败", lastAt: 9600, failed: true, aged: "failure")
        let unreadCounted = item("u-1", "done", seen: false, lastAt: 9500, unreadCount: 3)
        let manual = item("u-2", "done", seen: false, lastAt: 9400, manualUnread: true)
        let readDone = item("r-1", "done", seen: true, lastAt: 9300)
        let autoUnread = item("a-1", "done", seen: false, lastAt: 9200, automated: true)

        #expect(mobileRowSignal(running) == MobileRowSignal(kind: .running))
        #expect(mobileRowSignal(askReply) == MobileRowSignal(kind: .action, actionTag: .reply))
        #expect(mobileRowSignal(waitConfirm) == MobileRowSignal(kind: .action, actionTag: .confirm))
        #expect(mobileRowSignal(waitDeliver) == MobileRowSignal(kind: .action, actionTag: .deliver))
        #expect(mobileRowSignal(waitDecide) == MobileRowSignal(kind: .action, actionTag: .decide))
        #expect(mobileRowSignal(failed) == MobileRowSignal(kind: .action, actionTag: .error))
        #expect(mobileRowSignal(unreadCounted) == MobileRowSignal(kind: .unread, unreadCount: 3))
        #expect(mobileRowSignal(manual) == MobileRowSignal(kind: .unread, manualUnread: true))
        #expect(mobileRowSignal(readDone) == MobileRowSignal(kind: .read))
        #expect(itemStatus(readDone) == ItemStatus(tone: "done", text: ""))
        #expect(workRowAccessibilityLabel(unreadCounted, signal: mobileRowSignal(unreadCounted)) == "标题 u-1 · api-gateway Owner · 3 条未读")

        // 折叠态子任务 action 优先于父行 running
        let runningParentSig = MobileRowSignal(kind: .running)
        let childActionAgg = MobileSubtasksAggregate(kind: "action", actionCount: 1, actionTag: .confirm, unreadCount: 0, unreadItemCount: 0, runningCount: 0)
        #expect(effectiveMobileParentSignal(runningParentSig, childrenAgg: childActionAgg, subExpanded: false) == MobileRowSignal(kind: .action, actionTag: .confirm))
        #expect(effectiveMobileParentSignal(runningParentSig, childrenAgg: childActionAgg, subExpanded: true) == MobileRowSignal(kind: .running))

        #expect(canAutoMarkSeen(unreadCounted))
        #expect(canAutoMarkSeen(manual))
        #expect(!canAutoMarkSeen(waitConfirm))
        #expect(!canAutoMarkSeen(failed))
        #expect(canMarkUnread(readDone))
        #expect(!canMarkUnread(unreadCounted))
        #expect(!canMarkUnread(failed))

        let pinCollab = WorkCollaboration(rootTaskId: "pin-root", total: 4, running: 0, needsAttention: 1, reported: 2, ownColumn: "done", ownFailed: false, ownSeen: true)
        var pinRoot = item("pin-root", "needs-you", reason: "协作有 1 项需关注", pending: 0, seen: false, lastAt: 9100)
        var pinChildWait = item("pin-c-wait", "needs-you", reason: "待批准", pending: 1, lastAt: 9050)
        var pinChildUnread = item("pin-c-u", "done", seen: false, lastAt: 9040, unreadCount: 2)
        var pinChildRead = item("pin-c-r", "done", seen: true, lastAt: 9030)
        pinRoot.collaboration = pinCollab
        pinChildWait.collaboration = pinCollab
        pinChildUnread.collaboration = pinCollab
        pinChildRead.collaboration = pinCollab

        let pins = [
            PinnedSession(kind: "task", ref: "pin-root", project: nil, title: "置顶协作", cwd: nil, pinnedAt: 500),
            PinnedSession(kind: "task", ref: "old-read-pin", project: nil, title: "旧置顶", cwd: nil, pinnedAt: 100),
        ]
        let pool = [running, askReply, waitConfirm, failed, unreadCounted, manual, readDone, autoUnread, pinRoot, pinChildWait, pinChildUnread, pinChildRead]

        let ownPinSig = mobileRowSignal(pinRoot, delegatedParents: ["pin-root"], hasVisibleChildren: true)
        #expect(ownPinSig == MobileRowSignal(kind: .read))
        let aggWithWait = aggregateMobileSubtasksSignal([pinChildWait, pinChildUnread, pinChildRead])
        #expect(aggWithWait == MobileSubtasksAggregate(kind: "action", actionCount: 1, actionTag: .confirm, unreadCount: 2, unreadItemCount: 1, runningCount: 0))
        #expect(effectiveMobileParentSignal(ownPinSig, childrenAgg: aggWithWait, subExpanded: false) == MobileRowSignal(kind: .action, actionTag: .confirm))
        #expect(effectiveMobileParentSignal(ownPinSig, childrenAgg: aggWithWait, subExpanded: true) == MobileRowSignal(kind: .read))
        let aggOnlyUnread = aggregateMobileSubtasksSignal([pinChildUnread, pinChildRead])
        #expect(effectiveMobileParentSignal(ownPinSig, childrenAgg: aggOnlyUnread, subExpanded: false) == MobileRowSignal(kind: .unread, unreadCount: 2))

        // 正交计数：待处理 4（as:q1 / w-1 / f-1 / pin-c-wait），手头普通未读 3（u-1 / u-2 / pin-c-u），全来源普通未读 4（+a-1）
        #expect(countMobilePendingAttention(pool) == 4)
        #expect(countMobilePlainUnread(pool, source: .hand) == 3)
        #expect(countMobilePlainUnread(pool, source: .all) == 4)
        #expect(countMobileUnreadAttention(pool, source: .hand) == 7)
        #expect(countMobileUnreadAttention(pool, source: .all) == 8)
        #expect(mobilePlainUnreadIds(pool, source: .hand) == ["u-1", "u-2", "pin-c-u"])

        let pendingSections = v4WorkSections(pool, source: .hand, pinned: pins, attentionFilter: .pending)
        #expect(pendingSections.map(\.key) == ["pinned", "needs-you", "done"])
        #expect(pendingSections[0].items.map(\.id) == ["pin-root"])
        #expect(pendingSections[0].childrenByRoot["pin-root"]?.map(\.id) == ["pin-c-wait"])
        #expect(pendingSections[1].items.map(\.id) == ["w-1", "as:q1"])
        #expect(pendingSections[2].items.map(\.id) == ["f-1"])

        let unreadSections = v4WorkSections(pool, source: .hand, pinned: pins, attentionFilter: .unread)
        #expect(unreadSections.map(\.key) == ["pinned", "done"])
        #expect(unreadSections[0].items.map(\.id) == ["pin-root"])
        #expect(unreadSections[0].childrenByRoot["pin-root"]?.map(\.id) == ["pin-c-u"])
        #expect(unreadSections[1].items.map(\.id) == ["u-1", "u-2"])
        #expect(unreadSections[1].seen.isEmpty)
    }
}
