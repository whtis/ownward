package ai.ownward.app.ui

import ai.ownward.app.data.AppJson
import ai.ownward.app.data.CollaborationNode
import ai.ownward.app.data.CollaborationView
import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.WorkCollaboration
import ai.ownward.app.data.WorkItem
import ai.ownward.app.data.WorkItemsPayload
import ai.ownward.app.data.WorkLinks
import ai.ownward.app.data.WorkNode
import ai.ownward.app.data.WorkWho
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

// 共享预期表：与 web/src/work/list-model.test.ts（分组 / 一句状态 / 角色色）和 web/src/time.ts 的 ageText 一一对应，
// iOS 那份在 ios/OwnwardTests/WorkModelTests.swift（SELF.md 规则 12）。判列本身是服务端的（src/work-items.test.ts），移动端不重判。
private fun item(id: String, column: String, kind: String = "task", reason: String = "", pending: Int = 0, seen: Boolean = false,
                 who: WorkWho = WorkWho(roleName = "api-gateway Owner", project = "api-gateway"), title: String = "标题 $id",
                 nodes: List<WorkNode> = emptyList(), conclusion: String = "", links: WorkLinks = WorkLinks(sessionId = id), lastAt: Long = 1000,
                 failed: Boolean = false, aged: String? = null, automated: Boolean = false, manualUnread: Boolean = false, unreadCount: Int? = null) =
    WorkItem(id = id, kind = kind, title = title, who = who, column = column, reason = reason, pending = pending, nodes = nodes,
        conclusion = conclusion, lastAt = lastAt, links = links, seen = seen, failed = failed, aged = aged, automated = automated,
        manualUnread = manualUnread, unreadCount = unreadCount)

class WorkModelTest {
    @Test fun `协作聚合只显示父事项，筛选只命中子事项时保留子事项`() {
        val collaboration = ai.ownward.app.data.WorkCollaboration("parent", total = 2, running = 1)
        val parent = item("parent", "running").copy(collaboration = collaboration)
        val child = item("child", "running").copy(collaboration = collaboration)
        assertEquals(listOf("parent"), groupWorkItems(listOf(parent, child)).flatMap { it.items + it.seen }.map { it.id })
        assertEquals(listOf("child"), groupWorkItems(listOf(parent, child), query = "child").flatMap { it.items + it.seen }.map { it.id })
        assertEquals(listOf("child"), groupWorkItems(listOf(child)).flatMap { it.items + it.seen }.map { it.id })
    }
    private val items = listOf(
        item("a", "needs-you", reason = "待批准", pending = 1), item("b", "running"), item("c", "done"), item("d", "done", seen = true),
        item("e", "needs-you", seen = true, reason = "失败"),
        item("f", "done", who = WorkWho(roleName = "docflow Owner", project = "docflow"), title = "岗位文档的检查"),
    )

    // W8 评审 H1 / H2 / M4：服务端给 failed / aged，三端只认字段（web list-model.test.ts「需要你的老化」、iOS WorkModelTests 同一张表）
    @Test fun `降下来的失败与旧 PR：只认 failed 和 aged 字段`() {
        val old = item("f", "done", reason = "失败", failed = true, aged = "failure")
        val ask = item("as:1", "done", kind = "ask", reason = "没办成", failed = true, aged = "failure")
        assertEquals("bad", itemStatus(old).tone)
        assertEquals(ItemStatus("bad", "没办成"), itemStatus(ask))
        assertEquals("bad", itemStatus(item("n", "needs-you", kind = "ask", reason = "出错了", failed = true)).tone)
        assertEquals("done", itemStatus(item("c", "done", reason = "失败")).tone)   // 没有字段就不猜
        val stale = item("pr:o/r#2", "done", kind = "pr", reason = "我的 PR：有冲突", aged = "pr")
        val gone = item("pr:o/r#4", "done", kind = "pr", reason = "我的 PR：CI 没过", seen = true)
        val g = groupWorkItems(listOf(old, ask, item("c", "done"), stale, gone))
        assertEquals(listOf("needs-you", "running", "done", "pr"), g.map { it.key })
        assertEquals(listOf("f", "as:1", "c"), g[2].items.map { it.id })
        assertEquals(listOf("pr:o/r#4"), g[2].seen.map { it.id })
        assertEquals(listOf("pr:o/r#2"), g[3].items.map { it.id })
        assertEquals(listOf("c"), unseenDone(g[2]))   // 失败不被「全部看过」一键清掉
        assertEquals(listOf("needs-you", "running", "done"), groupWorkItems(listOf(old)).map { it.key })   // 没有旧 PR 不画空的 PR 组
    }

