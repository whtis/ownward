package ai.ownward.app.ui

import ai.ownward.app.data.CollaborationNode
import ai.ownward.app.data.CollaborationView
import ai.ownward.app.data.WorkItem

// 「工作」页的纯逻辑：分组、每行一句状态、角色色、点行去哪、时间。不碰 Compose（WorkModelTest 直接测）。
// 判列 / 标题 / 结论都是服务端投影（src/work-items.ts，判列用例表在 src/work-items.test.ts）给的，这里不重判——
// 只决定怎么排、怎么说。与 web/src/work/list-model.ts 同口径，预期表对应 list-model.test.ts（SELF.md 规则 12）。

data class WorkGroupDef(val key: String, val label: String)

val WORK_GROUPS = listOf(
    WorkGroupDef("needs-you", tr("等你", "Needs you")),
    WorkGroupDef("running", tr("在跑", "Running")),
    WorkGroupDef("done", tr("有结论", "Has result")),
    WorkGroupDef("pr", "PR"),
)

/** 这件事进哪一组：按服务端 column；7 天没动静、没点「不再提醒」的 PR（aged=pr）单独一组，不算「有结论」（W8 评审 H2） */
fun groupKey(it: WorkItem): String = if (it.aged == "pr" && !it.seen) "pr" else it.column
/** 没看过的失败（服务端 failed）：在等你组还是降进了有结论组，都画 ✕ + 危险色原因（不拿 reason 文案猜） */
fun failedUnseen(it: WorkItem): Boolean = it.failed && !it.seen

/** 角色色：与 web roleColor（旧 web convRoleColor 的兜底）逐字一致——按 code point 走 h = h*31 + cp（uint32 回绕） */
val ROLE_PALETTE = listOf("#3F8E9B", "#5B74C9", "#B8743F", "#4F9A6E", "#8B6BC2", "#B5557A", "#7A6FBF", "#6B8E3F")

fun roleColor(roleName: String?, project: String? = null): String {
    val s = roleName?.ifEmpty { null } ?: project?.ifEmpty { null } ?: "?"
    var h = 0L
    s.codePoints().forEach { cp -> h = (h * 31 + cp) and 0xFFFFFFFFL }
    return ROLE_PALETTE[(h % ROLE_PALETTE.size).toInt()]
}

/** 头像色：角色表配过的（#rrggbb）优先，没配按名字哈希 */
fun itemColor(it: WorkItem): String {
    val own = it.who.color
    return if (own != null && Regex("^#[0-9a-fA-F]{6}$").matches(own)) own else roleColor(it.who.roleName, it.who.project)
}

fun whoName(it: WorkItem): String = if (it.kind == "ask") "Ownward" else it.who.roleName.ifEmpty { it.who.project }

/** 头像上那一个字：主助手固定 O，PR 卡固定 PR，其余取谁在办的第一个字 */
fun avatarText(it: WorkItem): String = when (it.kind) {
    "ask" -> "O"
    "pr" -> "PR"
    else -> whoName(it).trim().let { n ->
        if (n.isEmpty()) "?" else String(Character.toChars(n.codePointAt(0))).uppercase()
    }
}

/** 搜索：标题 / 谁在办 / 项目 / id，大小写不敏感，空格分词都要命中 */
fun matchesQuery(it: WorkItem, query: String): Boolean {
    val words = query.trim().lowercase().split(Regex("\\s+")).filter { w -> w.isNotEmpty() }
    if (words.isEmpty()) return true
    val hay = "${it.title} ${whoName(it)} ${it.who.project} ${it.id}".lowercase()
    return words.all { w -> hay.contains(w) }
}

data class WorkGroup(
    val key: String,
    val label: String,
    val items: List<WorkItem>,
    val seen: List<WorkItem>,
    val childrenByRoot: Map<String, List<WorkItem>> = emptyMap(),
) {
    val unseen: Int get() = items.size
}

/**
 * 三组竖排（有旧 PR 时多一组「PR」，空了不画），组内按服务端的顺序；看过的收进组尾「看过的 N 件」。
 * 协作有主事项时折叠子事项；筛选不含主事项时子事项仍成行。其余每件事恰好出现一次。
 */
