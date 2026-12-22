package ai.ownward.app

// ownward:// 深链的解析（服务端 src/app-links.ts 是真相，飞书卡片「在 App 打开」按它拼）：
//   ownward://item/<id>?view=chat|conclusion|process   一件事
//   ownward://decision/<taskId:requestId>               一条审批（整段 encodeURIComponent，冒号是 %3A）
//   ownward://today                                     今日 tab
// 纯函数、不碰 android.net.Uri（JVM 单测直接跑，用例表在 RootNavigationTest，与 iOS AppLinkTests 同一张表）。
// 格式定了就别改：改了已经发出去的飞书卡片上的按钮全部失效。

sealed class AppRoute {
    /** 一件事。id 可能是任务 id、线程卡 `<taskId>#<n>`、主助手的一问 `as:<id>` */
    data class Item(val id: String, val view: String) : AppRoute()
    /** 一条审批：进该任务的对话视图并滚到那张卡 */
    data class Decision(val taskId: String, val requestId: String) : AppRoute() {
        val decisionId: String get() = "$taskId:$requestId"
    }
    object Today : AppRoute()
    /** 今日页并自动弹出对应报告草稿审阅面板（ownward://today?draft=<jobId>:<YYYY-MM-DD>） */
    data class TodayDraft(val jobId: String, val date: String) : AppRoute() {
        val draftKey: String get() = "$jobId:$date"
    }
}

/** 一件事页的三个视图；深链里不认识的 view 退回对话（默认就是 chat，宁可打开也不丢） */
val ITEM_VIEWS = listOf("conclusion", "chat", "process")

/** 百分号解码：只认 %XX（UTF-8），`+` 保持原样——encodeURIComponent 不产生 `+`，URLDecoder 会把它错解成空格。坏的转义返回 null */
internal fun percentDecode(s: String): String? {
    if (!s.contains('%')) return s
    val out = java.io.ByteArrayOutputStream()
    var i = 0
    while (i < s.length) {
        val c = s[i]
        if (c == '%') {
            if (i + 2 >= s.length) return null
            val b = s.substring(i + 1, i + 3).toIntOrNull(16) ?: return null
            out.write(b); i += 3
        } else {
            out.write(c.toString().toByteArray(Charsets.UTF_8)); i++
        }
    }
    return String(out.toByteArray(), Charsets.UTF_8)
}

/** 解析一条深链；不是 ownward:// 的、不认识的路径、缺 id 的，一律 null（调用方当没收到） */
fun parseAppLink(uri: String?): AppRoute? {
    val raw = uri?.trim() ?: return null
    val sep = raw.indexOf("://")
    if (sep <= 0 || !raw.substring(0, sep).equals("ownward", ignoreCase = true)) return null
    var rest = raw.substring(sep + 3)
    rest.indexOf('#').let { if (it >= 0) rest = rest.substring(0, it) }
    var query = ""
    rest.indexOf('?').let { if (it >= 0) { query = rest.substring(it + 1); rest = rest.substring(0, it) } }
    val slash = rest.indexOf('/')
    val host = (if (slash >= 0) rest.substring(0, slash) else rest).lowercase()
    val path = if (slash >= 0) rest.substring(slash + 1).trimEnd('/') else ""
    fun param(name: String): String? = query.split('&').firstNotNullOfOrNull { kv ->
        val eq = kv.indexOf('=')
        if (eq > 0 && kv.substring(0, eq) == name) percentDecode(kv.substring(eq + 1)) else null
    }
    return when (host) {
        "today" -> {
            if (path.isNotEmpty()) return null
            val rawDraft = param("draft")?.trim()
            if (!rawDraft.isNullOrEmpty()) {
                val m = Regex("^([A-Za-z0-9_-]{1,64}):(\\d{4}-\\d{2}-\\d{2})$").matchEntire(rawDraft)
                if (m != null) return AppRoute.TodayDraft(m.groupValues[1], m.groupValues[2])
            }
            AppRoute.Today
        }
        "item" -> {
            val id = percentDecode(path)?.takeIf { it.isNotBlank() } ?: return null
            val view = param("view")?.takeIf { it in ITEM_VIEWS } ?: "chat"
            AppRoute.Item(id, view)
        }
        "decision" -> {
            val id = percentDecode(path) ?: return null
            val colon = id.indexOf(':')
            if (colon <= 0 || colon == id.length - 1) return null
            AppRoute.Decision(id.substring(0, colon), id.substring(colon + 1))
        }
        else -> null
    }
}

/** 从工作台相对路由（/?tab=...）或工作台 http(s) URL 推出站内 AppRoute，供通知流点击直达会话/事卡 */
fun parseWorkbenchQueryRoute(rawQuery: String?): AppRoute? {
    val q = rawQuery?.trim()?.removePrefix("/?")?.removePrefix("?")?.takeIf { it.isNotEmpty() } ?: return null
    fun param(name: String): String? = q.split('&').firstNotNullOfOrNull { kv ->
        val eq = kv.indexOf('=')
        if (eq > 0 && kv.substring(0, eq) == name) percentDecode(kv.substring(eq + 1))?.trim() else null
    }
    val item = param("item")?.takeIf { it.isNotEmpty() } ?: param("session")?.takeIf { it.isNotEmpty() }
    if (item != null) {
        val view = param("view")?.takeIf { it in ITEM_VIEWS } ?: if (param("drawer") == "process") "process" else "chat"
        return AppRoute.Item(item, view)
    }
    val roomId = param("roomId")?.takeIf { it.isNotEmpty() }
    if (roomId != null) return AppRoute.Item("room:$roomId", "chat")
    val threadId = param("threadId")?.takeIf { it.isNotEmpty() }
    if (threadId != null) return AppRoute.Item("as:$threadId", "chat")
    if (param("tab") == "today") {
        val rawDraft = param("draft")?.trim()
        if (!rawDraft.isNullOrEmpty()) {
            val m = Regex("^([A-Za-z0-9_-]{1,64}):(\\d{4}-\\d{2}-\\d{2})$").matchEntire(rawDraft)
            if (m != null) return AppRoute.TodayDraft(m.groupValues[1], m.groupValues[2])
        }
        return AppRoute.Today
    }
    return null
}

