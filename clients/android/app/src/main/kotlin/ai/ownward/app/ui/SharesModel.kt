package ai.ownward.app.ui

import ai.ownward.app.data.ShareAdminItem
import ai.ownward.app.data.ShareSource
import kotlin.math.ceil
import kotlin.math.roundToLong

// 资料库 · 分享管理纯逻辑（对应 web/src/library/shares-model.ts 与 ios UI/SharesModel.swift；不碰 Compose）

enum class ShareVisibilityFilter(val raw: String) {
    ALL("all"), PASSCODE("passcode"), LINK("link"), PRIVATE("private");
    val label: String get() = when (this) {
        ALL -> tr("全部", "All")
        PASSCODE -> tr("凭码", "Passcode")
        LINK -> tr("免登", "Link")
        PRIVATE -> tr("私密", "Private")
    }
}

fun shareVisibilityShortLabel(visibility: String): String = when (visibility) {
    "passcode" -> tr("凭码", "Passcode")
    "link" -> tr("免登", "Link")
    else -> tr("私密", "Private")
}

fun shareRevisionOf(item: ShareAdminItem): Int =
    item.revision?.takeIf { it >= 1 } ?: 1

fun shareStorageBytes(item: ShareAdminItem): Long {
    item.storageBytes?.takeIf { it >= 0 }?.let { return it }
    return maxOf(0L, item.bytes) + item.revisions.sumOf { maxOf(0L, it.bytes) }
}

fun shareActivityMs(item: ShareAdminItem): Long {
    isoMsOrNull(item.updatedAt)?.let { return it }
    isoMsOrNull(item.createdAt)?.let { return it }
    return 0L
}

fun matchesShareQuery(item: ShareAdminItem, query: String): Boolean {
    val q = query.trim().lowercase()
    if (q.isEmpty()) return true
    val terms = q.split(Regex("\\s+")).filter { it.isNotEmpty() }
    val hay = listOf(
        item.title,
        item.summary,
        item.changeNote.orEmpty(),
        item.slug,
        item.token,
        item.source?.roleName.orEmpty(),
        item.source?.roleId.orEmpty(),
        item.source?.taskId.orEmpty(),
        item.source?.threadId.orEmpty(),
    ).filter { it.isNotEmpty() }.joinToString(" ").lowercase()
    return terms.all { hay.contains(it) }
}

fun filterShares(
    items: List<ShareAdminItem>,
    query: String = "",
    visibility: ShareVisibilityFilter = ShareVisibilityFilter.ALL,
    hideExpired: Boolean = false,
): List<ShareAdminItem> = items
    .filter { item ->
        if (hideExpired && item.expired) return@filter false
        if (visibility != ShareVisibilityFilter.ALL && item.visibility != visibility.raw) return@filter false
        matchesShareQuery(item, query)
    }
    .sortedWith { a, b ->
        val ma = shareActivityMs(a); val mb = shareActivityMs(b)
        if (ma != mb) mb.compareTo(ma) else b.createdAt.compareTo(a.createdAt)
    }

data class ShareDuplicateGroup(
    val key: String,
    val kind: String, // task | thread
    val sourceId: String,
    val label: String,
    val items: List<ShareAdminItem>,
    val latest: ShareAdminItem,
    val older: List<ShareAdminItem>,
    val olderBytes: Long,
    val totalBytes: Long,
)