fun groupWorkItems(items: List<WorkItem>, query: String = "", role: String = ""): List<WorkGroup> {
    fun pass(it: WorkItem) = matchesQuery(it, query) && (role.isEmpty() || whoName(it) == role)
    val matching = items.filter(::pass)
    val ids = matching.map { it.id }.toSet()
    val visible = matching.filter { it.collaboration?.rootTaskId.let { root -> root == null || root == it.id || root !in ids } }
    return WORK_GROUPS.mapNotNull { g ->
        val list = visible.filter { groupKey(it) == g.key }
        if (g.key == "pr" && list.isEmpty()) null else WorkGroup(g.key, g.label, list.filter { !it.seen }, list.filter { it.seen })
    }
}

/** 列表行与详情页顶栏的一键「标为已读」判定：有结论且未看过、非失败 */
fun canQuickMarkSeen(it: WorkItem): Boolean = it.column == "done" && !it.seen && !it.failed && groupKey(it) == "done"

/** 可以「全部标为看过」的：有结论组里没看过的（含挂在未读父行下的未读子任务），不含失败（失败一条条看过再标，W8 评审 M4） */
fun unseenDone(g: WorkGroup): List<String> {
    val mounted = if (g.key == "done") g.items.flatMap { g.childrenByRoot[it.id].orEmpty() } else emptyList()
    return (g.items + mounted).filter { canQuickMarkSeen(it) }.map { it.id }
}

private fun childUrgency(it: WorkItem): Int = when (val gk = groupKey(it)) {
    "needs-you" -> if (!it.seen) 0 else 4
    "running" -> 1
    "done" -> if (!it.seen) 2 else 4
    "pr" -> if (!it.seen) 3 else 4
    else -> 4
}

/** 判断父事项的子任务里是否有活跃/未读/待处理项或当前高亮项（有则列表默认展开子行） */
fun hasActiveSubtask(children: List<WorkItem>, selectedId: String? = null): Boolean =
    children.any { c ->
        if (!selectedId.isNullOrEmpty() && c.id == selectedId) return@any true
        when (groupKey(c)) {
            "running" -> true
            "needs-you", "done" -> !c.seen
            else -> false
        }
    }

val COLLAB_ATTENTION_STATES = setOf("waiting", "failed", "unknown", "missing")

fun collabStateLabel(state: String): String = when (state) {
    "running" -> tr("正在处理", "Running")
    "waiting" -> tr("等待处理", "Waiting")
    "reported" -> tr("已有回报", "Reported")
    "ended" -> tr("本轮已结束", "Turn ended")
    "failed" -> tr("未办成", "Failed")
    "unknown" -> tr("结果待确认", "Status unknown")
    "missing" -> tr("派工待确认", "Dispatch pending")
    else -> state
}

fun collabPurposeLabel(purpose: String): String = when (purpose) {
    "review" -> tr("独立评审", "Review")
    "research" -> tr("核查", "Research")
    else -> tr("协作", "Work")
}

fun collabSummaryText(view: CollaborationView): String {
    val children = view.nodes.filter { it.depth > 0 }
    if (children.isEmpty()) {
        return listOf(
            tr("${view.running} 项在办", "${view.running} running"),
            tr("${view.needsAttention} 项需处理", "${view.needsAttention} need attention"),
        ).joinToString(" · ")
    }
    val att = children.count { it.state in COLLAB_ATTENTION_STATES }
    val run = children.count { it.state == "running" }
    val rep = children.count { it.state == "reported" }
    val ended = children.count { it.state == "ended" }
    val parts = mutableListOf<String>()
    if (att > 0) parts += tr("$att 项需处理", "$att need attention")
    if (run > 0) parts += tr("$run 项在办", "$run running")
    if (rep > 0) parts += tr("$rep 项已回报", "$rep reported")
    if (parts.isEmpty() && ended > 0) parts += tr("$ended 项已结束", "$ended ended")
    return parts.joinToString(" · ")
}

fun collabQuickNodes(view: CollaborationView, selectedTaskId: String): List<CollaborationNode> =
    view.nodes.filter { !it.taskId.isNullOrEmpty() && it.taskId != selectedTaskId }

fun isSafeGithubPrUrl(url: String): Boolean = url.startsWith("https://github.com/")

