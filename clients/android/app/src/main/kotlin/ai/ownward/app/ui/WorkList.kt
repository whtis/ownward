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
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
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
) {
    val now = System.currentTimeMillis()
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
        items(g.items.size, key = { "wi-" + g.items[it].id }) { i ->
            WorkRow(g.items[i], now, timezone, onOpen = { onOpen(g.items[i]) }, onMarkSeen = { onMarkSeen(listOf(g.items[i].id)) }, highlight = g.items[i].id == highlightId)
        }
        if (g.seen.isNotEmpty()) {
            val open = searching || g.key in expandedSeen
            if (!searching) item(key = "wg-seen-" + g.key) {
                TextButton(onClick = { onToggleSeen(g.key) }, modifier = Modifier.padding(horizontal = 8.dp)) {
                    Text((if (open) tr("收起", "Collapse") else tr("看过的 ${g.seen.size} 件", "${g.seen.size} seen")), style = MaterialTheme.typography.labelSmall)
                }
            }
            if (open) items(g.seen.size, key = { "ws-" + g.seen[it].id }) { i ->
                WorkRow(g.seen[i], now, timezone, onOpen = { onOpen(g.seen[i]) }, onMarkSeen = null, highlight = g.seen[i].id == highlightId)
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun WorkRow(it: WorkItem, now: Long, timezone: String?, onOpen: () -> Unit, onMarkSeen: (() -> Unit)?, highlight: Boolean = false) {
    val color = hexColor(itemColor(it))
    val st = itemStatus(it)
    val showQuickSeen = onMarkSeen != null && canQuickMarkSeen(it)
    Row(
        Modifier
            .fillMaxWidth()
            // ＋ 新建刚发出去的那张：铺一层主色淡底，一眼找到
            .background(if (highlight) MaterialTheme.colorScheme.primary.copy(alpha = 0.10f) else Color.Transparent),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            Modifier
                .weight(1f)
                .combinedClickable(onClick = onOpen, onLongClick = onMarkSeen, onLongClickLabel = if (onMarkSeen != null) tr("标为看过", "Mark as seen") else null)
                .padding(start = 16.dp, end = if (showQuickSeen) 4.dp else 16.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.Top,
        ) {
            // 角色色头像：淡底 + 色字；主助手统一使用柴犬掌柜阿柴头像
            if (it.kind == "ask") {
                Image(
                    painter = painterResource(R.drawable.achai_avatar),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.size(32.dp).clip(RoundedCornerShape(8.dp)),
                )
            } else {
                Box(
                    Modifier.size(32.dp).background(color.copy(alpha = 0.16f), CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        avatarText(it),
                        color = color,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold,
                    )
                }
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    it.title.ifBlank { it.id }, style = MaterialTheme.typography.bodyMedium,
                    fontWeight = if (it.seen) FontWeight.Normal else FontWeight.SemiBold,
                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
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
