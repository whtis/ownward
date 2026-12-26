package ai.ownward.app.ui

import ai.ownward.app.data.Decision
import ai.ownward.app.data.WorkItem
import ai.ownward.app.data.WorkItemsPayload
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.FilterChip
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** 共享审批中心的状态和原 decision ID，不对共享 Runner 重新构造审批。 */
@Composable
internal fun BoardDecision(center: ApprovalCenter, decision: Decision) {
    val scope = rememberCoroutineScope()
    key(decision.id) {
        DecisionCard(center.permOf(decision), center.phases[decision.id] ?: CardPhase.Idle) { choice, answer, remember ->
            scope.launch { center.submit(decision, choice, answer, remember) }
        }
    }
}

@Composable
internal fun SessionBoard(
    snapshot: WorkItemsPayload?,
    failed: Boolean,
    timezone: String?,
    center: ApprovalCenter,
    onOpen: (String) -> Unit,
    refresh: suspend () -> Unit,
) {
    var filter by rememberSaveable { mutableStateOf(BoardFilter.ACTIVE) }
    val pending = center.pending
    val board = remember(snapshot, pending) {
        sessionBoard(snapshot?.items.orEmpty(), pending, snapshot?.pinned.orEmpty())
    }
    val rows = remember(board) { board.flatMap { it.rows } }
    val groups = remember(board, filter) {
        board.mapNotNull { group ->
            group.rows.filter { it.matches(filter) }.takeIf { it.isNotEmpty() }?.let { group.copy(rows = it) }
        }
    }
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    var opening by remember { mutableStateOf(false) }
    var actionError by remember { mutableStateOf<String?>(null) }
    var pinItem by remember { mutableStateOf<WorkItem?>(null) }
    var pinning by remember { mutableStateOf(false) }
    pinItem?.let { item ->
        val pinned = isItemPinned(item, snapshot?.pinned.orEmpty())
        AlertDialog(
            onDismissRequest = { pinItem = null },
            title = { Text(workHeadline(item), maxLines = 2, overflow = TextOverflow.Ellipsis) },
            confirmButton = {
                TextButton(onClick = {
                    pinItem = null
                    val (kind, ref) = pinRefOfItem(item) ?: return@TextButton
                    pinning = true
                    actionError = null
                    scope.launch {
                        try {
                            val result = center.client.setSessionPinned(kind, ref, !pinned, item.who.project, item.title)
                            if (result.ok) refresh() else actionError = result.msg.ifBlank { tr("置顶操作失败", "Pin action failed") }
                        } catch (e: Exception) {
                            if (e is CancellationException) throw e
                            actionError = e.message ?: tr("置顶操作失败", "Pin action failed")
                        } finally { pinning = false }
                    }
                }) { Text(if (pinned) tr("取消置顶", "Unpin") else tr("置顶会话", "Pin chat")) }
            },
            dismissButton = { TextButton(onClick = { pinItem = null }) { Text(tr("取消", "Cancel")) } },
        )
    }
    fun open(id: String) {
        if (opening) return
        actionError = null
        if (!id.startsWith("room:")) {
            onOpen(id)
            return
        }
        opening = true
        scope.launch {
            try {
                val item = snapshot?.items?.find { it.id == id }
                val target = item?.links?.sessionId?.takeIf { it.isNotBlank() && !it.startsWith("room:") }
                    ?: center.client.workItemDetail(id).item?.id
                if (target.isNullOrBlank() || target.startsWith("room:")) {
                    actionError = tr("协作室还没有可打开的任务", "This room has no task to open yet")
                } else onOpen(target)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                actionError = e.message ?: tr("无法打开协作室", "Couldn't open room")
            } finally { opening = false }
        }
    }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            BoardFilter.entries.forEach { target ->
                FilterChip(selected = filter == target, onClick = {
                    filter = target
                    scope.launch { list.scrollToItem(0) }
                }, label = { Text("${target.label} ${rows.count { it.matches(target) }}") })
            }
        }
        if (failed) Text(tr("看板未能刷新，下拉重试", "Board unavailable. Pull to retry."),
            Modifier.padding(horizontal = 16.dp, vertical = 4.dp), color = ownwardColors.Danger)
        if (center.loadFailed) Text(tr("待处理请求未能刷新，下拉重试", "Requests unavailable. Pull to retry."),
            Modifier.padding(horizontal = 16.dp, vertical = 4.dp), color = ownwardColors.Warn)
        if (center.disabled) Text(tr("旧服务仅显示事项自带的请求状态", "This server only provides request status on work items."),
            Modifier.padding(horizontal = 16.dp, vertical = 4.dp), color = ownwardColors.TextDim)
        ErrorBanner(actionError)
        val loading = snapshot == null || (!center.loaded && !center.disabled)
        if (loading && !failed && !center.loadFailed && groups.isEmpty()) {
            Text(tr("正在载入会话…", "Loading chats…"), Modifier.padding(16.dp))
            return
        }
        val requests = rows.sumOf { it.waiting }
        Text(
            if (requests > 0) tr("$requests 个请求等你处理", "$requests requests need you")
            else tr("打开原会话看详情、处理请求或继续聊", "Open a chat to review, answer or continue"),
            Modifier.padding(horizontal = 16.dp, vertical = 6.dp), color = ownwardColors.TextDim,
            style = MaterialTheme.typography.bodySmall,
        )
        LazyColumn(Modifier.fillMaxSize().hazeContent(), state = list,
            contentPadding = PaddingValues(bottom = LocalBottomBarPadding.current + 16.dp)) {
            if (groups.isEmpty() && !failed && !center.loadFailed) item { Text(tr("当前筛选下没有会话", "No chats match"), Modifier.padding(16.dp)) }
            groups.forEach { group ->
                val parent = group.parent
                if (parent != null && group.rows.none { it.id == parent.id }) item("parent:" + group.id) {
                    Text(workHeadline(parent), Modifier.fillMaxWidth().clickable { open(parent.id) }.padding(16.dp),
                        style = MaterialTheme.typography.labelLarge, color = ownwardColors.Accent,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                items(group.rows, key = { "row:" + it.id }) { row ->
                    if (row.unmapped) {
                        Text(tr("无法定位原会话，请在这里核对请求", "Original chat unknown. Review here."),
                            Modifier.padding(16.dp), color = ownwardColors.Warn)
                        row.requests.forEach { BoardDecision(center, it) }
                    } else {
                        val item = row.item
                        BoardItem(row, timezone, ::open,
                            if (!pinning && item != null && pinRefOfItem(item) != null) ({ pinItem = item }) else null)
                        if (row.id.startsWith("room:")) row.requests.forEach { BoardDecision(center, it) }
                    }
                    HorizontalDivider(color = ownwardColors.TextDim.copy(alpha = 0.12f))
                }
            }
        }
    }
}

