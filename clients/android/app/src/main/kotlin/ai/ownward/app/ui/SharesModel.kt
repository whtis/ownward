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
    archived: Boolean = false,
): List<ShareAdminItem> = items
    .filter { item ->
        if (item.archived != archived) return@filter false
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

private fun encodeSharePasscodeComponent(code: String): String {
    val sb = StringBuilder(code.length)
    for (b in code.toByteArray(Charsets.UTF_8)) {
        val c = b.toInt() and 0xFF
        val ok = (c in 'A'.code..'Z'.code) || (c in 'a'.code..'z'.code) || (c in '0'.code..'9'.code) ||
            c == '-'.code || c == '_'.code || c == '.'.code || c == '!'.code ||
            c == '~'.code || c == '*'.code || c == '\''.code || c == '('.code || c == ')'.code
        if (ok) sb.append(c.toChar())
        else sb.append(String.format(java.util.Locale.US, "%%%02X", c))
    }
    return sb.toString()
}

fun sharePlainUrl(item: ShareAdminItem): String {
    item.plainUrl?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
    val raw = item.url.trim()
    val hashIdx = raw.indexOf('#')
    return if (hashIdx >= 0) raw.substring(0, hashIdx) else raw
}

// daemon 未配置工作台域名时返回自己的 localhost。手机只把资料库路径接回已连接设备。
internal fun libraryUrl(target: String, base: String): String {
    if (base.isEmpty()) return target
    val path = target.removePrefix("http://localhost:4517").removePrefix("http://127.0.0.1:4517")
    return if (path.startsWith("/share/") || path.startsWith("/library?") || path.startsWith("/library/") ||
        path.startsWith("/library#") || path == "/library") base + path else target
}

internal fun sharePreviewUrl(item: ShareAdminItem, base: String): String {
    val direct = shareDirectUrl(item)
    if (!item.previewPath.startsWith("/share/")) return libraryUrl(direct, base)
    val fragment = if (item.visibility == "passcode" && "#code=" in direct) "#" + direct.substringAfter('#') else ""
    return base + item.previewPath.substringBefore('#') + fragment
}

fun shareDirectUrl(item: ShareAdminItem): String {
    val plain = sharePlainUrl(item)
    val code = item.passcode?.trim().orEmpty()
    if (item.visibility == "passcode" && code.isEmpty() && item.url.contains("#code=")) return item.url.trim()
    return if (item.visibility == "passcode" && code.isNotEmpty() && plain.isNotEmpty()) {
        "$plain#code=${encodeSharePasscodeComponent(code)}"
    } else {
        plain
    }
}

private fun shareZone(timezone: String?): java.time.ZoneId =
    runCatching { timezone?.takeIf { it.isNotBlank() }?.let { java.time.ZoneId.of(it) } }.getOrNull()
        ?: java.time.ZoneId.systemDefault()

fun formatShareExpiryDate(iso: String?, timezone: String? = null): String {
    val raw = iso?.trim().orEmpty()
    if (raw.isEmpty()) return ""
    val ms = isoMsOrNull(raw)
    if (ms != null) {
        return java.time.Instant.ofEpochMilli(ms).atZone(shareZone(timezone)).toLocalDate().toString()
    }
    return if (raw.length >= 10) raw.take(10) else ""
}

fun defaultCustomExpiryDate(
    item: ShareAdminItem,
    nowMs: Long = System.currentTimeMillis(),
    timezone: String? = null,
): String {
    val zone = shareZone(timezone)
    if (!item.expired) {
        val expMs = isoMsOrNull(item.expiresAt)
        if (expMs != null && expMs > nowMs) {
            return java.time.Instant.ofEpochMilli(expMs).atZone(zone).toLocalDate().toString()
        }
    }
    return java.time.Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate().plusDays(7).toString()
}

fun validateShareCustomDate(
    raw: String,
    nowMs: Long = System.currentTimeMillis(),
    timezone: String? = null,
): String? {
    val trimmed = raw.trim()
    val date = runCatching { java.time.LocalDate.parse(trimmed) }.getOrNull()
        ?: return tr("请输入有效日期（YYYY-MM-DD）", "Enter a valid date (YYYY-MM-DD)")
    val today = java.time.Instant.ofEpochMilli(nowMs).atZone(shareZone(timezone)).toLocalDate()
    if (date.isBefore(today)) {
        return tr("到期时间不能早于当前时间", "Expiry cannot be in the past")
    }
    return null
}

fun formatShareCopyBundle(item: ShareAdminItem, timezone: String? = null): String {
    val direct = shareDirectUrl(item)
    val lines = mutableListOf(item.title, tr("链接：$direct", "Link: $direct"))
    if (item.visibility == "passcode" && !item.passcode.isNullOrEmpty()) {
        lines += tr("访问码：${item.passcode}（点链自动填入）", "Passcode: ${item.passcode} (auto-fills from link)")
    }
    val day = formatShareExpiryDate(item.expiresAt, timezone)
    if (day.isNotEmpty()) {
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

internal fun shareSelectionCurrent(visible: List<ShareAdminItem>, selected: List<ShareAdminItem>): Boolean {
    val tags = visible.associate { it.token to it.stateTag }
    return selected.size in 1..200 && selected.all { it.stateTag.isNotBlank() && tags[it.token] == it.stateTag }
}
