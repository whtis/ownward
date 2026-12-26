package ai.ownward.app.ui

import ai.ownward.app.data.Decision
import ai.ownward.app.data.PinnedSession
import ai.ownward.app.data.WorkItem

internal enum class BoardFilter {
    ACTIVE, WAITING, FAILED, REVIEW, RUNNING, PINNED, READ;

    val label get() = when (this) {
        ACTIVE -> tr("跟进中", "Following")
        WAITING -> tr("需要你", "Needs you")
        FAILED -> tr("异常", "Issues")
        REVIEW -> tr("新结果", "New results")
        RUNNING -> tr("进行中", "Running")
        PINNED -> tr("置顶", "Pinned")
        READ -> tr("最近看过", "Recently read")
    }
}

internal data class BoardRow(
    val id: String,
    val item: WorkItem?,
    val state: BoardFilter,
    val pinned: Boolean,
    val at: Long,
    val requests: List<Decision>,
    val waiting: Int,
) {
    fun matches(filter: BoardFilter) = when (filter) {
        BoardFilter.ACTIVE -> state != BoardFilter.READ
        BoardFilter.PINNED -> pinned
        else -> state == filter
    }

    val unmapped get() = requests.firstOrNull()?.let { it.workItemId == null } == true
    val destination: String? get() {
        if (unmapped) return null
        if (item == null || id.startsWith("as:") || id.startsWith("room:")) return id
        val target = workTarget(item) as? WorkTarget.Session ?: return id
        return target.threadIndex?.let { "${target.sessionId}#$it" } ?: target.sessionId
    }
}

internal data class BoardGroup(val id: String, val parent: WorkItem?, val rows: List<BoardRow>)

internal fun BoardRow.carriedOver(now: Long, timezone: String?): Boolean {
    val start = item?.startedAt?.let(::isoMsOrNull) ?: at
    if (state == BoardFilter.READ || start <= 0 || start >= now) return false
    val zone = runCatching { timezone?.let { java.time.ZoneId.of(it) } }.getOrNull() ?: java.time.ZoneId.systemDefault()
    return java.time.Instant.ofEpochMilli(start).atZone(zone).toLocalDate() <
        java.time.Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
}

// 与 web/src/today/board-model.ts 对齐。匹配到的请求只给一条具体执行轮；显式 null 不按 session 猜归属。
private fun indexBoardRequests(items: List<WorkItem>, pending: List<Decision>): Map<String, List<Decision>> {
    val explicit = mutableMapOf<String, String>()
    val targets = mutableMapOf<String, WorkItem>()
    for (item in items) {
        item.decisionIds.forEach { explicit[it] = item.id }
        val sid = item.links.sessionId.ifBlank { item.id }
        val old = targets[sid]
        val index = item.links.threadIndex ?: -1
        if (old == null || index > (old.links.threadIndex ?: -1) ||
            (item.links.threadIndex == old.links.threadIndex && item.lastAt > old.lastAt)) targets[sid] = item
        if (sid != item.id) targets[item.id] = item
    }
    return pending.filter { it.state == "pending" && it.id.isNotEmpty() }.distinctBy { it.id }
        .sortedBy { it.requestedAt }.groupBy { d ->
            val fallback = d.taskId.ifBlank { d.sessionId }
            when (d.workItemId) {
                null -> d.pendingKey
                "" -> explicit[d.id] ?: targets[d.taskId]?.id ?: targets[d.sessionId]?.id ?: fallback
                else -> d.workItemId
            }
        }
}

internal fun sessionBoard(items: List<WorkItem>, pending: List<Decision>, pins: List<PinnedSession> = emptyList()): List<BoardGroup> {
    val pool = items.filterNot(::isPrWorkItem).associateBy { it.id }.toMutableMap()
    val claimed = mutableSetOf<String>()
    val fallback = mutableSetOf<String>()
    val tasks = pool.values.filter { it.kind != "ask" && it.room == null && !it.id.startsWith("room:") }
    val bySession = tasks.groupBy { it.links.sessionId.ifBlank { it.id } }
    val byUrgency = compareBy<WorkItem>({ childUrgency(it) }, { -it.lastAt })
    for (pin in pins.sortedByDescending { it.pinnedAt }) {
        if (pin.ref.isBlank() || pin.kind !in setOf("task", "room")) continue
        val id = if (pin.kind == "room") "room:${pin.ref}" else pin.ref
        val resident = if (pin.kind == "room") pool[id] ?: pool.values.find { it.room?.id == pin.ref }
            else bySession[id]?.minWithOrNull(byUrgency) ?: pool[id]
        if (resident == null) {
            pool[id] = pinnedFallbackWorkItem(pin)
            fallback += id
        }
        claimed += resident?.id ?: id
    }
    val requests = indexBoardRequests(pool.values.toList(), pending)
    val childStatuses = mutableMapOf<String, MutableSet<String>>()
    for (item in pool.values) {
        val root = item.collaboration?.rootTaskId ?: continue
        if (root == item.id) continue
        val states = childStatuses.getOrPut(root) { mutableSetOf() }
        states += item.column
        if (item.pending > 0 || item.id in requests || item.failed || item.nodes.any { it.state == "failed" }) states += "needs-you"
    }
    val groups = linkedMapOf<String, MutableList<BoardRow>>()
    for (id in pool.keys + requests.keys) {
        if (id.isBlank()) continue
        val item = pool[id]
        val collab = item?.collaboration
        val ds = requests[id].orEmpty()
        val kids = childStatuses[id]
        val delegated = item != null && kids?.contains(item.column) == true && collab?.ownColumn != null && item.column != collab.ownColumn
        val column = if (delegated) collab?.ownColumn else item?.column
        val failed = if (delegated) collab?.ownFailed == true else item?.failed == true || item?.nodes?.any { it.state == "failed" } == true
        val waiting = maxOf(ds.size, item?.pending ?: 0, if (column == "needs-you" && !failed) 1 else 0)
        val seen = (collab?.ownSeen ?: item?.seen) == true && item?.manualUnread != true
        val pinned = id in claimed
        val state = when {
            waiting > 0 -> BoardFilter.WAITING
            failed -> BoardFilter.FAILED
            column == "running" -> BoardFilter.RUNNING
            !seen -> BoardFilter.REVIEW
            pinned -> BoardFilter.PINNED
            else -> BoardFilter.READ
        }
        if (item?.kind == "ask" && kids != null && (state == BoardFilter.REVIEW || state == BoardFilter.READ) && !item.manualUnread) continue
        if (item?.automated == true && !pinned && waiting == 0 && !failed && !item.manualUnread) continue
        val group = collab?.rootTaskId ?: item?.family?.key?.takeIf { it.isNotBlank() }?.let { "family:$it" } ?: id
        val at = ds.firstOrNull()?.let { isoMsOrNull(it.requestedAt) } ?: if (id in fallback) 0L else item?.lastAt ?: 0L
        groups.getOrPut(group) { mutableListOf() } += BoardRow(id, item, state, pinned, at, ds, waiting)
    }
    val order = compareBy<BoardRow>({ !it.unmapped }, { it.state }, { if (it.state == BoardFilter.WAITING) it.at else -it.at })
    return groups.map { (id, rows) ->
        BoardGroup(id, pool[id]?.takeIf { it.collaboration != null }, rows.sortedWith(order))
    }.sortedWith { a, b -> order.compare(a.rows.first(), b.rows.first()) }
}