    @Test fun `三组竖排；每件事恰好出现一次（没看过的在组里，看过的收进组尾）`() {
        val g = groupWorkItems(items)
        assertEquals(listOf("needs-you", "running", "done"), g.map { it.key })
        assertEquals(listOf("等你", "在跑", "有结论"), g.map { it.label })
        assertEquals(items.map { it.id }.sorted(), g.flatMap { it.items + it.seen }.map { it.id }.sorted())
        assertEquals(listOf("a"), g[0].items.map { it.id })
        assertEquals(listOf("e"), g[0].seen.map { it.id })
        assertEquals(listOf("c", "f"), g[2].items.map { it.id })
        assertEquals(listOf("c", "f"), unseenDone(g[2]))
    }

    @Test fun `搜索命中标题 角色 项目（大小写不敏感、空格分词都要中）；角色筛选`() {
        assertEquals(listOf("f"), groupWorkItems(items, "DOCFLOW")[2].items.map { it.id })
        assertEquals(listOf("f"), groupWorkItems(items, "岗位 检查")[2].items.map { it.id })
        assertTrue(groupWorkItems(items, "岗位 不存在").all { it.items.isEmpty() })
        assertEquals(listOf("f"), groupWorkItems(items, role = "docflow Owner").flatMap { it.items }.map { it.id })
        assertTrue(matchesQuery(item("x", "done"), "  "))
    }

    @Test fun `itemStatus：等你说为什么、在跑说到哪、有结论给结论`() {
        assertEquals(ItemStatus("wait", "待批准", 3), itemStatus(item("a", "needs-you", reason = "待批准", pending = 3)))
        assertEquals("bad", itemStatus(item("a", "needs-you", reason = "失败")).tone)
        assertEquals("实现 · opus", itemStatus(item("a", "running", nodes = listOf(WorkNode(label = "判断", state = "done"), WorkNode(label = "实现", state = "running", model = "opus"), WorkNode(label = "自测", state = "pending")))).text)
        assertEquals("在办", itemStatus(item("a", "running")).text)
        assertEquals(ItemStatus("done", "改好了"), itemStatus(item("a", "done", conclusion = "改好了")))
        assertEquals(ItemStatus("wait", "等你处理"), itemStatus(item("a", "needs-you")))
    }

    @Test fun `roleColor：与 web 的兜底哈希一致（按 code point，含中文和 emoji）`() {
        // 期望值是用 bun 跑 web/src/work/list-model.ts roleColor 得到的
        assertEquals("#8B6BC2", roleColor("api-gateway Owner"))
        assertEquals("#B5557A", roleColor("proj"))
        assertEquals("#B5557A", roleColor("ownward Owner"))
        assertEquals("#3F8E9B", roleColor("架构负责人"))
        assertEquals("#7A6FBF", roleColor("🙂x"))
        assertEquals("#6B8E3F", roleColor("", ""))
        assertEquals("#5B74C9", roleColor("docflow Owner"))
        assertEquals(roleColor("api-gateway"), roleColor("", "api-gateway"))
        // 角色表配过颜色的优先；格式不对的不认
        assertEquals("#5b8def", itemColor(item("x", "done", who = WorkWho(roleName = "a", color = "#5b8def"))))
        assertEquals(roleColor("a"), itemColor(item("x", "done", who = WorkWho(roleName = "a", color = "red"))))
    }

    @Test fun `头像字与谁在办：主助手 O、PR 卡 PR、其余取第一个字`() {
        assertEquals("O", avatarText(item("as:1", "needs-you", kind = "ask")))
        assertEquals("Ownward", whoName(item("as:1", "needs-you", kind = "ask")))
        assertEquals("PR", avatarText(item("pr:x#1", "needs-you", kind = "pr")))
        assertEquals("A", avatarText(item("t", "done")))
        assertEquals("架", avatarText(item("t", "done", who = WorkWho(roleName = "架构负责人"))))
        assertEquals("P", avatarText(item("t", "done", who = WorkWho(roleName = "", project = "proj"))))
    }