fun findDuplicateShareGroups(items: List<ShareAdminItem>): List<ShareDuplicateGroup> {
    data class Bucket(val kind: String, val sourceId: String, val items: MutableList<ShareAdminItem>)
    val buckets = LinkedHashMap<String, Bucket>()
    for (item in items) {
        val src = item.source ?: continue
        val tid = src.taskId?.trim().orEmpty()
        val th = src.threadId?.trim().orEmpty()
        val meta = when {
            tid.isNotEmpty() -> Triple("task:$tid", "task", tid)
            th.isNotEmpty() -> Triple("thread:$th", "thread", th)
            else -> null
        } ?: continue
        buckets.getOrPut(meta.first) { Bucket(meta.second, meta.third, mutableListOf()) }.items += item
    }
    val groups = mutableListOf<ShareDuplicateGroup>()
    for ((key, b) in buckets) {
        if (b.items.size < 2) continue
        val sorted = b.items.sortedWith { a, c ->
            val ma = shareActivityMs(a); val mc = shareActivityMs(c)
            if (ma != mc) mc.compareTo(ma)
            else {
                val ra = shareRevisionOf(a); val rc = shareRevisionOf(c)
                if (ra != rc) rc.compareTo(ra) else c.createdAt.compareTo(a.createdAt)
            }
        }
        val latest = sorted.first()
        val older = sorted.drop(1)
        val roleLabel = latest.source?.roleName?.takeIf { it.isNotEmpty() } ?: latest.source?.roleId.orEmpty()
        val idLabel = if (b.kind == "task") tr("任务 ${b.sourceId}", "Task ${b.sourceId}")
        else tr("主对话 ${b.sourceId.take(10)}", "Main chat ${b.sourceId.take(10)}")
        val label = if (roleLabel.isEmpty()) idLabel else "$roleLabel · $idLabel"
        val olderBytes = older.sumOf(::shareStorageBytes)
        val totalBytes = sorted.sumOf(::shareStorageBytes)
        groups += ShareDuplicateGroup(key, b.kind, b.sourceId, label, sorted, latest, older, olderBytes, totalBytes)
    }
    return groups.sortedByDescending { shareActivityMs(it.latest) }
}

data class ShareValidityInfo(
    val text: String,
    val tone: String, // permanent | ok | soon | expired
)

fun shareValidityInfo(item: ShareAdminItem, nowMs: Long = System.currentTimeMillis()): ShareValidityInfo {
    if (item.expired) return ShareValidityInfo(tr("已过期", "Expired"), "expired")
    val exp = item.expiresAt?.takeIf { it.isNotEmpty() }
        ?: return ShareValidityInfo(tr("永久", "Permanent"), "permanent")
    val expMs = isoMsOrNull(exp)
        ?: return if (item.expired) ShareValidityInfo(tr("已过期", "Expired"), "expired")
        else ShareValidityInfo(tr("永久", "Permanent"), "permanent")
    if (item.expired || expMs <= nowMs) {
        return ShareValidityInfo(tr("已过期", "Expired"), "expired")
    }
    val diff = expMs - nowMs
    val dayMs = 86_400_000L
    val hourMs = 3_600_000L
    if (diff < dayMs) {
        val hours = maxOf(1, ceil(diff.toDouble() / hourMs.toDouble()).toInt())
        return ShareValidityInfo(tr("剩余 $hours 小时", "${hours}h left"), "soon")
    }
    val days = ceil(diff.toDouble() / dayMs.toDouble()).toInt()
    return ShareValidityInfo(tr("剩余 $days 天", "${days}d left"), if (days <= 3) "soon" else "ok")
}

fun shareSourceLabel(source: ShareSource?): String {
    if (source == null) return ""
    if (!source.roleName.isNullOrEmpty()) return source.roleName
    if (!source.roleId.isNullOrEmpty()) return source.roleId
    if (!source.threadId.isNullOrEmpty()) return tr("主对话", "Main chat")
    if (!source.taskId.isNullOrEmpty()) return tr("原任务", "Source task")
    return ""
}

fun formatShareCopyBundle(item: ShareAdminItem): String {
    val lines = mutableListOf(item.title, tr("链接：${item.url}", "Link: ${item.url}"))
    if (!item.passcode.isNullOrEmpty()) {
        lines += tr("访问码：${item.passcode}", "Passcode: ${item.passcode}")
    }
    val exp = item.expiresAt?.takeIf { it.isNotEmpty() }
    if (exp != null) {
        val day = exp.take(10)
        lines += tr("有效期至：$day", "Expires: $day")
    } else {
        lines += tr("有效期：永久有效", "Expires: Permanent")
    }
    return lines.joinToString("\n")
}

fun formatShareBytes(bytes: Long): String {
    if (bytes <= 0L) return "0 B"
    if (bytes < 1024L) return "$bytes B"
    if (bytes < 1024L * 1024L) {
        val kb = bytes.toDouble() / 1024.0
        return if (bytes < 10L * 1024L) String.format(java.util.Locale.US, "%.1f KB", kb)
        else "${kb.roundToLong()} KB"
    }
    return String.format(java.util.Locale.US, "%.1f MB", bytes.toDouble() / (1024.0 * 1024.0))
}
