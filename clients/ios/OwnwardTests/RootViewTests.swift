// 路由与深链：默认首页、tab 记忆、parseAppLink（ownward:// 与 DEBUG 旧写法同一个入口）、深链落位、草稿发出后高亮哪张卡。
// parseAppLink 的用例表与 android AppLinkTest.kt 是同一张（格式以服务端 src/app-links.ts 为准，app-links.test.ts 生成这些 URL）。
import Foundation
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct RootViewTests {
    private func defaults() -> UserDefaults {
        UserDefaults(suiteName: "RootViewTests.\(UUID().uuidString)")!
    }

    @Test func 缺失或损坏的偏好从主对话启动() {
        let defaults = defaults()
        let preference = AppTabPreference(defaults: defaults)
        #expect(preference.initialTab() == .assistant)

        defaults.set("unknown", forKey: AppTabPreference.key)
        #expect(preference.initialTab() == .assistant)
    }

    @Test func 四Tab选择能跨MainShell重建恢复() {
        let defaults = defaults()
        for tab in AppTab.allCases {
            AppTabPreference(defaults: defaults).save(tab)
            #expect(AppTabPreference(defaults: defaults).initialTab() == tab)
        }
    }

    @Test func 调试入口仅临时覆盖且不会改写偏好() {
        let defaults = defaults()
        let preference = AppTabPreference(defaults: defaults)
        preference.save(.today)

        #expect(preference.initialTab(debugOverride: "work") == .work)
        #expect(preference.initialTab() == .today)
        #expect(preference.initialTab(debugOverride: "invalid") == .today)
    }

    @Test func 四Tab顺序与标题() {
        #expect(AppTab.allCases == [.assistant, .work, .today, .more])
        #expect(AppTab.allCases.map(\.title) == ["主对话", "事项", "今日", "更多"])
    }

    @Test func 调试简写与深链同一套落位() {
        #expect(linkPlacement(parseAppLink("settings")!) == (AppTab.more, [Route.settings]))
        #expect(linkPlacement(parseAppLink("roles")!) == (AppTab.more, [Route.roles]))
        #expect(linkPlacement(parseAppLink("notes")!) == (AppTab.more, [Route.notes]))
        #expect(linkPlacement(parseAppLink("task:t1")!) == (AppTab.work, [Route.task("t1")]))
        #expect(linkPlacement(parseAppLink("newchat")!) == (AppTab.assistant, []))
        #expect(linkPlacement(parseAppLink("ownward://item/as%3Au1?view=chat")!) == (AppTab.assistant, [Route.assistant(focus: "u1")]))
        #expect(linkPlacement(parseAppLink("today")!) == (AppTab.today, []))
    }

    // MARK: 深链（共享表：android AppLinkTest.kt 同一组输入、同一组期望）

    /// URL → 期望的 Route（nil = 认不出，不跳）
    static let linkTable: [(String, Route?)] = [
        // 服务端 appLink("item", id) 的原样输出：view=chat
        ("ownward://item/20261104-abcd?view=chat", .item(id: "20261104-abcd", view: .chat)),
        ("ownward://item/20261104-abcd?view=conclusion", .item(id: "20261104-abcd", view: .conclusion)),
        ("ownward://item/20261104-abcd?view=process", .item(id: "20261104-abcd", view: .process)),
        // 没带 view / 认不出的 view：对话
        ("ownward://item/20261104-abcd", .item(id: "20261104-abcd", view: .chat)),
        ("ownward://item/20261104-abcd?view=bogus", .item(id: "20261104-abcd", view: .chat)),
        // 线程卡：# 编成 %23
        ("ownward://item/20261104-abcd%232?view=conclusion", .item(id: "20261104-abcd#2", view: .conclusion)),
        // 中文 id（encodeURIComponent）
        ("ownward://item/%E4%BB%BB%E5%8A%A1-1?view=chat", .item(id: "任务-1", view: .chat)),
        // 主助手的一问：as:<id> → 主助手页定位到那一块；assistant → 主助手首页；PR 卡手机上没有页
        ("ownward://item/as%3Amw23gnnd-z3ogz?view=chat", .assistant(focus: "mw23gnnd-z3ogz")),
        ("ownward://item/assistant?view=chat", .assistant(focus: nil)),
        ("ownward://item/pr%3Atis%2Fownward%2312?view=chat", nil),
        // 审批：decisionId = taskId:requestId，冒号编成 %3A；没编码的冒号也认；按第一个冒号拆（requestId 里可以再有冒号）
        ("ownward://decision/20261104-abcd%3Atoolu_01", .decision(taskId: "20261104-abcd", requestId: "toolu_01")),
        ("ownward://decision/20261104-abcd:toolu_01", .decision(taskId: "20261104-abcd", requestId: "toolu_01")),
        ("ownward://decision/20261104-abcd%3Aapr%3A2", .decision(taskId: "20261104-abcd", requestId: "apr:2")),
        ("ownward://decision/20261104-abcd", nil),
        ("ownward://decision/%3Atoolu_01", nil),
        // 今日
        ("ownward://today", .today),
        ("OWNWARD://Today", .today),
        ("ownward://today?draft=work-daily-curator%3A2026-12-03", .todayDraft(jobId: "work-daily-curator", date: "2026-12-03")),
        ("ownward://today?draft=bad", .today),
        // 认不出的：别的 scheme、未知 host、空 id、多一段
        ("https://item/20261104-abcd", nil),
        ("ownward://settings", nil),
        ("ownward://unknown/x", nil),
        ("ownward://item/", nil),
        ("ownward://today/x", nil),
        // 下面这组与 android RootNavigationTest 的深链表逐条相同
        ("ownward://item/t-123?view=chat", .item(id: "t-123", view: .chat)),
        ("ownward://item/t-123?view=conclusion", .item(id: "t-123", view: .conclusion)),
        ("ownward://item/t-123?view=process", .item(id: "t-123", view: .process)),
        ("ownward://item/t-123", .item(id: "t-123", view: .chat)),
        ("ownward://item/t-123?view=bogus", .item(id: "t-123", view: .chat)),
        ("ownward://item/%E4%BB%BB%E5%8A%A1-%E7%94%B2?view=chat", .item(id: "任务-甲", view: .chat)),
        ("ownward://item/t-1%232?view=conclusion", .item(id: "t-1#2", view: .conclusion)),
        ("ownward://decision/t-123%3Areq-9", .decision(taskId: "t-123", requestId: "req-9")),
        ("ownward://decision/%E4%BF%AE%E5%A4%8D%E7%99%BB%E5%BD%95%3Areq%2F1%20%3F%23", .decision(taskId: "修复登录", requestId: "req/1 ?#")),
        ("ownward://decision/t-1:req-9", .decision(taskId: "t-1", requestId: "req-9")),
        ("ownward://decision/t-123", nil),
        ("ownward://decision/%3Areq", nil),
        ("ownward://item/bad%ZZ", nil),
        ("https://ownward.example/item/t-1", nil),
        ("ownward://item/a+b", .item(id: "a+b", view: .chat)),     // + 不当空格（encodeURIComponent 不产生 +）
    ]

    @Test func 通知流条目优先解析站内路由() {
        let taskEntry = FeedEntry(ts: "2026-12-07T10:00:00Z", kind: "notify", source: "dispatch", text: "任务完成", detail: nil, channels: ["macos"], link: nil, route: "/?tab=work&item=t-1", taskId: "t-1", chat_id: nil, mail_id: nil)
        #expect(feedEntryRoute(taskEntry) == .item(id: "t-1", view: .chat))

        let cardEntry = FeedEntry(ts: "2026-12-07T10:01:00Z", kind: "notify", source: "assistant", text: "已回复", detail: nil, channels: ["macos"], link: nil, route: "/?tab=work&item=as%3Au-9", threadId: "u-9", chat_id: nil, mail_id: nil)
        #expect(feedEntryRoute(cardEntry) == .assistant(focus: "u-9"))

        let decEntry = FeedEntry(ts: "2026-12-07T10:02:00Z", kind: "notify", source: "dispatch", text: "等待审批", detail: nil, channels: ["macos"], link: nil, taskId: "t-2", decisionId: "t-2:req-3", chat_id: nil, mail_id: nil)
        #expect(feedEntryRoute(decEntry) == .decision(taskId: "t-2", requestId: "req-3"))

        let extEntry = FeedEntry(ts: "2026-12-07T10:03:00Z", kind: "notify", source: "github", text: "PR", detail: nil, channels: ["lark"], link: "https://github.com/org/repo/pull/1", chat_id: nil, mail_id: nil)
        #expect(feedEntryRoute(extEntry) == nil)
    }

    @Test func 深链解析表() {
        for (url, want) in Self.linkTable {
            #expect(parseAppLink(url) == want, "\(url)")
        }
        #expect(parseAppLink(URL(string: "ownward://item/20261104-abcd%232?view=process")!) == .item(id: "20261104-abcd#2", view: .process))
    }

    @Test func 服务端appLink的输出都能解回来() {
        // src/app-links.ts：item → ownward://item/<enc>?view=chat，decision → ownward://decision/<enc>
        func enc(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.!~*'()")) ?? s }
        for id in ["20261104-6jsh", "20261104-6jsh#2", "中文任务"] {
            #expect(parseAppLink("ownward://item/\(enc(id))?view=chat") == .item(id: id, view: .chat))
        }
        #expect(parseAppLink("ownward://decision/\(enc("20261104-ctap:approval-request"))") == .decision(taskId: "20261104-ctap", requestId: "approval-request"))
    }

    @Test func DEBUG旧写法同一个入口() {
        #expect(parseAppLink("settings") == .settings)
        #expect(parseAppLink("newchat") == .assistant(focus: nil))
        #expect(parseAppLink("dispatch") == .dispatch)
        #expect(parseAppLink("roles") == .roles)
        #expect(parseAppLink("notes") == .notes)
        #expect(parseAppLink("assistant") == .assistant(focus: nil))
        #expect(parseAppLink("today") == .today)
        #expect(parseAppLink("none") == nil)
        #expect(parseAppLink("role:erp") == .dispatchRole("erp"))
        #expect(parseAppLink("task:20261104-abcd") == .task("20261104-abcd"))
        #expect(parseAppLink("observe:cc-1") == .observe(ccId: "cc-1", taskId: nil))
        #expect(parseAppLink("task:") == nil)
        #expect(parseAppLink("garbage") == nil)
    }

    @Test func 线程id拆分() {
        #expect(threadParts("20261104-abcd#2")! == ("20261104-abcd", 2))
        #expect(threadParts("20261104-abcd") == nil)
        #expect(threadParts("#2") == nil)
        #expect(threadParts("a#") == nil)
        #expect(threadParts("a#x") == nil)
    }

    @Test func 深链落位() {
        #expect(linkPlacement(.today).tab == .today)
        #expect(linkPlacement(.today).stack.isEmpty)
        #expect(linkPlacement(.item(id: "t", view: .chat)) == (AppTab.work, [Route.item(id: "t", view: .chat)]))
        #expect(linkPlacement(.decision(taskId: "t", requestId: "r")).tab == .work)
        #expect(linkPlacement(.settings).tab == .more)
        #expect(linkPlacement(.sources) == (AppTab.more, [Route.sources]))
        #expect(linkPlacement(.larkChat(id: "oc_1", name: "张三")).tab == .more)
        #expect(parseAppLink("sources") == .sources)
    }

    @Test func 草稿发出后高亮哪张卡() {
        func it(_ id: String, lastAt: Int64) -> WorkItem {
            WorkItem(id: id, kind: "task", title: id, who: WorkWho(roleId: nil, roleName: "", project: "p", color: nil), column: "running",
                     reason: "", pending: 0, nodes: [], conclusion: "", lastAt: lastAt, startedAt: nil,
                     links: WorkLinks(sessionId: id, threadIndex: nil, prUrl: nil, url: nil), seen: false, fresh: true)
        }
        let items = [it("old", lastAt: 1_000), it("as:u1", lastAt: 50_000), it("new", lastAt: 60_000)]
        #expect(focusedCardId(items, focus: .id("as:u1")) == "as:u1")
        #expect(focusedCardId(items, focus: .id("还没出现")) == nil)          // 等 SSE work 带来
        #expect(focusedCardId(items, focus: .newSince(59_000)) == "new")
        #expect(focusedCardId(items, focus: .newSince(100_000)) == nil)
        #expect(focusedCardId(items, focus: nil) == nil)
        #expect(draftCardId(.assistant, sendId: "u1", taskId: nil) == "as:u1")
        #expect(draftCardId(.assistant, sendId: nil, taskId: nil) == nil)
        #expect(draftCardId(.role(id: "erp", name: "ERP", sub: "", color: ""), sendId: nil, taskId: "20261104-x") == "20261104-x")
    }
}