    // ask_user 卡没答、之后也没再说话：服务端判进「等你」、reason=等你回答（src/work-items.ts askWaiting），移动端照字段画、点进主助手那一块
    @Test fun `ask_user 卡等你回答：按 column 进等你组，一句状态就是 reason`() {
        val it = item("as:u7", "needs-you", kind = "ask", reason = "等你回答", links = WorkLinks(""))
        assertEquals(ItemStatus("wait", "等你回答"), itemStatus(it))
        assertEquals(listOf("as:u7"), groupWorkItems(listOf(it)).first { g -> g.key == "needs-you" }.items.map { x -> x.id })
        assertEquals(WorkTarget.Assistant, workTarget(it))
        assertEquals("u7", askKeyOf(it.id))
    }

    @Test fun `点行去哪：任务 线程进会话（线程带第几问），ask 主助手，PR 外链`() {
        assertEquals(WorkTarget.Session("t"), workTarget(item("t", "done")))
        assertEquals(WorkTarget.Session("t", 2), workTarget(item("t#2", "done", kind = "thread", links = WorkLinks("t", threadIndex = 2))))
        assertEquals(WorkTarget.Assistant, workTarget(item("as:1", "needs-you", kind = "ask", links = WorkLinks(""))))
        assertEquals(WorkTarget.Url("https://github.com/o/r/pull/1"), workTarget(item("pr:o/r#1", "needs-you", kind = "pr", links = WorkLinks("", url = "https://github.com/o/r/pull/1"))))
        assertEquals(WorkTarget.Url("https://github.com/o/r/pull/2"), workTarget(item("pr:o/r#2", "needs-you", kind = "pr", links = WorkLinks("", prUrl = "https://github.com/o/r/pull/2"))))
        assertEquals(WorkTarget.None, workTarget(item("pr:o/r#3", "needs-you", kind = "pr", links = WorkLinks("", url = "javascript:alert(1)"))))
        assertEquals(WorkTarget.Session("t"), workTarget(item("t", "done", links = WorkLinks(""))))
    }

    @Test fun `ageText 与 web 同口径；48 小时外按 daemon 时区写日期`() {
        val now = 1_800_000_000_000L
        val cases = listOf(0 to "0s 前", 5 to "5s 前", 89 to "89s 前", 90 to "2m 前", 149 to "2m 前", 5399 to "90m 前", 5400 to "2h 前",
            172799 to "48h 前", 172800 to "2d 前", 200000 to "2d 前")
        cases.forEach { (s, want) -> assertEquals("${s}s", want, ageText(now - s * 1000L, now)) }
        assertEquals("0s 前", ageText(now + 5000, now))
        assertEquals("", ageText(0, now))
        // 2026-11-03T16:30:00Z：上海 11/04 00:30，UTC 11/03 16:30
        val ms = 1793723400000L
        val later = ms + 3 * 86_400_000L
        assertEquals("11/04 00:30", workTimeLabel(ms, later, "Asia/Shanghai"))
        assertEquals("11/03 16:30", workTimeLabel(ms, later, "UTC"))
        assertEquals("60m 前", workTimeLabel(later - 3_600_000L, later, "Asia/Shanghai"))
        assertEquals("api-gateway Owner · 3h 前", workSubtitle(item("t", "done", lastAt = later - 3 * 3_600_000L), later, "UTC"))
    }

    @Test fun `线程定位：落在这一问那一行；工具组折起来也找得到起点`() {
        val msgs = listOf(DevMsg("user", "第一问"), DevMsg("assistant", "a"), DevMsg("tool", "1", "Read"), DevMsg("tool", "2", "Read"), DevMsg("tool", "3", "Read"),
            DevMsg("user", "第二问"), DevMsg("assistant", "b"))
        val feed = foldToolRuns(msgs).map { it.shifted(10) }
        assertEquals(10, feed[threadFeedIndex(feed, 10)].index)
        assertEquals(15, feed[threadFeedIndex(feed, 15)].index)
        assertEquals(12, feed[threadFeedIndex(feed, 13)].index)   // 落在工具组里：取组的起点
        assertEquals(-1, threadFeedIndex(feed, 3))
    }