/** 通知流一条记录 → 优先站内 AppRoute（会话 / 审批 / 主助手事卡 / 今日草稿）；外部链接返回 null 交给系统浏览器 */
fun feedEntryAppRoute(e: ai.ownward.app.data.FeedEntry): AppRoute? {
    val decisionId = e.decisionId?.trim()
    if (!decisionId.isNullOrEmpty() && e.threadId.isNullOrBlank() && e.roomId.isNullOrBlank()) {
        val colon = decisionId.indexOf(':')
        if (colon > 0 && colon < decisionId.length - 1) {
            return AppRoute.Decision(decisionId.substring(0, colon), decisionId.substring(colon + 1))
        }
    }
    val route = e.route?.trim()
    if (!route.isNullOrEmpty() && (route.startsWith("/?") || route.startsWith("?"))) {
        parseWorkbenchQueryRoute(route)?.let { return it }
    }
    val roomId = e.roomId?.trim()
    if (!roomId.isNullOrEmpty()) return AppRoute.Item("room:$roomId", "chat")
    val threadId = e.threadId?.trim()
    if (!threadId.isNullOrEmpty()) return AppRoute.Item("as:$threadId", "chat")
    val taskId = e.taskId?.trim()
    if (!taskId.isNullOrEmpty()) return AppRoute.Item(taskId, "chat")
    val sessionId = e.sessionId?.trim()
    if (!sessionId.isNullOrEmpty()) return AppRoute.Item(sessionId, "chat")
    val rawLink = e.link?.trim() ?: return null
    if (rawLink.startsWith("/?") || rawLink.startsWith("?")) return parseWorkbenchQueryRoute(rawLink)
    if (rawLink.startsWith("ownward://", ignoreCase = true)) return parseAppLink(rawLink)
    if (rawLink.startsWith("http://", ignoreCase = true) || rawLink.startsWith("https://", ignoreCase = true)) {
        val qIdx = rawLink.indexOf('?')
        if (qIdx > 0) {
            val head = rawLink.substring(0, qIdx)
            val afterScheme = head.indexOf("://").let { if (it >= 0) head.substring(it + 3) else head }
            val slash = afterScheme.indexOf('/')
            val path = if (slash >= 0) afterScheme.substring(slash) else "/"
            if (path == "/" || path == "/index.html") {
                val query = rawLink.substring(qIdx + 1).substringBefore('#')
                parseWorkbenchQueryRoute(query)?.let { return it }
            }
        }
    }
    return null
}

/** 深链 → 导航路由（NavHost 里的 route 字符串）。线程卡进同一会话带 thread；主助手的一问进主助手页并定位那一块；PR 卡没有 App 页 → 工作列表 */
fun appRouteNav(r: AppRoute): String = when (r) {
    AppRoute.Today, is AppRoute.TodayDraft -> "today"
    is AppRoute.Decision -> taskRoute(r.taskId, view = "chat", focus = r.requestId)
    is AppRoute.Item -> {
        val thread = Regex("^(.+)#(\\d+)$").matchEntire(r.id)
        when {
            r.id.startsWith("as:") -> assistantRoute(r.id.removePrefix("as:"))
            r.id == "assistant" -> "assistant"
            r.id.startsWith("pr:") -> "work"
            thread != null -> taskRoute(thread.groupValues[1], view = r.view, thread = thread.groupValues[2].toIntOrNull())
            else -> taskRoute(r.id, view = r.view)
        }
    }
}

/** 详情需要独立路径。可选查询参数会让 NavHost 把无参首页也匹配成详情。 */
internal fun assistantRoute(key: String): String =
    if (key.isBlank()) "assistant" else "assistant/thread/" + navEnc(key)

/** 路由参数编码（与 android.net.Uri.encode 同口径：只放过 unreserved 字符），JVM 单测里也能用 */
internal fun navEnc(s: String): String = buildString {
    s.toByteArray(Charsets.UTF_8).forEach { b ->
        val c = (b.toInt() and 0xFF).toChar()
        if (c.isLetterOrDigit() && c.code < 128 || c in "-_.~") append(c) else append("%%%02X".format(b.toInt() and 0xFF))
    }
}

/** 一件事页的路由：只带非默认的参数，旧的 task/<id> 照样匹配 */
fun taskRoute(id: String, view: String? = null, thread: Int? = null, focus: String? = null): String {
    val q = listOfNotNull(
        thread?.let { "thread=$it" },
        view?.takeIf { it != "chat" }?.let { "view=$it" },
        focus?.let { "focus=" + navEnc(it) },
    )
    return "task/" + navEnc(id) + (if (q.isEmpty()) "" else "?" + q.joinToString("&"))
}