/* ---------------- V4 移动端「事项」合一页规则（与 web/src/work/mobile-model.ts、ios UI/WorkModel.swift 同一张表） ---------------- */

enum class WorkSourceFilter(val raw: String) {
    HAND("hand"), AUTO("auto"), ALL("all");
    val label: String get() = when (this) {
        HAND -> tr("手头", "In hand")
        AUTO -> tr("自动运行", "Automated")
        ALL -> tr("全部来源", "All sources")
    }
    companion object {
        fun from(raw: String?): WorkSourceFilter = entries.firstOrNull { it.raw == raw } ?: HAND
    }
}

private fun sessionKeyOf(it: WorkItem): String = it.links.sessionId.ifEmpty { it.id }

fun needsYouBadgeCount(items: List<WorkItem>, pendingSessionIds: List<String> = emptyList()): Int {
    val seen = HashSet<String>()
    for (it in items) if (groupKey(it) == "needs-you" && !it.seen) seen += sessionKeyOf(it)
    for (sid in pendingSessionIds) if (sid.isNotEmpty()) seen += sid
    return seen.size
}

fun recentSessionAsWorkItem(r: ai.ownward.app.data.RecentSession): WorkItem {
    val running = r.status == "running"
    val trimmed = r.last.replace(Regex("\\s+"), " ").trim()
    val conclusion = if (trimmed.startsWith("Me:") || trimmed.startsWith("\u6211:") || trimmed.startsWith("\u6211\uFF1A")) "" else trimmed.take(160)
    return WorkItem(
        id = r.id, kind = "task", title = r.title.ifEmpty { r.id },
        who = ai.ownward.app.data.WorkWho(roleName = r.roleName.orEmpty(), project = r.project),
        column = if (running) "running" else "done",
        reason = if (running) tr("在办", "In progress") else "",
        conclusion = conclusion, lastAt = r.lastAt, startedAt = r.startedAt,
        links = ai.ownward.app.data.WorkLinks(sessionId = r.id),
        seen = true, fresh = false, automated = r.automated,
    )
}

fun v4WorkSections(
    items: List<WorkItem>,
    recent: List<ai.ownward.app.data.RecentSession> = emptyList(),
    pendingSessionIds: List<String> = emptyList(),
    source: WorkSourceFilter = WorkSourceFilter.HAND,
    query: String = "",
    role: String = "",
): List<WorkGroup> {
    val q = query.trim()
    val covered = items.map(::sessionKeyOf).toSet()
    val merged = if (q.isEmpty()) items else items + recent.filter { it.id !in covered }.map(::recentSessionAsWorkItem)
    val pendingSet = pendingSessionIds.filter { it.isNotEmpty() }.toSet()

    fun isNeedsYou(it: WorkItem): Boolean =
        (groupKey(it) == "needs-you" && !it.seen) || (sessionKeyOf(it) in pendingSet && !it.seen)
    fun passQueryRole(it: WorkItem): Boolean =
        matchesQuery(it, q) && (role.isEmpty() || whoName(it) == role)
    fun passSource(it: WorkItem): Boolean = when (source) {
        WorkSourceFilter.ALL -> true
        WorkSourceFilter.AUTO -> it.automated
        WorkSourceFilter.HAND -> !it.automated
    }
    val nonNeeds = merged.filter { !isNeedsYou(it) && passQueryRole(it) && passSource(it) }
    val poolChildren = mutableMapOf<String, MutableList<WorkItem>>()
    for (it in nonNeeds) {
        val rootId = it.collaboration?.rootTaskId
        if (rootId.isNullOrEmpty() || rootId == it.id) continue
        poolChildren.getOrPut(rootId) { mutableListOf() }.add(it)
    }
    val byUrgency = compareBy<WorkItem>({ childUrgency(it) }, { -it.lastAt })
    for (list in poolChildren.values) list.sortWith(byUrgency)

    val placed = HashSet<String>()
    fun attach(
        parents: List<WorkItem>,
        allowChild: (WorkItem) -> Boolean = { true },
        into: MutableMap<String, List<WorkItem>> = linkedMapOf(),
    ): MutableMap<String, List<WorkItem>> {
        for (p in parents) {
            val raw = poolChildren[p.id] ?: continue
            val picked = raw.filter { it.id !in placed && allowChild(it) }
            if (picked.isEmpty()) continue
            picked.forEach { placed += it.id }
            into[p.id] = picked
        }
        return into
    }
    fun topLevel(list: List<WorkItem>): List<WorkItem> {
        val ids = list.map { it.id }.toSet()
        return list.filter { x -> x.collaboration?.rootTaskId.let { root -> root == null || root == x.id || root !in ids } }
    }

    val out = mutableListOf<WorkGroup>()
    val needs = merged.filter { isNeedsYou(it) && passQueryRole(it) }
    if (needs.isNotEmpty()) {
        needs.forEach { placed += it.id }
        val childrenByRoot = attach(needs)
        out += WorkGroup("needs-you", tr("等你", "Needs you"), needs, emptyList(), childrenByRoot)
    }

    val defs = listOf(
        "running" to tr("在跑", "Running"),
        "done" to tr("有结论", "Has result"),
        "pr" to "PR",
    )
    for ((key, label) in defs) {
        val bucket = nonNeeds.filter {
            if (it.id in placed) return@filter false
            val gk = groupKey(it)
            if (gk == "needs-you") key == "done" else gk == key
        }
        val unseenTop = topLevel(bucket.filter { !it.seen })
        unseenTop.forEach { placed += it.id }
        val childrenByRoot = attach(unseenTop)

        val seenAvail = bucket.filter { it.seen && it.id !in placed }
        val seenTop = topLevel(seenAvail)
        seenTop.forEach { placed += it.id }
        attach(seenTop, allowChild = { it.seen }, into = childrenByRoot)

        if (unseenTop.isNotEmpty() || seenTop.isNotEmpty()) {
            out += WorkGroup(key, label, unseenTop, seenTop, childrenByRoot)
        }
    }
    return out
}