    @Test fun `GET api work items 的真实形状能解（对着 dev-next seed 抓的）`() {
        val json = """{"items":[{"id":"20261104-6jsh#2","kind":"thread","title":"空号那条有没有覆盖 400 开头的号码？","who":{"roleName":"api-gateway Owner","project":"api-gateway","color":"#5b8def"},
            "pending":0,"nodes":[{"label":"判断","state":"done"},{"label":"办理","state":"done"}],"conclusion":"覆盖了","lastAt":1793791850281,"startedAt":"2026-11-04T11:28:50.281Z",
            "links":{"sessionId":"20261104-6jsh","threadIndex":2},"column":"done","reason":"","acts":["seen"],"seen":false,"fresh":true}],
            "columns":{"needs-you":5,"running":2,"done":5},"generatedAt":"2026-11-04T11:51:37.793Z"}"""
        val p = AppJson.decodeFromString<WorkItemsPayload>(json)
        assertEquals(5, p.columns.needsYou)
        assertEquals(WorkTarget.Session("20261104-6jsh", 2), workTarget(p.items.single()))
    }

    @Test fun `V4 合一事项页：需要你跨来源置顶、零空桶、搜索并入更早会话`() {
        val autoBlocked = item("auto-1", "needs-you", reason = "待批准", pending = 1, automated = true)
        val autoDone = item("auto-2", "done", conclusion = "巡检正常", automated = true)
        val humanDone = item("human-1", "done", conclusion = "改好了")
        val hand = v4WorkSections(listOf(autoBlocked, autoDone, humanDone), pendingSessionIds = listOf("auto-1"), source = WorkSourceFilter.HAND)
        assertEquals(listOf("needs-you", "done"), hand.map { it.key })
        assertEquals(listOf("auto-1"), hand[0].items.map { it.id })
        assertEquals(listOf("human-1"), hand[1].items.map { it.id })
        assertEquals(1, needsYouBadgeCount(listOf(autoBlocked, item("auto-1#2", "needs-you", links = WorkLinks(sessionId = "auto-1", threadIndex = 2), automated = true)), listOf("auto-1")))

        assertTrue(v4WorkSections(listOf(autoDone), source = WorkSourceFilter.HAND).isEmpty())
        assertEquals(listOf("done"), v4WorkSections(listOf(autoDone), source = WorkSourceFilter.AUTO).map { it.key })

        val seenOld = item("t1", "done", seen = true)
        assertTrue(v4WorkSections(listOf(seenOld), source = WorkSourceFilter.HAND)[0].items.isEmpty())
        assertEquals(listOf("t1"), v4WorkSections(listOf(seenOld), source = WorkSourceFilter.HAND)[0].seen.map { it.id })
        val progressed = item("t1", "done", seen = false, conclusion = "新进展")
        assertEquals(listOf("t1"), v4WorkSections(listOf(progressed), source = WorkSourceFilter.HAND)[0].items.map { it.id })

        val thread = item("s1#2", "done", kind = "thread", title = "定位登录超时", links = WorkLinks(sessionId = "s1", threadIndex = 2))
        val recent = listOf(
            ai.ownward.app.data.RecentSession(id = "s1", project = "erp", title = "定位登录超时", mode = "claude", status = "done", lastAt = 900, msgs = 4, userMsgs = 2, last = "好"),
            ai.ownward.app.data.RecentSession(id = "older-human", project = "erp", title = "上周重构登录页", mode = "codex", status = "done", lastAt = 500, msgs = 6, userMsgs = 2, last = "完成"),
            ai.ownward.app.data.RecentSession(id = "older-auto", project = "erp", title = "定时登录巡检", mode = "codex", status = "done", lastAt = 400, msgs = 2, userMsgs = 1, last = "正常", automated = true),
        )
        val hits = v4WorkSections(listOf(thread), recent = recent, source = WorkSourceFilter.HAND, query = "登录").flatMap { it.items + it.seen }.map { it.id }
        assertEquals(listOf("s1#2", "older-human"), hits)
    }

