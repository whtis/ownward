package ai.ownward.app.ui

import ai.ownward.app.data.FeedEntry
import ai.ownward.app.data.LarkChat

// 「来源」页的纯逻辑：web/src/sources/feed-model.ts 与 lark-model.ts（只读那部分）的移植，
// 用例表与 feed-model.test.ts / lark-model.test.ts 一一对应（SourcesModelTest.kt）。

/** 来源标签（同 web FEED_SOURCES；颜色在界面层按 key 取）；未知来源按 system */
val FEED_SOURCES = linkedMapOf(
    "lark" to tr("飞", "LK"), "github" to "GH", "gmail" to "M", "stock" to tr("股", "ST"), "dispatch" to ">_", "heartbeat" to "HB", "system" to "SYS",
)
fun srcLabel(s: String): String = FEED_SOURCES[s] ?: FEED_SOURCES.getValue("system")
fun srcKey(s: String): String = if (s in FEED_SOURCES) s else "system"

/** kind：all | notify | log；sources 多选是并集（空 = 不筛），和 kind 取交集 */
data class FeedFilter(val kind: String = "all", val sources: Set<String> = emptySet())

fun feedVisible(e: FeedEntry, f: FeedFilter): Boolean =
    (f.kind == "all" || e.kind == f.kind) && (f.sources.isEmpty() || e.source in f.sources)

fun filterFeed(list: List<FeedEntry>, f: FeedFilter): List<FeedEntry> = list.filter { feedVisible(it, f) }

/** 筛选 chip 上的来源：固定那几家（system 不出 chip）+ 流里真出现过的未知来源 */
fun sourceChips(list: List<FeedEntry>): List<String> {
    val out = FEED_SOURCES.keys.filter { it != "system" }.toMutableList()
    for (e in list) if (e.source.isNotEmpty() && e.source != "system" && e.source !in out) out.add(e.source)
    return out
}

/** 条目没有 id：ts + 来源 + 种类 + 文本当身份 */
fun feedKey(e: FeedEntry): String = "${e.ts}|${e.source}|${e.kind}|${e.text}"

data class FeedFlag(val notified: Boolean, val text: String)
/** 「已通知 · 飞书」/「已通知」/「记录」 */
fun feedFlag(e: FeedEntry): FeedFlag =
    if (e.kind == "notify") FeedFlag(true, if ("lark" in e.channels) tr("已通知 · 飞书", "Notified · Lark") else tr("已通知", "Notified")) else FeedFlag(false, tr("记录", "Logged"))

/** 并入：新的放最前，按 key 去重，封顶 cap 条（SSE `feed` 一帧一条插在最前） */
fun mergeFeed(shown: List<FeedEntry>, fresh: List<FeedEntry>, cap: Int = 300): List<FeedEntry> {
    val seen = HashSet<String>()
    return (fresh + shown).filter { seen.add(feedKey(it)) }.take(cap)
}

/* ---------------- 飞书（只读） ---------------- */

/** 飞书时间三种形态："1784188263201"（ms）/ 10 位秒 / "2026-07-16 18:19:31"（东八区，同 src/lark-state.ts parseLarkTs） */
fun larkTsMs(v: String?): Long {
    val s = v.orEmpty().trim()
    if (Regex("^\\d{13}$").matches(s)) return s.toLong()
    if (Regex("^\\d{10}$").matches(s)) return s.toLong() * 1000
    if (s.isEmpty()) return 0
    val iso = if (Regex("^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}(:\\d{2})?$").matches(s)) s.replace(" ", "T").let { if (it.length == 16) "$it:00" else it } + "+08:00" else s
    return runCatching { java.time.OffsetDateTime.parse(iso).toInstant().toEpochMilli() }
        .recoverCatching { java.time.Instant.parse(iso).toEpochMilli() }
        .getOrDefault(0)
}

/** chat filter：all | p2p | group；q 按名字 / 最后一条消息找 */
fun filterChats(chats: List<LarkChat>, f: String, q: String = ""): List<LarkChat> {
    val s = q.trim().lowercase()
    return chats.filter { c -> when (f) { "p2p" -> c.mode == "p2p"; "group" -> c.mode != "p2p"; else -> true } }
        .filter { c -> s.isEmpty() || c.name.lowercase().contains(s) || c.last_text.lowercase().contains(s) }
}

/** 待处理（有未读）在上、已处理在下，组内保持服务端顺序 */
fun splitChats(chats: List<LarkChat>): Pair<List<LarkChat>, List<LarkChat>> = chats.partition { it.unread > 0 }

fun unreadTotal(chats: List<LarkChat>): Int = chats.sumOf { it.unread }
fun badgeText(n: Int): String = if (n > 99) "99+" else n.toString()

/** 时间按 daemon 时区（/api/state.timezone）：今天只写 HH:mm，否则 MM/dd HH:mm */
fun clockLabel(ms: Long, now: Long, timezone: String?): String {
    if (ms <= 0) return ""
    val zone = runCatching { timezone?.takeIf { it.isNotBlank() }?.let { java.time.ZoneId.of(it) } }.getOrNull() ?: java.time.ZoneId.systemDefault()
    val t = java.time.Instant.ofEpochMilli(ms).atZone(zone)
    val sameDay = t.toLocalDate() == java.time.Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
    return java.time.format.DateTimeFormatter.ofPattern(if (sameDay) "HH:mm" else "MM/dd HH:mm").format(t)
}