@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
private fun BoardItem(row: BoardRow, timezone: String?, onOpen: (String) -> Unit, onLongClick: (() -> Unit)?) {
    val item = row.item
    val now = System.currentTimeMillis()
    val title = item?.let(::workHeadline)?.ifBlank { null } ?: when {
        row.id.startsWith("as:") -> tr("主助手会话", "Assistant chat")
        row.id.startsWith("room:") -> tr("协作室", "Room")
        else -> row.id
    }
    val detail = row.requests.firstOrNull()?.let { pendingSentence(it) } ?: when (row.state) {
        BoardFilter.RUNNING -> item?.nodes?.firstOrNull { it.state == "running" }?.label ?: item?.reason
        BoardFilter.WAITING, BoardFilter.FAILED -> item?.reason
        else -> item?.conclusion
    }
    val tone = when (row.state) {
        BoardFilter.WAITING -> ownwardColors.Warn
        BoardFilter.FAILED -> ownwardColors.Danger
        BoardFilter.RUNNING, BoardFilter.REVIEW -> ownwardColors.Accent
        else -> ownwardColors.TextDim
    }
    Column(Modifier.fillMaxWidth().combinedClickable(
        onClick = { row.destination?.let(onOpen) }, onLongClick = onLongClick,
        onLongClickLabel = if (row.pinned) tr("取消置顶", "Unpin") else tr("置顶会话", "Pin chat"))
        .padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(row.state.label + if (row.waiting > 1) " · ${row.waiting}" else "",
                style = MaterialTheme.typography.labelMedium, color = tone)
            Text(listOfNotNull(item?.who?.project, item?.who?.roleName).filter { it.isNotBlank() }.distinct().joinToString(" · "),
                Modifier.weight(1f), style = MaterialTheme.typography.labelMedium,
                color = ownwardColors.TextDim, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (row.pinned && row.state != BoardFilter.PINNED) Text(BoardFilter.PINNED.label,
                style = MaterialTheme.typography.labelSmall, color = ownwardColors.TextDim)
            if (row.carriedOver(now, timezone)) Text(tr("跨日", "Carried over"),
                style = MaterialTheme.typography.labelSmall, color = ownwardColors.TextDim)
            Text(workTimeLabel(row.at, now, timezone), style = MaterialTheme.typography.labelMedium, color = ownwardColors.TextDim)
        }
        Text(title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold,
            maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (!detail.isNullOrBlank() && detail != title) Text(detail, style = MaterialTheme.typography.bodySmall,
            color = ownwardColors.TextDim, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}