    @Test fun `例行回报按 roleId 与标题归并计数，同名不同角色分开计数`() {
        val r1 = WorkItem("a1", "task", "每日巡检", WorkWho(roleId = "r-ops", roleName = "运维", project = "ops"), "done", "", 0, emptyList(), "全绿", 3000, "", WorkLinks("a1"), seen = false, automated = true)
        val r2 = WorkItem("a2", "task", "每日巡检", WorkWho(roleId = "r-ops", roleName = "运维", project = "ops"), "done", "", 0, emptyList(), "全绿", 2000, "", WorkLinks("a2"), seen = true, automated = true)
        val r3 = WorkItem("a3", "task", "每日巡检", WorkWho(roleId = "r-sec", roleName = "安全", project = "sec"), "done", "", 0, emptyList(), "无异常", 2500, "", WorkLinks("a3"), seen = false, automated = true)
        val blocked = WorkItem("a4", "task", "每日巡检", WorkWho(roleId = "r-ops", roleName = "运维", project = "ops"), "needs-you", "待确认", 1, emptyList(), "", 4000, "", WorkLinks("a4"), seen = false, automated = true)
        val out = routineReports(listOf(r2, r1, r3, blocked))
        assertEquals(2, out.size)
        assertEquals("a1", out[0].item.id)
        assertEquals(2, out[0].count)
        assertEquals("a3", out[1].item.id)
        assertEquals(1, out[1].count)
    }

    @Test fun `V4 合一事项页协作子任务挂载与详情条摘要（SELF md 规则 12 共享表）`() {
        val cDone = WorkCollaboration("p-done-unread", total = 2, reported = 1)
        val pDoneUnread = item("p-done-unread", "done", seen = false, lastAt = 9000).copy(collaboration = cDone)
        val subDoneUnread = item("c-done-unread", "done", seen = false, lastAt = 8500, who = WorkWho(roleName = "public Owner", project = "public")).copy(collaboration = cDone)

        val cRun = WorkCollaboration("p-run", total = 3, running = 1, reported = 2)
        val pRun = item("p-run", "running", lastAt = 8000).copy(collaboration = cRun)
        val subRunUnread = item("c-run-unread", "done", seen = false, lastAt = 7500).copy(collaboration = cRun)
        val subRunSeen = item("c-run-seen", "done", seen = true, lastAt = 7000).copy(collaboration = cRun)

        val cOrphan = WorkCollaboration("p-seen", total = 2, reported = 1)
        val pSeen = item("p-seen", "done", seen = true, lastAt = 5000).copy(collaboration = cOrphan)
        val subStillUnread = item("c-still-unread", "done", seen = false, lastAt = 5500).copy(collaboration = cOrphan)

        val cHist = WorkCollaboration("p-hist", total = 2, reported = 1)
        val pHist = item("p-hist", "done", seen = true, lastAt = 4000).copy(collaboration = cHist)
        val subHist = item("c-hist", "done", seen = true, lastAt = 3500).copy(collaboration = cHist)

        val cWait = WorkCollaboration("p-wait", total = 2, needsAttention = 2)
        val pWait = item("p-wait", "needs-you", pending = 1, reason = "待批准", lastAt = 9500).copy(collaboration = cWait)
        val subWait = item("c-wait", "needs-you", pending = 1, reason = "待批准", lastAt = 9400).copy(collaboration = cWait)

        val sections = v4WorkSections(
            listOf(pDoneUnread, subDoneUnread, pRun, subRunUnread, subRunSeen, pSeen, subStillUnread, pHist, subHist, pWait, subWait),
            source = WorkSourceFilter.HAND,
        )

        val needs = sections.single { it.key == "needs-you" }
        assertEquals(listOf("p-wait"), needs.items.map { it.id })
        assertEquals(listOf("c-wait"), needs.childrenByRoot["p-wait"]?.map { it.id })

        val running = sections.single { it.key == "running" }
        assertEquals(listOf("p-run"), running.items.map { it.id })
        assertEquals(listOf("c-run-unread", "c-run-seen"), running.childrenByRoot["p-run"]?.map { it.id })
        assertTrue(hasActiveSubtask(running.childrenByRoot["p-run"]!!))
        assertEquals(emptyList<String>(), unseenDone(running))

        val done = sections.single { it.key == "done" }
        assertEquals(listOf("p-done-unread", "c-still-unread"), done.items.map { it.id })
        assertEquals(listOf("c-done-unread"), done.childrenByRoot["p-done-unread"]?.map { it.id })
        assertEquals(listOf("p-seen", "p-hist"), done.seen.map { it.id })
        assertEquals(null, done.childrenByRoot["p-seen"])
        assertEquals(listOf("c-hist"), done.childrenByRoot["p-hist"]?.map { it.id })
        assertTrue(hasActiveSubtask(done.childrenByRoot["p-done-unread"]!!))
        assertEquals(false, hasActiveSubtask(done.childrenByRoot["p-hist"]!!))
        assertTrue(hasActiveSubtask(done.childrenByRoot["p-hist"]!!, "c-hist"))
        assertEquals(listOf("p-done-unread", "c-still-unread", "c-done-unread"), unseenDone(done))

        val filtered = v4WorkSections(listOf(pDoneUnread, subDoneUnread), source = WorkSourceFilter.HAND, role = "public Owner")
        assertEquals(listOf("c-done-unread"), filtered.flatMap { it.items }.map { it.id })
        assertTrue(filtered.single().childrenByRoot.isEmpty())

        val view = CollaborationView(
            rootTaskId = "root",
            nodes = listOf(
                CollaborationNode(id = "root", taskId = "root", depth = 0, title = "调研多角色协作方案", roleName = "ownward Owner", purpose = "work", state = "ended"),
                CollaborationNode(id = "sub-1", taskId = "sub-1", parentTaskId = "root", depth = 1, title = "设计运行洞察看板方案", roleName = "public Owner", purpose = "research", state = "reported"),
            ),
            reported = 1,
        )
        assertEquals("1 项已回报", collabSummaryText(view))
        assertEquals(listOf("sub-1"), collabQuickNodes(view, "root").map { it.taskId })
        assertEquals(listOf("root"), collabQuickNodes(view, "sub-1").map { it.taskId })
        assertTrue(isSafeGithubPrUrl("https://github.com/whtis/ownward/pull/1"))
        assertEquals(false, isSafeGithubPrUrl("javascript:alert(1)"))
    }

