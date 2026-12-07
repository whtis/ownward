package ai.ownward.app.ui

import ai.ownward.app.R
import ai.ownward.app.data.ApiException
import ai.ownward.app.data.AppJson
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.WorkItem
import ai.ownward.app.data.WorkItemsPayload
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
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import kotlinx.coroutines.delay

/**
 * 「工作」页的数据：GET /api/work/items 打底（30s 兜底轮询），SSE `work` 到了整份替换（服务端节流 1s）。
 * 时间按 /api/state.timezone 格式化。
 */
@Stable
class WorkListState(private val client: OwnwardClient) {
    var payload by mutableStateOf<WorkItemsPayload?>(null)
        private set
    var error by mutableStateOf<String?>(null)
    var timezone by mutableStateOf<String?>(null)
        private set

    suspend fun refresh() {
        try {
            payload = client.workItems()
            error = null
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            error = e.message
        }
    }

    suspend fun loadTimezone() {
        runCatching { client.state() }.onSuccess { timezone = it.timezone }
    }

    /** SSE 循环：断线 3s 重连；`work` 帧解不出就退回整拉一次（不让坏帧把列表停在旧状态） */
    suspend fun stream() {
        while (true) {
            try {
                client.events().collect { (ev, data) ->
                    if (ev == "work") {
                        val next = runCatching { AppJson.decodeFromString<WorkItemsPayload>(data) }.getOrNull()
                        if (next != null) { payload = next; error = null } else refresh()
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
            }
            delay(3000)
        }
    }

    /** 标看过；409 WORK_ITEM_GONE = 卡已经不在看板上，整拉一次就好，不报错 */
    suspend fun markSeen(ids: List<String>) {
        if (ids.isEmpty()) return
        try {
            client.workItemsSeen(ids)
        } catch (e: ApiException) {
            if (e.errorCode != "WORK_ITEM_GONE") error = e.message
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            error = e.message
        }
        refresh()
    }
}

@Composable
fun WorkListEffects(state: WorkListState) {
    LaunchedEffect(state) { state.loadTimezone() }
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
    highlightId: String? = null,
    searching: Boolean = false,
    expandedSubtasks: Map<String, Boolean> = emptyMap(),
    onToggleSubtasks: (String, Boolean) -> Unit = { _, _ -> },
) {
    val now = System.currentTimeMillis()
    fun isSubExpanded(parentId: String, children: List<WorkItem>): Boolean {
        if (children.isEmpty()) return false
        if (searching) return true
        if (!highlightId.isNullOrEmpty() && children.any { it.id == highlightId }) return true
        return expandedSubtasks[parentId] ?: hasActiveSubtask(children, highlightId)
    }

    groups.forEach { g ->
        item(key = "wg-" + g.key) {
            Row(Modifier.fillMaxWidth().padding(end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) { SectionHeader(g.label + if (g.items.isNotEmpty()) " ${g.items.size}" else "") }
                val unseen = unseenDone(g)
                if (unseen.isNotEmpty()) TextButton(onClick = { onMarkSeen(unseen) }) {
                    Text(tr("全部看过", "Mark all seen"), style = MaterialTheme.typography.labelSmall)
                }
            }
        }
        g.items.forEach { parent ->
            val children = g.childrenByRoot[parent.id].orEmpty()
            val subOpen = isSubExpanded(parent.id, children)
            val subActive = children.isNotEmpty() && hasActiveSubtask(children)
            item(key = "wi-" + parent.id) {
                WorkRow(
                    it = parent,
                    now = now,
                    timezone = timezone,
                    onOpen = { onOpen(parent) },
                    onMarkSeen = { onMarkSeen(listOf(parent.id)) },
                    highlight = parent.id == highlightId,
                    subtasksCount = children.size,
                    subtasksExpanded = subOpen,
                    subtasksActive = subActive,
                    onToggleSubtasks = if (children.isNotEmpty()) ({ onToggleSubtasks(parent.id, !subOpen) }) else null,
                )
            }
            if (subOpen) {
                children.forEach { child ->
                    item(key = "wic-" + parent.id + "-" + child.id) {
                        WorkRow(
                            it = child,
                            now = now,
                            timezone = timezone,
                            onOpen = { onOpen(child) },
                            onMarkSeen = if (!child.seen) ({ onMarkSeen(listOf(child.id)) }) else null,
                            highlight = child.id == highlightId,
                            isChild = true,
                        )
                    }
                }
            }
        }
        if (g.seen.isNotEmpty()) {
            val open = searching || g.key in expandedSeen
            if (!searching) item(key = "wg-seen-" + g.key) {
                TextButton(onClick = { onToggleSeen(g.key) }, modifier = Modifier.padding(horizontal = 8.dp)) {
                    Text((if (open) tr("收起", "Collapse") else tr("看过的 ${g.seen.size} 件", "${g.seen.size} seen")), style = MaterialTheme.typography.labelSmall)
                }
            }
            if (open) {
                g.seen.forEach { parent ->
                    val children = g.childrenByRoot[parent.id].orEmpty()
                    val subOpen = isSubExpanded(parent.id, children)
                    val subActive = children.isNotEmpty() && hasActiveSubtask(children)
                    item(key = "ws-" + parent.id) {
                        WorkRow(
                            it = parent,
                            now = now,
                            timezone = timezone,
                            onOpen = { onOpen(parent) },
                            onMarkSeen = null,
                            highlight = parent.id == highlightId,
                            subtasksCount = children.size,
                            subtasksExpanded = subOpen,
                            subtasksActive = subActive,
                            onToggleSubtasks = if (children.isNotEmpty()) ({ onToggleSubtasks(parent.id, !subOpen) }) else null,
                        )
                    }
                    if (subOpen) {
                        children.forEach { child ->
                            item(key = "wsc-" + parent.id + "-" + child.id) {
                                WorkRow(
                                    it = child,
                                    now = now,
                                    timezone = timezone,
                                    onOpen = { onOpen(child) },
                                    onMarkSeen = null,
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
    onOpen: () -> Unit,
    onMarkSeen: (() -> Unit)?,
    highlight: Boolean = false,
    isChild: Boolean = false,
    subtasksCount: Int = 0,
    subtasksExpanded: Boolean = false,
    subtasksActive: Boolean = false,
    onToggleSubtasks: (() -> Unit)? = null,
) {
    val color = hexColor(itemColor(it))
    val st = itemStatus(it)
    val showQuickSeen = onMarkSeen != null && canQuickMarkSeen(it)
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
                .combinedClickable(onClick = onOpen, onLongClick = onMarkSeen, onLongClickLabel = if (onMarkSeen != null) tr("标为看过", "Mark as seen") else null)
                .padding(
                    start = if (isChild) 4.dp else 16.dp,
                    end = if (showQuickSeen) 4.dp else 16.dp,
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
                        it.title.ifBlank { it.id },
                        style = if (isChild) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
                        fontWeight = if (it.seen) FontWeight.Normal else FontWeight.SemiBold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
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
                                    color = if (subtasksActive) ownwardColors.Outline else ownwardColors.OutlineFaint,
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
                                color = if (subtasksActive || subtasksExpanded) ownwardColors.Text else ownwardColors.TextDim,
                                fontWeight = if (subtasksActive) FontWeight.SemiBold else FontWeight.Medium,
                            )
                        }
                    }
                }
                Text(
                    workSubtitle(it, now, timezone), style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                StatusLine(st)
            }
        }
        if (showQuickSeen) {
            IconButton(
                onClick = { onMarkSeen?.invoke() },
                modifier = Modifier.padding(end = 6.dp).size(40.dp),
            ) {
                Box(
                    Modifier
                        .size(26.dp)
                        .border(1.5.dp, ownwardColors.Success, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        Icons.Filled.Check,
                        contentDescription = tr("标为已读", "Mark as read"),
                        tint = ownwardColors.Success,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
    }
}

/** 一句状态：只有「等你」铺暖底；失败标红；在跑 / 有结论是色点 + 文字 */
@Composable
internal fun StatusLine(st: ItemStatus) {
    val c = when (st.tone) {
        "wait" -> ownwardColors.Warn
        "bad" -> ownwardColors.Danger
        "run" -> ownwardColors.Success
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    val text = st.text + (st.count?.let { " ×$it" } ?: "")
    if (st.tone == "wait" || st.tone == "bad") {
        Text(
            text, style = MaterialTheme.typography.labelSmall, color = c, maxLines = 1, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.background(c.copy(alpha = 0.12f), RoundedCornerShape(6.dp)).padding(horizontal = 6.dp, vertical = 2.dp),
        )
    } else Row(verticalAlignment = Alignment.CenterVertically) {
        StatusDot(c)
        Spacer(Modifier.width(6.dp))
        Text(text, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}
