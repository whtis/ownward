package ai.ownward.app

import ai.ownward.app.data.DEFAULT_TOP_LEVEL_ROOT
import ai.ownward.app.data.normalizeTopLevelRoot
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RootNavigationTest {
    @Test fun persistedRootOnlyAcceptsTopLevelAllowlist() {
        assertEquals("assistant", normalizeTopLevelRoot("assistant"))
        assertEquals("today", normalizeTopLevelRoot("today"))
        assertEquals("work", normalizeTopLevelRoot("work"))
        assertEquals("more", normalizeTopLevelRoot("more"))
        // 默认首页「主对话」（V4 四底栏：主对话 / 事项 / 今日 / 更多）
        assertEquals("assistant", normalizeTopLevelRoot(null))
        assertEquals("assistant", normalizeTopLevelRoot("chat"))
        assertEquals("assistant", normalizeTopLevelRoot("inbox"))
        assertEquals("assistant", normalizeTopLevelRoot("agent"))
        assertEquals("assistant", normalizeTopLevelRoot("task/123"))
        assertEquals("assistant", normalizeTopLevelRoot("settings"))
    }

    @Test fun fourTabsAreAssistantWorkTodayMore() {
        assertEquals(listOf("assistant", "work", "today", "more"), TAB_ROUTES)
        assertEquals(TAB_ROUTES.first(), DEFAULT_TOP_LEVEL_ROOT)
        for (r in TAB_ROUTES) {
            assertEquals(r, normalizeTopLevelRoot(r))
            assertEquals(r, topLevelRootForRoute(r))
        }
    }

    @Test fun detailRoutesPersistTheirOwningTopLevelRoot() {
        assertEquals("assistant", topLevelRootForRoute("assistant"))
        assertEquals("assistant", topLevelRootForRoute(ASSISTANT_ROUTE))
        assertEquals("today", topLevelRootForRoute("today"))
        assertEquals("more", topLevelRootForRoute("more"))
        assertEquals("more", topLevelRootForRoute("roles"))
        assertEquals("more", topLevelRootForRoute("roleHub/{role}"))
        assertEquals("more", topLevelRootForRoute("notes"))
        assertEquals("more", topLevelRootForRoute("noteDetail?path={path}"))
        assertEquals("more", topLevelRootForRoute("sources"))
        assertEquals("more", topLevelRootForRoute("settings"))
        assertNull(topLevelRootForRoute("legacyChats"))
        assertNull(topLevelRootForRoute("inbox"))
        assertNull(topLevelRootForRoute("agent"))
        assertEquals("work", topLevelRootForRoute("work"))
        assertEquals("work", topLevelRootForRoute("dispatch"))
        assertEquals("work", topLevelRootForRoute("dispatchRole/{role}"))
        assertEquals("work", topLevelRootForRoute("task/{id}"))
        assertEquals("work", topLevelRootForRoute(TASK_ROUTE))
        assertEquals("work", topLevelRootForRoute(DRAFT_ROUTE))
        assertEquals("work", topLevelRootForRoute("observe?id={id}&task={task}"))
    }

    @Test fun transientOrUnknownDestinationsDoNotOverwritePersistedRoot() {
        assertNull(topLevelRootForRoute(null))
        assertNull(topLevelRootForRoute("setup"))
        assertNull(topLevelRootForRoute("future/detail"))
    }

    @Test fun navHostAndPopUpOperationsShareTheValidatedGraphRoot() {
        assertEquals("assistant", navigationGraphRoot("assistant"))
        assertEquals("today", navigationGraphRoot("today"))
        assertEquals("work", navigationGraphRoot("work"))
        assertEquals("more", navigationGraphRoot("more"))
        assertEquals("assistant", navigationGraphRoot("chat"))
        assertEquals("assistant", navigationGraphRoot("inbox"))
        assertEquals("assistant", navigationGraphRoot("agent"))
        assertEquals("assistant", navigationGraphRoot("task/123"))
    }

    // ---- ownward:// 深链（服务端 src/app-links.ts 是真相；与 iOS AppLinkTests 同一张表，改一端两端一起改）----
    @Test fun parseAppLinkSharedTable() {
        val table: List<Pair<String, AppRoute?>> = listOf(
            "ownward://item/t-123?view=chat" to AppRoute.Item("t-123", "chat"),                       // appLink("item", …) 的原样输出
            "ownward://item/t-123?view=conclusion" to AppRoute.Item("t-123", "conclusion"),
            "ownward://item/t-123?view=process" to AppRoute.Item("t-123", "process"),
            "ownward://item/t-123" to AppRoute.Item("t-123", "chat"),                                 // 不带 view = 对话
            "ownward://item/t-123?view=bogus" to AppRoute.Item("t-123", "chat"),                      // 不认识的 view 退回对话
            "ownward://item/%E4%BB%BB%E5%8A%A1-%E7%94%B2?view=chat" to AppRoute.Item("任务-甲", "chat"), // 中文 id 编码
            "ownward://item/t-1%232?view=conclusion" to AppRoute.Item("t-1#2", "conclusion"),           // 线程卡 id 带 #（%23）
            "ownward://decision/t-123%3Areq-9" to AppRoute.Decision("t-123", "req-9"),                // 编码的冒号
            "ownward://decision/%E4%BF%AE%E5%A4%8D%E7%99%BB%E5%BD%95%3Areq%2F1%20%3F%23" to AppRoute.Decision("修复登录", "req/1 ?#"),
            "ownward://decision/t-1:req-9" to AppRoute.Decision("t-1", "req-9"),                      // 没编码的冒号也认
            "ownward://today" to AppRoute.Today,
            "OWNWARD://TODAY" to AppRoute.Today,                                                      // scheme / host 不分大小写
            "ownward://today?draft=work-daily-curator%3A2026-12-03" to AppRoute.TodayDraft("work-daily-curator", "2026-12-03"),
            "ownward://today?draft=bad" to AppRoute.Today,
            "ownward://decision/t-123" to null,                                                       // 没有 requestId
            "ownward://decision/%3Areq" to null,                                                      // 没有 taskId
            "ownward://item/" to null,                                                                // 空 id
            "ownward://item/bad%ZZ" to null,                                                          // 坏的转义
            "ownward://settings" to null,                                                             // 未知路径
            "ownward://today/x" to null,
            "https://ownward.example/item/t-1" to null,                                               // 不是 ownward://
            "" to null,
        )
        for ((url, want) in table) assertEquals(url, want, parseAppLink(url))
        assertEquals(null, parseAppLink(null))
        assertEquals("t-123:req-9", (parseAppLink("ownward://decision/t-123%3Areq-9") as AppRoute.Decision).decisionId)
        // + 不是空格（encodeURIComponent 不产生 +，URLDecoder 会错解）
        assertEquals(AppRoute.Item("a+b", "chat"), parseAppLink("ownward://item/a+b"))
    }

    @Test fun chatRootAndThreadUseDifferentPaths() {
        assertEquals("assistant/thread/{focus}", ASSISTANT_ROUTE)
        assertEquals("assistant", assistantRoute(""))
        assertEquals("assistant", appRouteNav(AppRoute.Item("as:", "chat")))
        assertEquals("assistant/thread/a%2Fb%23%2B%3F", assistantRoute("a/b#+?"))
        assertEquals("task/t", appRouteNav(AppRoute.Item("t#123456789123456789123", "chat")))
        assertEquals(assistantRoute("u1"), appRouteNav(AppRoute.Item("as:u1", "chat")))
    }

    @Test fun appLinkToNavRoute() {
        assertEquals("today", appRouteNav(AppRoute.Today))   // ownward://today → 今日 tab
        assertEquals("today", appRouteNav(AppRoute.TodayDraft("work-daily-curator", "2026-12-03")))
        assertEquals("task/t-123", appRouteNav(AppRoute.Item("t-123", "chat")))
        assertEquals("task/t-123?view=conclusion", appRouteNav(AppRoute.Item("t-123", "conclusion")))
        assertEquals("task/t-1?thread=2&view=process", appRouteNav(AppRoute.Item("t-1#2", "process")))
        assertEquals("task/t-123?focus=req-9", appRouteNav(AppRoute.Decision("t-123", "req-9")))
        assertEquals("task/%E4%BB%BB%E5%8A%A1?focus=req%2F1%20%3F%23", appRouteNav(AppRoute.Decision("任务", "req/1 ?#")))
        assertEquals("assistant/thread/u4", appRouteNav(AppRoute.Item("as:u4", "chat")))
        assertEquals("assistant", appRouteNav(AppRoute.Item("assistant", "chat")))
        assertEquals("work", appRouteNav(AppRoute.Item("pr:o/r#1", "chat")))
    }

    @Test fun feedEntryResolvesInAppRoute() {
        val taskEntry = ai.ownward.app.data.FeedEntry(
            ts = "2026-12-07T10:00:00Z",
            kind = "notify",
            source = "dispatch",
            text = "任务完成",
            route = "/?tab=work&item=t-1",
            taskId = "t-1",
        )
        assertEquals(AppRoute.Item("t-1", "chat"), feedEntryAppRoute(taskEntry))

        val cardEntry = ai.ownward.app.data.FeedEntry(
            ts = "2026-12-07T10:01:00Z",
            kind = "notify",
            source = "assistant",
            text = "已回复",
            threadId = "u-9",
            route = "/?tab=work&item=as%3Au-9",
        )
        assertEquals(AppRoute.Item("as:u-9", "chat"), feedEntryAppRoute(cardEntry))

        val decEntry = ai.ownward.app.data.FeedEntry(
            ts = "2026-12-07T10:02:00Z",
            kind = "notify",
            source = "dispatch",
            text = "等待审批",
            taskId = "t-2",
            decisionId = "t-2:req-3",
        )
        assertEquals(AppRoute.Decision("t-2", "req-3"), feedEntryAppRoute(decEntry))

        val extEntry = ai.ownward.app.data.FeedEntry(
            ts = "2026-12-07T10:03:00Z",
            kind = "notify",
            source = "github",
            text = "PR",
            link = "https://github.com/org/repo/pull/1",
        )
        assertEquals(null, feedEntryAppRoute(extEntry))
    }
}