    @Test fun `7 顶部置顶区去重与快照兜底、需要你两级排序、协作父子去双占、徽标去重与失败PR快捷忽略`() {
        val pinNeed = item("pin-need", "needs-you", pending = 1, reason = "待批准", lastAt = 9000)
        val waitOld = item("wait-old", "needs-you", pending = 1, reason = "待批准", lastAt = 4000)
        val failNew = item("fail-new", "needs-you", failed = true, reason = "失败", lastAt = 9500)
        val prRed = item("pr:o/r#8", "needs-you", kind = "pr", reason = "我的 PR：CI 没过", lastAt = 9800)

        val collab = WorkCollaboration("p-del", total = 2, needsAttention = 1, ownColumn = "done", ownFailed = false)
        val pDel = item("p-del", "needs-you", pending = 0, reason = "协作有 1 项需关注", seen = false, lastAt = 7000).copy(collaboration = collab)
        val cDel = item("c-del", "needs-you", pending = 1, reason = "待批准", lastAt = 6000).copy(collaboration = collab)

        val pins = listOf(
            ai.ownward.app.data.PinnedSession(kind = "task", ref = "pin-need", title = "置顶审批", pinnedAt = 200),
            ai.ownward.app.data.PinnedSession(kind = "task", ref = "old-pin", title = "3天前置顶", project = "internal", pinnedAt = 100),
        )
        val all = listOf(pinNeed, waitOld, failNew, prRed, pDel, cDel)
        val sections = v4WorkSections(all, source = WorkSourceFilter.HAND, pinned = pins)

        assertEquals(listOf("pinned", "needs-you"), sections.map { it.key })
        assertEquals(listOf("pin-need", "old-pin"), sections[0].items.map { it.id })
        assertEquals(listOf("wait-old", "p-del", "fail-new"), sections[1].items.map { it.id })
        assertEquals(listOf("c-del"), sections[1].childrenByRoot["p-del"]?.map { it.id })

        assertEquals(4, needsYouBadgeCount(all))
        assertEquals(listOf("pr:o/r#8"), quietPrItems(all).map { it.id })
        assertTrue(canQuickDismiss(failNew))
        assertTrue(canQuickDismiss(prRed))
        assertEquals(false, canQuickDismiss(waitOld))
        assertTrue(canArchiveMobileItem(failNew))
        assertEquals(false, canArchiveMobileItem(waitOld))
        assertEquals(false, canArchiveMobileItem(prRed))
        assertEquals("t", mobileArchiveTargetId(item("t#2", "done", kind = "thread", links = WorkLinks("t", threadIndex = 2))))
        assertEquals("as:u1", mobileArchiveTargetId(item("as:u1", "done", kind = "ask", links = WorkLinks(""))))
    }

