package ai.ownward.app.ui

import ai.ownward.app.data.FeedEntry
import ai.ownward.app.data.LarkChat
import org.junit.Assert.assertEquals
import org.junit.Test

/** 用例表 = web/src/sources/feed-model.test.ts + lark-model.test.ts（只读那部分：时间戳归一 / 会话筛选分组 / 未读合计） */
class SourcesModelTest {
    private fun e(ts: String, source: String, kind: String, text: String = "$source-$ts", channels: List<String> = emptyList()) =
        FeedEntry(ts = ts, kind = kind, source = source, text = text, channels = channels)
    private val list = listOf(e("3", "lark", "notify"), e("2", "github", "log"), e("1", "gmail", "notify"), e("0", "system", "log"))

    @Test fun `filterFeed 全部 已通知 仅记录`() {
        assertEquals(4, filterFeed(list, FeedFilter("all")).size)
        assertEquals(listOf("lark", "gmail"), filterFeed(list, FeedFilter("notify")).map { it.source })
        assertEquals(listOf("github", "system"), filterFeed(list, FeedFilter("log")).map { it.source })
    }

    @Test fun `来源多选是并集，和种类取交集`() {
        assertEquals(listOf("lark", "github"), filterFeed(list, FeedFilter("all", setOf("lark", "github"))).map { it.source })
        assertEquals(listOf("github"), filterFeed(list, FeedFilter("log", setOf("lark", "github"))).map { it.source })
        assertEquals(emptyList<FeedEntry>(), filterFeed(list, FeedFilter("notify", setOf("github"))))
    }

    @Test fun `来源 chip 固定几家（不含 system）+ 流里出现过的新来源；未知来源按 system`() {
        assertEquals(listOf("lark", "github", "gmail", "stock", "dispatch", "heartbeat", "desk"), sourceChips(list + e("9", "desk", "log")))
        assertEquals(srcLabel("system"), srcLabel("desk"))
        assertEquals("system", srcKey("desk"))
    }

    @Test fun `已通知 · 飞书 已通知 记录`() {
        assertEquals("已通知 · 飞书", feedFlag(e("1", "lark", "notify", "x", listOf("macos", "lark"))).text)
        assertEquals(FeedFlag(true, "已通知"), feedFlag(e("1", "lark", "notify", "x", listOf("macos"))))
        assertEquals(FeedFlag(false, "记录"), feedFlag(e("1", "lark", "log")))
    }

    @Test fun `mergeFeed 新的放最前、去重、封顶`() {
        assertEquals(listOf("5", "3", "2"), mergeFeed(list, listOf(e("5", "lark", "log"), list[0]), 3).map { it.ts })
    }

    @Test fun `larkTsMs 13 位 ms、10 位秒、东八区文本、空`() {
        assertEquals(1784188263201L, larkTsMs("1784188263201"))
        assertEquals(1784188263000L, larkTsMs("1784188263"))
        assertEquals(java.time.OffsetDateTime.parse("2026-07-16T18:19:31+08:00").toInstant().toEpochMilli(), larkTsMs("2026-07-16 18:19:31"))
        assertEquals(0L, larkTsMs(""))
        assertEquals(0L, larkTsMs("garbage"))
    }

    private val chats = listOf(
        LarkChat(chat_id = "1", name = "张三", mode = "p2p", last_text = "周报呢", last_ts = 3, last_sender = "张三", unread = 2),
        LarkChat(chat_id = "2", name = "产品群", mode = "group", last_text = "上线了", last_ts = 2, last_sender = "李四", unread = 0),
        LarkChat(chat_id = "3", name = "李四", mode = "p2p", last_text = "", last_ts = 1, last_sender = "", unread = 120),
    )

    @Test fun `会话筛选 + 搜索（名字或最近一句）`() {
        assertEquals(listOf("1", "3"), filterChats(chats, "p2p").map { it.chat_id })
        assertEquals(listOf("2"), filterChats(chats, "group").map { it.chat_id })
        assertEquals(listOf("2"), filterChats(chats, "all", "上线").map { it.chat_id })
    }

    @Test fun `有未读的在待处理，组内保持服务端顺序；未读合计`() {
        val (pending, done) = splitChats(chats)
        assertEquals(listOf("1", "3"), pending.map { it.chat_id })
        assertEquals(listOf("2"), done.map { it.chat_id })
        assertEquals(122, unreadTotal(chats))
        assertEquals("99+", badgeText(120))
    }

    @Test fun `时间按 daemon 时区：同一天只写时刻`() {
        val now = java.time.Instant.parse("2026-11-04T09:00:00Z").toEpochMilli()
        assertEquals("16:30", clockLabel(now - 30 * 60_000, now, "Asia/Shanghai"))
        assertEquals("11/03 17:00", clockLabel(now - 86_400_000, now, "Asia/Shanghai"))
        assertEquals("", clockLabel(0, now, "Asia/Shanghai"))
    }

    @Test fun `设置页时区说明：服务端时区 、与手机一致 、老 daemon 不下发`() {
        assertEquals("时间按服务端时区 Asia/Shanghai 显示（手机是 America/Los_Angeles）", serverTimezoneNote("Asia/Shanghai", "America/Los_Angeles"))
        assertEquals("时间按服务端时区 Asia/Shanghai 显示（与手机一致）", serverTimezoneNote("Asia/Shanghai", "Asia/Shanghai"))
        assertEquals("时间按手机本地时区（UTC）显示：服务端没下发时区", serverTimezoneNote(null, "UTC"))
    }
}
