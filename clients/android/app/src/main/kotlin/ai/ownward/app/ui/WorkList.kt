package ai.ownward.app.ui

import ai.ownward.app.R
import ai.ownward.app.data.ApiException
import ai.ownward.app.data.AppJson
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.PinnedSession
import ai.ownward.app.data.WorkItem
import ai.ownward.app.data.WorkItemsPayload
import ai.ownward.app.data.WorkSnapshotOrder
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.foundation.border
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive

/**
 * 「工作」页的数据：GET /api/work/items 打底（30s 兜底轮询），SSE `work` 到了整份替换（服务端节流 1s）。
 * 时间按 /api/state.timezone 格式化。
 */
@Stable
class WorkListState(private val client: OwnwardClient) {
    var payload by mutableStateOf<WorkItemsPayload?>(null)
        private set
    var pinned by mutableStateOf<List<PinnedSession>>(emptyList())
        private set
    var error by mutableStateOf<String?>(null)
    var timezone by mutableStateOf<String?>(null)
        private set
    var assistantName by mutableStateOf("Ownward")
        private set

    private val order = WorkSnapshotOrder()
    private var pinRequest = 0L
    private var optimisticBase: WorkItemsPayload? = null

    private fun receive(next: WorkItemsPayload, request: WorkSnapshotOrder.Request? = null, stream: WorkSnapshotOrder.Stream? = null) {
        when (order.receive(next, request, stream)) {
            WorkSnapshotOrder.Result.APPLY -> {
                payload = next
                next.pinned?.let {
                    pinRequest++
                    pinned = it
                }
            }
            WorkSnapshotOrder.Result.UNCHANGED -> {
                // 写入失败后的整拉可能命中同版缓存。只撤销乐观修改，不采信同版返回的另一份正文。
                optimisticBase?.let { payload = it }
            }
            WorkSnapshotOrder.Result.CONFIRMED -> {
                error = null
                return
            }
            WorkSnapshotOrder.Result.IGNORE -> return
        }
        optimisticBase = null
        error = null
    }

    suspend fun refresh() {
        val request = order.beginRequest()
        try {
            val next = client.workItems()
            currentCoroutineContext().ensureActive()
            receive(next, request)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            if (order.isCurrent(request)) error = e.message
        }
    }

    suspend fun refreshPinned() {
        val request = ++pinRequest
        runCatching { client.pinnedSessions() }.onSuccess {
            currentCoroutineContext().ensureActive()
            if (request == pinRequest) pinned = it.pinned
        }
    }

    suspend fun loadTimezone() {
        runCatching { client.state() }.onSuccess {
            timezone = it.timezone
            assistantName = it.assistantName?.trim()?.takeIf(String::isNotEmpty) ?: "Ownward"
        }
    }