data class RoutineReportEntry(val key: String, val item: WorkItem, val count: Int)

fun routineReports(items: List<WorkItem>): List<RoutineReportEntry> {
    val autoItems = items
        .filter { it.automated && it.column != "needs-you" }
        .sortedByDescending { it.lastAt }
    val order = mutableListOf<String>()
    val byKey = mutableMapOf<String, RoutineReportEntry>()
    for (it in autoItems) {
        val title = it.title.ifEmpty { it.id }
        val k = "${it.who.roleId.orEmpty()}::$title"
        val existing = byKey[k]
        if (existing != null) {
            byKey[k] = existing.copy(count = existing.count + 1)
        } else {
            order += k
            byKey[k] = RoutineReportEntry(k, it, 1)
        }
    }
    return order.mapNotNull { byKey[it] }
}

fun noteNameMatches(files: List<ai.ownward.app.data.VaultNoteFile>, query: String): List<ai.ownward.app.data.VaultNoteFile> {
    val terms = query.lowercase().trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
    if (terms.isEmpty()) return files
    return files.filter { f ->
        val rel = f.relPath.lowercase()
        terms.all { rel.contains(it) }
    }
}

data class ParsedNote(val props: List<Pair<String, String>>, val body: String)

fun stripNoteFrontmatter(raw: String): ParsedNote {
    val lines = raw.split("\n")
    if (lines.firstOrNull()?.trim() != "---") return ParsedNote(emptyList(), raw)
    val endIdx = lines.drop(1).indexOfFirst { val t = it.trim(); t == "---" || t == "..." }.let { if (it < 0) -1 else it + 1 }
    if (endIdx < 0) return ParsedNote(emptyList(), raw)
    val props = mutableListOf<Pair<String, String>>()
    for (line in lines.subList(1, endIdx)) {
        val colon = line.indexOf(':')
        if (colon <= 0) continue
        val k = line.substring(0, colon).trim()
        val v = line.substring(colon + 1).trim().trim('"', '\'')
        if (k.isNotEmpty() && !k.startsWith("#") && v.isNotEmpty()) props += k to v
    }
    val body = lines.subList(endIdx + 1, lines.size).joinToString("\n")
    return ParsedNote(props, body)
}

data class ItemStatus(val tone: String, val text: String, val count: Int? = null)