    @Test fun `8 四态未读层级、置顶父子折叠聚合、未读筛选、安全全部已读与手动未读（三端共享表）`() {
        val running = item("run-1", "running", lastAt = 9900)
        val askReply = item("as:q1", "needs-you", kind = "ask", reason = "等你回答", lastAt = 9800)
        val waitConfirm = item("w-1", "needs-you", pending = 1, reason = "待批准", lastAt = 9700)
        val waitDeliver = item("w-deliv", "needs-you", pending = 1, reason = "可交付放行", lastAt = 9680)
        val waitDecide = item("w-decide", "needs-you", reason = "待你拍板方案", lastAt = 9660)
        val failed = item("f-1", "done", failed = true, aged = "failure", reason = "失败", lastAt = 9600)
        val unreadCounted = item("u-1", "done", seen = false, lastAt = 9500, unreadCount = 3)
        val manual = item("u-2", "done", seen = false, lastAt = 9400, manualUnread = true)
        val readDone = item("r-1", "done", seen = true, lastAt = 9300)
        val autoUnread = item("a-1", "done", seen = false, lastAt = 9200, automated = true)

        assertEquals(MobileRowSignal(MobileSignalKind.RUNNING), mobileRowSignal(running))
        assertEquals(MobileRowSignal(MobileSignalKind.ACTION, MobileActionTag.REPLY), mobileRowSignal(askReply))
        assertEquals(MobileRowSignal(MobileSignalKind.ACTION, MobileActionTag.CONFIRM), mobileRowSignal(waitConfirm))
        assertEquals(MobileRowSignal(MobileSignalKind.ACTION, MobileActionTag.DELIVER), mobileRowSignal(waitDeliver))
        assertEquals(MobileRowSignal(MobileSignalKind.ACTION, MobileActionTag.DECIDE), mobileRowSignal(waitDecide))
        assertEquals(MobileRowSignal(MobileSignalKind.ACTION, MobileActionTag.ERROR), mobileRowSignal(failed))
        assertEquals(MobileRowSignal(MobileSignalKind.UNREAD, unreadCount = 3), mobileRowSignal(unreadCounted))
        assertEquals(MobileRowSignal(MobileSignalKind.UNREAD, manualUnread = true), mobileRowSignal(manual))
        assertEquals(MobileRowSignal(MobileSignalKind.READ), mobileRowSignal(readDone))
        assertEquals(ItemStatus("done", ""), itemStatus(readDone))

        val runningParentSig = MobileRowSignal(MobileSignalKind.RUNNING)
        val childActionAgg = MobileSubtasksAggregate("action", 1, MobileActionTag.CONFIRM, 0, 0, 0)
        assertEquals(MobileRowSignal(MobileSignalKind.ACTION, MobileActionTag.CONFIRM), effectiveMobileParentSignal(runningParentSig, childActionAgg, false))
        assertEquals(MobileRowSignal(MobileSignalKind.RUNNING), effectiveMobileParentSignal(runningParentSig, childActionAgg, true))

        assertTrue(canAutoMarkSeen(unreadCounted))
        assertTrue(canAutoMarkSeen(manual))
        assertEquals(false, canAutoMarkSeen(waitConfirm))
        assertEquals(false, canAutoMarkSeen(failed))
        assertTrue(canMarkUnread(readDone))
        assertEquals(false, canMarkUnread(unreadCounted))
        assertEquals(false, canMarkUnread(failed))

        val pinCollab = WorkCollaboration("pin-root", total = 4, running = 0, needsAttention = 1, reported = 2, ownColumn = "done", ownFailed = false, ownSeen = true)
        val pinRoot = item("pin-root", "needs-you", pending = 0, seen = false, reason = "协作有 1 项需关注", lastAt = 9100).copy(collaboration = pinCollab)
        val pinChildWait = item("pin-c-wait", "needs-you", pending = 1, reason = "待批准", lastAt = 9050).copy(collaboration = pinCollab)
        val pinChildUnread = item("pin-c-u", "done", seen = false, lastAt = 9040, unreadCount = 2).copy(collaboration = pinCollab)
        val pinChildRead = item("pin-c-r", "done", seen = true, lastAt = 9030).copy(collaboration = pinCollab)

        val pins = listOf(
            ai.ownward.app.data.PinnedSession(kind = "task", ref = "pin-root", title = "置顶协作", pinnedAt = 500),
            ai.ownward.app.data.PinnedSession(kind = "task", ref = "old-read-pin", title = "旧置顶", pinnedAt = 100),
        )
        val pool = listOf(running, askReply, waitConfirm, failed, unreadCounted, manual, readDone, autoUnread, pinRoot, pinChildWait, pinChildUnread, pinChildRead)

        val ownPinSig = mobileRowSignal(pinRoot, delegatedParents = setOf("pin-root"), hasVisibleChildren = true)
        assertEquals(MobileRowSignal(MobileSignalKind.READ), ownPinSig)
        val aggWithWait = aggregateMobileSubtasksSignal(listOf(pinChildWait, pinChildUnread, pinChildRead))
        assertEquals(MobileSubtasksAggregate("action", 1, MobileActionTag.CONFIRM, 2, 1, 0), aggWithWait)
        assertEquals(MobileRowSignal(MobileSignalKind.ACTION, MobileActionTag.CONFIRM), effectiveMobileParentSignal(ownPinSig, aggWithWait, false))
        assertEquals(MobileRowSignal(MobileSignalKind.READ), effectiveMobileParentSignal(ownPinSig, aggWithWait, true))
        val aggOnlyUnread = aggregateMobileSubtasksSignal(listOf(pinChildUnread, pinChildRead))
        assertEquals(MobileRowSignal(MobileSignalKind.UNREAD, unreadCount = 2), effectiveMobileParentSignal(ownPinSig, aggOnlyUnread, false))

        assertEquals(4, countMobilePendingAttention(pool))
        assertEquals(3, countMobilePlainUnread(pool, source = WorkSourceFilter.HAND))
        assertEquals(4, countMobilePlainUnread(pool, source = WorkSourceFilter.ALL))
        assertEquals(7, countMobileUnreadAttention(pool, source = WorkSourceFilter.HAND))
        assertEquals(8, countMobileUnreadAttention(pool, source = WorkSourceFilter.ALL))
        assertEquals(listOf("u-1", "u-2", "pin-c-u"), mobilePlainUnreadIds(pool, source = WorkSourceFilter.HAND))

        val pendingSections = v4WorkSections(pool, source = WorkSourceFilter.HAND, pinned = pins, attentionFilter = WorkAttentionFilter.PENDING)
        assertEquals(listOf("pinned", "needs-you", "done"), pendingSections.map { it.key })
        assertEquals(listOf("pin-root"), pendingSections[0].items.map { it.id })
        assertEquals(listOf("pin-c-wait"), pendingSections[0].childrenByRoot["pin-root"]?.map { it.id })
        assertEquals(listOf("w-1", "as:q1"), pendingSections[1].items.map { it.id })
        assertEquals(listOf("f-1"), pendingSections[2].items.map { it.id })

        val unreadSections = v4WorkSections(pool, source = WorkSourceFilter.HAND, pinned = pins, attentionFilter = WorkAttentionFilter.UNREAD)
        assertEquals(listOf("pinned", "done"), unreadSections.map { it.key })
        assertEquals(listOf("pin-root"), unreadSections[0].items.map { it.id })
        assertEquals(listOf("pin-c-u"), unreadSections[0].childrenByRoot["pin-root"]?.map { it.id })
        assertEquals(listOf("u-1", "u-2"), unreadSections[1].items.map { it.id })
        assertTrue(unreadSections[1].seen.isEmpty())
    }
}