    /** SSE 循环：断线 3s 重连；`work` 帧解不出就退回整拉一次（不让坏帧把列表停在旧状态） */
    suspend fun stream() {
        while (true) {
            try {
                var source: WorkSnapshotOrder.Stream? = null
                client.events().collect { (ev, data) ->
                    currentCoroutineContext().ensureActive()
                    if (source == null) source = order.beginStream()
                    if (ev == "work") {
                        val next = runCatching { AppJson.decodeFromString<WorkItemsPayload>(data) }.getOrNull()
                        if (next != null) receive(next, stream = source) else refresh()
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
            }
            delay(3000)
        }
    }

    private fun applyOptimisticSeen(ids: Set<String>, seen: Boolean) {
        val cur = payload ?: return
        if (optimisticBase == null) optimisticBase = cur
        payload = cur.copy(
            items = cur.items.map { it ->
                if (it.id !in ids) it
                else it.copy(
                    seen = seen,
                    fresh = !seen,
                    manualUnread = !seen,
                    unreadCount = null,
                    collaboration = if (it.collaboration?.rootTaskId == it.id) it.collaboration.copy(ownSeen = seen) else it.collaboration,
                )
            },
        )
    }

    /** 标已读；409 WORK_ITEM_GONE = 卡已经不在看板上，整拉一次就好，不报错 */
    suspend fun markSeen(ids: List<String>) {
        val unique = ids.filter { it.isNotEmpty() }.distinct()
        if (unique.isEmpty()) return
        applyOptimisticSeen(unique.toSet(), seen = true)
        try {
            client.workItemsSeen(unique)
        } catch (e: ApiException) {
            if (e.errorCode != "WORK_ITEM_GONE") error = e.message
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            error = e.message
        }
        refresh()
    }

    /** 手动标为未读（多端持久化同步） */
    suspend fun markUnread(ids: List<String>): Boolean {
        val unique = ids.filter { it.isNotEmpty() }.distinct()
        if (unique.isEmpty()) return false
        applyOptimisticSeen(unique.toSet(), seen = false)
        var ok = true
        try {
            client.workItemsUnread(unique)
        } catch (e: ApiException) {
            if (e.errorCode != "WORK_ITEM_GONE") {
                error = e.message
                ok = false
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            error = e.message
            ok = false
        }
        refresh()
        return ok
    }

    /** 安全一键「全部已读」：只清除普通未读，严格保留待处理（待回复/待确认/出错）；返回 (marked, preservedActionCount) 供撤销 */
    suspend fun markAllPlainUnread(ids: List<String>, includeAutomated: Boolean = false): Pair<List<String>, Int>? {
        val unique = ids.filter { it.isNotEmpty() }.distinct()
        if (unique.isEmpty()) return null
        applyOptimisticSeen(unique.toSet(), seen = true)
        var marked = unique
        var preserved = 0
        try {
            val res = client.workItemsSeenAll(unique, includeAutomated = includeAutomated)
            marked = res.marked
            preserved = res.preservedActionCount
        } catch (e: ApiException) {
            if (e.code == 404 || e.code == 405) {
                try {
                    client.workItemsSeen(unique)
                } catch (inner: ApiException) {
                    if (inner.errorCode == "WORK_ITEM_GONE") marked = emptyList()
                    else {
                        error = inner.message
                        refresh()
                        return null
                    }
                } catch (inner: Exception) {
                    if (inner is CancellationException) throw inner
                    error = inner.message
                    refresh()
                    return null
                }
            } else {
                error = e.message
                refresh()
                return null
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            error = e.message
            refresh()
            return null
        }
        refresh()
        return marked to preserved
    }

    suspend fun togglePin(it: WorkItem) {
        val pair = pinRefOfItem(it) ?: return
        val nextPin = !isItemPinned(it, pinned)
        try {
            val result = client.setSessionPinned(
                kind = pair.first,
                ref = pair.second,
                pin = nextPin,
                project = it.who.project.takeIf { s -> s.isNotEmpty() },
                title = it.title.takeIf { s -> s.isNotEmpty() },
            )
            if (!result.ok) error(result.msg.ifBlank { tr("置顶操作失败", "Pin action failed") })
            refreshPinned()
            refresh()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            error = e.message
        }
    }

    suspend fun archive(it: WorkItem): String? {
        val targetId = mobileArchiveTargetId(it)
        if (targetId.isEmpty()) return null
        val cur = payload
        if (cur != null) {
            if (optimisticBase == null) optimisticBase = cur
            payload = cur.copy(
                items = cur.items.filterNot { x -> x.id == it.id || x.id == targetId || mobileArchiveTargetId(x) == targetId },
                archivedCount = (cur.archivedCount ?: 0) + 1,
            )
        }
        return try {
            client.archiveSessions(listOf(targetId), restore = false)
            refresh()
            targetId
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            error = e.message
            refresh()
            null
        }
    }

    suspend fun restoreSession(id: String): Boolean {
        if (id.isEmpty()) return false
        return try {
            client.archiveSessions(listOf(id), restore = true)
            refresh()
            true
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            error = e.message
            refresh()
            false
        }
    }
}

@Composable
fun WorkListEffects(state: WorkListState) {
    LaunchedEffect(state) { state.loadTimezone() }
    LaunchedEffect(state) { state.refreshPinned() }
    LaunchedEffect(state) { state.stream() }
    Poller(key = "work-items") {
        state.refresh()
        30_000L
    }
}

internal fun hexColor(hex: String): Color = runCatching { Color(android.graphics.Color.parseColor(hex)) }.getOrDefault(Color.Gray)

fun LazyListScope.workListItems(
    groups: List<WorkGroup>,
    timezone: String?,
    expandedSeen: Set<String>,
    onToggleSeen: (String) -> Unit,
    onOpen: (WorkItem) -> Unit,
    onMarkSeen: (List<String>) -> Unit,
    allItems: List<WorkItem> = emptyList(),
    pendingSessionIds: List<String> = emptyList(),
    highlightId: String? = null,
    searching: Boolean = false,
    expandedSubtasks: Map<String, Boolean> = emptyMap(),
    onToggleSubtasks: (String, Boolean) -> Unit = { _, _ -> },
    expandedPinned: Boolean = false,
    onTogglePinnedExpand: () -> Unit = {},
    onLongClickItem: ((WorkItem, MobileRowSignal) -> Unit)? = null,
) {
    val now = System.currentTimeMillis()
    val pendingSet = pendingSessionIds.filter { it.isNotEmpty() }.toSet()
    val delegatedParents = mobileDelegatedParents(allItems, pendingSessionIds)
    fun isSubExpanded(parentId: String, children: List<WorkItem>): Boolean {
        if (children.isEmpty()) return false
        if (searching) return true
        if (!highlightId.isNullOrEmpty() && children.any { it.id == highlightId }) return true
        return expandedSubtasks[parentId] ?: hasActiveSubtask(children, highlightId)
    }

    groups.forEach { g ->
        item(key = "wg-" + g.key) {
            Row(Modifier.fillMaxWidth().padding(end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (g.key == "pinned") {
                    Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
                        Spacer(Modifier.width(16.dp))
                        Icon(
                            Icons.Outlined.PushPin,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(14.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            "${g.label} ${g.items.size}",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(vertical = 8.dp),
                        )
                    }
                } else {
                    Box(Modifier.weight(1f)) { SectionHeader(g.label + if (g.items.isNotEmpty()) " ${g.items.size}" else "") }
                }
            }
        }
        val visibleItems = if (g.key == "pinned" && !expandedPinned && !searching && g.items.size > MOBILE_PIN_CAP) {
            g.items.take(MOBILE_PIN_CAP)
        } else g.items
        val hiddenPinned = if (g.key == "pinned") (g.items.size - visibleItems.size).coerceAtLeast(0) else 0
        visibleItems.forEach { parent ->
            val children = g.childrenByRoot[parent.id].orEmpty()
            val subOpen = isSubExpanded(parent.id, children)
            val ownSig = mobileRowSignal(parent, delegatedParents, pendingSet, hasVisibleChildren = children.isNotEmpty())
            val childrenAgg = aggregateMobileSubtasksSignal(children, delegatedParents, pendingSet)
            val displaySig = effectiveMobileParentSignal(ownSig, childrenAgg, subOpen)
            item(key = "wi-" + g.key + "-" + parent.id) {
                WorkRow(
                    it = parent,
                    now = now,
                    timezone = timezone,
                    signal = displaySig,
                    isDelegatedParent = parent.id in delegatedParents,
                    onOpen = { onOpen(parent) },
                    onDismiss = if (canQuickDismiss(parent)) ({ onMarkSeen(listOf(parent.id)) }) else null,
                    onLongClick = if (onLongClickItem != null) ({ onLongClickItem(parent, ownSig) }) else ({ onMarkSeen(listOf(parent.id)) }),
                    highlight = parent.id == highlightId,
                    subtasksCount = children.size,
                    subtasksExpanded = subOpen,
                    subtasksAgg = childrenAgg,
                    onToggleSubtasks = if (children.isNotEmpty()) ({ onToggleSubtasks(parent.id, !subOpen) }) else null,
                )
            }
            if (subOpen) {
                children.forEach { child ->
                    val childSig = mobileRowSignal(child, delegatedParents, pendingSet, hasVisibleChildren = false)
                    item(key = "wic-" + g.key + "-" + parent.id + "-" + child.id) {
                        WorkRow(
                            it = child,
                            now = now,
                            timezone = timezone,
                            signal = childSig,
                            onOpen = { onOpen(child) },
                            onDismiss = if (!child.seen && canQuickDismiss(child)) ({ onMarkSeen(listOf(child.id)) }) else null,
                            onLongClick = if (onLongClickItem != null) ({ onLongClickItem(child, childSig) }) else if (!child.seen) ({ onMarkSeen(listOf(child.id)) }) else null,
                            highlight = child.id == highlightId,
                            isChild = true,
                        )
                    }
                }
            }
        }
        if (hiddenPinned > 0) {
            item(key = "wg-pinned-more") {
                TextButton(onClick = onTogglePinnedExpand, modifier = Modifier.padding(horizontal = 8.dp)) {
                    Text(tr("展开其余 $hiddenPinned 条", "Show $hiddenPinned more"), style = MaterialTheme.typography.labelSmall)
                }
            }
        }
        if (g.seen.isNotEmpty()) {
            val open = searching || g.key in expandedSeen
            if (!searching) item(key = "wg-seen-" + g.key) {
                TextButton(onClick = { onToggleSeen(g.key) }, modifier = Modifier.padding(horizontal = 8.dp)) {
                    Text((if (open) tr("收起", "Collapse") else tr("已读 ${g.seen.size} 项", "${g.seen.size} read")), style = MaterialTheme.typography.labelSmall)
                }
            }
            if (open) {
                g.seen.forEach { parent ->
                    val children = g.childrenByRoot[parent.id].orEmpty()
                    val subOpen = isSubExpanded(parent.id, children)
                    val ownSig = mobileRowSignal(parent, delegatedParents, pendingSet, hasVisibleChildren = children.isNotEmpty())
                    val childrenAgg = aggregateMobileSubtasksSignal(children, delegatedParents, pendingSet)
                    val displaySig = effectiveMobileParentSignal(ownSig, childrenAgg, subOpen)
                    item(key = "ws-" + parent.id) {
                        WorkRow(
                            it = parent,
                            now = now,
                            timezone = timezone,
                            signal = displaySig,
                            isDelegatedParent = parent.id in delegatedParents,
                            onOpen = { onOpen(parent) },
                            onDismiss = null,
                            onLongClick = if (onLongClickItem != null) ({ onLongClickItem(parent, ownSig) }) else null,
                            highlight = parent.id == highlightId,
                            subtasksCount = children.size,
                            subtasksExpanded = subOpen,
                            subtasksAgg = childrenAgg,
                            onToggleSubtasks = if (children.isNotEmpty()) ({ onToggleSubtasks(parent.id, !subOpen) }) else null,
                        )
                    }
                    if (subOpen) {
                        children.forEach { child ->
                            val childSig = mobileRowSignal(child, delegatedParents, pendingSet, hasVisibleChildren = false)
                            item(key = "wsc-" + parent.id + "-" + child.id) {
                                WorkRow(
                                    it = child,
                                    now = now,
                                    timezone = timezone,
                                    signal = childSig,
                                    onOpen = { onOpen(child) },
                                    onDismiss = null,
                                    onLongClick = if (onLongClickItem != null) ({ onLongClickItem(child, childSig) }) else null,
                                    highlight = child.id == highlightId,
                                    isChild = true,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun WorkRow(
    it: WorkItem,
    now: Long,
    timezone: String?,
    signal: MobileRowSignal,
    isDelegatedParent: Boolean = false,
    onOpen: () -> Unit,
    onDismiss: (() -> Unit)?,
    onLongClick: (() -> Unit)? = null,
    highlight: Boolean = false,
    isChild: Boolean = false,
    subtasksCount: Int = 0,
    subtasksExpanded: Boolean = false,
    subtasksAgg: MobileSubtasksAggregate? = null,
    onToggleSubtasks: (() -> Unit)? = null,
) {
    val color = hexColor(itemColor(it))
    val st = if (isDelegatedParent) {
        val ownCol = it.collaboration?.ownColumn
        if (ownCol == "running" || (it.collaboration?.running ?: 0) > 0) {
            ItemStatus("run", it.reason.ifEmpty { tr("在办", "In progress") })
        } else {
            ItemStatus("done", it.conclusion)
        }
    } else itemStatus(it)
    val emphasized = signal.kind != MobileSignalKind.READ
    val subActive = subtasksAgg != null && subtasksAgg.kind != "none"
    val subToneColor = when {
        subtasksExpanded || subtasksAgg == null -> ownwardColors.TextDim
        subtasksAgg.kind == "action" -> if (subtasksAgg.actionTag?.isDanger == true) ownwardColors.Danger else ownwardColors.Warn
        subtasksAgg.kind == "unread" -> ownwardColors.Accent
        subtasksAgg.kind == "running" -> ownwardColors.Success
        else -> ownwardColors.TextDim
    }
    val avatarSize = if (isChild) 24.dp else 32.dp
    Row(
        Modifier
            .fillMaxWidth()
            .then(if (isChild) Modifier.height(IntrinsicSize.Min) else Modifier)
            // ＋ 新建刚发出去的那张：铺一层主色淡底，一眼找到
            .background(if (highlight) MaterialTheme.colorScheme.primary.copy(alpha = 0.10f) else Color.Transparent),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (isChild) {
            Spacer(Modifier.width(30.dp))
            Box(
                Modifier
                    .width(1.dp)
                    .fillMaxHeight()
                    .background(ownwardColors.Outline),
            )
            Spacer(Modifier.width(10.dp))
        }
        Row(
            Modifier
                .weight(1f)
                .combinedClickable(onClick = onOpen, onLongClick = onLongClick, onLongClickLabel = if (onLongClick != null) tr("更多操作", "More actions") else null)
                .padding(
                    start = if (isChild) 4.dp else 16.dp,
                    end = 16.dp,
                    top = if (isChild) 6.dp else 8.dp,
                    bottom = if (isChild) 6.dp else 8.dp,
                ),
            verticalAlignment = Alignment.Top,
        ) {
            // 角色色头像：淡底 + 色字；主助手统一使用柴犬掌柜阿柴头像
            if (it.kind == "ask") {
                Image(
                    painter = painterResource(R.drawable.achai_avatar),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.size(avatarSize).clip(RoundedCornerShape(8.dp)),
                )
            } else {
                Box(
                    Modifier.size(avatarSize).background(color.copy(alpha = 0.16f), CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        avatarText(it),
                        color = color,
                        style = if (isChild) MaterialTheme.typography.labelSmall else MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold,
                    )
                }
            }
            Spacer(Modifier.width(if (isChild) 10.dp else 12.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        workHeadline(it),
                        style = if (isChild) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
                        fontWeight = if (emphasized) FontWeight.SemiBold else FontWeight.Normal,
                        color = if (signal.kind == MobileSignalKind.READ) ownwardColors.Text.copy(alpha = 0.82f) else ownwardColors.Text,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    if (!isChild && subtasksCount > 0 && onToggleSubtasks != null) {
                        val badgeDesc = if (subtasksExpanded) {
                            tr("$subtasksCount 个子任务，点击收起", "$subtasksCount subtasks, tap to collapse")
                        } else {
                            tr("$subtasksCount 个子任务，点击展开", "$subtasksCount subtasks, tap to expand")
                        }
                        Box(
                            Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(if (subtasksExpanded) ownwardColors.Surface3 else ownwardColors.Surface2)
                                .border(
                                    width = 1.dp,
                                    color = if (subActive && !subtasksExpanded) subToneColor.copy(alpha = 0.45f) else if (subActive) ownwardColors.Outline else ownwardColors.OutlineFaint,
                                    shape = RoundedCornerShape(6.dp),
                                )
                                .clickable(onClick = onToggleSubtasks)
                                .semantics { contentDescription = badgeDesc }
                                .padding(horizontal = 7.dp, vertical = 2.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                "↳ $subtasksCount",
                                style = MaterialTheme.typography.labelSmall,
                                color = if (subtasksExpanded) ownwardColors.Text else if (subActive) subToneColor else ownwardColors.TextDim,
                                fontWeight = if (subActive) FontWeight.SemiBold else FontWeight.Medium,
                            )
                        }
                    }
                    RowSignalBadge(signal)
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        workSubtitle(it, now, timezone),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    if (onDismiss != null) {
                        Box(
                            Modifier
                                .size(24.dp)
                                .clip(CircleShape)
                                .clickable(onClick = onDismiss),
                            contentAlignment = Alignment.CenterEnd,
                        ) {
                            Icon(
                                Icons.Filled.Close,
                                contentDescription = if (it.kind == "pr") tr("不再提醒", "Dismiss PR") else tr("忽略", "Dismiss"),
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(15.dp),
                            )
                        }
                    }
                }
                if (st.text.isNotEmpty()) {
                    RowDetailLine(st)
                }
            }
        }
    }
}

@Composable
private fun RowDetailLine(st: ItemStatus) {
    val text = st.text + (st.count?.let { " ×$it" } ?: "")
    if (text.isEmpty()) return
    when (st.tone) {
        "wait" -> Text(text, style = MaterialTheme.typography.labelSmall, color = ownwardColors.Warn, maxLines = 1, overflow = TextOverflow.Ellipsis)
        "bad" -> Text(text, style = MaterialTheme.typography.labelSmall, color = ownwardColors.Danger, maxLines = 1, overflow = TextOverflow.Ellipsis)
        "run" -> Row(verticalAlignment = Alignment.CenterVertically) {
            StatusDot(ownwardColors.Success)
            Spacer(Modifier.width(6.dp))
            Text(text, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        else -> Text(text, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun RowSignalBadge(signal: MobileRowSignal) {
    when (signal.kind) {
        MobileSignalKind.ACTION -> {
            val tag = signal.actionTag ?: return
            val c = if (tag.isDanger) ownwardColors.Danger else ownwardColors.Warn
            Text(
                tag.label,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                color = c,
                maxLines = 1,
                modifier = Modifier
                    .background(c.copy(alpha = 0.14f), RoundedCornerShape(6.dp))
                    .padding(horizontal = 6.dp, vertical = 2.dp),
            )
        }
        MobileSignalKind.UNREAD -> {
            val n = signal.unreadCount
            if (n != null && n > 0) {
                val label = if (n > 99) "99+" else n.toString()
                Box(
                    Modifier
                        .defaultMinSize(minWidth = 18.dp, minHeight = 18.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.primary)
                        .padding(horizontal = if (n > 9) 5.dp else 4.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        label,
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.onPrimary,
                        maxLines = 1,
                    )
                }
            } else {
                Box(
                    Modifier
                        .padding(horizontal = 2.dp)
                        .size(8.dp)
                        .background(ownwardColors.Accent, CircleShape),
                )
            }
        }
        MobileSignalKind.RUNNING -> {
            Box(
                Modifier
                    .padding(horizontal = 2.dp)
                    .size(7.dp)
                    .background(ownwardColors.Success, CircleShape),
            )
        }
        MobileSignalKind.READ -> Unit
    }
}

/** 一句状态：等你铺暖底、失败标红、在跑带绿点；已完成只展示有效结论摘录（无结论时留白，不再画灰点或「有结论」） */
@Composable
internal fun StatusLine(st: ItemStatus) {
    val text = st.text + (st.count?.let { " ×$it" } ?: "")
    if (text.isEmpty()) return
    when (st.tone) {
        "wait", "bad" -> {
            val c = if (st.tone == "wait") ownwardColors.Warn else ownwardColors.Danger
            Text(
                text, style = MaterialTheme.typography.labelSmall, color = c, maxLines = 1, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.background(c.copy(alpha = 0.12f), RoundedCornerShape(6.dp)).padding(horizontal = 6.dp, vertical = 2.dp),
            )
        }
        "run" -> Row(verticalAlignment = Alignment.CenterVertically) {
            StatusDot(ownwardColors.Success)
            Spacer(Modifier.width(6.dp))
            Text(text, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        else -> {
            Text(text, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}