/** 每行那一句状态：等你说为什么等你（暖色）；在跑说走到哪；有结论给结论第一句。tone = wait | run | done | bad */
fun itemStatus(it: WorkItem): ItemStatus = when (it.column) {
    "needs-you" -> ItemStatus(
        if (failedUnseen(it) || Regex("失败|没过|待确认").containsMatchIn(it.reason)) "bad" else "wait",
        it.reason.ifEmpty { tr("等你处理", "Needs you") },
        if (it.pending > 1) it.pending else null,
    )
    "running" -> {
        val cur = it.nodes.firstOrNull { n -> n.state == "running" }
        ItemStatus("run", if (cur != null && it.nodes.size > 2) cur.label + (cur.model?.let { m -> " · $m" } ?: "") else it.reason.ifEmpty { tr("在办", "In progress") })
    }
    else -> if (failedUnseen(it)) ItemStatus("bad", it.reason.ifEmpty { tr("失败", "Failed") }) else ItemStatus("done", it.conclusion.ifEmpty { it.reason.ifEmpty { tr("有结论", "Has result") } })
}

/** 点一行去哪：任务 / 线程 → 那个会话（线程带第几问）；ask → 主助手（移动端没有主助手页，展示结论）；PR → 外链 */
sealed class WorkTarget {
    data class Session(val sessionId: String, val threadIndex: Int? = null) : WorkTarget()
    object Assistant : WorkTarget()
    data class Url(val url: String) : WorkTarget()
    object None : WorkTarget()
}

fun workTarget(it: WorkItem): WorkTarget = when (it.kind) {
    "ask" -> WorkTarget.Assistant
    "pr" -> (it.links.url ?: it.links.prUrl)?.takeIf { u -> u.startsWith("https://") || u.startsWith("http://") }
        ?.let { u -> WorkTarget.Url(u) } ?: WorkTarget.None
    else -> {
        val sid = it.links.sessionId.ifEmpty { if (it.kind == "task") it.id else "" }
        if (sid.isEmpty()) WorkTarget.None
        else WorkTarget.Session(sid, if (it.kind == "thread") it.links.threadIndex else null)
    }
}

/* ---------------- 时间（web/src/time.ts 同口径） ---------------- */
/** 多久前：90 秒内按秒、90 分钟内按分、48 小时内按时，再往后按天。时间差与时区无关 */
fun ageText(ms: Long, now: Long): String {
    if (ms <= 0) return ""
    val s = maxOf(0L, Math.round((now - ms) / 1000.0))
    return when {
        s < 90 -> tr("${s}s 前", "${s}s ago")
        s < 5400 -> tr("${Math.round(s / 60.0)}m 前", "${Math.round(s / 60.0)}m ago")
        s < 172800 -> tr("${Math.round(s / 3600.0)}h 前", "${Math.round(s / 3600.0)}h ago")
        else -> tr("${Math.round(s / 86400.0)}d 前", "${Math.round(s / 86400.0)}d ago")
    }
}

/** 列表上的时间：48 小时内说多久前；更早的写日期时刻（MM/dd HH:mm），按 daemon 的时区（/api/state.timezone），不认手机本地 */
fun workTimeLabel(ms: Long, now: Long, timezone: String?): String {
    if (ms <= 0) return ""
    if (now - ms < 172_800_000L) return ageText(ms, now)
    val zone = runCatching { timezone?.takeIf { it.isNotBlank() }?.let { java.time.ZoneId.of(it) } }.getOrNull()
        ?: java.time.ZoneId.systemDefault()
    return java.time.format.DateTimeFormatter.ofPattern("MM/dd HH:mm").withZone(zone).format(java.time.Instant.ofEpochMilli(ms))
}

/** 行上的第二行：谁 · 多久前 */
fun workSubtitle(it: WorkItem, now: Long, timezone: String?): String =
    listOf(whoName(it), workTimeLabel(it.lastAt, now, timezone)).filter { s -> s.isNotEmpty() }.joinToString(" · ")

/** 线程卡进会话后定位：第一项起点 ≤ 这一问 ord 的最后一项（user 消息不折叠，通常正好落在那条上）；找不到是 -1 */
fun threadFeedIndex(feed: List<FeedItem>, ord: Int): Int = feed.indexOfLast { it.index <= ord }
